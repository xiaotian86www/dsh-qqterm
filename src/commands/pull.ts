/**
 * `/pull [<会话>] [--count <条数>]` — 回放指定会话最近到达过 QQ 的内容。
 *
 * 多会话同时干活时，QQ 上会堆出好几条来源不同的消息；想再看一眼某个会话
 * 刚才发了什么，不用往上翻记录，也不必切过去。事实全从宿主现读：会话日志由
 * `sessionQuery.readSession` 给出（克隆、经回放校验），待答问题来自宿主的
 * 问答题投影——插件不留缓存，所以 Web 端看到什么，这里就拉到什么。
 *
 * 回放的是「最近还在等的东西」：本轮尚未结束时的审批 / 回答算最新一条，剩下的
 * 名额由最近几条 assistant 消息（文本与图片，连同所在轮次声明的交付文件）补齐；
 * `--count` 指定条数，最终按时间从早到晚发出。回放与首次发送走同一条出站链
 * （分片、署名、链接改写、失败入队都一致），看起来没有区别。
 *
 * 冷会话先按 `/to` 同一条路接回已获取集合（不切指针，也不新建会话）；接不回来
 * 就如实回绝。
 */
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import type { CommandDeps, SlashCommand } from './types.ts';
import { ArgError, optionValue, parseArgs } from './args.ts';
import type { CommandSpec } from './args.ts';
import { getScopePeer } from '../shared/index.ts';
import { errorMessage } from '../shared/utils.ts';
import { pickPullUnits } from '../session/pull.ts';
import { sessionTargetLabel, UNNAMED_SESSION_TITLE } from '../transport/session-source.ts';
import { resolveSessionTarget } from './sessions.ts';
import type { ReplyTarget } from '../types.ts';
import type { SessionRecord, SwitchSessionOutcome, WorkspaceGroup, WorkspaceSession } from '../session/index.ts';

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
const COUNT_MISSING = '⚠️ --count 后要跟条数 · 用法: /help pull';
const COUNT_RANGE = '⚠️ 回放条数要在 1–20 之间 · 用法: /help pull';

/** 只收一个位置参数（省略即当前会话）；`--count`（`-n`）指定条数 */
const PULL_SPEC: CommandSpec = {
  command: 'pull',
  options: [{
    name: 'count',
    alias: 'n',
    kind: 'value',
    missing: COUNT_MISSING,
    // 范围校验放在解析层：写错直接回整句提示，命令里不再重复判
    convert: (raw) => {
      const count = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new ArgError(COUNT_RANGE);
      return count;
    },
  }],
};

const NO_CURRENT = '⚠️ 当前没有会话 · 用法: /help pull';
const ONLY_ONE = '⚠️ 只能指定一个会话 · 用法: /help pull';
const NOT_FOUND = '❌ 没有匹配的会话';
const UNREADABLE = '❌ 读不到会话日志';
const EMPTY = '⚠️ 没有消息';
const STALE_APPROVAL = '❌ 这条审批不在本进程，无法回放';
const STALE_QUESTION = '❌ 这个问题不在本进程，无法回放';
const NO_REPLAY = '❌ 回放失败：出站通道不可用';
const REOPEN_FAILED = '❌ 回放失败：会话没接回来';

/** 命令上下文里的投递目标：SDK 通常已注入，缺失时按当前私聊补 */
function replyTargetOf(cmdCtx: SlashCommandHandlerContext, peerId: string): ReplyTarget {
  const injected = (cmdCtx as unknown as { replyTarget?: ReplyTarget }).replyTarget;
  return injected ?? { scope: 'c2c', targetId: peerId };
}

/** 把分组列表摊平成可解析的会话清单 */
function flattenGroups(groups: readonly WorkspaceGroup[]): WorkspaceSession[] {
  const seen = new Set<string>();
  const out: WorkspaceSession[] = [];
  for (const group of groups) {
    for (const session of group.sessions) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      out.push(session);
    }
  }
  return out;
}

