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
| 文件与执行 | `/diff`、`/get`、`/ls`、`/run` |
| 通道 | 面板与菜单同步、点击 ack、长消息分片、失败告知、断线重连、扫码绑定 |
| 命令 | 宿主命令转发、QQ 侧路由与通用命令 |

## 3. 端口与抽象

功能层是核心，包含会话归属、入站路由、命令、功能层工具与全部端口契约（`src/features/`）。宿主、模型、投递、平台与装配层都依赖功能层，功能层不反向依赖任何兄弟层，也不 import 宿主 SDK、cordis 或第三方包——只允许自身相对引用与 `node:*` 内置模块；持久化层实现各层定义的存储接口，只反向依赖这些业务层。

跨层共享只允许两类内容放在 `src/` 根级：独立于实现的基础原语（`types.ts`、`config.ts`、`errors.ts`）与跨层线协议（`bind-protocol.ts`、`panel-protocol.ts`）。其余工具按使用方的归属放对应层，不再设共享目录；用户目录由装配根解析一次，传给 setup 与 host。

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

模型发现、默认选择与思考强度解析由 `src/features/model-port.ts` 的 `ModelPort` 定义，宿主适配层（`src/host/model.ts`）实现，与 `HostPort` 由同一个适配器对象给出——两者读的是同一份宿主模型事实，不拆成两个各自读默认值的对象。会话偏好（会话模型、落点、工作区置顶）由功能层在 `src/features/session/prefs.ts` 定义 `SessionPrefs`，由持久化层实现，不经 `ModelPort`。功能层只读端口，不认识宿主模型服务。

### 3.3 入站契约：功能层入口

网关适配器只翻帧。所有入站消息统一到功能层的入站端口（`InboundPort`，实现于 `src/features/session/inbound.ts`）；命令、待答回答、未知指令与普通提示词都在功能层内按顺序分流，会话归属确定后再把带 `sessionId` 的消息交给后续路由。SDK 的事件、上下文与附件字段名只出现在适配器里。

```ts
export interface InboundPort {
  message(message: InboundMessage): Promise<void> | void;
}
```

`message` 进入功能层后先解析 `/` 命令（含 `/help`、别名、全角前缀与多行参数）；命中就执行命令，不建会话、不进入普通提示词的并发合并队列。未命中时把文本交给当前提问的句柄；认不出的文本在不允许自定义时由投递层回绝，仍算已消费，不会转成普通提示词。再往后，凡是以 `/` 或 `／` 开头但没有命中任何已注册命令的文本都按未知指令回执，不再当普通提示词；其余普通消息才落到一个会话（必要时创建），并把 `sessionId` 交给后续路由；普通消息的会话归属由 `src/features/session/` 决定，功能层其余部分不再自己找当前会话。

按钮点击不进 `InboundPort`：装配处把按钮数据交给投递层，按请求 id 配对后确认点击；功能层不持有请求 id。帧里只有功能要的事实（谁说的、说了什么、带了什么附件、引用了什么），不含队列；身份与访问校验（owner、群消息拦截）在适配器完成。连接状态也不进契约：补发、恢复、面板同步由装配处消费，没有功能需要「连上了」。

### 3.4 OutboundPort：出站门面

```ts
export interface OutboundPort {
  text(markdown: string, ttlMs?: number): void;
  file(path: string): void;
  image(mediaType: string, bytes: Uint8Array): void;
  ask(
    sessionId: string | undefined,
    markdown: string,
    options: readonly AskOption[] | undefined,
    multiSelect: boolean,
    allowCustom: boolean,
    ttlMs?: number,
  ): AskHandle;
}
```

正文、文件、图片与提问是同一组出站动作，调用点按需要取子集（`Pick<OutboundPort, …>`）。图片在端口上只交 `bytes`；宿主层在事件进入功能层前把附件读成内容并校验 MIME，投递层只负责发出，不回读附件服务或本地路径。文件只给路径，文件名由投递层取；排队轮到时文件已不在，由投递层记日志并按已接手结束，不回报缺失。图片只出现在出站路由对 `assistant/message` 的转发路径上，不在正文里夹带。

卡片不是 `OutboundPort` 的形态：请求 id 配对、文本解析、超时、终态与整帧不切分都属于投递层对 `ask` 的实现；按钮载荷编码、点击事件与点击者身份归平台层，装配处只把点击交给投递层配对，功能层看不到键盘。

