/**
 * `/diff` / `/diff <路径>` / `/diff #<会话>` — 看当前会话、一个文件或指定会话工作区当前的改动。
 *
 * 与 `/ls`、`/get`、`/run` 同一组扩展功能：文件路径按宿主进程当前目录解析，
 * 与会话的工作区无关；会话模式按该会话自己的工作目录解析，工作树里的会话看的是树。
 * 只读：不改索引、不写工作区。未跟踪文件按「新增文件」合成一份 diff；二进制只
 * 说明不展开；超长按行数与字节截断。
 */
import { statSync } from 'node:fs';
import type { CommandDeps, SlashCommand } from './types.ts';
import { parseRest } from './args.ts';
import { matchSessionTarget, sessionAdminAuth } from './sessions.ts';
import { resolveLsTarget } from './ls.ts';
import { execRoot } from '../shell/local-exec.ts';
import { runGit, type GitRunner } from '../shell/git.ts';
import { findRepoRoot, readWorktreeStateFrom, type WorktreeState } from '../shell/git-status.ts';
import { fileDiff } from '../transport/file-diff.ts';
import { renderChangeLine, renderGitSummary } from '../transport/git-summary.ts';
import { sessionTargetLabel } from '../transport/session-source.ts';
import { getScopePeer, sendMarkdownChunked } from '../shared/index.ts';
import { errorMessage } from '../shared/utils.ts';
import type { SessionManager, WorkspaceSession } from '../session/index.ts';
import type { QQTermConfig } from '../config.ts';
import type { ChatScope, Logger } from '../types.ts';

const USAGE = [
  '### 📖 /diff 用法',
  '',
  '`/diff` 查看当前会话的未提交改动',
  '`/diff <路径>` 查看文件的未提交改动',
  '`/diff #<会话>` 查看该会话工作区的全部未提交改动',
  '',
  '会话按该会话自己的工作区；路径相对当前目录（dsh 进程启动时所在的位置），也可用绝对路径或 `~`；未跟踪文件按新增文件展示',
].join('\n');

/**
 * 把 diff 结果包成消息：头部与改动清单同形（`📝 1 个文件有改动` + 一行改动），
 * 后面跟代码块（内容行都带 +/-/空格 前缀，不会截断围栏）。hunk 头
 * （`@@ -44,6 +44,7 @@`）只是行号定位，消息里不需要，去掉。围栏语言写 `diff`：
 * 命令回复走 markdown 发送层，围栏语言原样保留。
 */
function renderDiff(line: string, text: string): string {
  const body = text
    .split('\n')
    .filter((row) => !row.startsWith('@@'))
    .join('\n');
  return `📝 1 个文件有改动\n${line}\n\n\`\`\`diff\n${body}\n\`\`\``;
}

/**
 * 会话模式：列出该会话工作区此刻的全部改动。
 *
 * 标题只用于展示；目录由 SessionManager 按「会话记录 → 宿主会话摘要」的顺序给，
 * 工作树里的会话拿到的就是树路径。
 */
async function sessionDiffFor(
  manager: SessionManager,
  runner: GitRunner,
  config: QQTermConfig,
  logger: Logger | undefined,
  sessionId: string,
  title?: string,
): Promise<string> {
  const label = sessionTargetLabel(sessionId, title);

  let directory: string | undefined;
  try {
    directory = await manager.directoryForSession(sessionId);
  } catch (err) {
    logger?.warn(`/diff 读取会话目录失败: ${errorMessage(err)}`);
  }
  if (directory === undefined) return `⚠️ 读不到这个会话的工作区: ${label}`;
  try {
    if (!statSync(directory).isDirectory()) return `⚠️ 读不到这个会话的工作区: ${label}`;
  } catch {
    return `⚠️ 读不到这个会话的工作区: ${label}`;
  }

  let state: WorktreeState | undefined;
  try {
    const lookup = await findRepoRoot(runner, directory);
    if ('error' in lookup) {
      return lookup.error === 'no-git'
        ? '❌ 无法执行 git（没找到可用的 git 命令）'
        : '❌ 该会话的工作区不在 Git 仓库内';
    }
    state = await readWorktreeStateFrom(runner, lookup.root);
  } catch (err) {
    logger?.warn(`/diff 读取会话改动失败: ${errorMessage(err)}`);
    return '❌ 读取该会话的改动失败';
  }
  if (state === undefined) return '❌ 读取该会话的改动失败';
  if (state.files.length === 0) return '✅ 该会话没有未提交的改动';

  const summary = renderGitSummary(state, {
    maxFiles: config.gitSummary?.maxFiles ?? 20,
    header: `📝 ${label} · ${state.files.length} 个文件有改动`,
  });
  return summary ?? '✅ 该会话没有未提交的改动';
}

