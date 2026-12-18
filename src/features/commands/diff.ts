/**
 * `/diff` / `/diff <路径>` / `/diff #<会话>` / `/diff #<会话> <路径>` — 看当前会话、一个文件或指定会话工作区当前的改动。
 *
 * 与 `/ls`、`/get`、`/run` 同一组扩展功能：不带 `#<会话>` 时文件路径按宿主进程当前目录解析，
 * 与会话的工作区无关；带 `#<会话>` 时按该会话此刻的工作目录解析，工作树里的会话看的是树。
 * 只读：不改索引、不写工作区。未跟踪文件按「新增文件」合成一份 diff；二进制只
 * 说明不展开；超长按行数与字节截断。
 */
import { statSync } from 'node:fs';
import type { CommandDeps, SlashCommand } from './types.ts';
import { parseRest } from './args.ts';
import { resolveLsTarget } from './ls.ts';
import {
  createGitRunner,
  findRepoRoot,
  readWorktreeStateFrom,
  type GitRunner,
  type WorktreeState,
} from './git-status.ts';
import { fileDiff, type FileDiffResult } from './file-diff.ts';
import { renderChangeLine, renderGitSummary, type GitSummarySession } from './git-summary.ts';
import { sessionTargetLabel } from '../session-source.ts';
import { errorMessage } from '../../errors.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger } from '../../types.ts';
import { takeSessionPrefix } from './session-cwd.ts';

const USAGE = [
  '### 📖 /diff 用法',
  '',
  '`/diff` 查看当前会话的未提交改动',
  '`/diff <路径>` 查看文件的未提交改动',
  '`/diff #<会话>` 查看该会话工作区的全部未提交改动',
  '`/diff #<会话> <路径>` 查看该会话工作区里单个文件的未提交改动',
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
 * 读某个会话此刻可用的工作目录；读不到或不是目录时返回 undefined。
 */
async function directoryForDiff(
  manager: SessionManager,
  logger: Logger | undefined,
  sessionId: string,
): Promise<string | undefined> {
  let directory: string | undefined;
  try {
    directory = await manager.directoryForSession(sessionId);
  } catch (err) {
    logger?.warn(`/diff 读取会话目录失败: ${errorMessage(err)}`);
  }
  if (directory === undefined) return undefined;
  try {
    return statSync(directory).isDirectory() ? directory : undefined;
  } catch {
    return undefined;
  }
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
  maxFiles: number,
  logger: Logger | undefined,
  sessionId: string,
  title?: string,
): Promise<string> {
  const label = sessionTargetLabel(sessionId, title);
  const directory = await directoryForDiff(manager, logger, sessionId);
  if (directory === undefined) return `⚠️ 读不到这个会话的工作区: ${label}`;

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
    maxFiles,
    header: `📝 ${label} · ${state.files.length} 个文件有改动`,
    session: { id: sessionId, directory },
  });
  return summary ?? '✅ 该会话没有未提交的改动';
}

/** 单文件回执按 fileDiff 的结果渲染；指定会话时链接沿用该会话。 */
function renderFileDiffResult(
  result: FileDiffResult,
  target: string,
  session: GitSummarySession | undefined,
  notRepoText: string,
): string {
  switch (result.kind) {
    case 'diff': {
      const line = renderChangeLine({
        path: result.path,
        absolute: result.absolute,
        kind: result.change,
        from: result.from,
      }, undefined, session);
      return renderDiff(line, result.text);
    }
    case 'unchanged':
      return '✅ 该文件没有未提交的改动';
    case 'missing':
      return `⚠️ 文件不存在: \`${target}\``;
    case 'no-git':
      return '❌ 无法执行 git（没找到可用的 git 命令）';
    case 'not-repo':
      return notRepoText;
    case 'outside':
      return '❌ 该路径不在 Git 仓库内';
    case 'error':
      return `❌ 读取 diff 失败: ${result.message}`;
  }
}

