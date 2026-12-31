import type { QQTermConfig } from '../config.ts';
import type { ShellPort } from '../features/index.ts';
import { buildShellArgv, execRoot, runLocalCommand, shellSpecOf, startDetachedCommand } from './local-exec.ts';

export function createShellPort(config: QQTermConfig, options: { readonly logDir?: string } = {}): ShellPort {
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
    async start(request) {
      const shell = shellSpecOf(config);
      const result = await startDetachedCommand(shell, {
        command: request.command,
        cwd: request.cwd,
        ...(options.logDir === undefined ? {} : { logDir: options.logDir }),
      });
      return {
        argv: [shell.file, ...buildShellArgv(shell, request.command)],
        pid: result.pid,
        logFile: result.logFile,
      };
    },
  };
}
