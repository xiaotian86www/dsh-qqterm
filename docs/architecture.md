# 架构：功能、抽象与端口

这份文档回答「系统长什么样」。约束看 [AGENTS.md](../AGENTS.md)，用法看 [README.md](../README.md)，文案形态看 [copy-style.md](./copy-style.md)，多会话行为看 [multi-conversation-design.md](./multi-conversation-design.md)。

## 1. 方法

从上往下：先列用户能做的事，再问每件事向下需要哪一句抽象，归并成最少的几组，最后按「谁提供这组抽象」定层。不按现有代码切，也不按「一个概念一层」切。

两条判据：

- **参数有出处**：接口里每多一个参数，都要能说出是哪个功能要求的；说不出来就是提供方在泄漏实现。
- **删掉一侧**：去掉某一侧，这段代码还成立吗？成立说明它属于另一侧。

## 2. 功能面

| 域 | 行为 |
|---|---|
| 对话 | 发提示词（带附件）、看消息与工具结果、看交付物、停止、失败重发、压缩 |
| 会话 | 列表、切换与接回、新建（落点 / 工作树 / 团队 / 后台）、改名、归档、启动恢复、拉取 |
| 配置 | 模型、思考强度、权限、preset（当前与默认）、工作区 / 树 / 团队状态、置顶 |
| 交互 | 审批、提问、确认、重试询问 |
| 文件与执行 | `/get`、`/ls`、`/run` |
| 通道 | 面板与菜单同步、点击 ack、长消息分片、失败告知、断线重连、扫码绑定 |
| 命令 | 宿主命令转发、QQ 侧路由命令 |

## 3. 四组抽象

### 3.1 HostPort：宿主端口

功能层要的会话、生成、配置、命令与瀑布，都由 `src/host/adapter.ts` 的 `HostAdapter` 提供。它按功能面收口，不照搬宿主服务签名：

- **会话**：日志与 header 读取、存在性、列表与批量标题、改名、归档 / 取消归档、归档与置顶集合、工作区归属、待答问题、挂到工作区。
- **工作区 / 树 / 团队 / 任务**：工作区快照、创建与恢复工作树、读取 HEAD、团队开关、按会话统计与停止后台任务。
- **生成控制**：会话事件读取、改 / 删排队中的消息。
- **配置与命令**：settings、permissionPresets、agentPresets、agentDefaultModel、llm、sessionProjections、宿主命令登记簿。
- **事件**：`agent/disposed`、`workspace/session-archived` 两条必须跟着改状态的事件，根作用域的 `global` 由适配层统一加。

适配层是唯一知道宿主服务形态的地方，规则只有四条：

1. 每项能力都要能指出哪个功能要求它；宿主内部对象只在 `unknown` 句柄的位置透传。
2. 软依赖在使用点现查（组合包注册服务与插件 `apply` 并发），不缓存服务实例，也不缓存「此刻没有」。
3. 宿主错误在适配层归一成插件自己的结果码；功能层不认宿主错误类名。
4. 读取失败按「这次读不到」处理，不据此重建会话、不把失败当不存在。

### 3.2 ChatPort：QQ 端口

只做三件事：发一帧、报容量、在适配器内保证「只有 owner 能到」。

```ts
export interface ChatPort {
  readonly capacity: number;
  send(frame: Frame): Promise<void>;   // 失败抛 ChannelError，fault 已分类
  isOwner(clicker: string | undefined): boolean;
}

export interface Frame { readonly markdown: string; readonly keyboard?: Keyboard }
```

一帧就是一条消息，已经是单条长度，切分在投递层；卡片不切。帧里没有目标：发给谁由适配器绑定（绑定用户私聊）。`ChannelFault` 只有 `transient | blocked | oversize | unavailable` 四类，分类在适配器。

入站事件不经过 `ChatPort`：消息要判会话归属、点击要找配对请求、连接状态要在装配处触发补发与恢复，三条各有各的接收方。适配器只负责订阅网关事件、校验身份与访问，再把事件交给它们。

### 3.3 Send：投递门面

```ts
export interface Send {
  send(origin: Origin | undefined, content: Content, options?: { ttlMs?: number }): Promise<SendResult>;
}
```

`Origin` 只有一个不透明队列键：

