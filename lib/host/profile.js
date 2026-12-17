/** 宿主侧的 profile 目录解析：优先 profileContext，缺失时按安装布局探测。 */
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, resolve } from 'node:path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PLUGIN_ROOT = resolve(__dirname, '../..');
/**
 * 从插件安装路径推导 profile 目录
 *
 * 主策略：逐级向上探测 profile 标志文件（cordis.patch.yml / pnpm-workspace.yaml）。
 * Desktop profile 使用 pnpm workspace 布局（profiles/desktop/dependencies/
 * node_modules/.pnpm/<pkg>/node_modules/...），插件嵌套于多级 node_modules，
 * 仅按 node_modules 匹配会命中内层目录而返回错误位置。
 *
 * 兜底：无标志文件时按目录名判断（名为 node_modules 的目录的父目录），
 * 覆盖 CLI profile 的浅层 npm 布局与未写入过 patch 的全新 profile。
 *
 * @param baseDir - 起始目录，缺省为插件根（可注入便于测试）
 */
export function getProfileDir(baseDir = PLUGIN_ROOT) {
    // 主策略：跨过 node_modules 边界后，优先命中 cordis.patch.yml（凭据写入
    // 目标），其次 pnpm-workspace.yaml。跨越守卫是关键——插件包自身随包携带
    // cordis.patch.yml（dsh.bundle.patch 分发物）、源码 checkout 根也有同名
    // 仓库文件，二者都会让「从 PLUGIN_ROOT 起步的探测」命中插件自己；只有
    // 位于 node_modules 之上的目录才可能是拥有该插件的 profile。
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
    // 反查 profiles/*/node_modules 里指向本插件根的链接（#78；Windows 上 pnpm 用 junction，需 native realpath 才能解析）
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
/**
 * 沿目录树向上探测 profile 候选：仅接受「已经跨过至少一个名为
 * node_modules 的路径组件」之后命中的目录（兼容 Windows 分隔符与
 * pnpm 嵌套结构；dev 源码 checkout 不跨边界 → 返回 null → 环境变量引导）。
 */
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