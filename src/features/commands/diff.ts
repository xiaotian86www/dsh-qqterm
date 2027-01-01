import { statSync } from 'node:fs';
import type { CommandDeps, SlashCommand } from './types.ts';
import { parseRest, usageHint } from './args.ts';
import { actionRow } from '../format/inline.ts';
import { diffCommandFor } from '../file-links.ts';
import { resolveLsTarget } from './ls.ts';
import {
  createGitRunner,
  findRepoRoot,
  readWorktreeStateFrom,
  type GitRunner,
  type WorktreeState,
} from './git-status.ts';
import { fileDiff, splitDiffPages, type FileDiffResult } from './file-diff.ts';
import { renderChangeLine, renderGitSummary, type GitSummarySession } from './git-summary.ts';
import { pageCount, pageLinks, pageOutOfRange } from './paging.ts';
import { sessionTargetLabel } from '../session-source.ts';
import { displaySessionId } from '../session/session-id.ts';
import { errorMessage } from '../../errors.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger } from '../../types.ts';
import { takeSessionPrefix } from './session-cwd.ts';

const USAGE = [
  '### 📖 /diff 用法',
  '',
  '`/diff [页码]` 查看当前会话的未提交改动',
  '`/diff <路径> [页码]` 查看文件的未提交改动',
  '`/diff s:<会话> [页码]` 查看该会话工作区的全部未提交改动',
  '`/diff s:<会话> <路径> [页码]` 查看该会话工作区里单个文件的未提交改动',
  '',
  '会话按该会话自己的工作区；路径相对当前目录（dsh 进程启动时所在的位置），也可用绝对路径或 `~`；未跟踪文件按新增文件展示；文件或目录名是纯数字时写成 `./<名字>`',
].join('\n');

/** 单文件回执与页脚共用；围栏语言写 `diff`，markdown 发送层会原样保留。 */
function renderDiff(line: string, body: string, nav: readonly string[]): string {
  const content = `📝 1 个文件有改动\n${line}\n\n\`\`\`diff\n${body}\n\`\`\``;
  return nav.length === 0 ? content : `${content}\n\n${actionRow(...nav)}`;
}

function isWholeQuoted(text: string): boolean {
  return parseRest(text) !== text;
}

/** 末尾空格后的纯数字是页码；整段被引号包住或文件名本身是数字时不拆。 */
function splitTrailingPage(text: string): { path: string; page: number } {
  if (isWholeQuoted(text)) return { path: text, page: 1 };
  const match = /^(.*\S)\s+(\d+)$/.exec(text);
  if (match === null) return { path: text, page: 1 };
  return { path: match[1] as string, page: Number(match[2]) };
}

function parseFileRequest(text: string): { path: string; page: number } {
  const split = splitTrailingPage(text);
  return { path: parseRest(split.path), page: split.page };
}

function listPageCommand(sessionId: string, page: number): string {
  return `/diff ${displaySessionId(sessionId)} ${page}`;
}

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

async function sessionDiffFor(
  manager: SessionManager,
  runner: GitRunner,
  maxFiles: number,
  logger: Logger | undefined,
  sessionId: string,
  page: number,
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

  const pageSize = Math.max(1, Math.floor(maxFiles));
  const pages = pageCount(state.files.length, pageSize);
  const command = (next: number) => listPageCommand(sessionId, next);
  if (page < 1 || page > pages) return pageOutOfRange(page, pages, command);
  const summary = renderGitSummary(state, {
    maxFiles,
    header: `📝 ${label} · ${state.files.length} 个文件有改动`,
    session: { id: sessionId, directory },
    page,
    pageSize,
    pageCommand: command,
  });
  return summary ?? '✅ 该会话没有未提交的改动';
}

