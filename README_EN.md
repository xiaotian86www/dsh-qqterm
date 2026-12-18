<div align="center">

<img width="120" src="https://img.shields.io/badge/🤖-QQ_SuperTerm-blue?style=for-the-badge" alt="QQ SuperTerm" />

**DeepSeek Harness inside a QQ private chat: sessions, models, permissions, files, and approvals, all from the chat window.**

[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![QQ Bot](https://img.shields.io/badge/QQ_Bot-API_v2-red)](https://bot.q.qq.com/wiki/)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.12-brightgreen)](https://nodejs.org/)
[![Version](https://img.shields.io/badge/version-0.0.2-blue)](./CHANGELOG_EN.md)

<br/>

**[简体中文](./README.md) | English**

</div>

## What it is

QQ SuperTerm (`dsh-qqterm`) is a QQ channel terminal for [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness). It **brings no agent capability of its own**: it exposes the full capability surface of the host and its installed plugins inside a QQ private chat. Whatever the host can do — models, reasoning effort, presets, permissions, compaction, workspaces, worktrees, plugin installs, MCP and tools — can be done from QQ. The surface follows the host and its plugins, so the plugin version never promises a stale feature list.

What it does own is channel adaptation: inbound parsing, splitting and delivery, attachments, reply targets, binding, multi-session addressing, and copy. The test is one sentence — **delete the QQ layer: does this code still stand? If it does, it belongs to the host; the plugin may ask, never rule.**

In that layer exactly one thing qualifies as a feature: **multi-session management**. QQ has a single chat window while dsh can run many sessions at once; the name, the current pointer, addressing, quick actions, and background delivery all have to be invented on the channel side. So the tour starts there.

## Multi-session management

dsh can run many sessions at once; QQ has one chat window. This layer is the only feature dsh-qqterm owns, and the focus of the project: the host provides sessions, but not "which one is current", "how to switch inside a chat", or "how a background run comes back".

### One current session, one session list

- Across the bot there is exactly one current session: ordinary messages continue it, and its key is fixed at `qqterm:${appId}:chat`.
- Sessions touched by `/sessions resume`, `/to`, `/sessions rename`, or a background message join the acquired set, and their output, questions, and approvals all return to QQ.
- After a restart the list still shows cold sessions that have a workspace; `/sessions resume` is what actually opens one.
- Switching away does not release: changing which session is current leaves the old one running, and the next resume continues its full history. Sessions are never reclaimed for idleness.

### Addressing: 8-character short ids

| Form | Meaning |
|---|---|
| `#a1b2c3d4` | Full short id; `#` is only a visual prefix |
| `a1b2c3d4` | Accepted without `#` |
| `a1b2` | Prefix, at least 4 characters and unique |
| `#a1b2,a3c4` | Batch, comma-separated (full-width commas too), at most 10 per command |

Rows are **never numbered**: after paging and grouping, "the third row" is bound to be wrong, so the short id is the only handle.

### Quick actions: tapping fills in the command

- Session action rows share one order: Reply / Reference / Replay / Status / Diff / Switch / Stop / Archive; a surface omits actions that do not apply, but never reorders them.
- Every `/sessions` row ends with Reply / Reference (when a cross-session reference service is available) / Replay / Status (prefixed with `⚡` or `⏳` while busy) / Diff / Stop / Archive (when the deployment can archive), without Switch; every archived row offers Unarchive; a workspace group header taps into `/new --dir <path> -- `, with the prompt added after `--`.
- A successful `/to` receipt (sent or answered) ends with the target session's Reply / Reference (when available) / Status / Diff / Switch / Stop links; when the target is the current session, Status and Switch are omitted.
- Replies and failure text from a non-current session end with Reply, Reference (when available), Status, Diff, Switch, Stop, and Archive (when the deployment can archive). Each assistant message in the current session gets only Diff at the end of its last text segment. Question, approval, and retry cards do not use this action row: questions carry a reply entry inside the card, while approvals and retries use their keyboard.
- A `/status` card ends with Reply / Reference (when available) / Replay / Status / Diff / Switch (only for another session) / Stop; with no session it offers only Status.
- A `/new` receipt carrying a prompt or `--background` ends with Reply / Status / Diff / Stop, plus Switch on the background receipt. A successful `/sessions unarchive` receipt offers Reply / Reference (when available) / Replay / Diff / Switch, without the Stop and Archive actions used in the session list.
- A tap fills the smallest command (`/to #a1b2c3d4 -- `, `/stop #a1b2c3d4`, `/sessions archive #a1b2c3d4`) into the input box and **never executes it for you**: a stray tap changes nothing, and `/to` and the workspace header end with `--` and a space so the cursor lands at the start of the message body or prompt: whatever follows `--` is used verbatim, and words with spaces or a leading `-` need no quoting.
- Tapping and typing take the same command path, so authorization, copy, and logs exist once; the equivalent command is always visible next to the action.

### Background sessions report back

- Output from a non-current session starts with a separate line `> #short-id · title` and ends with a blank line carrying the action row.
- Replies from the current session carry no signature, so "signed = not the session you are watching".
- Questions and approvals carry the same `#short-id`; when one degrades to plain text, reply with `/to #short-id` to name the session.

### Every command changes only the fact it names

| Command | Changes | Leaves alone |
|---|---|---|
| `/to <id>` | Sends the message to the target; a not-yet-open session is resumed first | The current pointer |
| `/sessions resume <id>` | The current pointer (and reattaches history) | Other sessions |
| `/new` | Clears the current pointer; the next message opens a new session | The old session keeps running |
| `/new --background` | Opens a background session and sends the prompt now | The current pointer and workspace |
| `/stop [<id>\|all]` | Aborts generation, stops background jobs, and discards that session's queued messages | The pointer |
| `/clear` / `/clear all` | Stops the current session (`all`: every session) and clears the pointer (`all` also empties the acquired set) | Session logs |
| `/sessions archive` | The host's archive state | Session records |

### Archiving and restoring

- Archiving only changes host `workspaceRegistry` state: the session disappears from this list and the web sidebar, its log is kept, and it can be unarchived at any time.
- There is no physical delete: the host exposes no delete API, deleting directories by storage layout is irreversible, and on Windows it collides with file locks.
- `/sessions resume` on an archived session unarchives it first and says so in the receipt.
- Archiving a session with a worktree makes the host remove a clean tree and keep the branch; the plugin only reports.
- Multiple targets go in one word separated by commas (`#a,#b`), or as the whole text after `--`; multiple unquoted words are rejected as a bad argument.
- If the current session is archived its pointer is cleared, and the next message lands in a new session.
- In a deployment without `workspaceRegistry`, archive subcommands are treated as unknown.

### Generating and queueing

- Queueing only happens inside one session: messages to the same session run in arrival order and different sessions never block each other.
- While a session generates, where a new prompt lands follows the host's `ui-conversation.busyEnter`: by default it queues after the current turn (receipt `✅ Queued`, with a `/steer` action); when the host is set to steer, it is consumed at the next step (receipt `✅ Steered`).
- `/steer` changes only one queued message's placement without aborting the turn; `/stop` aborts generation, stops background jobs, and discards queued messages.

### Common forms

| Form | Effect |
|---|---|
| `/sessions` | List all sessions (including other projects), grouped by workspace, 10 per page; each workspace heading can be pinned or unpinned directly |
| `/sessions <page>` | Page through |
| `/sessions workspaces [page]` | List every workspace (including ones with no sessions), showing only names and paths with no session details; each path opens a new session |
| `/sessions pin <workspace>` | Pin a workspace: it sorts first in both the session and workspace views; a pinned workspace keeps its heading even with nothing to show. Target the workspace by its full path |
| `/sessions unpin <workspace>` | Unpin a workspace; targets follow the same rule |
| `/sessions resume <id>` | Open a session (an archived one is unarchived first); failure never creates one |
| `/sessions rename <id> <title>` | Rename an opened session; resume a cold one first; quote a title with spaces, or put it after `--` |
| `/sessions archive <id>[,<id>…]` | Archive one or more (at most 10); targets are one word, or everything after `--` |
| `/sessions archived` | List archived sessions |
| `/sessions unarchive <id>[,<id>…]` | Unarchive; targets follow the same rule as archive |

- A generating session carries `⚡` on its "状态" (status) shortcut; an idle session holding background jobs carries `⏳` there instead (mutually exclusive), and an idle one just says "状态". The trailing `✅` (current) is a marker that may share the row with either shortcut.
- Pinned workspaces sort before all others; the rest sort by most recent human message, descending, with ties by id ascending. The current session is not additionally pinned and is marked only by `✅`. A pinned workspace keeps its heading when it has nothing to show, with `(no sessions)` beneath it.
- The paging footer is `Previous · Page 1/2 · Next`, omitting whichever side is missing.
- A view footer offers sibling entries: the session list always links to "All workspaces" (including the empty state), plus "Archived" when archived sessions exist.
- Available only in C2C private chat and when the sender equals `access.owner`.

## Requirements

- Node.js ≥ 22.12 (see `engines` in `package.json`).
- Host deepseek-harness 0.2.2-rc.1 / 0.2.2-rc.3 (see `dsh.compatibility` in `package.json`); after a major host upgrade the settings section and QR binding need re-verification.
- A QQ bot (Bot API v2) AppID and AppSecret; only `access.owner` is served and only private chat is supported.

## Architecture

```
QQ User → QQ WebSocket → dsh-qqterm → ctx.agents → dsh agent loop → LLM
                                 ↑                           │
                                 └── session/event ──────────┘
                                       (assistant reply → QQ sendMarkdown)
```

The plugin is a pure Cordis plugin: the host loads `lib/index.js`, the browser loads `lib/client.js` for the settings section, and the host loop is never modified.

## Installation

Pick any of the four methods. Credentials live in the profile's `cordis.patch.yml`; media cache and session preferences live in `~/.dsh-qqterm`.

### Method 1: Desktop install (recommended)

No command line needed — everything happens inside the app:

1. **Install**: click "Plugins" in the left sidebar → "Add plugin" → enter `dsh-qqterm` → install and start now

<img src="./assets/docs/install.png" alt="In-app plugin install" width="560" />

2. **Connect**: avatar at the bottom-left → Settings → "QQ SuperTerm" → scan the QR code with mobile QQ

<img src="./assets/docs/setting.png" alt="Settings QR binding" width="560" />

Credentials are saved automatically after the scan; later launches need no re-scan.

### Method 2: Command line

```bash
# Install into a profile
npx @deepseek-ai/dsh plugin --profile qqterm add dsh-qqterm

# Start
npx @deepseek-ai/dsh --profile qqterm
```

On first launch, the plugin detects missing credentials and automatically starts the QR flow: scan the QR code in the terminal with mobile QQ to finish binding.

Alternatively, provide credentials through environment variables:

```bash
export QQBOT_APPID="xxx"
export QQBOT_SECRET="xxx"
```

If the browser cannot open, set `QQBOT_BIND_OPEN_BROWSER=1` and the QR page opens in your default browser.

<img src="./assets/docs/qrcode.png" alt="Terminal QR scan" width="560" />

### Method 3: Local path

```bash
npx @deepseek-ai/dsh plugin --profile qqterm add /path/to/dsh-qqterm
```

Suitable for development checks. For the main profile, prefer a published release or a frozen tgz snapshot; do not point it at a directory that keeps rebuilding.

### Method 4: `--patch` dev mode

```bash
export QQBOT_APPID="xxx" QQBOT_SECRET="xxx"
npx @deepseek-ai/dsh web --patch /path/to/dsh-qqterm/cordis.dev.yml
```

Nothing is installed into a profile; this is for temporary debugging.

## Configuration

Configuration lives in the profile's plugin config; `appId` / `appSecret` can also come from the environment.

### Basic

| Setting | Type | Default | Description |
|---|---|---|---|
| `appId` | string | `""` | QQ Bot AppID; leave empty to bind by QR at startup |
| `appSecret` | string | `""` | QQ Bot AppSecret |
| `maxQueue` | number | `20` | Max length of the concurrency queue |
| `askTimeoutMs` | number | `300000` | Timeout for an unanswered question (ms); auto-rejects with a notice; `0` disables |
| `retryOffer.enabled` | boolean | `true` | After a failed turn, ask with a "Resend / Give up" card |
| `showToolResults` | boolean | `false` | Whether to show tool call results (both successes and failures) |
| `debug` | boolean | `false` | Debug logging |

### Access control

| Setting | Type | Default | Description |
|---|---|---|---|
| `access.owner` | string | `""` | OpenID of the only QQ user allowed to use the bot; an empty string rejects all private chats |

Only one user is allowed; group messages are always rejected. Button clicks (question / approval / retry / confirm) verify that the clicker equals `access.owner`. Rebind or unbind from the settings section.

### Rich media

| Setting | Type | Default | Description |
|---|---|---|---|
| `media.enabled` | boolean | `true` | Enable rich-media understanding (images / videos are downloaded and handed to tools) |
| `media.maxMB` | number | `200` | Max download size (MB) |
| `media.ttlHours` | number | `24` | Cache lifetime (hours); `0` never expires |

Downloads land in `~/.dsh-qqterm/media` and are cleaned up by TTL. With `media.enabled` off, attachments are still received but not downloaded or analyzed.

### Deliverables

| Setting | Type | Default | Description |
|---|---|---|---|
| `sendFile.sendPresentedFiles` | boolean | `true` | Send files declared via `present` to the current session at the end of a turn |
| `sendFile.maxFiles` | number | `4` | Max deliverables per turn (values below 1 are treated as 1) |

Deliverables are declared by the agent via `present` and sent together at the end of the turn; any path is allowed, but only `access.owner` receives them. Inbound attachment downloads are controlled by `media`.

### Change viewing

| Setting | Type | Default | Description |
|---|---|---|---|
| `gitSummary.maxFiles` | number | `20` | Max files listed by `/diff` (values below 1 are treated as 1); the rest are summarized by count |

`/diff` shows the working-tree changes of the current session; `/diff <path>` shows the uncommitted changes of one file; `/diff #<short id>` shows the working-tree changes of a given session. Receipts prefix each file with a letter for its change type (A added, M modified, D deleted, R renamed), note the original path on renames, and render single files the same way as the list. A session outside a Git repository, an unreadable workspace, no changes, or a missing git binary is reported as such. Every assistant message, the shortcut rows on receipts such as `/new`, and every `/sessions` row carry a "Diff" link.

### Command panel

| Setting | Type | Default | Description |
|---|---|---|---|
| `panel.enabled` | boolean | `true` | Whether to show the command panel; turning it off removes the panel created by this plugin |
| `panel.commands` | string[] | common commands | Command names (without `/`) shown in the command panel; defaults to `new`, `sessions`, `status`, `model`, `reasoning`, `compact`, `clear`, `stop`, `to`, `goal`, `ls`, `get`, `run`, `cost`, `preset`, `permission`, `retry`, `plugins`, and `help` (19 by default); an explicit empty array shows none |

Every connection (including resumes) syncs once as a whole-table overwrite with the remark fixed to `qqterm:commands`; unchanged content skips the write. The "Command panel" settings section has a master switch; when it is on, commands are grouped into Session / Generation control / Model and permission / Files and execution / Plugins and help (anything unclassified comes last without a group name). Each group is one card with its name above it, and each row holds the command name, a one-line description, and a switch. The cards are equivalent to `panel.commands`: only checked commands are shown; new configurations start with the common commands above checked, and clearing every switch shows none. When the panel is turned off or the list is empty, the panel created by this plugin is deleted (panels owned by others are left alone) so stale content does not linger; the settings page allows at most 20 checked commands (the "N/20" count sits on the right of the section title) and disables the unchecked switches once the limit is reached; if the config is edited by hand beyond 20, syncing still cuts in panel-catalog order (groups first, registration order inside a group), and the QQ command panel uses the same order.

### Custom menu

| Setting | Type | Default | Description |
|---|---|---|---|
| `menu.autoSync` | boolean | `true` | Sync fixed entries to the C2C custom menu once the bot is ready |

The menu has six fixed entries: Session status, Session list, Reset session, Compact session, Permission preset, Reasoning effort. Permission and reasoning open submenus; the rest point straight at their command. The menu is a bot-wide whole-table overwrite, not per user.

### Local commands and directories (special feature)

`/run`, `/ls`, and `/get` are not forwards of host capabilities but a special feature this channel adds on its own: they operate this computer directly from QQ. They bypass the host's shell and sandbox and are not constrained by permission presets, the session workspace, or the run directory — the effect matches sitting at a terminal on this machine.

By default all three share one base — **the directory the dsh process was started in** (`process.cwd()`), independent of the session workspace and the run directory, and unaffected by a runtime `cd`. Prefixing the arguments with `#<session>` uses that session's current working directory instead (the tree path for a worktree session; runtime `cd` applies): `/get` and `/ls` resolve relative paths against that base, and `/run` executes there. The session target must come first.

`/run` takes exactly one command: everything after `--` goes to the shell verbatim, e.g. `/run -- cd /d D:\source && dir`, so pipes, `&&`, and the command's own `-` options need no extra quoting; without `--` the whole command is a single positional argument, quoted when it contains spaces (`/run "cd /d D:\source && dir"`). For a session's directory write `/run #<session> -- <command>`; the session target comes first and other options stay the same. An extra word is rejected as a malformed argument; options such as `--timeout` go before `--`. The command string goes to the shell verbatim, so pipes and `&&` are interpreted by the shell on its own command line.

| Setting | Type | Default | Description |
|---|---|---|---|
| `exec.shell` | string | The actual `cmd.exe` path on Windows; `/bin/sh` otherwise | Shell used to run `/run`; the platform default is written into the config (Windows prefers `ComSpec`); clearing it means empty (an error before execution), never re-defaulted at runtime |
| `exec.shellArgs` | string[] | Windows `["/d","/s","/c"]`; otherwise `["-c"]` | Argument template for the shell, `{command}` expanded in place into the whole command; the platform default is written into the config and used literally at runtime (empty = pass no arguments), switching shells never rewrites it |

Absolute paths in `/get` and `/ls` ignore the base; a `/run` command is typed by the user, so its consequences are the user's, and it is not wrapped in the host sandbox.

**Risks**

This feature moves "run any command, read any file on this machine" onto QQ messages, and the risk is the same thing as the convenience:

- Whoever can send a message can run commands. `access.owner` accepts exactly one user, but a stolen account, a hijacked login, or a misconfigured owner hands that person the same rights as the account running dsh: `/run` can modify files, install things, and reach the network; `/get` can send any readable file into the chat.
- No sandbox, no second confirmation, no command allowlist. The plugin does not judge whether a command is dangerous and never asks "are you sure"; the host's sandbox and permission presets protect the host's own tools, not `/run`.
- Commands run as the user running dsh, so they can touch everything that account can; the working directory and environment variables (credentials included) are visible to them.
- Output and files travel through QQ: `/run` output comes back into the chat, `/get` sends files straight out.

So this feature fits "one person, one own computer, a QQ account only they log into". If you do not accept the risks, do not use it: clearing `exec.shell` only makes `/run` fail (`/ls` and `/get` do not need a shell and keep working), and removing the whole group means not deploying a build that ships it. At minimum: set owner to yourself only, enable device lock and two-factor on the QQ account, and keep machine credentials out of session directories.

## Sessions, workspaces, and interaction

### Workspaces

Workspaces are the host's `workspaceRegistry` concept; dsh-qqterm keeps no directory list of its own. Pinning is a QQ-side display preference: it stores workspace ids and sorts pinned workspaces first in the session and workspace views without changing the host's workspace order.

- There is no `cwd` setting. A new session lands in the host's default workspace (`Documents/deepseek-harness/default-workspace`), or the dsh launch directory when the host cannot read it.
- A workspace follows its session: `/sessions resume` runs in the session's own workspace, with no directory switch first; resuming across workspaces works the same way.
- Changing workspace is only possible through `/new --dir <workspace>`, which decides where the next message lands; bare `/new` stays in the current workspace.
- Matching order: workspace title → directory name (case-insensitive, unique prefix) → absolute path. Without `workspaceRegistry` only absolute paths are accepted.
- The title defaults to the last path segment and can be changed in the web sidebar; a manually edited title is never overwritten automatically.
- Worktrees: `/worktree` shows the current worktree (the session's when one exists, otherwise the pending value for the next session) or toggles whether the next new session gets a worktree (off by default, the default cannot be changed); `/new --worktree` applies it to that one message only. With it on, the next message creates a tree from the current directory's HEAD first, then opens the session in that tree on branch `dsh-<short session id>`; uncommitted changes do not travel into the tree. The flag only applies to the next new session and resets once it is created; `/new` and `/clear` do not clear it. If HEAD cannot be read or tree creation fails, no session is created that round; the reply gives only the reason, the flag is kept, and resending retries. A directory that is not a Git repository is handled the same way but refused on the spot, so no `-w` flag is left behind; a read-only session makes tree creation fail and is handled like any other creation failure. When a session is archived, the host removes a clean worktree and keeps the branch, and keeps the tree if there are uncommitted changes.
- Team mode: `/team` shows the current team mode (the session's when one exists, otherwise the pending value for the next session) or toggles whether the next new session opens with team mode (off by default, the default cannot be changed) — the same switch as "Enable agent team collaboration" in the Web UI; `/new --team` applies it to that one message only. The flag only applies to the next new session and resets once it is created; `/new` and `/clear` do not clear it. `/status` adds a "Team" line when a session exists, and while no session exists the flag shows on the "Session" line as "team mode". When the team service is absent, `/team` is treated as an unknown command and `--team` as an unknown argument.
- Run directory and workspace are two different things: a runtime `cd` only changes the run directory, while `/get`, `/ls`, and `/run` keep using the directory the dsh process was started in unless `#<session>` is given explicitly, in which case they use that session's current working directory (following that session's `cd` and worktree); workspace grouping, the workspace line in `/status`, and the landing point of the next `/new` still use the session's `header.cwd` at creation. For a worktree session, the workspace is the main repository root and the tree is only the run directory.

### Models, presets, and reasoning effort

- A new session resolves its model through `settings.yaml` → `agentDefaultModel` → `deepseek-official/deepseek-v4-flash`.
- `/model` and `/reasoning` write into the current session when one is active and take effect next turn (no fork, no rebuild); they also write the deployment default. With no session they write only the default.
- The effort chosen by `/reasoning` also becomes the global default, and later sessions inherit it. `/reasoning default` leaves the effort unspecified so the model's own default applies (the same meaning as Default in the Web UI), and is written to the current session and the deployment default in the same way.
- `/preset` is deployment-level: it is persisted to `settings.yaml` and only affects new sessions; the plugin stores no preset.
- `/permission` takes effect immediately in the current session when one is active; otherwise it changes the default.
- Inspection views show the current value with `✅` and invent no "global" label.

### Files and rich media

- Inbound images and videos are downloaded per `media` and handed to tools for analysis; the cache lives in `~/.dsh-qqterm/media` and is cleaned up by TTL.
- Image content blocks in assistant messages are sent as QQ images at their position; text is split into two messages around each image.
- Deliverables declared via `present` are sent at the end of the turn (`sendFile.sendPresentedFiles`, at most `maxFiles` per turn).
- `/get` can send a file from any path; directories are rejected. `/ls` is for browsing and picking. Relative paths resolve against the directory the dsh process was started in by default, or the session's working directory when the arguments start with `#<session>`.
- Local file links in session-bound text (assistant replies, tool results, questions, approvals, retries and deliverable notices), and the "full file" links in receipts for the current session or `/diff #<session>`, are rewritten to `/get <absolute path>` when no session is known, or always to `/get #<short id> <relative path>` when the session is known, regardless of length, so opening one sends the file. When `/ls` targets a session, its entry links use the same short id and relative paths.
- Assistant messages, the shortcut rows on receipts such as `/new` and `/to`, and `/sessions` rows carry a "Diff" link that fills `/diff #<short id>` for that session's working-tree changes; `/diff` with no argument shows the current session, and `/diff <path>` still shows a single file.
- Deliverables and `/get` are sent only to `access.owner`.

### Questions, approvals, and retry

- `ask_user_question`: single-choice questions render inline buttons (picking one greys out the rest), multi-select replies with numbers; questions advance one at a time with a per-question `askTimeoutMs`.
- `approval/request`: sensitive actions ask for confirmation with Allow / Deny buttons; if the buttons cannot be sent, this degrades to plain text.
- Failed turn: by default a "Resend / Give up" card asks what to do (`retryOffer`); if the card cannot be delivered or buttons are unavailable, `/retry` resends the previous user message.
- Question and approval routing follows sessions: the current session gets them directly; other sessions carry a `#short-id` on the buttons. If a question degraded to plain text, reply with `/to #short-id` to name the session.

## Built-in commands

| Command | Description |
|---|---|
| `/new` | New session; `--dir` (`-d`) picks the workspace, `--worktree` (`-w`) makes the first message create a worktree first, `--team` (`-t`) opens the new session with team mode on, `--background` (`-b`) opens another session in the background without touching the current one; the remaining text is sent immediately as the prompt; replying to a message carries its quote along and a quote alone opens the session too; the old session keeps running |
| `/worktree` | Show the current worktree, or toggle whether the next new session gets a worktree (`on` / `off`); off by default and the default cannot be changed; resets after the session is created |
| `/team` | Show the current team mode, or toggle whether the next new session opens with team mode (`on` / `off`); off by default and the default cannot be changed; resets after the session is created; treated as an unknown command when the team service is absent |
| `/clear` (alias `/reset`) | Stop the current session; the next message opens a new one in the original workspace; `/clear all` stops every acquired session; a confirmation card comes first |
| `/compact` | Compact session history (summaries replace older records); the reply includes the host command's result |
| `/goal` | Set or view the current session's long-term goal; `/goal <goal>` sets it, `edit` / `pause` / `resume` / `clear` manage it |
| `/sessions` (alias `/session`) | Session management: lists all sessions (including cold sessions not yet opened after a restart), grouped by workspace, 10 per page, with pin / unpin links beside each workspace heading; `archived` shows archived sessions and `workspaces` lists all workspaces (including empty ones); addressing, quick actions, and archive semantics live in "Multi-session management" |
| `/to` | Send a message to a given session (`/to <id> <text>` passes the body as one argument, quoted when it contains spaces; `/to <id> -- <text>` also works and sends everything after `--` verbatim; multiple unquoted words or a body starting with `-` are rejected as bad arguments, and a bare target means an empty body; reply links already carry `--`, so you only add the body); submits an answer when that session is waiting for one; a not-yet-open session is resumed first; replying to a message places its quote ahead of the body (except while the target awaits an answer) |
| `/ls` | List subdirectories and files in the current directory (where the dsh process was started), or in a session's current working directory with a leading `#<session>`; click a directory to enter, a file to send; paths may be absolute or start with `~` |
| `/get` | Send a file to the current chat (images / videos / voice by type); any path; with a leading `#<session>`, relative paths resolve against that session's working directory |
| `/diff` | Show uncommitted changes: no argument lists the current session's working-tree changes, `/diff <path>` shows one file (tracked files compared with `HEAD`, including staged changes; untracked files shown as additions; the receipt prefixes the file with A/M/D/R for its change type; relative paths resolved against the same base), `/diff #<short id>` lists a given session's working-tree changes |
| `/run` | Run a local command in the current directory, or in a session's current working directory with a leading `#<session>` (shell is the OS one, configurable via `exec`); `--timeout <seconds>` changes the timeout (120 s by default, 600 s max) |
| `/model` | View or switch the current session's model |
| `/reasoning` (alias `/think`) | View or switch the current session's reasoning effort; `/reasoning default` returns to the model's own default |
| `/preset` | View or switch the current agent preset (only affects new sessions) |
| `/permission` | View or switch the current session's permission preset (bound user only) |
| `/cost` | View the current session's token usage |
| `/status` | View session status: session, state (generating / waiting for background jobs / idle), workspace, worktree, model (with reasoning effort), preset, permission, context |
| `/stop` | Abort the current generation and stop its background jobs; `/stop <id>` stops a given acquired session; `/stop all` stops everything; queued messages are discarded |
| `/steer` | Change a queued prompt to steering (takes effect at the next step); no argument uses the latest queued message in the current session, `<id>` names an acquired session, `<id> <message-id>` picks one message |
| `/retry` | Resend the current session's previous user message |
| `/help` | Show all commands; `/help <command>` shows arguments and usage |
| `/plugins` | Plugin management: list, `install` / `update`, `check`, `reload [--force]` (bound user only) |

Notes:

- Arguments share one parser: whitespace separates them, and values with spaces go in quotes; `--dir=value` equals `--dir value`. An unclosed quote replies "quote not closed + usage", an unrecognized argument replies "unknown argument + usage", and nothing is silently skipped.
- A misspelled `/` command is caught at the inbound layer and given usage; it never reaches the model. An ambiguous prefix is rejected as "ambiguous".
- When the host lacks a service that a command depends on, the whole command does not appear and input is treated as an unknown command.

### `/new` usage

| Form | Effect |
|---|---|
| `/new` | Clear the current pointer; the next message creates a new session in the original workspace; the old session keeps running |
| `/new <prompt>` | Send this prompt immediately in the new session (quote it when it contains spaces, or put it after `--`) |
| `/new --dir <workspace>` | Open the new session in the given workspace (`-d`, one word only) |
| `/new --background <prompt>` | Open another session in the background without touching the current session or workspace (`-b`, prompt required) |
| `/new --worktree [prompt]` | Create a worktree before this message (`-w`, see "Workspaces") |
| `/new --team [prompt]` | The session created by this message has team mode on (`-t`); treated as an unknown argument when the team service is absent |
| `/worktree [on\|off]` | Show the current worktree, or toggle the flag for new sessions (no argument only shows it) |
| `/team [on\|off]` | Show the current team mode, or toggle the flag for new sessions (no argument only shows it) |

- Arguments and prompt may come in any order; the prompt is exactly one argument - quote it when it contains spaces, or put it after `--` (verbatim, never re-split or re-joined).
- `-w` and `-b` combine as `-wb`; when short flags are clustered, the value-taking `-d` goes last (`-wbd <workspace>`).
- `--dir` takes one word only; quote paths with spaces, or use `--dir=path`.
- Arguments are validated before the session is touched: a missing directory or file is rejected and the current session is unaffected.
- `/new` with arguments is available only to the bound user; bare `/new` is unrestricted.
- If you do not know the path, use `/ls` to walk to the target directory, then follow the usage with `/new --dir`.

### `/plugins`

- Lists plugin packages in the registry; entries with a new version carry "→ New version" and an update link.
- `install` / `update` call the host reconcile immediately: install a new version; on update pick the latest compatible one and roll back to the old version on failure; packages with build scripts pause first for a "Continue install" button.
- `check` queries the registry for updatable plugins right away instead of waiting for the scheduled check; the receipt reports how many plugins were checked, how many can be updated, and how many lookups failed.
- `reload` replaces changed items by the on-disk identity of loaded modules and reports no changes when the disk has not changed; when a session is generating or owns background jobs it does not run by default; the receipt only reports why and offers a "force" link (or send `/plugins reload --force` directly).
- For a local tgz dev package, run `pnpm deploy:dev` first to snapshot and install it into the dev profile, then send `/plugins reload`.
- Update checks run automatically once 2 minutes after startup and every 6 hours after that; `check` is a manual trigger of the same check. Only the bound user can run the command.

## Core modules

```
src/
├── index.ts                     # Cordis plugin entry: inject, command registration, event wiring, profile dir resolution
├── bind-protocol.ts             # Binding page route, payload, and cookie protocol
├── panel-protocol.ts            # Command panel protocol
├── errors.ts                    # Shared error text extraction
├── config.ts                    # Config schema
├── types.ts                     # Cross-layer shared types
├── host/                        # Host adapter (implements HostPort)
├── features/                    # Feature layer: sessions, inbound, interaction, and port contracts (depends only on itself and node)
│   ├── commands/                # QQ commands and host command forwarding
│   ├── format/                  # Inline commands, numbers, time, and reasoning effort formatting
│   ├── session/                 # Session ownership, current session, acquired set, and worktrees
│   ├── text/                    # Markdown-aware splitting
│   └── paths.ts                 # Plugin data directory and workspace directory resolution
├── persistence/                 # Persistence: implements stores defined by features, host, and platform (session prefs, reply credentials, host state)
├── platform/                    # QQ platform layer (implements PlatformPort): adapter, attachments, media, and passive replies
├── transport/                   # Outbound delivery
├── gateway/                     # Assembly root (holds objects and lifecycle, not a layer)
├── setup/                       # Credential binding
├── client/                      # Browser half
└── shell/                       # Local execution (implements ShellPort)
```

## Session routing

The chat session key is fixed at `qqterm:${appId}:chat`; it only decides which session is current, and there may be many acquired sessions. The current session mints a UUID session id the first time it is actually used and persists it to `model-prefs.json`; after a restart only the current session is restored from its persisted id, and no mapping means a brand-new session. `/new` and `/clear` only clear this mapping (and the current session); they never pre-mint a session that does not exist yet.

Resolution order: acquired record → in-process live agent → persisted restore → brand-new create (current session only; a failed `/sessions resume` never creates).

## Design principles

- **Pure Cordis plugin** — follows dsh's "Plugins, not loop changes" principle.
- **Declarative dependencies** — `inject` lists 14 required services: `agents`, `llm`, `agentDefaultModel`, `sessionProjections`, `sessionPersistence`, `sessionQuery`, `sessionTitle`, `permissionPresets`, `settings`, `commands`, `tools`, `attachments`, `workingDirectory`, `pluginManager`. Missing any one keeps the plugin inactive; there is no runtime probing or fallback.
- **Optional services, soft-read** — optional capabilities are not in `inject` and are looked up at the point of use; absence only narrows the capability surface, never changes semantics, and is not explained or announced.

| Optional service | If missing |
|---|---|
| `agentPresets` | `/preset` is not registered; new sessions use the host's default combination |
| `webServer` | The in-app binding page is not registered; QR goes through the terminal / browser only |
| `workspaceRegistry` | `/sessions` still groups by directory, but headers show only paths and there is no archive entry; archive subcommands are unknown; `/new --dir` accepts absolute paths only |
| `worktrees` | `/worktree` is treated as an unknown command and `/new --worktree` as an unknown argument; the session is created in place |
| `agentTeams` | `/team` is treated as an unknown command and `/new --team` as an unknown argument; new sessions have no team, while `/status` still shows team mode for already-open sessions (read from the log projection) |
| `sessionController` | `/sessions` sorting degrades to creation time |
| `jobs` | `/sessions` shows no `⏳`; `/status` shows only idle / generating; `/stop` stops generation only |

- **One current session + many acquired sessions** — any QQ window continues the same current session; sessions obtained through `/sessions resume` and `/to` stay alive and post their output back to QQ.
- **Thin layer** — model, preset, reasoning effort, permission, compaction, and workspace are forwarded to the host; the plugin keeps only the channel-specific layer: inbound parsing, splitting, attachments, reply targets, binding, multi-session addressing, and copy rendering.
- **Markdown output** — replies are sent as Markdown, with code-block and table-aware splitting.
- **Single-user private chat** — only `access.owner` is served; group messages are always rejected.

## Local development

```bash
# Install dependencies
pnpm install

# Type-check and bundle
pnpm build

# Run tests
pnpm test

# Type-check watch (rebuild the client manually after client changes)
pnpm dev
```

| Command | Purpose |
|---|---|
| `pnpm build` | Type-check and bundle; produces `lib/index.js` and `lib/client.js` |
| `pnpm build:client` | Rebuild the client only |
| `pnpm dev` | Type-check watch |
| `pnpm test` | Run tests (vitest) |
| `pnpm typecheck:client` | Client type check |
| `pnpm deploy:dev` | Pull main, build, test, snapshot a local tgz and install it into the dev profile |
| `pnpm run lint` | No eslint config; not a gate |

Tests live in the top-level `tests/` directory, mirror `src/` by module, and never touch a real `~/.dsh`, real credentials, or the network.

## Further reading

- [Multi-session design](./docs/multi-conversation-design.md)
- [Copy style](./docs/copy-style.md)
- [Changelog and known limitations](./CHANGELOG_EN.md)

## License

[MIT](./LICENSE)
