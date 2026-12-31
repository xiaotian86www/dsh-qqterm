/**
 * `/run`、`/ls`、`/get` 远程操作本机，不经过宿主能力面与沙箱；命令由用户输入，后果由用户承担。
 * 整条命令原样交给 shell 解释。
 */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ShellRunError } from "../features/index.js";
import { errorMessage } from "../errors.js";
/** 每路输出最多收集多少字节：头尾各留一段，中间扣掉（几万字符在手机上翻不完） */
const MAX_STREAM_BYTES = 64 * 1024;
/** 头部预算：只够看出这段输出是什么，其余给尾部（结论与报错通常在末尾） */
const HEAD_STREAM_BYTES = Math.floor(MAX_STREAM_BYTES / 3);
const TAIL_STREAM_BYTES = MAX_STREAM_BYTES - HEAD_STREAM_BYTES;
const COMMAND_PROMPT = /(^|[\\/])cmd(\.exe)?$/i;
const COMMAND_PLACEHOLDER = '{command}';
/** 默认工作目录：始终是 dsh 启动目录，不跟会话工作区或运行目录走；显式 `s:<会话>` 由命令层换目录。 */
export function execRoot() {
    return resolve(process.cwd());
}
export function runLogRoot() {
    return resolve(homedir(), '.dsh-qqterm', 'run-logs');
}
/** 完全按配置取 shell，不在运行期补默认值（平台默认值由 Schema 写进配置）；空 shell 在起进程前报配置错误。 */
export function shellSpecOf(config) {
    const file = config.exec?.shell ?? '';
    return { file, args: config.exec?.shellArgs ?? [], verbatim: COMMAND_PROMPT.test(file) };
}
export function buildShellArgv(shell, command) {
    const payload = shell.verbatim ? `"${command}"` : command;
    const hasPlaceholder = shell.args.some((arg) => arg.includes(COMMAND_PLACEHOLDER));
    const expanded = shell.args.map((arg) => arg.split(COMMAND_PLACEHOLDER).join(payload));
    return hasPlaceholder ? expanded : [...expanded, payload];
}
/** 只有进程成功起来才走 resolve 路径，起不来按异常交给调用方。 */
export function runLocalCommand(shell, request) {
    if (shell.file === '')
        return Promise.reject(new ShellRunError('shell-not-configured'));
    return new Promise((resolveResult, rejectResult) => {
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
        const finish = (exitCode) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolveResult({
                exitCode,
                timedOut,
                stdout: stdout.read(),
                stderr: stderr.read(),
            });
        };
        child.stdout?.on('data', (chunk) => stdout.push(chunk));
        child.stderr?.on('data', (chunk) => stderr.push(chunk));
        child.on('error', (err) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            rejectResult(new ShellRunError('spawn-failed', errorMessage(err), { cause: err }));
        });
        child.on('close', (code) => finish(code));
    });
}
/**
 * 不等待结束的本地命令：单独成组并脱离父进程，输出重定向到独立日志文件。
 * 这样父进程（插件）被 HMR 卸载时命令仍能继续，回执只给启动结果。
 */
