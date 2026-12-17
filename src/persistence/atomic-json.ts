/** 小状态文件的 JSON 读写与原子替换：临时名带进程与随机后缀，多写者不会互相覆盖。 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { errorText } from '../features/shared/utils.ts';
import type { Logger } from '../types.ts';

export function readJsonFile(path: string, label: string, logger?: Logger): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger?.warn(`读取${label}失败: ${errorText(err)}`);
    }
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    logger?.warn(`解析${label}失败: ${errorText(err)}`);
    return undefined;
  }
}

export interface WriteJsonOptions {
  label: string;
  logger?: Logger;
  pretty?: boolean;
}

export function writeJsonFile(path: string, value: unknown, options: WriteJsonOptions): void {
  try {
    writeJsonAtomic(path, value, options.pretty);
  } catch (err) {
    options.logger?.warn(`写入${options.label}失败: ${errorText(err)}`);
  }
}

export function writeJsonAtomic(path: string, value: unknown, pretty = false): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* 临时文件可能没写出来 */ }
    throw err;
  }
}