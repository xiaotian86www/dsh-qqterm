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

## 3. 端口与抽象

功能层是核心，包含会话归属、入站路由、共享工具与全部端口契约（`src/features/`）。宿主、模型、投递与装配层都依赖功能层，功能层不反向依赖任何兄弟层，也不 import 宿主 SDK、cordis 或第三方包——只允许自身相对引用与 `node:*` 内置模块。

这条边界由 `scripts/check-layering.mjs` 按 §6 的方向矩阵守着：它扫描 `src/**` 的跨层相对引用与功能层的裸模块导入，不在矩阵里的方向会被 CI 拦下。

### 3.1 HostPort：宿主端口

功能层要的会话、生成、配置、命令与瀑布，由功能层在 `src/features/host-port.ts` 定义 `HostPort`，`src/host/adapter.ts` 实现。它按功能面收口，不照搬宿主服务签名，端口签名不出现宿主 SDK 类型：

- **会话**：日志与 header 读取、存在性、列表与批量标题、改名、归档 / 取消归档、归档与置顶集合、工作区归属、待答问题、挂到工作区。
- **工作区 / 树 / 团队 / 任务**：工作区快照、创建与恢复工作树、读取 HEAD、团队开关、按会话统计与停止后台任务。
- **生成控制**：会话事件读取、改 / 删排队中的消息。
- **配置与命令**：settings、permissionPresets、agentPresets、agentDefaultModel、llm、sessionProjections、宿主命令登记簿。
- **事件**：`agent/disposed`、`workspace/session-archived` 与 `session/event` 三条功能层必须处理的事件，由适配层订阅后经 `onAgentDisposed` / `onSessionArchived` / `onSessionEvent` 交给功能层，根作用域的 `global` 由适配层统一加。
- **用户消息**：`createUserMessage` 由适配层按宿主消息格式铸造，功能层不 import 宿主 SDK。

适配层是唯一知道宿主服务形态的地方，规则只有四条：

1. 每项能力都要能指出哪个功能要求它；宿主内部对象只在 `unknown` 句柄的位置透传。
2. 软依赖在使用点现查（组合包注册服务与插件 `apply` 并发），不缓存服务实例，也不缓存「此刻没有」。
3. 宿主错误在适配层归一成插件自己的结果码；功能层不认宿主错误类名。
4. 读取失败按「这次读不到」处理，不据此重建会话、不把失败当不存在。
5. 宿主专属类型、事件名与错误类在适配层换算成功能层自己的中性类型。

### 3.2 ModelPort：模型端口

模型发现与思考强度解析由 `src/features/model-port.ts` 的 `ModelPort` 定义，`src/model/model-resolver.ts` 实现。会话偏好（会话模型、落点、工作区置顶）归功能层的 `PrefsStore`，不经 `ModelPort`。功能层只读端口，不认识宿主模型服务；模型层实现端口并依赖功能层。

### 3.3 入站契约：功能层入口

网关适配器只翻帧。帧先到功能层的入站端口（`InboundPort`，实现于 `src/features/session/inbound.ts`），会话归属确定后再交给功能层的会话内路由（`ChatPort`，实现于 `src/features/inbound.ts`）；SDK 的事件、上下文与附件字段名只出现在适配器里。

```ts
export interface InboundPort {
  answer(senderId: string, text: string): boolean;  // 待答问题的回答；true 表示已消费
  message(frame: InboundMessage): Promise<void> | void;
  click(click: InboundClick): boolean;              // true 表示命中待答请求，需 ack 成功
}

export interface ChatPort {
  message(message: SessionMessage): Promise<void> | void;  // 已经带 sessionId
}
```

`answer` 只在显式 `/to … --` 目标或当前会话有 pending 时配对，命中就结算并返回 true；否则返回 false，这条文本继续走普通消息。`InboundPort` 要在并发锁之前调用它，答案才不会被合并缓冲吃掉。`message` 先落到一个会话（必要时创建），再把 `sessionId` 交给后续路由；`click` 直接配对按钮请求。普通消息的会话归属由 `src/features/session/` 决定，功能层其余部分不再自己找当前会话。

帧里只有功能要的事实（谁说的、说了什么、带了什么附件、引用了什么、点了哪个 data），不含队列；身份与访问校验（owner、群消息拦截）在适配器完成。