/** 接回失败：冷会话只报原因，不新建、不替人取消归档 */
function openFailure(outcome: SwitchSessionOutcome): string {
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

export function pullCommand({ manager, replay, logger }: CommandDeps): SlashCommand {
  return {
    name: 'pull',
    scope: 'c2c',
    description: '回放最近内容',
    usage: USAGE,
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const replyTarget = replyTargetOf(cmdCtx, peerId);

      let words: string[];
      let count: number;
      try {
        const parsed = parseArgs(cmdCtx.command?.raw ?? '', PULL_SPEC);
        words = parsed.words;
        count = optionValue<number>(parsed, 'count') ?? 1;
      } catch (err) {
        if (err instanceof ArgError) return err.message;
        throw err;
      }
      if (words.length > 1) return ONLY_ONE;

      let sessionId: string;
      // 冷会话的标题只在列表里拿得到（读日志前还没有记录），先留着给空回执用
      let titleHint: string | undefined;
      const targetArg = words[0];
      if (targetArg === undefined) {
        const current = manager.currentSessionId();
        if (current === undefined) return NO_CURRENT;
        sessionId = current;
      } else {
        let target: WorkspaceSession | undefined;
        try {
          const groups = await manager.listWorkspaceGroups(scope, peerId);
          const resolved = resolveSessionTarget(flattenGroups(groups), targetArg);
          if (resolved.ok) target = resolved.entry;
        } catch (err) {
          logger?.warn(`/pull 列举会话失败: ${errorMessage(err)}`);
        }
        if (target === undefined) {
          // 列表里没有时允许直接给完整 id：存在性交给下面的日志读取判定
          const candidate = targetArg.replace(/^#/, '');
          if (candidate.length < 4) return `${NOT_FOUND}: ${targetArg}`;
          sessionId = candidate;
        } else {
          sessionId = target.id;
          titleHint = target.title;
        }
      }

      let snapshot;
      try {
        snapshot = await manager.pullSnapshot(sessionId);
      } catch (err) {
        logger?.warn(`/pull 读取会话日志失败 sessionId=${sessionId}: ${errorMessage(err)}`);
        return UNREADABLE;
      }
      if (snapshot === undefined) return UNREADABLE;

      const units = pickPullUnits(snapshot, count);
      if (units.length === 0) {
        const title = manager.sessionTitle(sessionId) || titleHint || UNNAMED_SESSION_TITLE;
        return `${EMPTY} · ${sessionTargetLabel(sessionId, title)}`;
      }

      // 冷会话先接回已获取集合：回放要一条能拿到 replyTarget 的记录，也顺带
      // 让之后的输出继续回到 QQ。接不回来只报原因。
      let record: SessionRecord | undefined = manager.findBySessionId(sessionId);
      if (record === undefined) {
        let opened: SwitchSessionOutcome;
        try {
          opened = await manager.switchSession(
            scope,
            peerId,
            sessionId,
            cmdCtx.message.senderId ?? peerId,
            replyTarget,
            { openOnly: true },
          );
        } catch (err) {
          logger?.warn(`/pull 接回会话失败 sessionId=${sessionId}: ${errorMessage(err)}`);
          return `❌ 回放失败：${errorMessage(err)}`;
        }
        if (!opened.ok) return openFailure(opened);
        record = manager.findBySessionId(sessionId);
        if (record === undefined) return REOPEN_FAILED;
      }

      try {
        // 按时间顺序逐条交给同一条出站链；await 保证上一条排进发送链后再放下一条
        for (const unit of units) {
          switch (unit.kind) {
            case 'approval': {
              const channel = manager.approvalChannel;
              if (channel === undefined) return STALE_APPROVAL;
              if ((await channel.replayPending(sessionId, record.replyTarget)) === 'absent') {
                return STALE_APPROVAL;
              }
              break;
            }
            case 'question': {
              const channel = manager.questionChannel;
              if (channel === undefined) return STALE_QUESTION;
              if ((await channel.replayPending(sessionId, record.replyTarget)) === 'absent') {
                return STALE_QUESTION;
              }
              break;
            }
            case 'message': {
              if (replay === undefined) return NO_REPLAY;
              await replay.replayDelivery(record, { content: unit.content, files: unit.files });
              break;
            }
          }
        }
      } catch (err) {
        logger?.error(`/pull 回放失败 sessionId=${sessionId}: ${errorMessage(err)}`);
        return `❌ 回放失败：${errorMessage(err)}`;
      }
      // 回放出去的内容本身就是回复，不再追加一行回执
      return { kind: 'noop' as const };
    },
  };
}