/** 指定会话里的单个文件：路径按该会话此刻的工作目录解析，链接也沿用它。 */
async function sessionFileDiff(
  manager: SessionManager,
  runner: GitRunner,
  logger: Logger | undefined,
  sessionId: string,
  title: string | undefined,
  rawPath: string,
): Promise<string> {
  const label = sessionTargetLabel(sessionId, title);
  const directory = await directoryForDiff(manager, logger, sessionId);
  if (directory === undefined) return `⚠️ 读不到这个会话的工作区: ${label}`;

  const target = resolveLsTarget(directory, rawPath);
  try {
    if (statSync(target).isDirectory()) return `⚠️ 不是文件: \`${target}\``;
  } catch {
    // 不存在也可能是「已删除但仓库里还有记录」：交给 fileDiff 判
  }
  const result = await fileDiff(runner, target, directory);
  return renderFileDiffResult(
    result,
    target,
    { id: sessionId, directory },
    '❌ 该会话的工作区不在 Git 仓库内',
  );
}

/**
 * `/diff #<会话>`：候选从工作区分组里取，还没打开的会话也能按短 id 找到；
 * 一个都列不出来时退回已获取的会话。
 */
async function sessionDiff(
  manager: SessionManager,
  runner: GitRunner,
  maxFiles: number,
  logger: Logger | undefined,
  raw: string,
  filePath: string,
): Promise<string> {
  const resolved = await manager.resolveSessionTarget(raw);
  if (!resolved.ok) return `⚠️ ${resolved.error}`;
  const target: { id: string; title?: string } = { id: resolved.target.sessionId };
  await manager.fillSessionTitles([target]);
  const title = target.title ?? manager.sessionTitle(target.id);
  if (filePath !== '') {
    return sessionFileDiff(manager, runner, logger, target.id, title, filePath);
  }
  return sessionDiffFor(
    manager,
    runner,
    maxFiles,
    logger,
    target.id,
    title,
  );
}

/** 当前会话的工作目录；没有会话或读不到目录时不给作用域，链接保持绝对路径。 */
async function currentSessionScope(
  manager: SessionManager,
  logger: Logger | undefined,
): Promise<GitSummarySession | undefined> {
  const sessionId = manager.currentSessionId();
  if (sessionId === undefined) return undefined;
  try {
    const directory = await manager.directoryForSession(sessionId);
    return directory === undefined ? undefined : { id: sessionId, directory };
  } catch (err) {
    logger?.warn(`/diff 读取当前会话目录失败: ${errorMessage(err)}`);
    return undefined;
  }
}

export function diffCommand({ manager, shell, gitSummaryMaxFiles, logger, sendText }: CommandDeps): SlashCommand {
  const runner: GitRunner = createGitRunner(shell);
  return {
    name: 'diff',
    group: '文件与执行',
    // 看代码改动 = 暴露这台电脑上的文件内容：与 /get、/ls 同一权限面
    description: '查看改动',
    usage: USAGE,
    handler: async (cmdCtx) => {
      // 命令回复统一走发送层：标签规整与按上限切分，都不在这里做
      const reply = (text: string): void => sendText(text);

      // 整行都是路径：带空格的路径不用引号也对，写了引号就去掉
      const raw = parseRest(cmdCtx.raw ?? '');
      if (raw === '') {
        const currentId = manager.currentSessionId();
        if (currentId === undefined) return reply('⚠️ 当前没有会话');
        return reply(await sessionDiffFor(
          manager,
          runner,
          gitSummaryMaxFiles,
          logger,
          currentId,
          manager.sessionTitle(currentId),
        ));
      }

      const prefix = takeSessionPrefix(raw);
      if (prefix !== undefined) {
        return reply(await sessionDiff(
          manager,
          runner,
          gitSummaryMaxFiles,
          logger,
          prefix.target,
          parseRest(prefix.rest),
        ));
      }

      const root = shell.root();
      const target = resolveLsTarget(root, raw);
      try {
        if (statSync(target).isDirectory()) return reply(`⚠️ 不是文件: \`${target}\``);
      } catch {
        // 不存在也可能是「已删除但仓库里还有记录」：交给 fileDiff 判，别提前回绝
      }

      const result = await fileDiff(runner, target, root);
      const session = await currentSessionScope(manager, logger);
      return reply(renderFileDiffResult(
        result,
        target,
        session,
        '❌ 当前目录不在 Git 仓库内',
      ));
    },
  };
}
