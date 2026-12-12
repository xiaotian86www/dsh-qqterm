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

功能层要的会话、生成、配置、命令与瀑布，都在这里。

```ts
export interface HostPort {
  // 会话
  current(): SessionRef | undefined;
  list(): readonly SessionRef[];
  open(key: string): Promise<SessionRef>;
  create(input: NewSessionInput): Promise<SessionRef>;
  rename(key: string, title: string): Promise<void>;
  archive(key: string, archived: boolean): Promise<ArchiveResult>;
  setCurrent(key: string | undefined): void;
  setLanding(landing: Landing | undefined): void;
  pin(workspaceId: string | undefined): void;

  // 生成
  submit(input: SubmitInput): Promise<SubmitResult>;
  stop(target: string | 'all'): Promise<StopResult>;
  compact(target: string): Promise<CompactResult>;
  upload(file: AttachmentInput): Promise<AttachmentRef>;

  // 配置
  settings(target?: string): Promise<SettingsView>;
  writeSettings(patch: SettingsPatch, options?: { asDefault?: boolean }): Promise<void>;

  // 命令面
  commands(): Promise<readonly CommandInfo[]>;
  runCommand(name: string, args: string, target?: string): Promise<CommandResult>;

  // 事件与瀑布
  onEvent(listener: (event: AgentEvent) => void): Unsubscribe;
  onApproval(handler: ApprovalHandler): Unsubscribe;
  onQuestion(handler: QuestionHandler): Unsubscribe;
}
```

`SessionRef` 是宿主会话的投影：`key`、`title`、`archived`、`running`、`workspace`。指针、落点、置顶、已获取集合都在宿主侧，功能层只读。

### 3.2 ChatPort：QQ 端口

只做三件事：发一帧、发事件、在适配器内保证「只有 owner 能到」。

```ts
export interface ChatPort {
  send(frame: ChatFrame): Promise<void>;   // 失败抛 ChatError，fault 已分类
  onEvent(listener: (event: ChatEvent) => void): Unsubscribe;
}

export type ChatFrame =
  | { kind: 'text'; markdown: string }
  | { kind: 'card'; markdown: string; keyboard: Keyboard }
  | { kind: 'media'; media: MediaRequest }
  | { kind: 'action'; run: () => Promise<unknown> };

export type ChatEvent =
  | { kind: 'message'; text: string; attachments: readonly RawAttachment[]; receivedAt: number }
  | { kind: 'interaction'; data: unknown }
  | { kind: 'state'; state: 'ready' | 'resumed' | 'gone'; reason?: string };
```

帧里没有目标：发给谁由适配器绑定。`ChatError.fault` 只有 `transient | blocked | oversize | unavailable` 四类，分类在适配器。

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

`Content` 是地址无关的四种内容：

```ts
export type Content =
  | { kind: 'text'; markdown: string }
  | { kind: 'card'; markdown: string; keyboard: Keyboard; fallback?: string }
  | { kind: 'media'; media: MediaRequest; name: string }
  | { kind: 'action'; name: string; run: () => Promise<unknown> };
```

`SendResult` 只回答「现在发出去了吗」：

```ts
export type SendResult =
  | { accepted: true; sent: boolean }   // sent=false：已转交队列，等通道恢复
  | { accepted: false; reason: DropReason };
```

署名、来源行、尾部动作在调用 `send` 之前由功能层成形；`send` 只负责切分、排队、重试、告知。

### 3.4 Ask：交互门面

```ts
export interface Ask {
  ask(request: AskRequest): Promise<AskResponse>;
}

export interface AskRequest {
  readonly kind: AskKind;
  readonly origin?: Origin;
  readonly card: { readonly markdown: string; readonly keyboard: Keyboard };
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
}

export type AskKind = 'approval' | 'question' | 'confirm' | 'retry';

export type AskResponse =
  | { state: 'answered'; answer: AskAnswer }
  | { state: 'dropped'; reason: DropReason }
  | { state: 'timeout' }
  | { state: 'cancelled' };
```

`answered` 的负载按 `kind` 区分：审批 `allow | deny`，提问 `choice`，确认 `yes | no`，重试 `resend | discard`。

请求 id 由投递层生成并配对；功能层拿到的是终态，不是句柄。

## 4. 依赖方向

```
功能层（命令 / 路由 / 呈现）
 ├─ HostPort ──────────────► 宿主
 ├─ Send ──┐
 ├─ Ask ───┴─► 投递层 ─────► ChatPort ──► QQ
 └─ ChatPort（只订阅 message）
```

- 投递层同时实现 `Send` 与 `Ask`，向上只暴露这两个窄接口；生命周期（订阅断线、卸载交还）由装配处持有。
- 投递层订阅 `ChatPort` 的 `state` 自己重试，功能层不调 `flush`。
- 功能层订阅 `ChatPort` 的 `message`；`Ask` 订阅 `interaction`。

每层不知道什么：

| 层 | 不知道 |
|---|---|
| 功能层 | 队列、分片、帧、宿主内部服务对象 |
| 投递层 | 会话语义、生成、宿主、命令 |
| ChatPort | markdown 结构、重试、队列、署名 |
| HostPort | QQ、卡片、分片、队列 |

## 5. 判定规则

1. 所有出站都经 `Send`，包括媒体、ack、面板与菜单同步；无归属传 `undefined`。
2. 功能层只 import `Send` / `Ask` 的类型与宿主端口，不 import `transport/` 内部（`outbox`、`chunker`、`channel`、`delivery`）。
3. 投递层不 import `host/`、`session/`、`commands/`。
4. `ChatPort` 不带目标参数；owner 校验、群消息拦截、点击者校验都在适配器内。
5. 告知（拦截、超长、丢弃）只由投递层发，功能层不重复播报。
6. 终态只在投递层给出，功能层不自行推断「有没有发出去」。
7. `Ask` 的请求 id 由投递层生成，功能层不持有、不用它撤卡。
8. `/ls`、`/run` 留在功能层，不引入下层抽象。
9. 宿主能力只转发；插件不判宿主私有状态。

## 6. 取代了什么

- 旧「平台层只发两种 markdown」→ 平台发帧，成形全部在投递层之上。
- 旧「例外只有媒体与平台操作」→ 取消例外，统一走 `Send`。
- 旧 `Fate` 三态 → `SendResult` + `AskResponse`；队列内部状态（expired / overflow）不再出现在功能层。
- 旧 `sendText` / `sendCard` / `sendTask` → 一个 `send` 加四种 `Content`。
- 旧 `flush()` 由入站触发 → 投递层自己订阅通道状态。

## 7. 迁移阶段

| 阶段 | 目标 | 主要改动 | 验收 |
|---|---|---|---|
| P0 | 冻结契约 | 本文档 + AGENTS 规则 | 文档评审通过 |
| P1 | `Send` 门面 | `transport/send.ts` 收成一个 `send`；`delivery` 内部改 `SendResult`；调用点改传 `Content` | 构建 + 现有测试 |
| P2 | `Ask` 门面 | 把提问、审批、确认、重试的配对收成一处注册表；通道只做 transport | 交互测试 |
| P3 | `ChatPort` | `channel` 只发帧、分类错误；身份与访问下沉；去掉 `peer` / `target` 参数 | 通道测试 |
| P4 | `HostPort` | `host/adapter` 暴露会话 / 生成 / 配置 / 命令 / 瀑布；功能层不再直接拿宿主服务 | 全量测试 |
| P5 | 收尾 | README、CHANGELOG、删除旧路径 | 门禁 |
