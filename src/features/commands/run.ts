import type { CommandDeps, SlashCommand } from './types.ts';
import type { Logger } from '../../types.ts';
import { ArgError, optionValue, parseArgs, parseRest, usageHint } from './args.ts';
import type { CommandArgs, CommandSpec } from './args.ts';
import { errorMessage } from '../../errors.ts';
import { ShellRunError, type ShellRunResult, type ShellStartResult } from '../shell-port.ts';
import { resolveSessionDirectory, takeSessionPrefix } from './session-cwd.ts';
import { commandLinkRaw } from '../format/inline.ts';

/** 默认超时：够跑构建与测试，又不至于让一句命令挂到说不出话 */
const DEFAULT_TIMEOUT_MS = 120_000;
/** 插件自己的上限：再长就不如挂后台，也免得一条消息占住整轮 */
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 3_000;
/** 头部占比：只够看出输出是什么，其余给尾部（结论与报错通常在末尾） */
const HEAD_OUTPUT_CHARS = Math.floor(MAX_OUTPUT_CHARS / 3);

const USAGE = [
  '### 📖 /run 用法',
  '',
  '`/run <命令>` 在当前目录执行，默认 120 秒超时',
  '`/run s:<会话> -- <命令>` 在该会话的工作目录执行，会话目标写在最前',
  '`/run --timeout <秒> <命令>` 改超时（1–600 秒，`-t` 同义）',
  '`/run --background <命令>` 不等待命令结束，后台继续运行，输出写入日志（`-b` 同义）',
  '',
  '整条命令写在 `--` 之后，原样交给 shell，例如 `/run -- cd /d D:\\source && dir`',
  '整条用引号包起来也一样，例如 `/run "cd /d D:\\source && dir"`；多出来的词按参数错误回绝',
  '`--` 之前只放参数；命令自己带 `-` 开头的参数时，写在 `--` 之后',
  '默认目录 = dsh 进程启动时所在的位置；写 `s:<会话>` 时用该会话的工作目录；shell 用操作系统自带的，可在 `exec` 配置里换',
].join('\n');

export interface RunRequest {
  readonly command: string;
  readonly timeoutMs: number;
  /** 只启动不等待，输出写到独立日志文件；不能和 timeoutMs 同时成立 */
  readonly background?: boolean;
  /** 开头指定的会话目标（带 `s:`）；不写时在宿主进程当前目录执行 */
  readonly session?: string;
}

export type RunParse =
  | { ok: true; request: RunRequest }
  | { ok: false; text: string };

const MISSING_COMMAND = `⚠️ 缺少要执行的命令${usageHint('run')}`;
const TIMEOUT_MISSING = `⚠️ --timeout 后要跟秒数${usageHint('run')}`;
const EXTRA_WORDS = `⚠️ 只能给一条命令 · 有空格就用引号包起来，或写到 -- 之后${usageHint('run')}`;
const TIMEOUT_RANGE = `⚠️ 超时秒数要在 1–600 之间${usageHint('run')}`;
const BACKGROUND_TIMEOUT = `⚠️ --background 不能和 --timeout 同时用${usageHint('run')}`;

const RUN_SPEC: CommandSpec = {
  command: 'run',
  terminator: true,
  options: [
    {
      name: 'timeout',
      alias: 't',
      kind: 'value',
      missing: TIMEOUT_MISSING,
      convert: (raw) => {
        const timeoutMs = /^\d+$/.test(raw) ? Number(raw) * 1_000 : Number.NaN;
        if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MAX_TIMEOUT_MS) {
          throw new ArgError(TIMEOUT_RANGE);
        }
        return timeoutMs;
      },
    },
    { name: 'background', alias: 'b' },
  ],
};

export function runCommand({ manager, shell, logger }: CommandDeps): SlashCommand {
  return {
    name: 'run',
    group: '文件与执行',
    description: '执行本地命令',
    usage: USAGE,
    handler: async (cmdCtx) => {
      const parsed = parseRunArgs(cmdCtx.raw ?? '');
      if (!parsed.ok) return parsed.text;

      let cwd = shell.root();
      if (parsed.request.session !== undefined) {
        const resolved = await resolveSessionDirectory(manager, parsed.request.session, logger, 'run');
        if (!resolved.ok) return resolved.text;
        cwd = resolved.directory;
      }
      const text = await execute(shell, parsed.request, cwd, logger);

      return text;
    },
  };
}