export function startDetachedCommand(shell, request) {
    if (shell.file === '')
        return Promise.reject(new ShellRunError('shell-not-configured'));
    return new Promise((resolveStart, rejectStart) => {
        let logFile;
        let fd;
        try {
            const log = createLogFile(request.logDir ?? runLogRoot());
            logFile = log.file;
            fd = log.fd;
            const child = spawn(shell.file, buildShellArgv(shell, request.command), {
                cwd: request.cwd,
                env: process.env,
                stdio: ['ignore', fd, fd],
                windowsHide: true,
                windowsVerbatimArguments: shell.verbatim,
                detached: true,
            });
            const openedFd = fd;
            const openedLog = logFile;
            let settled = false;
            const cleanup = () => {
                try {
                    closeSync(openedFd);
                }
                catch {
                }
                try {
                    unlinkSync(openedLog);
                }
                catch {
                }
            };
            child.once('error', (err) => {
                if (settled)
                    return;
                settled = true;
                cleanup();
                rejectStart(new ShellRunError('spawn-failed', errorMessage(err), { cause: err }));
            });
            child.once('spawn', () => {
                if (settled)
                    return;
                settled = true;
                try {
                    closeSync(openedFd);
                }
                catch {
                }
                if (child.pid === undefined) {
                    try {
                        unlinkSync(openedLog);
                    }
                    catch {
                    }
                    rejectStart(new ShellRunError('spawn-failed', '进程没有 PID'));
                    return;
                }
                child.unref();
                resolveStart({ pid: child.pid, logFile: openedLog });
            });
        }
        catch (err) {
            try {
                if (fd !== undefined)
                    closeSync(fd);
            }
            catch {
            }
            try {
                if (logFile !== undefined)
                    unlinkSync(logFile);
            }
            catch {
            }
            if (err instanceof ShellRunError)
                rejectStart(err);
            else
                rejectStart(new ShellRunError('spawn-failed', errorMessage(err), { cause: err }));
        }
    });
}
let logSequence = 0;
function createLogFile(logDir) {
    mkdirSync(logDir, { recursive: true });
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, '0')}`;
    for (let attempt = 0; attempt < 100; attempt += 1) {
        logSequence += 1;
        const file = join(logDir, `${stamp}-${process.pid}-${logSequence}.log`);
        try {
            return { file, fd: openSync(file, 'wx') };
        }
        catch (err) {
            if (err.code !== 'EEXIST')
                throw err;
        }
    }
    throw new Error('无法创建日志文件');
}
/** 只按绝对路径找 taskkill：某些环境（如测试子进程）的 PATH 是 POSIX 形态，Windows 的 spawn 无法用它查找可执行文件。 */
function windowsTaskkill() {
    const root = process.env.SystemRoot?.trim() || 'C:\\Windows';
    return join(root, 'System32', 'taskkill.exe');
}
/** 超时中止：Windows 上没有进程组，只能让 taskkill 按树杀 */
function killTree(pid) {
    if (pid === undefined)
        return;
    if (process.platform === 'win32') {
        try {
            const killer = spawn(windowsTaskkill(), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            killer.on('error', () => { });
        }
        catch {
        }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    }
    catch {
        try {
            process.kill(pid, 'SIGKILL');
        }
        catch {
        }
    }
}
function createStream() {
    const head = [];
    let headSize = 0;
    const tail = [];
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
            if (rest.length === 0)
                return;
            tail.push(rest);
            tailSize += rest.length;
            while (tailSize > TAIL_STREAM_BYTES && tail.length > 0) {
                const first = tail[0];
                if (first === undefined)
                    break;
                const excess = tailSize - TAIL_STREAM_BYTES;
                if (first.length <= excess) {
                    tail.shift();
                    tailSize -= first.length;
                }
                else {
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
function trimCutEdges(head, tail) {
    let headEnd = head.length;
    let back = 0;
    // 末尾是 UTF-8 续字节，或在回看范围内没凑齐的引导序列，就让出这半个字符
    while (headEnd > 0 && back < 3) {
        const byte = head[headEnd - 1 - back];
        if (byte === undefined)
            break;
        if ((byte & 0xc0) === 0x80) {
            back += 1;
            continue;
        }
        const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
        if (width > back + 1)
            headEnd -= back + 1;
        break;
    }
    let tailStart = 0;
    while (tailStart < 3 && tailStart < tail.length) {
        const byte = tail[tailStart];
        if (byte === undefined || (byte & 0xc0) !== 0x80)
            break;
        tailStart += 1;
    }
    return { head: head.subarray(0, headEnd), tail: tail.subarray(tailStart) };
}
/**
 * Windows 控制台按 OEM 代码页输出（中文是 GBK），直接当 UTF-8 读会出一串 U+FFFD，需回退 GBK。
 */
function decodeOutput(bytes) {
    const text = bytes.toString('utf8');
    if (!text.includes('\uFFFD'))
        return text;
    return decodeWith('gbk', bytes) ?? text;
}
function decodeWith(label, bytes) {
    try {
        const text = new TextDecoder(label).decode(bytes);
        return text.includes('\uFFFD') ? undefined : text;
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=local-exec.js.map