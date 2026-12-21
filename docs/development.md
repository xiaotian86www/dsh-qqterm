# 开发与本地调试

这份文档面向想修改 `dsh-qqterm`、从源码运行或临时调试它的开发者。安装和使用请先看 [README](../README.md)；必须遵守的工程约束见 [AGENTS.md](../AGENTS.md)，系统结构见 [架构文档](./architecture.md)，版本变化见 [CHANGELOG](../CHANGELOG.md)。

## 环境与构建

使用 Node.js 22.12 或更高版本、pnpm 和仓库声明的工具链：

```bash
pnpm install
pnpm build
```

`pnpm build` 会做类型检查并打包，产出 `lib/index.js` 与 `lib/client.js`。提交时 `lib/` 下的 JavaScript 要一并提交（插件开箱即用），类型声明与 sourcemap 不入库。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm build` | 类型检查并构建服务端与客户端入口 |
| `pnpm build:client` | 只重建客户端入口 |
| `pnpm dev` | 以 watch 模式跑类型检查；改了客户端仍需手动构建 |
| `pnpm test` | 用 Vitest 跑测试 |
| `pnpm check` | 本地门禁：分层检查、构建、测试；加 `--client` 再跑客户端类型检查 |
| `pnpm typecheck:client` | 客户端类型检查 |
| `pnpm deploy:dev` | 在 `main` 的干净工作树上快进拉取、构建、测试，打本地 tgz 快照并装进开发 profile `dev` |
| `pnpm deploy:web` | 同上，但装进 `web` profile |
| `pnpm run lint` | 仓库没有 ESLint 配置，不是门禁 |

改客户端后，完整验证还需要 `pnpm typecheck:client`。发布前的门禁和约束以 [AGENTS.md](../AGENTS.md) 为准。

## 从本地路径或临时配置运行

### 本地路径安装

把当前目录装进一个开发 profile：

```bash
npx @deepseek-ai/dsh plugin --profile qqterm add /path/to/dsh-qqterm
```

这适合开发验证。主 profile 建议安装已发布版本或冻结的 tgz 快照，不要让长期使用的 profile 指向会持续构建的开发目录。`pnpm deploy:dev` 会把本地快照装进 `dev` profile；仓库改动不会自动进入已安装的快照，提交后需重新运行它，再通过 `/plugins reload` 应用（组合里没有 hmr 时重启宿主，改了客户端还要刷新页面）。

### 用 `--patch` 临时调试

不用安装进 profile，直接把仓库里的临时补丁配置交给 DSH Web 启动：

```bash
export QQBOT_APPID="xxx" QQBOT_SECRET="xxx"
npx @deepseek-ai/dsh web --patch /path/to/dsh-qqterm/cordis.dev.yml
```

这种方式适合临时调试，不会被其他 profile 复用。

## 测试约定

测试放在顶层 `tests/`，文件名一律 `*.spec.ts`。测试不访问真实的 `~/.dsh`、真实凭据或外网，需要文件与状态时使用临时目录，必要时 mock 文件系统和 logger。具体分层与文案约束见 [AGENTS.md](../AGENTS.md)。
