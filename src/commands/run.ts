/**
 * 本地命令：/run
 *
 *   /run <命令>                 在当前目录执行一条命令（默认 120 秒超时）
 *   /run --timeout <秒> <命令>   指定超时（最长 600 秒）
 *   /run -- <命令>               `--` 之后整段是命令，原样交给 shell
 *
 * 与 `/ls`、`/get` 同属扩展功能：插件自己起进程，不经过宿主的任何能力面。工作
 * 目录是宿主进程的当前目录（三个命令共用同一个基准），与会话的工作区、运行目录都
 * 无关；shell 用操作系统自带的那个，可在 `exec.shell` 里换。命令是用户亲手发起的，
 * 后果由用户承担，不套宿主的沙箱（见 shell/local-exec.ts）。
 *
 * 参数走共用解析器（args.ts 的 parseArgs）：命令写在 `--` 之后，整段原样交给 shell
 * （`/run -- cd /d D:\\source && dir`）；没有 `--` 时整条命令算一个位置参数——有空格
 * 就用引号包起来（`/run "cd /d D:\\source && dir"`）。多出来的词按参数错误回绝，`-`
 * 开头的词按参数识别，插件不把词拼回字符串：管道与 `&&` 由 shell 在自己的命令行里
 * 解释。
 *
 * 与 `/ls`、`/get` 同一权限面：能在目标机上执行命令，等于能碰 agent 手里的一切，
 * 只允许唯一绑定用户（`access.owner`）。
 */
import type { CommandDeps, SlashCommand } from './types.ts';
import type { Logger } from '../types.ts';
import { ArgError, optionValue, parseArgs, parseRest } from './args.ts';
import type { CommandArgs, CommandSpec } from './args.ts';
import { sendMarkdownChunked } from '../shared/index.ts';
import { sessionAdminAuth } from './sessions.ts';
import { errorMessage } from '../shared/utils.ts';
import {
  buildShellArgv,
  execRoot,
  runLocalCommand,
  shellSpecOf,
  type LocalExecResult,
  type LocalExecStream,
  type ShellSpec,
} from '../shell/local-exec.ts';

/** 默认超时：够跑构建与测试，又不至于让一句命令挂到说不出话 */
const DEFAULT_TIMEOUT_MS = 120_000;
/** 插件自己的上限：再长就不如挂后台，也免得一条消息占住整轮 */
const MAX_TIMEOUT_MS = 600_000;
/** 每路输出在 QQ 里最多显示多少字符：头尾各留一段，中间省略 */
const MAX_OUTPUT_CHARS = 3_000;
/** 头部占比：只够看出输出是什么，其余给尾部（结论与报错通常在末尾） */
const HEAD_OUTPUT_CHARS = Math.floor(MAX_OUTPUT_CHARS / 3);

const USAGE = [
  '### 📖 /run 用法',
  '',
  '`/run <命令>` 在当前目录执行，默认 120 秒超时',
  '`/run --timeout <秒> <命令>` 改超时（1–600 秒，`-t` 同义）',
  '',
  '整条命令写在 `--` 之后，原样交给 shell，例如 `/run -- cd /d D:\\source && dir`',
  '整条用引号包起来也一样，例如 `/run "cd /d D:\\source && dir"`；多出来的词按参数错误回绝',
  '`--` 之前只放参数；命令自己带 `-` 开头的参数时，写在 `--` 之后',
  '当前目录 = dsh 进程启动时所在的位置；shell 用操作系统自带的，可在 `exec` 配置里换',
].join('\n');

/** 一次执行的入参：整条命令原样交给 shell */
export interface RunRequest {
  readonly command: string;
  readonly timeoutMs: number;
}

/** 解析结果：要么给出入参，要么给一句可以直接发出去的提示 */
export type RunParse =
  | { ok: true; request: RunRequest }
  | { ok: false; text: string };

/** 缺命令 / 缺秒数 / 秒数越界 / 多给词的回执 */
const MISSING_COMMAND = '⚠️ 缺少要执行的命令 · 用法: /help run';
const TIMEOUT_MISSING = '⚠️ --timeout 后要跟秒数 · 用法: /help run';
const EXTRA_WORDS = '⚠️ 只能给一条命令 · 有空格就用引号包起来，或写到 -- 之后 · 用法: /help run';
const TIMEOUT_RANGE = '⚠️ 超时秒数要在 1–600 之间 · 用法: /help run';

/** 只认 `--timeout`（`-t`）；`--` 之后整段是命令，原样交给 shell */
const RUN_SPEC: CommandSpec = {
  command: 'run',
  terminator: true,
  options: [{
    name: 'timeout',
    alias: 't',
    kind: 'value',
    missing: TIMEOUT_MISSING,
    // 秒数换算成毫秒放在解析层：越界直接回整句提示，命令里不再重复校验
    convert: (raw) => {
      const timeoutMs = /^\d+$/.test(raw) ? Number(raw) * 1_000 : Number.NaN;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new ArgError(TIMEOUT_RANGE);
      }
      return timeoutMs;
    },
  }],
};

/** /run — 在当前目录执行一条本地命令 */
export function runCommand({ config, logger }: CommandDeps): SlashCommand {
  return {
    name: 'run',
    // 执行本地命令 = 目标机上的一切：与 /ls、/get 同一权限面
    scope: 'c2c',
    authorized: sessionAdminAuth(config, logger),
    description: '执行本地命令',
    usage: USAGE,
    handler: async (cmdCtx) => {
      const parsed = parseRunArgs(cmdCtx.command?.raw ?? '');
      const text = parsed.ok
        ? await execute(config, parsed.request, logger)
        : parsed.text;

      await sendMarkdownChunked(cmdCtx, text);
      return { kind: 'noop' as const };
    },
  };
}