/**
 * `/diff #<会话>`：候选从工作区分组里取，还没打开的会话也能按短 id 找到；
 * 一个都列不出来时退回已获取的会话。
 */
async function sessionDiff(
  manager: SessionManager,
  runner: GitRunner,
  config: QQTermConfig,
  logger: Logger | undefined,
  scope: ChatScope,
  peerId: string,
  raw: string,
): Promise<string> {
  type Candidate = { id: string; title?: string };
  const known = new Map<string, WorkspaceSession>();
  let entries: Candidate[] = [];
  try {
    const groups = await manager.listWorkspaceGroups(scope, peerId);
    for (const group of groups) {
      for (const session of group.sessions) {
        if (known.has(session.id)) continue;
        known.set(session.id, session);
        entries.push(session);
      }
    }
  } catch (err) {
    logger?.warn(`/diff 列举会话失败: ${errorMessage(err)}`);
  }
  if (entries.length === 0) {
    entries = manager.listAcquiredSessions().map((record) => ({ id: record.sessionId }));
  }

  const target = matchSessionTarget(entries, raw);
  if (!target.ok) return `⚠️ ${target.error}`;
  const sessionId = target.entry.id;
  const entry = known.get(sessionId);
  if (entry !== undefined) await manager.fillSessionTitles([entry]);
  return sessionDiffFor(
    manager,
    runner,
    config,
    logger,
    sessionId,
    entry?.title ?? manager.sessionTitle(sessionId),
  );
}

export function diffCommand({ manager, config, logger, git }: CommandDeps): SlashCommand {
  const runner = git ?? runGit;
  return {
    name: 'diff',
    // 看代码改动 = 暴露这台电脑上的文件内容：与 /get、/ls 同一权限面
    scope: 'c2c',
    authorized: sessionAdminAuth(config, logger),
    description: '查看改动',
    usage: USAGE,
    handler: async (cmdCtx) => {
      // 命令回复统一走发送层：标签规整与按上限切分，都不在这里做
      const reply = (text: string): Promise<void> => sendMarkdownChunked(cmdCtx, text);

      // 整行都是路径：带空格的路径不用引号也对，写了引号就去掉
      const raw = parseRest(cmdCtx.command?.raw ?? '');
      if (raw === '') {
        const currentId = manager.currentSessionId();
        if (currentId === undefined) return reply('⚠️ 当前没有会话');
        return reply(await sessionDiffFor(
          manager,
          runner,
          config,
          logger,
          currentId,
          manager.sessionTitle(currentId),
        ));
      }

      if (raw.startsWith('#')) {
        const { scope, peerId } = getScopePeer(cmdCtx);
        return reply(await sessionDiff(manager, runner, config, logger, scope, peerId, raw));
      }

      const target = resolveLsTarget(execRoot(), raw);
      try {
        if (statSync(target).isDirectory()) return reply(`⚠️ 不是文件: \`${target}\``);
      } catch {
        // 不存在也可能是「已删除但仓库里还有记录」：交给 fileDiff 判，别提前回绝
      }

      const result = await fileDiff(runner, target, execRoot());
      switch (result.kind) {
        case 'diff': {
          const line = renderChangeLine({
            path: result.path,
            absolute: result.absolute,
            kind: result.change,
            from: result.from,
          });
          return reply(renderDiff(line, result.text));
        }
        case 'unchanged':
          return reply('✅ 该文件没有未提交的改动');
        case 'missing':
          return reply(`⚠️ 文件不存在: \`${target}\``);
        case 'no-git':
          return reply('❌ 无法执行 git（没找到可用的 git 命令）');
        case 'not-repo':
          return reply('❌ 当前目录不在 Git 仓库内');
        case 'outside':
          return reply('❌ 该路径不在 Git 仓库内');
        case 'error':
          return reply(`❌ 读取 diff 失败: ${result.message}`);
      }
    },
  };
}