export function parseRunArgs(raw: string): RunParse {
  const prefix = takeSessionPrefix(raw);
  const scoped = prefix === undefined ? undefined : { target: prefix.target };
  const rest = prefix === undefined ? raw : prefix.rest;
  if (prefix !== undefined && parseRest(rest) === '') return { ok: false, text: MISSING_COMMAND };

  let parsed: CommandArgs;
  try {
    parsed = parseArgs(rest, RUN_SPEC);
  } catch (error) {
    if (error instanceof ArgError) return { ok: false, text: error.message };
    throw error;
  }

  const timeoutMs = optionValue<number>(parsed, 'timeout') ?? DEFAULT_TIMEOUT_MS;
  const background = optionValue<boolean>(parsed, 'background') === true;
  if (background && parsed.options.timeout !== undefined) return { ok: false, text: BACKGROUND_TIMEOUT };
  const requestOf = (command: string): RunRequest => ({
    command,
    timeoutMs,
    ...(background ? { background: true } : {}),
    ...(scoped === undefined ? {} : { session: scoped.target }),
  });

  if (parsed.rest !== undefined) {
    if (parsed.words.length > 0) return { ok: false, text: EXTRA_WORDS };
    const command = parseRest(parsed.rest);
    if (command === '') return { ok: false, text: MISSING_COMMAND };
    return { ok: true, request: requestOf(command) };
  }

  const [command] = parsed.words;
  if (command === undefined) return { ok: false, text: MISSING_COMMAND };
  if (parsed.words.length > 1) return { ok: false, text: EXTRA_WORDS };
  return { ok: true, request: requestOf(command) };
}

async function execute(
  shell: CommandDeps['shell'],
  request: RunRequest,
  cwd: string,
  logger: Logger | undefined,
): Promise<string> {
  if (request.background === true) {
    try {
      const started = await shell.start({ command: request.command, cwd });
      return renderBackground(started, cwd);
    } catch (err) {
      logger?.warn(`/run 后台启动失败: ${errorMessage(err)}`);
      return runFailureText(err);
    }
  }
  const started = Date.now();
  let outcome: ShellRunResult;
  try {
    outcome = await shell.run({
      command: request.command,
      cwd,
      timeoutMs: request.timeoutMs,
    });
  } catch (err) {
    logger?.warn(`/run 执行失败: ${errorMessage(err)}`);
    return runFailureText(err);
  }
  const elapsed = Date.now() - started;

  return renderRun(outcome, elapsed, cwd, request.timeoutMs);
}

function renderBackground(outcome: ShellStartResult, directory: string): string {
  const invoked = outcome.argv.map(displayArg).join(' ');
  return [
    `✅ 已在后台启动 · PID ${outcome.pid}`,
    invoked.includes('\n') ? `**命令**:\n${fence(invoked)}` : `**命令**: ${inlineCode(invoked)}`,
    `**目录**: ${inlineCode(directory)}`,
    `**日志**: ${commandLinkRaw(`/get ${outcome.logFile}`, outcome.logFile)}`,
  ].join('\n');
}

function runFailureText(err: unknown): string {
  if (err instanceof ShellRunError && err.code === 'shell-not-configured') {
    return '❌ 执行失败: 没有配置 shell';
  }
  return `❌ 执行失败: ${errorMessage(err)}`;
}

function renderRun(outcome: ShellRunResult, elapsedMs: number, directory: string, timeoutMs: number): string {
  const invoked = outcome.argv.map(displayArg).join(' ');
  const head = [
    headline(elapsedMs, outcome, timeoutMs),
    invoked.includes('\n') ? `**命令**:\n${fence(invoked)}` : `**命令**: ${inlineCode(invoked)}`,
    `**目录**: ${inlineCode(directory)}`,
  ];

  return [head.join('\n'), ...outputBlocks(outcome)].join('\n\n');
}

function headline(elapsedMs: number, result: ShellRunResult, timeoutMs: number): string {
  if (result.timedOut) {
    return `❌ 执行超时 · 已中止 · ${formatDuration(timeoutMs || elapsedMs)}`;
  }
  if (result.exitCode === 0) return `✅ 执行完成 · 退出码 0 · ${formatDuration(elapsedMs)}`;
  return `❌ 执行失败 · 退出码 ${result.exitCode ?? '无'} · ${formatDuration(elapsedMs)}`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1_000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

function outputBlocks(result: ShellRunResult): string[] {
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

function hasBody(output: string): boolean {
  return output.trim() !== '';
}

/** 颜色、光标控制、超链接等转义序列发到 QQ 前一律去掉 */
const ANSI_ESCAPE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\)|[@-_])/g;

function renderStream(output: string): string {
  const text = output.replace(ANSI_ESCAPE, '').replace(/\s+$/, '');
  return fence(clipMiddle(text));
}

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

/** 只用于回执显示，不是 shell 转义；含空白的用双引号包住 */
export function displayArg(value: string): string {
  if (!/\s/.test(value)) return value;
  return value.startsWith('"') && value.endsWith('"') ? value : `"${value}"`;
}

function inlineCode(value: string): string {
  const ticks = value.includes('`') ? '``' : '`';
  return `${ticks}${value}${ticks}`;
}
