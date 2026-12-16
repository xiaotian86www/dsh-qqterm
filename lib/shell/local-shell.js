import { buildShellArgv, execRoot, runLocalCommand, shellSpecOf } from "./local-exec.js";
export function createShellPort(config) {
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
//# sourceMappingURL=local-shell.js.map