/** 解析 `/run` 的参数（导出给单测） */
export function parseRunArgs(raw: string): RunParse {
  let parsed: CommandArgs;
  try {
    parsed = parseArgs(raw, RUN_SPEC);
  } catch (error) {
    if (error instanceof ArgError) return { ok: false, text: error.message };
    throw error;
  }

  const timeoutMs = optionValue<number>(parsed, 'timeout') ?? DEFAULT_TIMEOUT_MS;

  // 写了 `--`：之后整段就是命令，原样交给 shell；前面再给词是写错，不静默丢弃
  if (parsed.rest !== undefined) {
    if (parsed.words.length > 0) return { ok: false, text: EXTRA_WORDS };
    const command = parseRest(parsed.rest);
    if (command === '') return { ok: false, text: MISSING_COMMAND };
    return { ok: true, request: { command, timeoutMs } };
  }

  // 没有 `--`：一条命令就是一个位置参数，多出来的词不猜着拼回字符串
  const [command] = parsed.words;
  if (command === undefined) return { ok: false, text: MISSING_COMMAND };
  if (parsed.words.length > 1) return { ok: false, text: EXTRA_WORDS };
  return { ok: true, request: { command, timeoutMs } };
}

/** 取根目录 → 执行 → 渲染 */
async function execute(config: CommandDeps['config'], request: RunRequest, logger: Logger | undefined): Promise<string> {
  const directory = execRoot();
  const shell = shellSpecOf(config);
  const started = Date.now();
  let result: LocalExecResult;
  try {
    result = await runLocalCommand(shell, {
      command: request.command,
      cwd: directory,
      timeoutMs: request.timeoutMs,
    });
  } catch (err) {
    const message = errorMessage(err);
    logger?.warn(`/run 执行失败: ${message}`);
    return `❌ 执行失败: ${message}`;
  }
  const elapsed = Date.now() - started;

  return renderRun(request.command, directory, shell, elapsed, result);
}

/** 渲染成「首行结论 + 字段行 + 输出块」 */
function renderRun(
  command: string,
  directory: string,
  shell: ShellSpec,
  elapsedMs: number,
  result: LocalExecResult,
): string {
  // 一条字段写清「最终真正跑的是什么」：shell、参数与命令都在这行里
  const invoked = [shell.file, ...buildShellArgv(shell, command)].map(displayArg).join(' ');
  const head = [
    headline(elapsedMs, result),
    invoked.includes('\n') ? `**命令**:\n${fence(invoked)}` : `**命令**: ${inlineCode(invoked)}`,
    `**目录**: ${inlineCode(directory)}`,
  ];

  return [head.join('\n'), ...outputBlocks(result)].join('\n\n');
}

/** 首行结论：成功 / 失败 / 超时，都带耗时 */
function headline(elapsedMs: number, result: LocalExecResult): string {
  if (result.timedOut) {
    return `❌ 执行超时 · 已中止 · ${formatDuration(result.timeoutMs || elapsedMs)}`;
  }
  if (result.exitCode === 0) return `✅ 执行完成 · 退出码 0 · ${formatDuration(elapsedMs)}`;
  return `❌ 执行失败 · 退出码 ${result.exitCode ?? '无'} · ${formatDuration(elapsedMs)}`;
}

/** 毫秒 → 人读的耗时（1 秒以下给毫秒，够用且不丢精度） */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1_000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

/** 输出块：stdout 有内容就不加标签；两路都有、或只有 stderr 时标明来源 */
function outputBlocks(result: LocalExecResult): string[] {
  const hasStdout = hasBody(result.stdout);
  const hasStderr = hasBody(result.stderr);
  if (!hasStdout && !hasStderr) return ['（没有输出）'];

  const blocks: string[] = [];
  if (hasStdout) {
    const body = renderStream(result.stdout);
    blocks.push(hasStderr ? `**stdout**:\n${body}` : body);
  }
  if (hasStderr) blocks.push(`**stderr**:\n${renderStream(result.stderr)}`);
  return blocks;
}

function hasBody(output: LocalExecStream): boolean {
  return output.text.trim() !== '';
}

/** 终端转义序列：颜色、光标控制、超链接等，发到 QQ 前一律去掉 */
const ANSI_ESCAPE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\)|[@-_])/g;

/** 一路输出：代码块；超长只扣中间，省略号单独占一行 */
function renderStream(output: LocalExecStream): string {
  const text = output.text.replace(ANSI_ESCAPE, '').replace(/\s+$/, '');
  return fence(clipMiddle(text));
}

/** 超长只扣中间：头尾各留一段，尾部留得更多；省略号单独占一行，不和正文粘在一起 */
function clipMiddle(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const tailLength = MAX_OUTPUT_CHARS - HEAD_OUTPUT_CHARS;
  // 切口不能落在代理对中间，否则会留下半个字符
  let headEnd = HEAD_OUTPUT_CHARS;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - tailLength;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  return `${text.slice(0, headEnd)}\n…\n${text.slice(tailStart)}`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** 代码块围栏：正文里出现更长的反引号串时自动加长，避免提前闭合 */
function fence(text: string): string {
  let ticks = '```';
  while (text.includes(ticks)) ticks += '`';
  return `${ticks}text\n${text}\n${ticks}`;
}

/** 回执里显示一个参数：含空白的用双引号包住（已经带引号的原样），执行不经过这里 */
export function displayArg(value: string): string {
  if (!/\s/.test(value)) return value;
  return value.startsWith('"') && value.endsWith('"') ? value : `"${value}"`;
}

/** 行内代码：内容里有反引号时用双反引号包住 */
function inlineCode(value: string): string {
  const ticks = value.includes('`') ? '``' : '`';
  return `${ticks}${value}${ticks}`;
}
