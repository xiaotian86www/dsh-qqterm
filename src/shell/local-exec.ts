/**
 * 本地命令执行面：`/run` 用，插件自己起进程
 *
 * `/run`、`/ls`、`/get` 是同一组扩展功能——在 QQ 里远程操作这台电脑——不经过宿主的
 * 能力面与沙箱：默认工作目录是宿主进程当前目录，显式写 `#<会话>` 时由命令层改用该会话
 * 此刻的工作目录；shell 默认取操作系统自带的那个，可在配置里换。命令是用户亲手打出来的，
 * 后果由用户承担。
 *
 * 一条命令就是一个字符串（`/run` 的单个位置参数，含空格时由用户加引号），插件不
 * 拆解它：管道、`&&`、重定向都留给 shell 在自己的命令行里解释。cmd.exe 的 `/s /c`
 * 要的是「一整段带引号的命令」，所以交给它时必须带引号并原样传递参数。
 */
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import type { QQTermConfig } from '../config.ts';
import { ShellRunError } from '../features/index.ts';
import { errorMessage } from '../errors.ts';

/** 每路输出最多收集多少字节：头尾各留一段，中间扣掉（几万字符在手机上翻不完） */
const MAX_STREAM_BYTES = 64 * 1024;
/** 头部预算：只够看出这段输出是什么，其余给尾部（结论与报错通常在末尾） */
const HEAD_STREAM_BYTES = Math.floor(MAX_STREAM_BYTES / 3);
const TAIL_STREAM_BYTES = MAX_STREAM_BYTES - HEAD_STREAM_BYTES;

export interface LocalExecStream {
  readonly text: string;
  readonly truncated: boolean;
}

export interface LocalExecResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: LocalExecStream;
  readonly stderr: LocalExecStream;
}

/** 这次执行用的 shell：可执行文件 + 参数模板（整条命令接在模板后面） */
export interface ShellSpec {
  readonly file: string;
  /** 参数模板；命令要么原位展开到 `{command}`，要么追加在末尾 */
  readonly args: readonly string[];
  /** 参数由插件自己带引号并原样传递（cmd.exe 的 `/s /c` 需要），不让 node 再包一层 */
  readonly verbatim: boolean;
}

/** 命令行解释器：它的 `/c` 收一整段命令，参数不能被 node 再转义一次 */
const COMMAND_PROMPT = /(^|[\\/])cmd(\.exe)?$/i;

const COMMAND_PLACEHOLDER = '{command}';

/**
 * 默认工作目录：不带 `#<会话>` 时 `/run` 的工作目录、`/ls`、`/get` 的相对路径基准。
 *
 * 就是宿主进程的当前目录（`process.cwd()`），不配置，也不跟会话的工作区或运行目录走：
 * 远程操作这台电脑时，人期望的基准是「dsh 启动时所在的位置」。显式写 `#<会话>` 时
 * 命令层改用该会话此刻的工作目录。
 */
export function execRoot(): string {
  return resolve(process.cwd());
}

/**
 * 这次执行用哪个 shell：完全按配置来，不在运行期补默认值。
 *
 * 平台默认值由 Schema 写进配置（看得见、改得动）；用户把它清空就是清空——这里不
 * 私自回落到平台默认，也不替用户推导参数。空 shell 在起进程前按配置错误报出来。
 */
export function shellSpecOf(config: QQTermConfig): ShellSpec {
  const file = config.exec?.shell ?? '';
  return { file, args: config.exec?.shellArgs ?? [], verbatim: COMMAND_PROMPT.test(file) };
}

/**
 * 拼出真正交给 spawn 的参数：模板在前，整条命令接在后面（或原位展开 `{command}`）。
 *
 * cmd.exe 的 `/s /c` 把后面一整段当一个字符串，所以先给它带上引号、再按原样传递
 * （`windowsVerbatimArguments`），否则 node 会再转义一层，命令里的引号就变形了；
 * 其它 shell 的 `-c` 直接就收一条命令字符串。
 */
export function buildShellArgv(shell: ShellSpec, command: string): string[] {
  const payload = shell.verbatim ? `"${command}"` : command;
  const hasPlaceholder = shell.args.some((arg) => arg.includes(COMMAND_PLACEHOLDER));
  const expanded = shell.args.map((arg) => arg.split(COMMAND_PLACEHOLDER).join(payload));
  return hasPlaceholder ? expanded : [...expanded, payload];
}

