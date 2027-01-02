# Changelog

> [简体中文](./CHANGELOG.md)

User-visible changes to QQ SuperTerm (`dsh-qqterm`). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

### Changed

- Workspace rows in the `/sessions` views now put the bold title before the short id, and pinned workspaces are no longer marked with `📌` (the Pin / Unpin shortcut still shows the state); session rows still start with the short id, so the two row types no longer look alike.
- Successful `/sessions resume` and `/sessions rename` receipts now end with the same common shortcut row used by steer, unqueue, stop, and unarchive receipts.
- Assistant message footers now use the same common shortcuts as command receipts and session-list rows (Reply, Reference, Status, Switch, Stop, Archive, omitting Reference, Switch, and Archive where they do not apply) and end with "More", which opens the full `/actions` list; message footers no longer list Replay, Tasks, and Diff separately.
- Session-list rows in `/sessions` are now plain text: workspace rows show the short id and title with a separate "New session" shortcut, and session rows add a "Switch" shortcut. Workspace rows in the archived list and the workspace overview are likewise plain text with a "New session" shortcut, while archived session rows remain an unarchive button.
- Added `/actions [session]`: lists every operation for the current or specified session under Message, View, Config, and Session groups, omitting unavailable capabilities and empty groups; with no argument it uses the current session, while an explicit `s:<session>` target makes every entry point at that session, and a missing target fails without falling back to the current session.
- Command receipts and session-list rows now keep only the common shortcuts (Reply, Reference, Status, Switch, Stop, Archive, omitting Reference and Switch where they do not apply) and end with "More", which opens that session's full `/actions` list.
- `/model`, `/reasoning`, `/permission`, and `/preset` now accept a leading `s:<session>` target: reads, writes, and clickable command links in receipts all act on that session without switching the current one; an unreachable target fails directly, while `--default` still writes the deployment default.
- Session and workspace targets now use `s:` / `w:` plus 8 characters, and scheduled tasks use `t:` plus 8 characters (all accepting a unique case-insensitive prefix of at least 4 characters and rejecting an ambiguous prefix); full host ids are no longer accepted as command targets, and lists, receipts, and persisted session pointers use short ids.
- Added host scheduled-task management with `/schedule`: list and view tasks, pause, resume, run immediately, remove, and clear ended tasks. Task storage, timing, and delivery stay in the host; QQ does not create or edit task content. Tasks are targeted with a `t:` 8-character short id (a unique case-insensitive prefix of at least 4 characters), and management actions use optimistic concurrency. The command is treated as unknown when the host `schedule` service is missing and is hidden while the session feature is off.
- Added the session feature master switch `/session` (`/session on|off`, on by default), also adjustable in Web settings as "启用会话功能": when on, QQ receives replies and tool results from all host sessions and handles questions and approvals with a `sessionId`; agents stay owned by the host, QQ keeps no session records or handles and never switches or pins sessions automatically, and session operations call the host by session id; when off, QQ receives no session output and handles no requests, pending questions and approvals are returned to the host, and only `/session`, `/help`, `/plugins`, `/ls`, `/get`, `/diff`, and `/run` remain available without session targets. The switch persists with the session preferences.
- `/run --background` (`-b`): start a command without waiting for it to finish; it keeps running in the background, and the receipt immediately gives the PID, command, directory, and log path, with a clickable `/get` link for the log file. `--detach` / `-d` are no longer recognized. It cannot be combined with `--timeout`.
- `/pull` now only lists approvals and questions pending in the QQ channel, the same source as the `/status` waiting state, while the session log only supplies recent messages; replaying an approval or question resends the same card with the original question id and buttons, and both cards remain answerable.
- When a session is waiting for the user to answer a question or approve an action, `/status` and `/sessions` now show `⏳` waiting (with the reason in `/status`) instead of `⚡` generating just because the host agent is still running; background job and child session counts are folded into the same status value.
- A failed turn now returns the failure text directly instead of a "Retry / Discard" confirmation card, and there is no waiting-for-retry-confirmation status; when the failure is retryable the text includes a clickable `/retry` shortcut, and the `retryOffer` configuration option is removed.
- Removed the `/clear` (alias `/reset`) and `/clear all` commands, along with their confirmation card and waiting-for-confirmation status; use `/new` to start a new session.

- Startup and shutdown notice copy is friendlier: when starting it sends "👋 欢迎使用 qqterm", and before exiting it sends "👋 qqterm 先休息了，回头见".
- Startup and shutdown notices are now each submitted once by the feature layer when it starts and stops, without depending on QQ connection state: delivery queues them while the channel is unavailable and retries them on its own, and shutdown waits up to 3 seconds for submitted deliveries before stopping the platform.

