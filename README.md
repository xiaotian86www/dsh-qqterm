<div align="center">

<img width="120" src="https://img.shields.io/badge/🤖-QQ_SuperTerm-blue?style=for-the-badge" alt="QQ 超级终端" />

**把 DeepSeek Harness 装进 QQ 私聊：聊天就是终端。**

[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.12-brightgreen)](https://nodejs.org/)
[![Version](https://img.shields.io/badge/version-0.0.2-blue)](./CHANGELOG.md)

**[English](./README_EN.md) | 简体中文**

</div>

## QQ 超级终端是什么

QQ 超级终端（`dsh-qqterm`）是一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（下称 DSH）插件，把 DSH 接到你的 QQ 私聊。DSH 在你自己的电脑上运行；你在手机 QQ 里发消息、补充要求、回答审批，就能让它读代码、改文件、跑命令、查资料。

它不提供模型，也不是另一个助手：通过 QQ 私聊使用 DSH 的模型、工具、工作区与已装插件能力，命令支持范围以 `/help` 为准。它面向一个人、一台自己的电脑、一个只能自己登录的 QQ。

## 能做什么

- **聊天即终端**：发一条普通消息就能开始，模型、思考强度和权限也能在 QQ 里随时切换。
- **多会话并行**：不同任务各跑各的，各自拥有工作区、模型、权限与消息队列；结果都回到同一个私聊。
- **图片、文件与交付物**：发图片或视频给工具分析，助手生成的图片和交付文件直接发回 QQ；也能取电脑上的文件、查看目录和 Git 改动。
- **审批与重试**：提问、授权和失败后的重发都在聊天里完成。
- **不止聊天**：需要时用 `/run` 在本机执行命令，用 `/plugins` 管理 DSH 插件，也可以用 `/compact`、`/goal` 调用宿主对应命令。

## 快速开始

### 准备

- **Node.js 22.12 或更高版本**。
- **DeepSeek Harness**：本版本已在 DSH `0.2.2-rc.1` 与 `0.2.2-rc.3` 上验收。
- **一个 QQ 机器人**：在 QQ 开放平台创建，支持 Bot API v2，拿到 AppID 和 AppSecret。

### 方式一：DSH 桌面端安装（推荐）

1. 打开 DSH，进入左侧栏的 **插件**，点击 **添加插件**。
2. 输入 `dsh-qqterm`，安装并立即启动。
3. 点击左下角头像，进入 **设置 → QQ 超级终端**，用手机 QQ 扫描绑定二维码。
4. 在手机 QQ 上给机器人发一条私聊，开始使用。

<img src="./assets/docs/install.png" width="560" alt="在 DSH 桌面端添加 dsh-qqterm 插件">

<img src="./assets/docs/setting.png" width="560" alt="在 QQ 超级终端设置页扫码绑定">

### 方式二：命令行安装

把插件装进一个新的 `qqterm` profile，再启动 DSH：

```bash
npx @deepseek-ai/dsh plugin --profile qqterm add dsh-qqterm
npx @deepseek-ai/dsh --profile qqterm
```

首次启动时若还没有凭据，终端会显示绑定二维码，用手机 QQ 扫码即可。

<img src="./assets/docs/qrcode.png" width="560" alt="终端里的扫码绑定引导">

也可以用 `QQBOT_APPID` 和 `QQBOT_SECRET` 环境变量提供机器人凭据。设置 `QQBOT_BIND_OPEN_BROWSER=1` 时，终端二维码仍会显示，系统默认浏览器还会打开绑定链接。

### 开始使用

扫码会把你的 QQ 用户 OpenID 写入唯一允许私聊的白名单 `access.owner`。**只绑定你自己的 QQ 账号**；白名单为空时拒绝所有私聊。`access.owner` 要填的是 QQ 用户 OpenID，不是 QQ 号，手动填写时不要填 QQ 号。媒体缓存和会话偏好位于 `~/.dsh-qqterm`。

绑定后给机器人发私聊即可。可用命令与用法直接在 QQ 里查：发送 `/help` 查看当前可用命令，发送 `/help <命令>` 查看单条说明。目前交给宿主执行的是 `/compact` 与 `/goal`。

## 配置

日常设置都在 DSH 的 **设置 → QQ 超级终端**。在绑定页可以手动更换机器人凭据或解绑；解绑只清除已保存的机器人凭据，不会清空 `access.owner`。

在绑定页保存的凭据与插件配置写入当前 profile 的 `cordis.patch.yml`。配置里的 `appId`、`appSecret` 非空且不是占位符时分别生效，否则分别读取环境变量 `QQBOT_APPID`、`QQBOT_SECRET`；任一项仍缺时，启动进入扫码绑定。只由环境变量提供的凭据不写入 profile。

## 安全边界

**只在自己信任的电脑上使用。** QQ 超级终端不是隔离陌生人的远程终端：允许私聊机器人的 QQ 用户实际上能操作运行 DSH 的电脑。

- 只把 `access.owner` 设成你自己的 QQ 用户 OpenID，并为 QQ 开启设备锁和二次验证；不要向别人交出手机、机器人凭据或登录状态。
- `/run`、`/ls`、`/get`、`/diff` 是插件的本地操作扩展，直接作用于运行 DSH 的电脑，**不经过 DSH 的 shell、沙箱、权限预设或工作区限制**。`/run` 会真实执行命令，没有二次确认和命令白名单，也能访问进程的环境变量；`/ls` 可以列出运行账号有权读取的任意目录，`/get` 可以发送该账号可读的任意普通文件。这些操作的输出、交付物和文件只发给 `access.owner`，但这不限制该账号能取什么。
- `exec.shell` 是 `/run` 与 `/diff` 使用的 shell 配置：清空后两者都无法使用，`/ls`、`/get` 仍然可用。无法只靠配置关闭整组本地操作；不要在共享或不受信任的电脑上安装或运行本插件，也不要把密钥、凭据或敏感文件放在会话能接触到的目录里。
- 群聊一律拒绝。如果 QQ 账号不再可信，请立即解绑机器人、更换 AppSecret 并检查 DSH 的操作记录。

## 说明与限制

- 只支持 QQ 单聊和单一用户；模型提供商、preset、团队模式、插件热重载等能力取决于 DSH 版本与已启用的插件。
- 归档保留会话记录，不提供物理删除；归档带工作树的会话时，宿主会按归档流程清理工作树，干净时删除工作目录、保留分支。重启时会恢复上次的当前会话，恢复失败不会新建替代会话。

## 更多

- [更新记录](./CHANGELOG.md)（[English](./CHANGELOG_EN.md)）
- [开发与本地调试指南](https://github.com/xiaotian86www/dsh-qqterm/blob/main/docs/development.md)（给想改代码或从源码运行的开发者）
- [MIT License](./LICENSE)