/** 跑一条命令：不抛错的路只有「进程跑起来了」，起不来按异常交给调用方 */
export function runLocalCommand(
  shell: ShellSpec,
  request: { readonly command: string; readonly cwd: string; readonly timeoutMs: number },
): Promise<LocalExecResult> {
  if (shell.file === '') return Promise.reject(new ShellRunError('shell-not-configured'));

  return new Promise<LocalExecResult>((resolveResult, rejectResult) => {
    const stdout = createStream();
    const stderr = createStream();
    let timedOut = false;
    let settled = false;

    const child = spawn(shell.file, buildShellArgv(shell, request.command), {
      cwd: request.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: shell.verbatim,
      // POSIX 上单独成组：超时才能把整棵进程树一起杀掉
      detached: process.platform !== 'win32',
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, request.timeoutMs);

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({
        exitCode,
        timedOut,
        stdout: stdout.read(),
        stderr: stderr.read(),
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectResult(new ShellRunError('spawn-failed', errorMessage(err), { cause: err }));
    });
    child.on('close', (code) => finish(code));
  });
}

/** 只按绝对路径找 taskkill：某些环境（如测试子进程）的 PATH 是 POSIX 形态，Windows 的 spawn 无法用它查找可执行文件。 */
function windowsTaskkill(): string {
  const root = process.env.SystemRoot?.trim() || 'C:\\Windows';
  return join(root, 'System32', 'taskkill.exe');
}

/** 超时中止：Windows 上没有进程组，只能让 taskkill 按树杀 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn(windowsTaskkill(), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {});
    } catch {
      // 进程可能已经自己退出了
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 同上
    }
  }
}

/**
 * 收集一路输出：头尾各留一段，中间超出预算就扣掉并标 truncated。
 *
 * 这里只做有界收集并保留真实输出的头尾片段；省略号等展示措辞不归执行面，
 * 由命令层按上限决定。切口可能落在多字节字符中间，解码前先退到完整字符。
 */
function createStream(): { push(chunk: Buffer): void; read(): LocalExecStream } {
  const head: Buffer[] = [];
  let headSize = 0;
  const tail: Buffer[] = [];
  let tailSize = 0;
  let truncated = false;

  return {
    push(chunk) {
      let rest = chunk;
      if (headSize < HEAD_STREAM_BYTES) {
        const take = Math.min(HEAD_STREAM_BYTES - headSize, rest.length);
        head.push(rest.subarray(0, take));
        headSize += take;
        rest = rest.subarray(take);
      }
      if (rest.length === 0) return;

      tail.push(rest);
      tailSize += rest.length;
      // 尾段超预算时从最前面丢：丢掉的那段就是中间被省略的部分
      while (tailSize > TAIL_STREAM_BYTES && tail.length > 0) {
        const first = tail[0];
        if (first === undefined) break;
        const excess = tailSize - TAIL_STREAM_BYTES;
        if (first.length <= excess) {
          tail.shift();
          tailSize -= first.length;
        } else {
          tail[0] = first.subarray(excess);
          tailSize -= excess;
        }
        truncated = true;
      }
    },
    read() {
      if (!truncated) {
        return { text: decodeOutput(Buffer.concat([...head, ...tail])), truncated: false };
      }
      const cut = trimCutEdges(Buffer.concat(head), Buffer.concat(tail));
      return {
        text: `${decodeOutput(cut.head)}${decodeOutput(cut.tail)}`,
        truncated: true,
      };
    },
  };
}

/** 切口落在多字节字符中间时，让出头段末尾、尾段开头的半个字符，避免解码出替换字符 */
function trimCutEdges(head: Buffer, tail: Buffer): { head: Buffer; tail: Buffer } {
  let headEnd = head.length;
  let back = 0;
  // 末尾是 UTF-8 续字节，或在回看范围内没凑齐的引导序列，就让出这半个字符
  while (headEnd > 0 && back < 3) {
    const byte = head[headEnd - 1 - back];
    if (byte === undefined) break;
    if ((byte & 0xc0) === 0x80) {
      back += 1;
      continue;
    }
    const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (width > back + 1) headEnd -= back + 1;
    break;
  }

  let tailStart = 0;
  while (tailStart < 3 && tailStart < tail.length) {
    const byte = tail[tailStart];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    tailStart += 1;
  }
  return { head: head.subarray(0, headEnd), tail: tail.subarray(tailStart) };
}

/**
 * 字节 → 文本。
 *
 * Windows 控制台按 OEM 代码页输出（中文是 GBK），直接当 UTF-8 读会出一串 U+FFFD；
 * 先按 UTF-8 解，出现替换字符再试 GBK，能解就用 GBK 的。
 */
function decodeOutput(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  if (!text.includes('\uFFFD')) return text;
  return decodeWith('gbk', bytes) ?? text;
}

function decodeWith(label: string, bytes: Buffer): string | undefined {
  try {
    const text = new TextDecoder(label).decode(bytes);
    return text.includes('\uFFFD') ? undefined : text;
  } catch {
    return undefined;
  }
}
