/** 供 scripts/ 下各脚本复用的命令执行与日志工具。 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function createRunner(prefix) {
  const log = (message) => console.log(`[${prefix}] ${message}`);

  const fail = (message) => {
    console.error(`[${prefix}] ${message}`);
    process.exit(1);
  };

  const quote = (value) => (/^[\w@%+=:,./\\-]+$/.test(value) ? value : `"${value}"`);

  const run = (command, args) => {
    const line = [command, ...args].map(quote).join(' ');
    log(line);
    const result = spawnSync(line, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
    if (result.status !== 0) fail(`失败：${line}`);
  };

  const capture = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
    if (result.error) fail(`${command} 无法执行：${result.error.message}`);
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim();
      fail(`${command} ${args.join(' ')} 失败${detail ? `：\n${detail}` : ''}`);
    }
    return (result.stdout ?? '').trim();
  };

  return { log, fail, run, capture };
}