出站不属于这组抽象：`Send` 是功能唯一出口，投递层内部只认平台帧（`src/transport/platform-port.ts`，一帧一条消息、容量由平台定），切分、排队、重试与终态判定都在投递层，平台错误到故障类别的换算留在平台端口——适配器只翻译平台，不决定是否重试或怎么告知。连接状态也不进 `ChatPort`：补发、恢复、面板同步由装配处消费，没有功能需要「连上了」。

### 3.4 Send：投递门面

```ts
export interface Send {
  text(
    markdown: string,
    ttlMs?: number,                // 不填表示不过期
  ): void;
  file(path: string): void;
  image(
    mediaType: string,             // 图片 MIME
    bytes: Uint8Array,             // 图片内容
  ): void;
}
```

图片在端口上直接平铺成 `mediaType` 与 `bytes`，不再包一层类型。宿主层在事件进入功能层前把附件读成这个形状；投递层只负责发出，不再回读附件服务或本地路径。

`text` / `file` / `image` 分别回答「发一段正文」「发一个文件」「发一张图片」：文件只给路径，文件名由投递层取，功能层先判文件是否存在，排队轮到时文件已不在由投递层记日志并按已接手结束，不回报 `missing`；图片只给已读好的字节，MIME 只作元数据，投递层直接发出，功能层与投递层都不碰附件存储。图片只出现在出站路由对 `assistant/message` 的转发路径上，不在正文里夹带。

卡片不是 `Send` 的形态：按钮、已选态与整帧不切分都属于 `Ask` 的实现，投递层只给 `Ask` 一个私有 `card` 入口，功能层看不到键盘。

门面不回执：已发、已转交队列还是判死，都由投递层判定并自行告知，功能层没有可读的返回值，也就无从据此改说法或重发。投递实现（`Outbound`）把交接结果作为 `Promise<DropReason | undefined>` 交出来，只有两处读者：`Ask` 判断卡片有没有被接手（没接手就结束这次提问），以及测试等待投递链跑完；`undefined` 表示已发或已转交队列，字符串是判死原因。

署名、来源行、尾部动作在调用 `text` 之前由功能层成形（装配时把 `present` 注入需要署名或尾部动作的功能组件）；`Send` 不带会话归属，`text` / `file` / `image` 只负责切分、排队、重试、告知。装配处额外拿到的 `flush()` / `drop()` 是通道恢复与渠道失效的入口，不在功能层的接口上。点击 ack、面板与菜单同步是平台动作，由装配处直接调用，不进发送队列。

### 3.5 Ask：交互门面

```ts
export interface AskOption {
  readonly label: string;
  readonly value: string;
  readonly visitedLabel?: string;      // 点过之后的 label
  readonly danger?: boolean;
}

export interface AskAnswer {
  readonly values: readonly string[];  // 按选项顺序；纯文本提问为空
  readonly custom?: string;            // 只有无选项提问会出现
}

export type AskResponse =
  | { state: 'answered'; answer: AskAnswer }
  | { state: 'not-asked' }             // 卡片没送到，用户根本没被问到
  | { state: 'timeout' }
  | { state: 'cancelled' };

export interface Ask {
  ask(
    sessionId: string | undefined,
    markdown: string,
    options: readonly AskOption[] | undefined,
    multiSelect: boolean,
    ttlMs?: number,
  ): Promise<AskResponse>;
  replay(sessionId: string): Promise<'sent' | 'absent'>;
  cancel(sessionId: string | undefined): void;
  dispose(): void;
}
```

`handleButton` 与 `answerText` 是功能层内会话的配对入口（`AskControl`），不暴露在 `Ask` 上：按钮点击与文本回答都先经 `src/features/session/` 配对。

只有一种提问，场景差异由 `options` 与 `multiSelect` 表达：审批、确认、重发都只是不同的选项，功能层不传场景名。`options` 有且单选时发按钮卡；有多项且 `multiSelect` 时不发按钮，正文按编号列出选项，等用户打字；`options` 为空时是纯文本提问。

带 `options` 时文本只认编号（单选一个，多选可写数字列表）或与某个 `label` 完全一致（忽略大小写）；认不出就继续等，不把无关文本当成回答。没有 `options` 时任意非空文本都作为 `custom`。这条规则只在 `Ask` 里，功能层看不到原文。

`not-asked` 表示卡片没离开投递层（被拦截、超长或发送抛错），用户根本没被问到；具体原因不在接口里，由投递层照自己的规则告知。功能层只决定「没问成」之后怎么办：审批按未决策结束，提问按失败结束，失败通知改发普通文案。