门面不回执：已发、已转交队列还是判死，都由投递层判定并自行告知，功能层没有可读的返回值，也就无从据此改说法或重发。投递实现（`Outbound`）把交接结果作为 `Promise<DropReason | undefined>` 交出来，只有两处读者：`ask` 判断卡片有没有被接手（没接手就结束这次提问），以及测试等待投递链跑完；`undefined` 表示已发或已转交队列，字符串是判死原因。

署名、来源行、尾部动作在调用 `text` 之前由功能层成形（装配时把 `present` 注入需要署名或尾部动作的功能组件）；`OutboundPort` 不带会话归属，`text` / `file` / `image` 只负责切分、排队、重试、告知。装配处额外拿到的 `flush()` / `drop()` 是通道恢复与渠道失效的入口，不在功能层的接口上。点击 ack、面板与菜单同步是平台动作，由装配处直接调用，不进发送队列。

### 3.5 提问：按题句柄

```ts
export interface AskOption {
  readonly label: string;
  readonly value: string;
  readonly visitedLabel?: string;      // 点过之后的 label
  readonly danger?: boolean;
}

export interface AskAnswer {
  readonly values: readonly string[];  // 按选项顺序；自由文本提问为空
  readonly custom?: string;            // 自由文本回答
}

export type AskResponse =
  | { readonly state: 'answered'; readonly answer: AskAnswer }
  | { readonly state: 'not-asked' }    // 卡片没送到，用户根本没被问到
  | { readonly state: 'timeout' }
  | { readonly state: 'cancelled' };

export interface AskHandle {
  readonly response: Promise<AskResponse>;
  submit(text: string): boolean;
  abandon(): void;
  replay(): void;
}
```

每次 `ask` 返回一个句柄。`response` 是唯一终态；按钮点击由投递层配对后结算同一个 `response`，`submit` 把文本交给这一次提问。`abandon` 只以 `cancelled` 结束本次提问并摘掉按钮与定时器；`replay` 重发本次提问的卡片，不返回结果，失败由投递层告知且提问保持待答。功能层负责题目顺序、答案集合，以及放弃哪一题；投递层不按会话取消旧提问，`sessionId` 只作关联键，不据此判断会话是否当前。

只有一种提问，场景差异由 `options`、`multiSelect` 与 `allowCustom` 表达：审批、确认、重发都只是不同的选项，且都显式不允许自定义文本；LLM 提问允许自定义文本。`options` 有且单选时发按钮卡；有多项且 `multiSelect` 时不发按钮，正文按编号列出选项，等用户打字；`options` 为空时是纯文本提问。

文本先按选项匹配：编号（单选一个，多选可写数字列表）或与某个 `label` 完全一致（忽略大小写）。匹配不上时，`allowCustom` 为 true 就作为 `custom` 回答，为 false 就回绝这条文本并保持待答——回绝由投递层告知，提问不结算、文本也不转成普通提示词。`allowCustom` 必须由每次提问声明，不按有没有选项推断。这条解析只在投递层，功能层看不到原文。

`not-asked` 表示卡片没离开投递层（被拦截、超长或发送抛错），用户根本没被问到；具体原因不在接口里，由投递层照自己的规则告知。功能层只决定「没问成」之后怎么办：审批按未决策结束，提问按失败结束，失败通知改发普通文案。

`ttlMs` 不填表示卡片不过期；填了就是卡片有效期，也是回答截止时间，到点按 `timeout` 结束。请求 id 由投递层生成并写进按钮数据；`dispose` 只在装配处收尾时结束全部待答。

### 3.6 持久化：业务定义接口，持久层实现

持久化的记录形状与恢复策略按业务定义，不由文件格式决定。功能层定义 `SessionPrefs`（会话指针、下一条消息落点、回复目标、工作区置顶），平台层定义 `ReplyPersistence`（被动回复 id 与用量、目标范围的存活查询与清除），宿主层定义 `HostStatePersistence`（插件操作状态、更新缓存、重载状态）。接口只给业务事实的读写，不暴露路径、文件结构、版本号、合并与防抖。

`src/persistence/` 实现这些接口：用户目录、原子写、损坏兜底、写前合并、删除墓碑与防抖都归这里。业务层只 import 自己定义的类型，不 import `src/persistence/`；装配处构造三个实现并注入。依赖方向是 persistence → features/host/platform，而不是反向。

profile 的 `cordis.patch.yml` 由 `src/setup/persist.ts` 持有（多写者、凭证与插件配置的原地编辑），媒体缓存由平台层持有（附件写入与 TTL 清理）；两者不属于持久化层。

### 3.7 装配根：构造、wire、start

`src/gateway/bootstrap.ts` 是装配根，持有各层根对象，按三段完成生命周期：

