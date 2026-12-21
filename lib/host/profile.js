/** 宿主侧的 profile 目录解析：优先 profileContext，缺失时按安装布局探测。 */
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, resolve } from 'node:path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '../..');
/** 从插件安装路径推导 profile 目录；baseDir 供测试注入，缺省为插件根。 */
export function getProfileDir(baseDir = PLUGIN_ROOT) {
    // 必须先跨过 node_modules 边界才探测：插件包自带 cordis.patch.yml，源码 checkout 根
    // 也有同名文件，否则从 PLUGIN_ROOT 起步会命中插件自己。优先 cordis.patch.yml
    // （凭据写入目标），其次 pnpm-workspace.yaml。
    const byPatch = findProfileAncestor(baseDir, (dir) => existsSync(resolve(dir, 'cordis.patch.yml')) ? dir : null);
    if (byPatch !== null)
        return byPatch;
    const byWorkspace = findProfileAncestor(baseDir, (dir) => existsSync(resolve(dir, 'pnpm-workspace.yaml')) ? dir : null);
    if (byWorkspace !== null)
        return byWorkspace;
    // 兜底：npm 浅层布局 / 尚未写入任何标志文件的全新 profile
    // （第一个 node_modules 目录的父目录）
    let dir = baseDir;
    for (let i = 0; i < 32; i++) {
        if (basename(dir) === 'node_modules')
            return dirname(dir);
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    // link: 安装（symlink）下插件真实路径在 node_modules 之外，正向反推必失败；
    // 反查 profiles/*/node_modules 里指向本插件根的链接（Windows 上 pnpm 用 junction，需 native realpath）。
    return findProfileBySymlink(baseDir);
}
/** 反查 symlink 命中 profile；多 profile 共享源码时优先当前进程的 profile */
function findProfileBySymlink(baseDir) {
    const home = process.env.DSH_HOME ?? resolve(os.homedir(), '.dsh');
    const profilesRoot = resolve(home, 'profiles');
    if (!existsSync(profilesRoot))
        return null;
    let realBase;
    try {
        realBase = realpathSync.native(baseDir);
    }
    catch {
        return null;
    }
    const match = (name) => {
        const linked = resolve(profilesRoot, name, 'node_modules', 'dsh-qqterm');
        try {
            return realpathSync.native(linked) === realBase ? resolve(profilesRoot, name) : null;
        }
        catch {
            return null; // 该 profile 未装本插件或链接损坏
        }
    };
    const current = currentProfileName();
    if (current !== undefined) {
        const exact = match(current);
        if (exact !== null)
            return exact;
    }
    let entries;
    try {
        entries = readdirSync(profilesRoot);
    }
    catch {
        return null;
    }
    for (const name of entries) {
        const hit = match(name);
        if (hit !== null)
            return hit;
    }
    return null;
}
/** 从进程判据解析 profile 名：Electron → desktop；argv 的 --profile 或裸子命令缩写 */
function currentProfileName() {
    if (process.versions.electron !== undefined)
        return 'desktop';
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? '';
        if (arg === '--profile') {
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith('-'))
                return next;
        }
        else if (arg.startsWith('--profile=')) {
            return arg.slice('--profile='.length);
        }
    }
    const first = argv.find((a) => !a.startsWith('-'));
    if (first !== undefined && first !== 'plugin')
        return first;
    return undefined;
}
/** 只探测已跨过 node_modules 边界的祖先目录；dev 源码 checkout 不跨边界，返回 null。 */
function findProfileAncestor(baseDir, probe) {
    let crossedNodeModules = false;
    let dir = baseDir;
    for (let i = 0; i < 32; i++) {
        if (basename(dir) === 'node_modules')
            crossedNodeModules = true;
        if (crossedNodeModules) {
            const hit = probe(dir);
            if (hit !== null)
                return hit;
        }
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return null;
}
/**
 * 当前 profile 目录
 *
 * `profileContext` 是宿主给的权威答案（含 Desktop 的 workspace 布局）；
 * 取不到时退回按安装路径探测，供单测与精简 profile 使用。
 */
export function resolveProfileDir(ctxLike) {
    try {
        const profile = ctxLike?.get?.('profileContext');
        if (profile !== undefined && typeof profile.dir === 'string' && profile.dir !== '')
            return profile.dir;
    }
    catch {
        // 服务缺失或已失效：按路径探测兜底
    }
    return getProfileDir() ?? undefined;
}
//# sourceMappingURL=profile.js.map