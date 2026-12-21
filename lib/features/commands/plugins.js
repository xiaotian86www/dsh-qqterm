import { errorText } from "../../errors.js";
import { renderPluginCheck, renderPluginList } from "./plugin-format.js";
import { ArgError, optionValue, parseArgs, usageHint } from "./args.js";
import { commandLink } from "../format/inline.js";
/** 没有可用的热重载能力时用法页不列 reload（按未知子命令回绝） */
function usageFor(reloadable) {
    return [
        '### 📖 /plugins 用法',
        '',
        '`/plugins [页码]` 列出已安装插件',
        '`/plugins install <包名> [--allow-builds=<包名,…>]` 安装插件',
        '`/plugins update <包名> [版本]` 更新插件',
        '`/plugins enable <包名>` 启用插件',
        '`/plugins disable <包名>` 停用插件',
        '`/plugins check` 立即检查插件更新',
        ...(reloadable ? ['`/plugins reload [--force]` 应用磁盘变更'] : []),
    ].join('\n');
}
const ALLOW_BUILDS_MISSING = `⚠️ --allow-builds 后要跟包名${usageHint('plugins')}`;
export function pluginsCommand({ installer, reloader, manager, sendText }) {
    return {
        name: 'plugins',
        group: '插件与帮助',
        description: '管理插件',
        get usage() {
            return usageFor(reloader?.available === true);
        },
        handler: async (cmdCtx) => {
            // 结果要回话给发命令的人；唯一私聊目标由装配处绑定
            const notify = true;
            let parsed;
            try {
                parsed = parseArgs((cmdCtx.raw ?? '').trim(), {
                    command: 'plugins',
                    options: [
                        { name: 'allow-builds', kind: 'list', missing: ALLOW_BUILDS_MISSING },
                        { name: 'force', alias: 'f' },
                    ],
                });
            }
            catch (error) {
                if (error instanceof ArgError)
                    return error.message;
                throw error;
            }
            const { words } = parsed;
            const sub = words[0] ?? '';
            try {
                if (sub === '' || sub === 'list' || /^\d+$/.test(sub)) {
                    if (installer === undefined)
                        return '⚠️ 当前 profile 没有插件管理能力';
                    const raw = sub === 'list' ? (words[1] ?? '1') : sub === '' ? '1' : sub;
                    const page = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 1;
                    return await listPage(installer, page);
                }
                if (sub === 'check') {
                    if (installer === undefined)
                        return '⚠️ 当前 profile 没有插件管理能力';
                    if (words[1] !== undefined)
                        return `⚠️ 未知参数: ${words[1]}${usageHint('plugins')}`;
                    // 检查不碰 profile，可以就地等结果，不必脱离 fiber
                    let text;
                    try {
                        text = renderPluginCheck(await installer.checkUpdates());
                    }
                    catch (err) {
                        return `❌ 检查插件更新失败: ${errorText(err)}`;
                    }
                    return text;
                }
                if (sub === 'install' || sub === 'update') {
                    if (installer === undefined)
                        return '⚠️ 当前 profile 没有插件管理能力';
                    const target = words[1];
                    if (target === undefined)
                        return `⚠️ 缺少包名${usageHint('plugins')}`;
                    const version = sub === 'update' ? words[2] : undefined;
                    const extra = sub === 'install' ? words[2] : words[3];
                    if (extra !== undefined)
                        return `⚠️ 未知参数: ${extra}${usageHint('plugins')}`;
                    const approved = sub === 'install' ? optionValue(parsed, 'allow-builds') : undefined;
                    if (sub === 'update') {
                        const info = await installer.find(target);
                        if (info === undefined || !info.installed)
                            return `⚠️ 没有这个插件: ${target}`;
                        // 本地包宿主不给 update，发出去只会多一条 already-installed
                        if (info.update !== 'registry')
                            return '⚠️ 本地安装，不能自动更新';
                    }
                    // 上一轮的结果可能还没送到：run() 会改写成 running，那一轮就再也读不到了。
                    // 必须排在回执之前，否则结论会排在这条「正在…」后面，读成它的结果。
                    await installer.announce();
                    const running = installer.pending();
                    if (running !== undefined)
                        return `⚠️ 上一个插件操作还没结束: ${running.target}`;
                    const ack = sub === 'install'
                        ? `🔄 正在安装 ${target}…`
                        : version === undefined ? `🔄 正在更新 ${target}…` : `🔄 正在更新 ${target} → ${version}…`;
                    sendText(ack);
                    installer.run({
                        action: sub,
                        target,
                        ...(sub === 'install' ? { spec: target } : {}),
                        ...(version === undefined ? {} : { version }),
                        ...(approved === undefined ? {} : { approvedBuilds: approved }),
                        ...(notify === undefined ? {} : { notify }),
                    });
                    return;
                }
                if (sub === 'enable' || sub === 'disable') {
                    if (installer === undefined)
                        return '⚠️ 当前 profile 没有插件管理能力';
                    const target = words[1];
                    if (target === undefined)
                        return `⚠️ 缺少包名${usageHint('plugins')}`;
                    if (words[2] !== undefined)
                        return `⚠️ 未知参数: ${words[2]}${usageHint('plugins')}`;
                    const enabled = sub === 'enable';
                    const info = await installer.find(target);
                    if (info === undefined || !info.installed)
                        return `⚠️ 没有这个插件: ${target}`;
                    // 快捷按钮可能被点第二次：状态已经对了就不动宿主，也不占用操作位
                    if (info.enabled === enabled)
                        return `✅ 已${enabled ? '启用' : '停用'} ${target}`;
                    await installer.announce();
                    const running = installer.pending();
                    if (running !== undefined)
                        return `⚠️ 上一个插件操作还没结束: ${running.target}`;
                    sendText(`🔄 正在${enabled ? '启用' : '停用'} ${target}…`);
                    installer.run({ action: sub, target, ...(notify === undefined ? {} : { notify }) });
                    return;
                }
                if (sub === 'reload') {
                    if (reloader === undefined || !reloader.available) {
                        return `⚠️ 不支持的子命令: \`${sub}\`${usageHint('plugins')}`;
                    }
                    // 重载会 dispose 整个 fiber，正在生成或有后台任务的会话会被一起打断；默认拦住，--force 才跳过。
                    if (optionValue(parsed, 'force') !== true) {
                        const busy = manager.busySessions();
                        if (busy.length > 0) {
                            return busyReloadText(busy);
                        }
                    }
                    // 上一轮的结论可能还没送到（新 fiber 的 ready 补发之前又收到这条命令）：
                    // run() 会把状态改写成 running，那一轮「应用了什么」就再也读不到了。
                    await reloader.announce();
                    // 先回复再调度：重载会 dispose 当前 fiber，回复必须在此之前送出
                    sendText('🔄 正在应用插件变更…');
                    reloader.run(notify);
                    return;
                }
                return `⚠️ 不支持的子命令: \`${sub}\`${usageHint('plugins')}`;
            }
            catch (err) {
                return `❌ 插件操作启动失败: ${errorText(err)}`;
            }
        },
    };
}
/** 不预检有没有插件变更：有会话在跑就先拦住并给跳过闸门的入口。 */
function busyReloadText(busy) {
    const running = busy.filter((session) => session.running).length;
    const jobs = busy.length - running;
    const reason = running === 0
        ? `${jobs} 个会话有后台任务在跑`
        : jobs === 0 ? `${running} 个会话正在生成` : `${running} 个会话正在生成，${jobs} 个会话有后台任务在跑`;
    return [
        `⚠️ 现在不能重载: ${reason}`,
        '',
        commandLink('/plugins reload --force', '强制执行'),
    ].join('\n');
}
async function listPage(installer, page) {
    const bundles = await installer.list();
    // 版本箭头来自后台检查的缓存，这里不为了列表去查 registry
    const cached = installer.updates();
    // 页码越界由渲染层夹到有效范围，这里不做二次判断
    return renderPluginList(bundles, page, cached?.versions);
}
//# sourceMappingURL=plugins.js.map