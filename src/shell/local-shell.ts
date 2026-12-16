/**
 * 本地 shell 端口的实现：把功能层的 ShellPort 接到本机进程。
 *
 * 配置在这里读取，功能层只拿命令、工作目录与超时；`root` 固定为宿主进程当前目录，
 * 不跟会话工作区走。`run` 返回实际执行的命令行，供回执如实说明跑了什么。
 */
import type { QQTermConfig } from '../config.ts';
import type { ShellPort } from '../features/shell-port.ts';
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