- 构造（`new GatewayRoot(...)` 与各层 `createX(...)`）只创建对象，只接收本层需要的配置、日志与上下文，不接收别的层建好的业务对象；不注入跨层依赖，不注册宿主回调或平台事件，不启动定时器、清理任务、更新检查或网关连接。
- `wire()` 注入跨层依赖并接好各层处理器（各层根的 `wire()` / `install()` / `attach()`），只允许调用一次，二次直接抛错；不启动连接、定时器或后台循环。`bootstrapGateway` 只完成构造与 `wire()`，再注册宿主生命周期。
- `start()` 才启动网关监督循环、媒体清理与后台更新检查；`stop()` 按序停掉定时器、连接、会话、投递与平台。宿主生命周期回调只调用 `start()` / `stop()`。

判定线：构造或 `wire()` 里出现连接、定时任务或第二次调用未被拒绝，就是装配顺序破了。

## 4. 依赖方向

```
宿主适配层 ──实现 HostPort──► 功能层（命令 / 出站路由 / 呈现 / 会话 / 共享）
平台层（QQ）──实现 PlatformPort► 投递层 ──► 功能层 ──► QQ
网关适配器 ──调用 InboundPort──► 功能层
持久化层   ──实现 SessionPrefs / HostStatePersistence / ReplyPersistence──► 功能层 / 宿主适配层 / 平台层
```

- 投递层实现 `OutboundPort`，向上只暴露这一个出站接口；生命周期（订阅断线、卸载交还）由装配处持有。
- 出站路由属于功能层：它通过 `HostPort.onSessionEvent` 订阅 `session/event`，判断事件、成形消息，再调 `OutboundPort`；装配处不代它转发事件。装配处只把宿主附件图片读成字节与 MIME 后交给功能层，投递层不接触宿主附件服务。
- 连接恢复后由装配处调 `Outbound.flush()` 补发积压；永久断线时调 `drop()` 丢弃积压并释放会话，功能层不调这两个动作。
- 会话归属、回答配对、命令解析与建会话都在功能层（`src/features/session/` 与 `src/features/commands/`）；网关适配器订阅入站事件，所有入站消息统一交给 `InboundPort.message`，按钮点击交给投递层按请求 id 配对，连接状态交给装配处。
- 入站附件（当前消息与引用附件）在网关中间件链中、进入功能层之前下载落盘，适配器只把已有本地路径写进 `InboundMessage`，功能层不下载附件。
- 命令全部归功能层（`src/features/commands/`），依赖只经功能层端口注入；命令表由功能层的 `buildCommandList` 生成，同时供入站解析、帮助、指令面板与菜单初始化使用。通道自己的扩展命令 `/diff`、`/get`、`/ls`、`/run` 也在这层：工作目录与起进程经功能层的 `ShellPort` 注入，由 shell 层实现；文件发送经 `OutboundPort`。
- 平台层实现 `PlatformPort`（`src/platform/platform-port.ts`）：只发帧、绑定目标、翻译平台异常与告知，并把 QQ 的按钮键盘、附件下载、被动回复凭证、SDK 中间件链编排与入站中间件收在一层；投递层通过端口取得错误分类与告知，不 import QQ SDK。
- 宿主适配层只实现功能层端口；宿主 SDK 类型、事件与错误只在适配层出现。
- 功能层、平台层与宿主适配层各自定义自己需要的持久化接口；`src/persistence/` 依赖它们并实现，装配处注入；业务层不 import 持久化层。

每层不知道什么：

| 层 | 不知道 |
|---|---|
| 功能层 | 队列、分片、帧、宿主 SDK 对象与错误类、模型服务实现 |
| 投递层 | 会话语义、生成、宿主、命令、平台 SDK 实现 |
| 平台层 | 队列、分片、重试、会话语义、宿主 |
| 平台端口 | markdown 结构、重试、队列、署名、内容语义 |
| HostPort | QQ、卡片、分片、队列 |
| 持久化层 | QQ、会话语义、协议与展示、宿主服务对象 |

### 4.1 依赖服务

必需能力全部写进 `inject`：`agents`、`llm`、`agentDefaultModel`、`sessionProjections`、`sessionPersistence`、`sessionQuery`、`sessionTitle`、`permissionPresets`、`settings`、`commands`、`tools`、`attachments`、`workingDirectory`、`pluginManager`。缺任意一项，插件不激活；运行时不探测、不写降级分支。

可选能力不进 `inject`，在使用点软读、现查。门控命令始终注册并声明 `available` 现查；能力缺失时按未知指令 / 未知子命令 / 未知参数处理，不解释、不提示，用法页与指令面板不列。

