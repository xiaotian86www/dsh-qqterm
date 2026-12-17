/** 插件版本与 User-Agent：从 package.json 现读，不缓存。 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '../..');
/**
 * 插件版本号（从 package.json 现读，供 help/version 等展示真实版本）
 *
 * 不做模块级缓存：热重载时本模块可能未被驱逐，常量会停在重载前的值。
 */
export function pluginVersion() {
    try {
        const pkgPath = resolve(PLUGIN_ROOT, 'package.json');
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        return pkg.version ?? '0.0.0';
    }
    catch {
        return '0.0.0';
    }
}
/**
 * 构造 User-Agent 头
 *
 * 格式: dsh-qqterm/{version} (Node/{nodeVersion}; {platform})
 */
export function buildUserAgent() {
    return `dsh-qqterm/${pluginVersion()} (Node/${process.versions.node}; ${os.platform()})`;
}
//# sourceMappingURL=user-agent.js.map