- Removed the `/plugins reload` command along with its reload state, result announcements, and busy-session checks; restart the host after updating a plugin package.
- The custom menu no longer writes the "权限预设" and "思考强度" submenus, leaving only "会话状态" and "会话列表" after sync; the `/permission` and `/reasoning` commands themselves still work.

- Session short ids now use the `s:` prefix (for example `s:04de1556`) and workspace short ids use the `w:` prefix (for example `w:833b9a88`); commands, receipts, source headers, quick links, cross-session references, and list handles all use the new prefixes, and the old `#` / `$` prefixes are no longer recognized.

- Fixed workspace rows losing their short-id/title shortcut because QQ treated the `$` in tag attributes as inline math; `qqbot-cmd-input` `text` / `show` attribute values now percent-encode `$` and `%`, with display and click behavior unchanged.

- Workspace receipts for `/sessions pin|unpin` and `/new` now show both the title and the short id; when no short id is available only the title is shown, and when no title is available only the short id is shown.
- `/diff` now supports paging: the change list is paged by `gitSummary.maxFiles` files, single-file diffs by 300 lines or 12,000 bytes per page, and footers link to the previous/next page; the page number follows the path.
- Workspace lines in `/sessions` and `/sessions workspaces` no longer show the working directory; the short id and title are combined into a new-session shortcut. When no short id is available or the directory is missing, only text is shown. Workspace lines in the archived list also provide the shortcut.

- The plugin now hard-depends on the host's `workspaceRegistry` service (`dsh-workspace`): without it the whole plugin does not activate, and the no-registry fallbacks are gone (grouping by directory, no short ids, no archive entry, workspace targets accepting absolute paths only).

- Workspace pin targets are now workspace short ids only: the short id is `w:` plus the first 8 characters of the host workspace id, accepts at least 4 characters case-insensitively, and matches any unique prefix. `/sessions pin|unpin` no longer matches by title, directory name, or absolute path. Workspace headers in `/sessions`, the workspace overview, and the workspace line in `/status` show the short id, and pin links use only the short id (no entry when no short id is available).

- `/new` takes an optional workspace short id (`w:` plus at least 4 characters) as its first positional argument to target the next message's workspace, with an optional prompt after it; an absolute path is no longer a workspace target (use `--dir` for an absolute directory). Omitting it creates the session in the current workspace, and it cannot be combined with `--dir`. Workspace shortcut links in `/sessions` now use `/new <short id> -- ` (no entry when no short id is available).

- `/new --dir` now means a working directory: it accepts only an existing absolute directory and uses it as-is, without matching workspace short ids, titles, or directory names and without folding a linked worktree directory back to the main repository root.

- Successful replies for changing the current value in `/model`, `/reasoning`, and `/permission` now always say "已设置" (set), no longer varying between "已切换" (switched) and "已设置" depending on whether a current session exists.

- The `/preset` list view no longer differs with or without a current session: every option links to `/preset <id>` without `--default`, and `✅` always marks the current preset. With a session, clicking an option is still rejected under the rule that a session's preset cannot be changed, and the reply offers the `--default` entry.

- Current-session and other-session prompts are unified further: queued / steered / unqueue / sent receipts always carry the target label, status / tasks / `/to` receipts always offer the full set of quick actions available for the target, and the `/sessions` list always marks the current row with `✅`. Resuming the already-current session still replies that the session was switched to, archiving no longer announces a switch to a new chat session, and `/clear` always asks for confirmation whether or not a session is current. The source header remains only on non-current sessions.

- Replies from the current session and other sessions now share one set of footer quick links: Reply, Quote (when the cross-session reference service is available), Replay, Status, Tasks, Diff, Switch, and Stop, plus Archive when available; the current session still has no source header. Links target the session that owns the message, so after switching sessions the earlier message's footer still operates on its original session. When a reply has several text segments, the footer appears only on the last one.

- Successful `/to`, `/status`, `/tasks`, and `/new` receipts now carry the same footer quick links: `/to` gains Replay and Archive, `/status` and `/tasks` gain Archive, and `/new` gains Quote (when the cross-session reference service is available), Replay, and Archive in both foreground and background modes; the foreground receipt still omits Switch.

- Steered, unqueued, successful stop/cancel, and single-session unarchive receipts now carry the same footer quick links; an unarchived session is visible again, so Status, Stop, and Archive are restored. Batch `/stop all` and notices that there was nothing to stop still carry no links.

- `/team on|off` now enables or disables team mode directly on the current session (the same switch as the web UI, effective on the next turn); without a current session it still presets the next new session. When the host rejects the switch, the reply states the reason and leaves the session and the preset unchanged.

