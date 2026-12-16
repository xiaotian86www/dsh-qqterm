/**
 * 本地 shell 端口 — 功能层定义，shell 层实现。
 *
 * `/diff`、`/get`、`/ls`、`/run` 是 QQ 通道自己的扩展能力：根目录与起进程都在
 * 功能层之外。命令只拿这个接口给出的事实，不 import 进程实现。
 */
export interface ShellRunRequest {
  /** 整条命令原样交给 shell */
  readonly command: string;
  /** 这次执行的工作目录 */
  readonly cwd: string;
  readonly timeoutMs: number;
}

/** 一次本地 shell 执行的结果；执行目录就是请求里的 cwd，不重复返回 */
export interface ShellRunResult {
  /** 实际执行的命令行：shell 可执行文件与参数 */
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** 收集时超过上限被裁剪过；展示怎么截断、怎么措辞归命令层 */
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

/** shell 层只回错误码与原始原因；面向用户的文案由命令层决定 */
export type ShellRunErrorCode = 'shell-not-configured' | 'spawn-failed';

export class ShellRunError extends Error {
  readonly code: ShellRunErrorCode;

  constructor(code: ShellRunErrorCode, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = 'ShellRunError';
    this.code = code;
  }
}

export interface ShellPort {
  /** `/run` 的工作目录，`/ls`、`/get` 与路径模式 `/diff` 的相对路径基准 */
  root(): string;
  /** 起一条本地 shell 命令；起不来按 {@link ShellRunError} 抛给调用方 */
  run(request: ShellRunRequest): Promise<ShellRunResult>;
}
