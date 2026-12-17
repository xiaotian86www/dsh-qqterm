/** 小状态文件的 JSON 读写与原子替换：临时名带进程与随机后缀，多写者不会互相覆盖。 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { errorText } from "../features/shared/utils.js";
export function readJsonFile(path, label, logger) {
    let text;
    try {
        text = readFileSync(path, 'utf8');
    }
    catch (err) {
        if (err.code !== 'ENOENT') {
            logger?.warn(`读取${label}失败: ${errorText(err)}`);
        }
        return undefined;
    }
    try {
        return JSON.parse(text);
    }
    catch (err) {
        logger?.warn(`解析${label}失败: ${errorText(err)}`);
        return undefined;
    }
}
export function writeJsonFile(path, value, options) {
    try {
        writeJsonAtomic(path, value, options.pretty);
    }
    catch (err) {
        options.logger?.warn(`写入${options.label}失败: ${errorText(err)}`);
    }
}
export function writeJsonAtomic(path, value, pretty = false) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), 'utf8');
        renameSync(tmp, path);
    }
    catch (err) {
        try {
            unlinkSync(tmp);
        }
        catch { /* 临时文件可能没写出来 */ }
        throw err;
    }
}
//# sourceMappingURL=atomic-json.js.map