`ttlMs` 不填表示卡片不过期；填了就是卡片有效期，也是回答截止时间，到点按 `timeout` 结束。请求 id 由投递层生成并写进按钮数据，同一会话只挂一张卡，新请求让旧的按 `cancelled` 结束。控制面只按会话定位，`replay` / `cancel` 不关心提问属于哪个场景；`dispose` 结束全部待答。

## 4. 依赖方向

```
宿主适配层 ──实现 HostPort──► 功能层（命令 / 出站路由 / 呈现 / 会话 / 共享）
模型层     ──实现 ModelPort─► 功能层
投递层     ──实现 Send / Ask► 功能层 ──► 平台端口 ──► QQ
网关适配器 ──调用 InboundPort► 功能层
```

- 投递层同时实现 `Send` 与 `Ask`，向上只暴露这两个窄接口；生命周期（订阅断线、卸载交还）由装配处持有。
- 出站路由属于功能层：它通过 `HostPort.onSessionEvent` 订阅 `session/event`，判断事件、成形消息，再调 `Send`；装配处不代它转发事件。装配处只把宿主附件图片读成字节与 MIME 后交给功能层，投递层不接触宿主附件服务。
- 连接恢复后由装配处调 `Outbound.flush()` 补发积压；永久断线时调 `drop()` 丢弃积压并释放会话，功能层不调这两个动作。
- 会话归属、回答配对与建会话都在功能层（`src/features/session/`）；网关适配器订阅入站事件，消息与点击交给功能层，连接状态交给装配处。
- 宿主适配层与模型层只实现功能层端口；宿主 SDK 类型、事件与错误只在适配层出现。

每层不知道什么：

| 层 | 不知道 |
|---|---|
| 功能层 | 队列、分片、帧、宿主 SDK 对象与错误类、模型服务实现 |
| 投递层 | 会话语义、生成、宿主、命令 |
| ChatPort | 会话怎么选、队列、宿主服务、平台字段 |
| ModelPort | QQ、队列、宿主服务对象 |
| 平台端口 | markdown 结构、重试、队列、署名、内容语义 |
| HostPort | QQ、卡片、分片、队列 |

## 5. 判定规则

1. 所有发给用户的正文、文件与图片都经 `Send`；卡片只经 `Ask` 的私有投递入口，功能层不碰键盘。`Send` 不带会话归属，目标聊天由装配处绑定。点击 ack、面板与菜单同步是平台动作，由装配处直接调用。
2. 功能层只 import 自身相对路径与 `node:*`；对外只认自己定义的端口（`HostPort` / `ModelPort` / `Send` / `Ask` / `ChatPort` / `InboundPort`），不 import 宿主 SDK、cordis、第三方包或兄弟层，也不得 import 投递实现（`outbox`、`chunker`、`platform-port`、`delivery`、`send`）。
3. 投递层不 import `host/`、`commands/`；宿主层与模型层只实现功能层端口，不反向被功能层依赖。
4. `InboundPort` 不带目标参数；owner 校验、群消息拦截、点击者校验都在适配器内。`ChatPort` 只收带 `sessionId` 的普通消息。
5. 告知（拦截、超长、丢弃）只由投递层发，功能层不重复播报。
6. 终态只在投递层给出：`Send` 不回执，功能层无从推断「有没有发出去」。
7. `Ask` 的请求 id 由投递层生成，功能层不持有、不用它撤卡。
8. `/ls`、`/run` 留在功能层，不引入下层抽象。
9. 宿主能力只转发；插件不判宿主私有状态。

## 6. 分层门禁

`scripts/check-layering.mjs` 按方向矩阵扫描 `src/**` 的跨层相对引用：同层与根级 `src/types.ts` / `src/config.ts` 对所有层开放；功能层额外只允许 `node:*` 裸模块导入。装配根 `src/index.ts` 不参与检查。

| 层 | 可依赖 |
|---|---|
| features | —（只允许自身相对引用与 `node:*` 内置模块） |
| shell | — |
| host、media、model、reload、setup、client | features |
| middleware | features、transport |
| plugins | commands、features |
| transport | features、media、shell |
| commands | features、middleware、model、plugins、reload、shell、transport |
| gateway | commands、features、host、media、middleware、model、plugins、reload、transport |

新增目录必须先在 `LAYERS` 登记；未登记的层只能引用自己与共享，否则门禁报错。功能层不依赖任何兄弟层，其它层可以依赖它——方向只有从外向内。
