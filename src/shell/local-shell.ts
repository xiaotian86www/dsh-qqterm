/**
 * 本地 shell 端口的实现：把功能层的 ShellPort 接到本机进程，配置也在这里读取。
 *
 * `root` 只是默认工作目录：宿主进程当前目录，不带 `#<会话>` 时的基准；显式指定会话由
 * 命令层换目录。`run` 返回实际执行的命令行，供回执如实说明跑了什么。
 */
import type { QQTermConfig } from '../config.ts';
import type { ShellPort } from '../features/index.ts';
import { buildShellArgv, execRoot, runLocalCommand, shellSpecOf } from './local-exec.ts';

export function createShellPort(config: QQTermConfig): ShellPort {
  return {
    root: () => execRoot(),
    async run(request) {
      const shell = shellSpecOf(config);
      const result = await runLocalCommand(shell, {
        command: request.command,
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
      });
      return {
        argv: [shell.file, ...buildShellArgv(shell, request.command)],
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        stdout: result.stdout.text,
        stderr: result.stderr.text,
        stdoutTruncated: result.stdout.truncated,
        stderrTruncated: result.stderr.truncated,
      };
    },
  };
}
