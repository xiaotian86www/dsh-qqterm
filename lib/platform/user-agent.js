import { readFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '../..');
/** 不把版本读进模块级缓存：热重载时本模块可能未被驱逐，值会停在重载前。 */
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
export function buildUserAgent() {
    return `dsh-qqterm/${pluginVersion()} (Node/${process.versions.node}; ${os.platform()})`;
}
//# sourceMappingURL=user-agent.js.map