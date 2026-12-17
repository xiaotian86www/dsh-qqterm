import { ArgError, optionValue, parseArgs, usageHint } from "./args.js";
import { errorMessage } from "../shared/utils.js";
import { pickPullUnits } from "../session/pull.js";
import { sessionTargetLabel, UNNAMED_SESSION_TITLE } from "../session-source.js";
const USAGE = [
    '### 📖 /pull 用法',
    '',
    '`/pull` 回放当前会话最近一条消息',
    '`/pull <会话>` 回放指定会话：id 用 /sessions 里的 8 位短 id',
    '`/pull --count <条数>` 回放最近多条消息（1–20，`-n` 同义）',
    '',
    '会话在等审批或回答时，这条审批 / 问题算最新一条，排在回放末尾',
    '已经发过的图片与交付文件一起回放，文件在正文之后；多条按时间从早到晚发',
    '回放别的会话不会切换当前会话',
].join('\n');
/** 一次最多回放多少条：再多也翻不完，平台还会限流 */
const MAX_COUNT = 20;
const COUNT_MISSING = `⚠️ --count 后要跟条数${usageHint('pull')}`;
const COUNT_RANGE = `⚠️ 回放条数要在 1–20 之间${usageHint('pull')}`;
/** 只收一个位置参数（省略即当前会话）；`--count`（`-n`）指定条数 */
const PULL_SPEC = {
    command: 'pull',
    options: [{
            name: 'count',
            alias: 'n',
            kind: 'value',
            missing: COUNT_MISSING,
            // 范围校验放在解析层：写错直接回整句提示，命令里不再重复判
            convert: (raw) => {
                const count = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
                if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT)
                    throw new ArgError(COUNT_RANGE);
                return count;
            },
        }],
};
const NO_CURRENT = `⚠️ 当前没有会话${usageHint('pull')}`;
const ONLY_ONE = `⚠️ 只能指定一个会话${usageHint('pull')}`;
const NOT_FOUND = '❌ 没有匹配的会话';
const UNREADABLE = '❌ 读不到会话日志';
const EMPTY = '⚠️ 没有消息';
const STALE_APPROVAL = '❌ 这条审批不在本进程，无法回放';
const STALE_QUESTION = '❌ 这个问题不在本进程，无法回放';
const NO_REPLAY = '❌ 回放失败：出站通道不可用';
/** 接回失败：冷会话只报原因，不新建、不替人取消归档 */
function openFailure(outcome) {
    switch (outcome.reason) {
        case 'archived':
            return '❌ 会话已归档';
        case 'locked':
            return '❌ 回放失败：会话被占用';
        case 'not-found':
            return '❌ 回放失败：会话不存在';
        default: {
            const detail = outcome.message ?? outcome.reason;
            return detail === undefined ? '❌ 回放失败' : `❌ 回放失败：${detail}`;
        }
    }
}
export function pullCommand({ manager, replay, logger }) {
    return {
        name: 'pull',
        scope: 'c2c',
        description: '回放最近内容',
        usage: USAGE,
        handler: async (cmdCtx) => {
            let words;
            let count;
            try {
                const parsed = parseArgs(cmdCtx.raw ?? '', PULL_SPEC);
                words = parsed.words;
                count = optionValue(parsed, 'count') ?? 1;
            }
            catch (err) {
                if (err instanceof ArgError)
                    return err.message;
                throw err;
            }
            if (words.length > 1)
                return ONLY_ONE;
            let sessionId;
            // 冷会话的标题只在列表里拿得到（读日志前还没有记录），先留着给空回执用
            let titleHint;
            const targetArg = words[0];
            if (targetArg === undefined) {
                const current = manager.currentSessionId();
                if (current === undefined)
                    return NO_CURRENT;
                sessionId = current;
            }
            else {
                // 列表里没有时允许直接给 id 前缀：存在性交给下面的日志读取判定
                const resolved = await manager.resolveSessionTarget(targetArg, { acceptUnlisted: 'any' });
                if (!resolved.ok)
                    return `${NOT_FOUND}: ${targetArg}`;
                const target = { id: resolved.target.sessionId };
                await manager.fillSessionTitles([target]);
                sessionId = target.id;
                titleHint = target.title;
            }
            let snapshot;
            try {
                snapshot = await manager.pullSnapshot(sessionId);
            }
            catch (err) {
                logger?.warn(`/pull 读取会话日志失败 sessionId=${sessionId}: ${errorMessage(err)}`);
                return UNREADABLE;
            }
            if (snapshot === undefined)
                return UNREADABLE;
            const units = pickPullUnits(snapshot, count);
            if (units.length === 0) {
                const title = manager.sessionTitle(sessionId) || titleHint || UNNAMED_SESSION_TITLE;
                return `${EMPTY} · ${sessionTargetLabel(sessionId, title)}`;
            }
            // 冷会话先接回已获取集合：回放要一条拿到记录才能继续，也顺带
            // 让之后的输出继续回到 QQ。接不回来只报原因。
            const attached = await manager.ensureSessionAttached(sessionId, { verb: '回放' });
            if (!attached.ok)
                return openFailure(attached);
            const record = attached.record;
            try {
                // 按时间顺序逐条交给同一条出站链；await 保证上一条排进发送链后再放下一条
                for (const unit of units) {
                    switch (unit.kind) {
                        case 'approval': {
                            if (!manager.replayApproval(sessionId))
                                return STALE_APPROVAL;
                            break;
                        }
                        case 'question': {
                            if (!manager.replayQuestion(sessionId))
                                return STALE_QUESTION;
                            break;
                        }
                        case 'message': {
                            if (replay === undefined)
                                return NO_REPLAY;
                            await replay.replayDelivery(record, { content: unit.content, files: unit.files });
                            break;
                        }
                    }
                }
            }
            catch (err) {
                logger?.error(`/pull 回放失败 sessionId=${sessionId}: ${errorMessage(err)}`);
                return `❌ 回放失败：${errorMessage(err)}`;
            }
            // 回放出去的内容本身就是回复，不再追加一行回执
            return;
        },
    };
}
//# sourceMappingURL=pull.js.map