- `/worktree on|off` now rejects the change when there is a current session (changing the current session's worktree is not supported), leaving both the session and the next-session preset untouched; without a current session it still presets the next new session. `/worktree` view and setting replies no longer show a "new sessions only" hint.

- File path links on session-bound `/diff` receipts now carry the session only when the file is inside that session's working directory and can be safely relativized: lists and single-file receipts for the current session or `/diff s:<session>` use `/diff s:<short id> <relative path>`, opening that file against the session's working directory; files outside the directory or paths that cannot be safely relativized use an absolute path without a session. `/diff s:<session> <path>` also shows a single file in that session's workspace.

- Directory and file entries from `/ls s:<session>` and rewritten `/get` file links in messages now keep `s:<short id>` only when the target is inside that session's working directory and can be safely relativized; targets outside the directory or paths that cannot be safely relativized use an absolute path without a session.

- The usage link in argument errors is now a clickable command that fills in `/help <command>`.

- When a session is idle while child sessions are still generating, `/status` and `/sessions` now show waiting (`⏳`) instead of idle; `/status` names the N child sessions, alongside background jobs when both are running.

- Button cards (questions, approvals, confirmations, resend prompts) no longer fall back to plain text when sending fails: network failures are queued for retry, content failures are reported as not delivered.

- Card buttons are laid out by content width: at most two per row, side by side only when their labels fit together on one line, otherwise one per row.

- `/diff` receipts now prefix each file with a letter for its change type (A added, M modified, D deleted, R renamed), note the original path on renames, and render single files the same way as session change lists.
- Media (images, files) now share the text failure policy: one retry on network errors, queuing while the channel is unavailable, and an honest result for content failures; retry and outcome live in one place in the delivery layer.

- In `/sessions`, each session's quick actions now sit on their own line, so their position no longer shifts with title length.
- In `/sessions`, the worktree marker `🌳` now appears as its own field after the time instead of sitting between the short id and the title, keeping it distinct from a `🌳` in the title.
- Every `/tasks` row now uses only a status icon — `✅` done, `⚡` in progress, `⏳` pending, `⏸️` paused, or `⛔` blocked — instead of an icon plus a text label.
- `/tasks` now shows task-tree hierarchy with multi-level numbering: top-level tasks are `1. `, subtasks continue their parent's number as `1.1. `, `1.1.1. `, and numbering on later pages still follows the whole tree.

### Removed

- `/sessions` no longer lists the current session above the paged list; the current session is still marked with `✅` at the end of its row on the page where it appears.

- Automatic deliverable sending is gone: files declared via `present` are no longer sent to QQ at the end of a turn, the `sendFile` configuration is removed, and `/pull` replays only text and images.

- Removed `/goal`: the host's long-term goal command is no longer forwarded.

- Removed `/rename`: renaming a session now goes through `/sessions rename <id> <title>`, which opens a cold session first.

### Added

- qqterm sends `🔌 qqterm 已启动` once it connects to QQ, and sends `🔌 qqterm 已退出` before disconnecting when the plugin stops while still connected; reconnects do not repeat the start notice, and a hot reload that first reconnects via resume also sends it.
- `/run --background` (`-b`): start a command without waiting for it to finish; it keeps running in the background, and the receipt immediately gives the PID, command, directory, and log path. Output goes to a log file under `~/.dsh-qqterm/run-logs/` in the host user directory; logs are not cleaned up automatically. `--background` cannot be combined with `--timeout`.

- `/tasks [page]` and `/tasks <id> [page]`: view the current or specified session's task tree or todo list, preferring the timeline when present, 10 items per page.

- Session quick actions gain a "Tasks" link (`/tasks s:<short id>`): `/status`, `/sessions`, `/new`, `/to`, unarchive receipts, and the footer of non-current session messages all link to that session's task list; `/tasks` receipts now end with the same reply, replay, status, diff, switch, and stop shortcuts.

- Changes are now checked on demand: the end-of-turn change list is no longer pushed automatically. `/diff` with no argument shows the current session's working-tree changes, `/diff s:<short id>` shows those of a given session, and `/diff <path>` still shows a single file. Assistant messages, the shortcut rows on receipts such as `/new`, and `/sessions` rows gain a "Diff" link. `gitSummary.maxFiles` caps the list; diff bodies no longer show `@@` hunk headers, and fence languages are left as written.

- `/sessions workspaces [page]`: list every workspace, including ones with no sessions, showing only names and paths with no session details; each path still opens a new session; 10 workspaces per page.

- The `/sessions` footer offers an "All workspaces" shortcut (including the empty state), jumping straight to the workspace overview; when archived sessions exist, "Archived" sits on the same line.

- `/pull --count <count>` (`-n`): replay several of the most recent items at once (1–20). A pending approval or question counts as the newest item, with the remaining slots filled by recent assistant messages; items are sent oldest first.

- Choose which commands appear in the command panel: the "Command panel" settings section gains a master switch (`panel.enabled`) and lists currently visible commands with one switch each, stored in `panel.commands`; new configurations default to 18 common commands (`new`, `sessions`, `status`, `model`, `reasoning`, `compact`, `clear`, `stop`, `to`, `ls`, `get`, `run`, `cost`, `preset`, `permission`, `retry`, `plugins`, `help`), and an explicit empty list shows none. The separate auto-sync switch is gone: every connection syncs once. Turning the panel off or leaving the list empty deletes the panel created by this plugin so stale content does not linger; the panel still holds 20 items max: the settings page allows at most 20 checked commands and disables unchecked switches once the limit is reached.

  - The settings page now groups command switches into cards: Session / Generation control / Model and permission / Files and execution / Plugins and help (anything unclassified comes last without a group name). The section title shows "N/20" on its right, and the command name and a one-line description share a row.

- `/new --team` (`-t`): opens the session created by the next message with agent team collaboration enabled, the same switch as in the Web UI; if team mode fails to turn on, the session still opens and a second line states why, and without a prompt the note comes after the next message creates the session. While no session exists but a team intent is pending, `/status` shows "New session · team mode" in the session line. Treated as an unknown argument when the team service is absent.

- `/run`: run a local command in the current directory, with `--timeout <seconds>` (120 s by default, 600 s max); oversized output is trimmed to its tail. The plugin spawns the process itself and does not go through the host's shell capability: the working directory is the host process's current directory (independent of the session workspace or the run directory), the shell is the OS one (`exec.shell` / `exec.shellArgs`), The command is user-initiated, so its consequences are the user's; `/run` takes exactly one command: everything after `--` goes to the shell verbatim (`/run -- cd /d D:\source && dir`), or quote the whole command when it contains spaces; an extra word is rejected as a malformed argument, and `&&` and pipes are interpreted by the shell.

- `/reasoning default`: leaves the effort unspecified so the model's own declared default applies (same meaning as Default in the Web UI); with an active session it is written to that session and to the deployment default. The inspection view lists "默认（跟随模型）" with `✅` and stops marking a concrete level as current while following the model; the reasoning submenu keeps "查看强度" plus the four levels (five entries is the platform cap), and "跟随模型" is picked from the inspection view.

- `/unqueue`: cancel one queued prompt without aborting the current turn or changing the current session; with no arguments it targets the current session's most recent queued message, `<session>` names a session, and `<session> <message-id>` picks one exact message; a session that only appears in the list and is not yet acquired by QQ is opened first. The queued receipt now offers both "插话" (steer) and "取消" (cancel) links; a message already steered into the next step cannot be cancelled.

- `⏳` state: when a session is idle but still owns running background jobs, `/status` shows "⏳ Waiting for N background jobs to finish" on the state line, and `/sessions` reuses the same mark at the start of the row; a generating session still shows `⚡` first.

- `/status` now takes an optional session: `/status <id>` inspects any session listed in `/sessions` without moving the current pointer; a session that only appears in the list and is not yet acquired by QQ is opened first (the same path as `/pull` and `/to`), while an archived one is not opened and the receipt offers unarchiving instead. The state line, workspace, worktree, model, preset, permission, context, and footer links all read that session, and no argument still means the current session.

- Status shortcut links: rows marked `⚡` / `⏳` in `/sessions`, the footer of messages from other sessions, `/to` receipts, and `/new --background` receipts now offer "状态" (status), which fills in `/status s:short-id`.

- `/status` also ends with a "状态" (status) link: checking status often happens several times in a row, so one tap opens the same card again (pinned to the viewed session when an id was given); a generating session or one with background jobs gets "停止" (stop) on the same line.

- `/stop` also stops background jobs: `/stop`, `/stop <id>`, and `/stop all` now close the matching sessions' background jobs in addition to aborting generation, and the receipt counts what the host actually accepted; with no `jobs` service only generation stops. The target of `/stop <id>` is resolved from the same list as `/sessions`, and a session that only appears there is opened first without moving the current pointer.

- `@s:short-id`: write another session's short id in a message and it is swapped for the host's cross-session reference, with the host attaching a read-only snapshot of that session for the model; an unresolvable id or a deployment without the service leaves the text untouched and sends it as-is. More than 3 references or an unreadable target are rejected by the host, which fails the turn and still offers the retry card.

- "引用" (reference) shortcut: with the cross-session reference service available, every session is referenceable — `/sessions` rows (including the current one), the footer of messages from other sessions, `/to` receipts, `/status` receipts, and unarchive receipts gain a "引用" link; tapping it fills in `@s:short-id `.

### Changed

- The `/sessions` running-state mark moves from the start of the row onto the "状态" (status) shortcut: `⚡ 状态` while generating and `⏳ 状态` while idle with background jobs, so tapping it lands on the progress; idle rows keep a plain "状态".

- A piece still rejected as too long no longer triggers repeated halving: that means the split is missing a limit (such as link length), so it now logs one line (piece length, limit, remaining pieces, longest inline tag and link) and replaces that piece with "over the length limit, not delivered" while dropping the remaining pieces; the sender no longer rewrites content in response to a failure. Outbound has two layers: links, signatures and bodies are assembled without consulting platform limits, and the platform layer turns oversized or truncated inline tags into copyable plain text before splitting, then splits, classifies failures, queues, and carries `msg_id` credentials.

- `/model`, `/reasoning`, `/permission`, and `/preset` now separate the current value from the default: without `--default` only the current value changes (for a new session when none exists), while `--default` also updates the deployment default; inspection shows both lines, and changing only the current value offers a "set as default" link. `/preset` can no longer change the current value of an existing session, and `auto` cannot be set as the default permission preset.

- `/plugins reload` no longer interrupts sessions that are still working by default: when a session is generating or owns background jobs, it only reports why and offers a "force" link; `--force` (`-f`) skips the check and reloads immediately.

- `/new --worktree` no longer opens the session in place when the directory is not a Git repository: it now ends like any other tree-creation failure — no session is created, only the reason is reported, and the `-w` intent is not left for the next message.

- `/sessions` is now a single all-sessions list grouped by the host's accounting, 10 per page; the current session is marked with `✅` in its row, and when that row is on another page the title is followed by `**当前**: s:short-id`. The held-sessions view, the `/sessions all` alias, the archive picker, and the trailing `📌` marker are gone; `/sessions archive` now requires a target. A legacy `held` key in `model-prefs.json` is ignored and dropped on the next write.

- The stop link at the bottom of `/status` now always reads "停止" (stop): a generating session and one with background jobs no longer get different labels.
- `/to` receipts for a successful send or answer now end with that session's "回复" (reply), "状态" (status), "切换" (switch), and "停止" (stop) links; when the target is the current session, only "停止" is shown.
- The "停止" (stop) link is now always present: `/sessions`, `/status`, `/new` receipts, and non-current-session footers no longer check whether the session is still running. A sent message cannot be edited, so tapping the link lets `/stop` report whether anything is in flight.
- A successful unarchive receipt now ends with that session's "回复" (reply), "回放" (replay), and "切换" (switch) shortcuts on one line instead of only "继续会话" (resume).
- `/new` receipts now offer the relevant next-step links at the bottom: a foreground prompt or reference adds "状态" (status), plus "停止" (stop) once the prompt was actually sent; `--background` adds that session's "状态" (status) and "切换" (switch), plus "停止" (stop) once the prompt was actually sent; a bare `/new` without a prompt adds no links.
- Session shortcut links now say "切换" (switch): the footer of messages from other sessions, question prompts, and `/new --background` receipts change from "恢复" (resume) to "切换", and `/sessions resume` receipts, failure text, and usage follow the same wording; startup recovery still says "重试恢复" (retry recovery).
- `/sessions rename` no longer requires an open session: a cold session is first opened through the same path as `/to` and then renamed, which only adds it to the acquired set and leaves the current pointer alone; if it cannot be opened, the command says so. An archived target gets an "取消归档" (unarchive) link, and a session owned by another client is reported without being taken over.
- The QQ command panel now follows the same grouped catalog: groups in catalog order, catalog order inside a group too, and unclassified commands last without a group name; the settings page's manual over-limit truncation also uses this order instead of plain registration order.
- The `/help` index now lists commands by the same grouped catalog, in catalog order inside each group, with each command's aliases appended; `/stop` is no longer hidden and appears in the index. A command's usage page lists its aliases under the title.
- A mistyped or unknown `/help <command>` now replies like any other unknown command: it echoes what was typed, suggests the closest command when there is one, and points to `/help`.
- Every command now parses arguments with the same parser: the tokens are final and are never re-joined. After `--` a command receives the rest verbatim (`/run`'s command, `/new` prompt, `/to` body, `/sessions rename` title); there is no second mode; `/new`'s prompt and `/sessions rename`'s title take exactly one argument, with unquoted multiple words rejected as a malformed argument, and `/help` takes exactly one command name.
- Commands that take one whole value (`/ls`, `/get`, `/model`, and so on) no longer strip quotes when only the first part is quoted: the quotes are removed only when the whole text is wrapped in one matching pair, and `"a" "b"` is kept as is.
- `/sessions archive` and `/sessions unarchive` take exactly one target argument: multiple sessions go in one word separated by commas (`#a,#b`), or as the whole text after `--`; unquoted multiple words are rejected as a malformed argument.
- `/ls` and `/get` now resolve relative paths against the host process's current directory (`process.cwd()`) instead of the run directory; absolute paths still work as before.
- `/to` takes the body either as a single argument (`/to <session> <text>`, quoted when it contains spaces) or verbatim after `--` (`/to <session> -- <text>`); multiple unquoted words or a body starting with `-` are rejected as bad arguments (a bare target means an empty body); the reply link at the bottom of messages from other sessions now reads `/to s:short-id -- `, so the user only adds the text.
- `exec.shell` and `exec.shellArgs` now default to the platform's values in the config (the actual `cmd.exe` path and `["/d","/s","/c"]` on Windows, `/bin/sh` and `["-c"]` otherwise) instead of being derived only at runtime, so they are visible and editable; both are used literally at runtime, clearing one means empty (`/run` reports "no shell configured"), and nothing is re-defaulted or rewritten for the chosen shell.
- `/sessions` no longer shows subagent sessions: the list contains only resumable sessions, subagent children no longer appear as entries under their parent, and a session's generating state is no longer turned into `⚡` by a running subagent child.
- `/status` now shows the model and reasoning effort on one line: the level follows the model in parentheses (`**Model**: <provider>/<model> (<level>)`), with no parentheses when no level is active; the separate "Reasoning effort" line is gone.
- `/status` reports "New session" when no session exists and no longer shows the "**Next message**" line: when a session is created is an implementation detail for saving backend cost, not something the UI should promise; a pending team intent shows as "New session · team mode" on the same line.
- The queued receipt's first line now reads `✅ 正在排队` instead of `✅ 已排队`: the message waits in the queue for the current turn to end, so the ongoing form replaces the completed one.
- The `/new` receipt is slimmer again: a worktree session now names the workspace it landed in first, with the branch it was pulled from in parentheses at the end of the sentence; the tree's branch name and directory are no longer listed, and background sessions no longer show a short id (use `/status` to locate the tree and `/sessions` to find the background session). Team mode is no longer part of the receipt; it gets a line of its own only when it failed to turn on. The in-place notice (read-only sandbox, non-Git directory) follows the same shape.

### Changed

- Long messages are now split on structure: a fenced code block or GFM table that fits in one message stays whole, and only a block larger than the limit is split, with each piece keeping paired fences or a repeated table header. Once the number of messages is fixed, lengths are evened out across them, so a trailing message no longer shrinks to a few dozen characters; when a structural block blocks the way, a code block or table is no longer torn open just to give a trailing link some visible text.

- The per-message length limit is no longer configurable: the send layer always splits at 16,000 characters (no official cap; a 20,000-character message was delivered in full in testing), `textChunkLimit` is removed from the config, and a leftover key in an old profile is ignored. A full `/sessions` receipt therefore fits in a single message again.

### Fixed

- `/diff` no longer repeats the file header: `diff --git`, `---`, and `+++` only restate the path already in the title, so they are dropped and the body starts with the change itself; `diff` / `patch` fences are sent as `text`, so QQ no longer renders the language marker as body text.

- Splitting no longer cuts an inline command tag in half: a cut that would land inside a tag moves to the tag boundary, and a tag longer than one piece or missing its `/>` is degraded to plain text or copyable command text before splitting instead of being patched at send time.

- Long messages no longer treat the whole body as one indivisible block: a line that does not fit is cut at a sentence end, so a cross-session signature header and trailing link row no longer each get a message of their own. Fenced code blocks, tables, and the halve-and-resplit path for over-long pieces are unchanged.

- A fenced block that is itself longer than the limit no longer fails to split: once the fence opening has been cut away, the remainder is split as body text, so the whole message is no longer lost.

- `/run` strips ANSI escapes from output before clipping, so colour codes no longer eat into the visible text.

- The settings page's command groups now include `/pull`: the replay command no longer lands in the unclassified card.

- The QQ channel now retries startup with exponential backoff when startup fails or the gateway does not come up, instead of staying silent until the host restarts: this fixes `/plugins reload` leaving `/status` undeliverable after a token hiccup, handshake failure, or stuck gateway. Retries stop when the plugin unloads or reloads.

- The `/sessions` workspace group header link now reads `/new --dir <path> -- `: everything after `--` is the prompt verbatim, so tapping it only needs the prompt text; prompts with spaces or a leading `-` need no extra quoting or separator.
- `/new` no longer reports "could not open the session" when only the prompt failed to send: the session is reported normally and a second line states why the prompt did not go out.
- `/new`'s worktree receipt is merged into the command receipt: the workspace, team mode, and background short id all go on the first line, so a background session can be found by its `s:id` right from the receipt.
- `/sessions` no longer lists workspaces with nothing to show: empty workspaces, and workspaces whose sessions are all archived, no longer leave a heading with no rows, and the workspace count only includes ones with an unarchived session; browse every workspace with `/sessions workspaces`, and archived sessions remain reachable from the footer.

- `/sessions workspace` and `ws` no longer answer "removed": the old spellings list every workspace exactly like `/sessions workspaces`, including page numbers.

### Fixed

- Adapt to the DSH 0.4 workspace model: a workspace's main directory is resolved through the host's default environment, and session membership follows the host's session accounting; `/sessions` grouping and archiving, `/sessions workspaces`, and `/new --dir` work again.
- On Windows, image and file links in assistant replies and messages are still resolved as drive paths when an extra separator precedes the drive letter (such as `</D:/...>`): existing images are sent to QQ as usual and file links still produce `/get` commands instead of being left in the text because the file was not found.
- `/status` no longer re-lists every persisted session to count running child sessions; it only reads live agents, so the receipt no longer slows down noticeably with many sessions.
- `/to`, `/status`, `/pull`, and `/diff` no longer read every session's title and worktree record when resolving an id — only the target's; receipts no longer slow down noticeably with many sessions.
- `/sessions` now takes a session's title and worktree mark from the host summary's validated projections (the same summary the Web sidebar uses); sessions the summary omits (cache miss, or the projection simply not registered) are filled per page from the authoritative raw log — the title by folding raw title events, the worktree mark by folding the raw `plugin:worktree/created` durable records directly (no projection engine involved, so the mark is still decided while the engine is missing or failing). A summary projection of unexpected shape or a throwing `sessionController.list()` is logged as a warning and treated as unknown; bad values are never trusted and the degradation is not silent. Listing and paging no longer decompress a whole log per historical session.

## [0.0.2] - 2026-11-24

### Fixed

- Screenshots, further reading, and the repository entry on the package page work again: 0.0.1 was published from a commit before the repository address was fixed, so `repository` still pointed at the non-existent `dsh-qqbot` and npm rewrote the README's relative paths against it, leaving broken images, 404 doc links, and a dead repository entry; from this version on the metadata points at `xiaotian86www/dsh-qqterm`.

## [0.0.1] - 2026-11-23

The first release: DeepSeek Harness inside a QQ private chat.

### Added

**Channel and binding**

- One QQ private-chat message is one turn; slash commands cover sessions, models, reasoning effort, permission presets, directory browsing, file sending, and cost.
- QR binding: desktop and web scan inside the settings section and credentials are written to the profile automatically; environments without the in-app page use the terminal QR code, and a browser that cannot open can switch to the system browser; `appId` and `appSecret` can also come from environment variables.
- Single-user private chat: only `access.owner` is served and group messages are always rejected; button clicks (question / approval / retry / confirm) re-check who tapped.

**Sessions**

- One current session plus any number of acquired sessions: ordinary messages continue the current session, while background sessions post their output, questions, and approvals back to QQ. A non-current reply starts with a `> #short-id · title` line and ends with Reply and Resume (plus Stop while generating, and Archive when archiving is available).
- `/sessions` groups sessions by workspace and includes cold sessions not yet opened after a restart (the roster keeps the latest 20 in `model-prefs.json`); 10 rows per page, with Reply / Stop / Archive on the row itself; sessions are addressed by 8-character short id or unique prefix, and archiving or unarchiving takes at most 10 at a time.
- `/to` messages any session and reopens one that is not open yet; an archived session is not reopened — it answers "archived" with an unarchive entry. `/stop` stops the current session, a named one, or all of them; `/steer` changes a queued prompt into steering.
- Quoted messages follow `/new` and `/to`: the quoted content uses the same format as ordinary messages, is placed ahead of the command text, and is submitted as one user message; with a quote `/new` opens the session immediately and a quote alone is enough; `/to` leaves the quote out while the target is awaiting an answer (that text is the answer); when the quote cannot be resolved nothing happens and neither session nor pointer moves.
- While a session is generating, a further prompt follows the host's `ui-conversation.busyEnter`: by default it queues until the turn ends (receipt `✅ Queued`, with a steer action), and when the host steers it is consumed at the next step (receipt `✅ Steered`).
- `/clear` (alias `/reset`) and `/clear all` send a 5-minute confirmation card first, and drop the action if the card cannot be sent; `/new` clears the pointer, does not stop the old session, and opens the new one in place by default.
- Archiving changes the host's archive state only and never deletes records; archiving the current session clears the pointer so the next message lands in a new session; the archive view groups by workspace.

**Workspaces and worktrees**

- A workspace follows its session and the plugin has no `cwd`; `/new --dir` decides where the next message lands, matching workspace title → directory name → absolute path, and the short flags `-d` / `-w` / `-b` combine.
- `/new --worktree` makes the first message create a worktree from the current directory's HEAD (branch `dsh-<short session id>`); a failure keeps the intent so resending retries, and archiving cleans up a clean worktree while keeping its branch.
- Run directory and workspace stay separate: a runtime `cd` only changes the run directory, while grouping, the `/status` workspace line, and the next `/new` target still read the session's `header.cwd` from creation.

**Models and permissions**

- `/model` and `/reasoning` write into the session when one is active (taking effect next turn) and also write the deployment default, while no session writes only the default; `/preset` affects new sessions only; `/permission` takes effect immediately in an active session. Inspection views show the current value with `✅`.
- `/goal` forwards the host's long-term goal command (set / show / edit / pause / resume / clear); `/compact` is decided by the host's compaction lock, so running sessions can be compacted too; `/cost` and `/status` report token usage and session state.

**Rich media and files**

- Inbound images and videos are downloaded per `media` and handed to tools for analysis; the cache lives in `~/.dsh-qqterm/media` and is cleaned up by TTL.
- Images in assistant messages are sent as QQ images at their position; deliverables declared via `present` are sent at the end of the turn (enabled by default, at most 4 per turn).
- `/get` sends a regular file from any path (directories are rejected) and `/ls` browses and picks inside the workspace; local file links in assistant text are rewritten to `/get` so opening one sends the file; both go only to `access.owner`.

**Questions and approvals**

- `ask_user_question` renders inline buttons for single choice and numbered replies for multi-select, advancing one question at a time with a per-question timeout; `approval/request` confirms with Allow / Deny buttons; both fall back to plain text when the buttons cannot be sent.
- A failed turn asks with a "Resend / Give up" card by default, and `/retry` resends the previous user message once the card expires.

**Command panel and plugins**

- The command panel and the six-entry custom menu (session status, session list, reset session, compact session, permission preset, reasoning effort) sync once the bot is ready, skipping identical content; the long-term goal takes no menu slot, and `/goal` itself is unchanged.
- `/plugins` lists, installs, and updates plugins, `check` queries updatable items immediately, and `reload` applies on-disk changes; an automatic check runs 2 minutes after startup and every 6 hours after that.

**Message delivery**

- Outbound messages share one send path: split (code-block and table aware) → enqueue → halve and re-split when too long → retry → sign.
- One quote-block format: ordinary messages and quoted commands share one assembler, `[Current message]` marks where the body starts, quoted bodies are cut at 2000 characters with a trailing `…`, and a line equal to an envelope marker gets a backslash so it cannot forge a boundary.
- A message that only replies with an image or file and no text is no longer dropped as empty: the quote is resolved first, and a quote alone is delivered. Inline command tags stay within the platform's 100-character attribute limit, cuts never land inside a tag, and an unclosed tag degrades to a copyable command line; the over-long notice appears only after halving reaches its floor, the risk-control block has its own notice, and both state only the facts without assuming a fallback channel.

### Known limitations

- Only QQ private chat (C2C) is supported; group messages are rejected at the ingress layer.
- Only one user, `access.owner`, is served; an empty allow-list rejects every private chat.
- Host dsh 0.2.2-rc.1 and 0.2.2-rc.3 are verified (see `dsh.compatibility` in `package.json`); after a major host upgrade the settings section and QR binding need re-verification.
- If any required service in `inject` is missing, the plugin stays inactive rather than degrading.
- A missing optional service only narrows the capability surface: without `agentPresets` `/preset` is not registered; without `webServer` the in-app binding page is not registered and scanning uses the terminal or browser; without `workspaceRegistry` there are no archive entries, `/new --dir` accepts absolute paths only, and group headers show paths only; without `worktrees` `--worktree` is treated as an unknown argument; without `sessionController` `/sessions` sorting falls back to creation time.
- The main profile should install a published release or a frozen tgz snapshot, never a directory that keeps rebuilding.
