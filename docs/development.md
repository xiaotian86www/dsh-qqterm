# 开发与本地调试

面向修改 `dsh-qqterm`、从源码运行或临时调试它的开发者。安装和使用看 [README](../README.md)，开发红线看 [AGENTS.md](../AGENTS.md)，系统结构与端口归属看 [架构文档](./architecture.md)，命令与会话的行为判定看 [交互文档](./interactions.md)，版本变化看 [CHANGELOG](../CHANGELOG.md)。

## 构建与验证的边界

安装依赖后，`pnpm build` 完成服务端的类型检查与构建，再打客户端 bundle，产出 `lib/index.js` 与 `lib/client.js`。它不检查客户端类型：改动 `src/client/` 后还要运行 `pnpm typecheck:client`。`pnpm dev` 以 watch 模式持续编译服务端到 `lib/`，同样不重建客户端；客户端改动用 `pnpm build:client` 或完整的 `pnpm build` 重新打包。

提交前运行 `pnpm check`。它先查分层，再构建并跑测试；`pnpm check --client` 会再加客户端类型检查。`pnpm run lint` 没有 ESLint 配置，不是门禁。`lib/` 的 js 要提交，类型声明与 sourcemap 不入库。

`pnpm deploy:dev` 与 `pnpm deploy:web` 只接受干净的 `main`，会拉取当前上游、按需同步依赖、跑门禁，再把带时间戳的 tgz 快照装进 `dev` 或 `web` profile。安装的是快照，仓库后续改动不会自动进入它；每次部署会在结尾把本次安装的 tgz 文件名写入目标 profile 补丁层中 `qqterm` 条目的注释，触发运行中宿主的 HMR 重算，只替换文件有变更的插件；客户端改动仍需刷新页面。从 QQ 里部署时，目标 profile 必须与运行该 QQ 通道的宿主一致；`/run` 默认使用宿主启动目录，所以用 `/run --detach -- pnpm --dir <仓库目录> deploy:<profile>`，让部署进程脱离宿主进程运行，输出写到日志文件。没有运行中的宿主时该触发不产生效果。

## 工程约定

- 只用 pnpm，不生成 `package-lock.json`。
- 测试放顶层 `tests/`，按模块镜像 `src/`，文件名一律 `*.spec.ts`；不得访问真实 `~/.dsh`、真实凭据或外网，用临时目录，必要时 mock 文件系统与 logger。
- 日志只写宿主 `logger`（`ctx.logger`），不写 `console.*`。终端扫码、手动配置指引等面向终端读者的交互输出是唯一例外。
- 相对导入必须带 `.ts` 后缀；不要改类型检查配置的 include / exclude 边界。
- 运行期生命周期、能力注入与客户端槽位约束见 [架构文档](./architecture.md) §4.1–§4.2。

## 版本与发布

- 开发快照保持基线，只加 `-dev.N`（`0.0.1` → `0.0.1-dev.0`），不要抬成 `0.0.2`。
- 发布时更新 `CHANGELOG.md` 与 `CHANGELOG_EN.md`（Keep a Changelog），再改版本号、构建、打包；发布钩子会再构建一次。
- 宿主升级后更新 `dsh.compatibility`，并重新验收客户端槽位与扫码绑定全流程。

## 用 `--patch` 临时加载源码

[`cordis.dev.yml`](../cordis.dev.yml) 是直接挂载源码的开发 overlay。它通过 `__FROM_ENV__` 读取当前进程的 `QQBOT_APPID` 与 `QQBOT_SECRET`，并挂载 debug 日志插件。把文档命令和该文件里的源码路径都换成这台机器上的真实绝对路径，再在 DSH 源码目录启动：

```bash
export QQBOT_APPID="你的AppID" QQBOT_SECRET="你的AppSecret"
pnpm dsh web --patch /absolute/path/to/dsh-qqterm/cordis.dev.yml
```

该 overlay 只对这次启动生效，不会被其他 profile 复用；若 profile 已装同名插件，它会先禁用 bundle 层的 `qqterm`，只加载 `qqterm-dev`。

## 安装与 profile 边界

主 profile 禁止 `link:` 开发目录，只装已发布版本或 `file:` 冻结快照。

开发用独立 profile：装 tgz 实体副本，HMR 常开，快照不删不移。仓库改动不会自动进入 profile；部署脚本会在安装后同步触发一次 HMR 重算，其他途径更新包后用 `/plugins reload`（组合里没有 hmr 时才重启宿主），客户端改动另需刷新页面。profile 的 pnpm 版本要匹配它的依赖目录，不匹配会报 store 错误。

要从磁盘上的 checkout 反复构建并验证安装形态，可以建一个专用开发 profile：

```bash
npx @deepseek-ai/dsh plugin --profile qqterm-dev add /absolute/path/to/dsh-qqterm
```

从目录添加会建立指向 checkout 的链接；它不能用于主 profile。需要冻结快照时用 `pnpm deploy:dev` 或 `pnpm deploy:web`。

临时测试包会改包名与 patch 配置，只在一次性分支或临时目录跑，不要提交它的改动。