```ts
export interface Origin { readonly key: string }
```

`Content` 是地址无关的四种内容；媒体的 `run` 由调用方给，投递层只负责在排队后调用它：

```ts
export type Content =
  | { kind: 'text'; markdown: string }
  | { kind: 'card'; markdown: string; keyboard: Keyboard }
  | { kind: 'media'; name: string; run: () => Promise<unknown> }
  | { kind: 'action'; name: string; run: () => Promise<unknown> };
```

`SendResult` 只回答「现在发出去了吗」：

```ts
export type SendResult =
  | { accepted: true; sent: boolean }   // sent=false：已转交队列，等通道恢复
  | { accepted: false; reason: DropReason };
```

署名、来源行、尾部动作在调用 `send` 之前由功能层成形（装配时注入 `decorate`）；`send` 只负责切分、排队、重试、告知。装配处额外拿到的 `flush()` / `drop()` 是通道恢复与渠道失效的入口，不在功能层的接口上。

### 3.4 Ask：交互门面

```ts
export interface Ask {
  ask(request: AskRequest): Promise<AskResponse>;
}
```

```ts
export interface AskRequest {
  readonly kind: AskKind;
  readonly origin?: Origin;
  readonly content: AskContent;        // 卡片或正文（提问可以不配按钮）
  readonly ttlMs?: number;
  readonly timeoutMs?: number;         // 不填表示不会自动超时
  readonly choices?: readonly string[];
  readonly readText?: (text: string) => AskAnswer | undefined;
  readonly onDispatch?: (result: SendResult) => void;
}

export type AskKind = 'approval' | 'question' | 'confirm' | 'retry';

export type AskResponse =
  | { state: 'answered'; answer: AskAnswer }
  | { state: 'dropped'; reason: DropReason }
  | { state: 'timeout' }
  | { state: 'cancelled' };
```

`answered` 的负载按 `kind` 区分：审批 `allow | deny`，提问 `selected`（加可选的 `custom`），确认 `yes | no`，重试 `resend | discard`。

请求 id 由投递层生成并写进按钮数据，点击按 id 配对；功能层拿到的是终态，不是句柄。同一会话同一类请求只挂一张卡，新请求让旧的按 `cancelled` 结束。

## 4. 依赖方向

```
功能层（命令 / 路由 / 呈现）
 ├─ HostPort ──────────────► 宿主
 ├─ Send ──┐
 ├─ Ask ───┴─► 投递层 ─────► ChatPort ──► QQ
 └─ ChatPort（装配处绑定身份，命令层不直接持有）
```

- 投递层同时实现 `Send` 与 `Ask`，向上只暴露这两个窄接口；生命周期（订阅断线、卸载交还）由装配处持有。
- 连接恢复后由装配处调 `Outbound.flush()` 补发积压；永久断线时调 `drop()` 丢弃积压并释放会话，功能层不调这两个动作。
- 网关适配器订阅入站事件：消息交给功能层，点击交给 `Ask`，连接状态交给装配处。

每层不知道什么：

| 层 | 不知道 |
|---|---|
| 功能层 | 队列、分片、帧、宿主内部服务对象 |
| 投递层 | 会话语义、生成、宿主、命令 |
| ChatPort | markdown 结构、重试、队列、署名 |
| HostPort | QQ、卡片、分片、队列 |

## 5. 判定规则

1. 所有出站都经 `Send`，包括媒体、ack、面板与菜单同步；无归属传 `undefined`。
2. 功能层只 import `Send` / `Ask` 的类型与 `HostAdapter`，不 import `transport/` 内部（`outbox`、`chunker`、`chat-port`、`delivery`），也不读宿主服务。
3. 投递层不 import `host/`、`session/`、`commands/`。
4. `ChatPort` 不带目标参数；owner 校验、群消息拦截、点击者校验都在适配器内。
5. 告知（拦截、超长、丢弃）只由投递层发，功能层不重复播报。
6. 终态只在投递层给出，功能层不自行推断「有没有发出去」。
7. `Ask` 的请求 id 由投递层生成，功能层不持有、不用它撤卡。
8. `/ls`、`/run` 留在功能层，不引入下层抽象。
9. 宿主能力只转发；插件不判宿主私有状态。