| 可选服务 | 服务缺失后的行为 |
|---|---|
| `agentPresets` | `/preset` 按未知指令处理；建会话不挂 preset；能力晚到时立刻可用 |
| `webServer` | 端内绑定页不注册，扫码只走终端 / 浏览器 |
| `workspaceRegistry` | `/sessions` 仍按目录分组，但组标题只有路径，没有归档入口；归档子命令按未知处理；`/new --dir` 只认绝对路径 |
| `worktrees` | `/worktree` 按未知指令，`/new --worktree` 按未知参数；新会话就地创建 |
| `agentTeams` | `/team` 按未知指令，`/new --team` 按未知参数；新会话不带团队；`/status` 仍显示已开会话的团队模式（读日志投影） |
| `sessionController` | `/sessions` 的排序退化为创建时间；`/steer`、`/unqueue` 按未知指令；排队回执不给链接 |
| `jobs` | `/sessions`、`/status` 不因后台任务标 `⏳`（子会话生成仍等待）；`/stop` 只停生成 |
| `sessionReferenceResolver` | `@session:#短id` 原样当文本；`/sessions`、`/status`、`/to` 回执与非当前会话尾部「引用」入口不出现 |

## 5. 判定规则

1. 所有发给用户的正文、文件与图片都经 `OutboundPort`；提问经 `ask` 的句柄，卡片只经投递层内部的私有投递入口，功能层不碰键盘。`OutboundPort` 不带会话归属，目标聊天由装配处绑定。点击 ack、面板与菜单同步是平台动作，由装配处直接调用。
2. 功能层只 import 自身相对路径与 `node:*`；对外只认自己定义的端口（`HostPort` / `ModelPort` / `OutboundPort` / `InboundPort` / `ShellPort`），不 import 宿主 SDK、cordis、第三方包或兄弟层，也不得 import 投递实现（`outbox`、`chunker`、`platform-port`、`delivery`、`send`）。
3. 投递层不 import `host/`、`shell/`；宿主层与 shell 层只实现功能层端口，不反向被功能层依赖。
4. `InboundPort` 不带目标参数；owner 校验、群消息拦截、点击者校验都在适配器内。`message` 统一承载命令、回答与普通消息，由功能层按顺序分流；按钮点击不进 `InboundPort`。
5. 告知（拦截、超长、丢弃、文本回答被回绝）只由投递层发，功能层不重复播报。
6. 终态只在投递层给出：`OutboundPort` 的发送动作不回执，功能层无从推断「有没有发出去」；提问只能拿 `AskResponse`，不自行推断或播报终态。
7. `ask` 的请求 id 由投递层生成，功能层不持有、不用它撤卡；放弃只经本题的 `abandon`，不存在跨题撤销。
8. 通道扩展命令 `/diff`、`/get`、`/ls`、`/run` 与通用命令同在功能层：本地执行（含 git）经 `ShellPort` 取得，不 import shell 实现；`/get` 只把路径交给 `OutboundPort` 的文件发送，不自己判断发送成败。
9. 宿主能力只转发；插件不判宿主私有状态。
10. 持久化记录由业务层定义接口、`src/persistence/` 实现；业务层不 import 持久化层，装配处注入。profile 的 `cordis.patch.yml` 与媒体缓存不归持久化层。

## 6. 分层门禁

`scripts/check-layering.mjs` 按方向矩阵扫描 `src/**` 的跨层相对引用：同层与已登记的根级文件对所有层开放；功能层额外只允许 `node:*` 裸模块导入，投递层额外禁止 `@tencent-connect/*`。根级只收跨层协议与基础原语（`types.ts`、`config.ts`、`errors.ts`、`bind-protocol.ts`、`panel-protocol.ts`），新增根级文件必须先评审并登记到 `ROOT_FILES`；装配入口 `src/index.ts` 与类型增强 `types-augment.d.ts` 不参与检查。

| 层 | 可依赖 |
|---|---|
| features | —（只允许自身相对引用与 `node:*` 内置模块） |
| shell | features |
| host、setup、client | features |
| platform | features、transport |
| transport | features |
| persistence | features、host、platform |

新增目录必须先在 `LAYERS` 登记；未登记的层只能引用自己与共享，否则门禁报错。功能层不依赖任何兄弟层，其它层可以依赖它；持久化层是例外，它实现业务层定义的接口，依赖 features、host、platform，业务层不反向依赖它。`gateway` 是装配根而不是层：只构造、注入并持有长生命周期对象，不设依赖方向限制，也不参与分层矩阵。其它层跨层 import 只能指向该层公开入口 `src/<layer>/index.ts`，不能直接取层内模块。
