/**
 * 只读 git 执行器 —— `/diff` 与会话改动清单共用。
 *
 * 插件自己起进程（与 `/run`、`/ls`、`/get` 同一组扩展功能）：参数数组、不走 shell，
 * 输出只收集不写盘。超时、没装 git、目录不可用都返回失败结果而不抛错：调用方按
 * 「没有 git / 不是仓库」降级，不把异常带进消息路径。
 */
import { spawn } from 'node:child_process';
/** 本机 git 毫秒级返回；挂住说明目录不可用 */
export const GIT_TIMEOUT_MS = 5_000;
/** 单条命令最多收这么多字符；超出的部分丢弃（status 一般远小于此） */
const GIT_MAX_BYTES = 1_000_000;
/**
 * 在 `cwd` 里跑一条只读 git 命令。
 *
 * 环境里关掉凭据提示与可选锁：只读命令不该在后台等用户输入，也不该和别的 git
 * 进程争 index.lock。stdout 只保留前 {@link GIT_MAX_BYTES} 个字符，避免异常输出
 * 把进程内存吃满。
 */
export const runGit = (args, cwd) => new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let failed = false;
    let settled = false;
    let exitCode = null;
    let timer;
    const finish = () => {
        if (settled)
            return;
        settled = true;
        if (timer !== undefined)
            clearTimeout(timer);
        resolve({ code: exitCode, stdout, stderr, timedOut, failed });
    };
    let child;
    try {
        child = spawn('git', [...args], {
            cwd,
            windowsHide: true,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    }
    catch {
        failed = true;
        finish();
        return;
    }
    timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
    }, GIT_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
        if (stdout.length < GIT_MAX_BYTES)
            stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
        if (stderr.length < GIT_MAX_BYTES)
            stderr += chunk.toString('utf8');
    });
    child.on('error', () => {
        failed = true;
        finish();
    });
    child.on('close', (code) => {
        exitCode = code;
        finish();
    });
});
//# sourceMappingURL=git.js.map