function renderFileDiffResult(
  result: FileDiffResult,
  target: string,
  session: GitSummarySession | undefined,
  notRepoText: string,
  page: number,
): string {
  switch (result.kind) {
    case 'diff': {
      const pages = splitDiffPages(result.text);
      const command = (next: number) => `${diffCommandFor(result.absolute, session?.directory, session?.id)} ${next}`;
      if (page < 1 || page > pages.length) return pageOutOfRange(page, pages.length, command);
      const line = renderChangeLine({
        path: result.path,
        absolute: result.absolute,
        kind: result.change,
        from: result.from,
      }, undefined, session);
      const nav = pageLinks(page, pages.length, command);
      return renderDiff(line, pages[page - 1] ?? '', nav);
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

async function sessionFileDiff(
  manager: SessionManager,
  runner: GitRunner,
  logger: Logger | undefined,
  sessionId: string,
  title: string | undefined,
  rawPath: string,
  page: number,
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
    page,
  );
}

async function sessionDiff(
  manager: SessionManager,
  runner: GitRunner,
  maxFiles: number,
  logger: Logger | undefined,
  raw: string,
  filePath: string,
  page: number,
): Promise<string> {
  const resolved = await manager.resolveSessionTarget(raw);
  if (!resolved.ok) return `⚠️ ${resolved.error}`;
  const target: { id: string; title?: string } = { id: resolved.target.sessionId };
  await manager.fillSessionTitles([target]);
  const title = target.title ?? await manager.sessionTitle(target.id);
  if (filePath !== '') {
    return sessionFileDiff(manager, runner, logger, target.id, title, filePath, page);
  }
  return sessionDiffFor(
    manager,
    runner,
    maxFiles,
    logger,
    target.id,
    page,
    title,
  );
}

async function currentSessionScope(
  manager: SessionManager,
  logger: Logger | undefined,
): Promise<GitSummarySession | undefined> {
  if (!(manager.isSessionFeatureEnabled?.() ?? true)) return undefined;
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

export function diffCommand({ manager, shell, gitSummaryMaxFiles, logger }: CommandDeps): SlashCommand {
  const runner: GitRunner = createGitRunner(shell);
  return {
    name: 'diff',
    group: '文件与执行',
    description: '查看改动',
    usage: USAGE,
    handler: async (cmdCtx) => {
      const input = (cmdCtx.raw ?? '').trim();
      const raw = parseRest(input);
      if (!isWholeQuoted(input) && (raw === '' || /^\d+$/.test(raw))) {
        if (!(manager.isSessionFeatureEnabled?.() ?? true)) return `⚠️ 缺少文件路径${usageHint('diff')}`;
        const currentId = manager.currentSessionId();
        if (currentId === undefined) return '⚠️ 当前没有会话';
        return sessionDiffFor(
          manager,
          runner,
          gitSummaryMaxFiles,
          logger,
          currentId,
          raw === '' ? 1 : Number(raw),
          await manager.sessionTitle(currentId),
        );
      }

      const prefix = takeSessionPrefix(raw);
      if (prefix !== undefined) {
        if (!(manager.isSessionFeatureEnabled?.() ?? true)) return '⚠️ 会话功能已关闭';
        const restText = prefix.rest.trim();
        const rest = parseRest(restText);
        if (!isWholeQuoted(restText) && (rest === '' || /^\d+$/.test(rest))) {
          return sessionDiff(
            manager,
            runner,
            gitSummaryMaxFiles,
            logger,
            prefix.target,
            '',
            rest === '' ? 1 : Number(rest),
          );
        }
        const file = isWholeQuoted(restText)
          ? { path: rest, page: 1 }
          : parseFileRequest(restText);
        return sessionDiff(
          manager,
          runner,
          gitSummaryMaxFiles,
          logger,
          prefix.target,
          file.path,
          file.page,
        );
      }

      const request = isWholeQuoted(input)
        ? { path: raw, page: 1 }
        : parseFileRequest(input);
      const root = shell.root();
      const target = resolveLsTarget(root, request.path);
      try {
        if (statSync(target).isDirectory()) return `⚠️ 不是文件: \`${target}\``;
      } catch {
        // 不存在也可能是「已删除但仓库里还有记录」：交给 fileDiff 判，别提前回绝
      }

      const result = await fileDiff(runner, target, root);
      const session = await currentSessionScope(manager, logger);
      return renderFileDiffResult(
        result,
        target,
        session,
        '❌ 当前目录不在 Git 仓库内',
        request.page,
      );
    },
  };
}
