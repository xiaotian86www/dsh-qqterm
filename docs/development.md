# 开发与本地调试

面向修改 `dsh-qqterm`、从源码运行或临时调试它的开发者。安装和使用看 [README](../README.md)，必须遵守的约束看 [AGENTS.md](../AGENTS.md)，系统结构与端口归属看 [架构文档](./architecture.md)，版本变化看 [CHANGELOG](../CHANGELOG.md)。

## 构建与验证的边界

安装依赖后，`pnpm build` 完成服务端的类型检查与构建，再打客户端 bundle，产出 `lib/index.js` 与 `lib/client.js`。它不检查客户端类型：改动 `src/client/` 后还要运行 `pnpm typecheck:client`。`pnpm dev` 以 watch 模式持续编译服务端到 `lib/`，同样不重建客户端；客户端改动用 `pnpm build:client` 或完整的 `pnpm build` 重新打包。

提交前运行 `pnpm check`。它先查分层，再构建并跑测试；`pnpm check --client` 会再加客户端类型检查。发布前的门禁与产物约束以 [AGENTS.md](../AGENTS.md) 为准；`pnpm run lint` 没有 ESLint 配置，不是门禁。

`pnpm deploy:dev` 与 `pnpm deploy:web` 只接受干净的 `main`，会拉取当前上游、按需同步依赖、跑门禁，再把带时间戳的 tgz 快照装进 `dev` 或 `web` profile。安装的是快照，仓库后续改动不会自动进入它；重新部署后怎样让宿主加载，见 AGENTS 的 Profile 约束。

## 用 `--patch` 临时加载源码

[`cordis.dev.yml`](../cordis.dev.yml) 是直接挂载源码的开发 overlay。它通过 `__FROM_ENV__` 读取当前进程的 `QQBOT_APPID` 与 `QQBOT_SECRET`，并挂载 debug 日志插件。把文档命令和该文件里的源码路径都换成这台机器上的真实绝对路径，再在 DSH 源码目录启动：

```bash
export QQBOT_APPID="你的AppID" QQBOT_SECRET="你的AppSecret"
pnpm dsh web --patch /absolute/path/to/dsh-qqterm/cordis.dev.yml
```

该 overlay 只对这次启动生效，不会被其他 profile 复用；若 profile 已装同名插件，它会先禁用 bundle 层的 `qqterm`，只加载 `qqterm-dev`。

## 本地链接安装（仅独立开发 profile）

要从磁盘上的 checkout 反复构建并验证安装形态，可以建一个专用开发 profile：

```bash
npx @deepseek-ai/dsh plugin --profile qqterm-dev add /absolute/path/to/dsh-qqterm
```

从目录添加会建立指向 checkout 的链接；它不能用于主 profile（主 profile 的安装边界见 [AGENTS.md](../AGENTS.md)）。需要冻结快照时用 `pnpm deploy:dev` 或 `pnpm deploy:web`。
