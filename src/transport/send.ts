/**
 * 发送端口 —— 出站只在这里组装成三条路径。
 *
 * 三条路径共用同一套「规整标签 → 分片 → 平台投递」（delivery.ts），差别只在选项：
 *   assistant 正文 / 工具结果 / 轮次失败 / 交付物提示 → session()
 *   （非当前会话署名 + 逐片过 Outbox：同会话保序、瞬时失败入队）
 *   命令回复 / 启动公告 / 兜底提示 → text()
 *   （不署名、不入队，网络类失败重试一次后抛给调用方）
 *   提问 / 审批 / 重试 / 确认卡片 → card()
 *   （带键盘发；给了纯文本兜底就再发一遍，没给就直接抛）
 *
 * 平台层（platform.ts）只有两个动作：发一条 markdown、发一条带键盘的 markdown；
 * 切分与失败处理都在它上面的发送层（delivery.ts），这里只做装配。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { Logger, ReplyTarget } from '../types.ts';
import { createPlatform, type QQBotSender } from './platform.ts';
import { createDelivery, TEXT_CHUNK_LIMIT } from './delivery.ts';
import { Outbox } from './outbox.ts';
import { decorateSessionMessage } from './session-source.ts';

/** QQ Bot 发送接口：只发静态 markdown（被动凭证由 reply-bot 补齐） */
export type { QQBotSender } from './platform.ts';

/** 署名要用到的会话视图：不依赖 SessionManager，测试可直接给假实现 */
export interface SessionView {
  isCurrent(sessionId: string): boolean;
  titleOf(sessionId: string): string | undefined;
  canArchive(): boolean;
  /** 部署有跨会话引用（sessionReferenceResolver）时才给「引用」入口 */
  canReference?(): boolean;
}

/**
 * 「发一条文本到目标」的最小形状：入站兜底、公告这类只有一句话的路径只需要它。
 * 与 Sender.text 同一实现，保证分片与网络类重试只有一份。
 */
export type SendText = (target: ReplyTarget, body: string) => Promise<void>;

/** 渠道发送端口：出站路径只认这七个方法 */
export interface Sender {
  /** 一次性消息：分片后逐条发，网络类失败重试一次；不署名、不入队 */
  text(target: ReplyTarget, body: string): Promise<void>;
  /** 会话输出：非当前会话署名，分片后交给 Outbox（失败入队、同会话保序） */
  session(sessionId: string, target: ReplyTarget, body: string, tag: string): Promise<void>;
  /** 交互卡片：先带键盘发，失败且给了 fallbackBody 时改发纯文本 */
  card(target: ReplyTarget, body: string, keyboard: InlineKeyboard, fallbackBody?: string): Promise<void>;
  /** 非当前会话：来源头 + 尾部动作行；当前会话原样返回 */
  decorate(sessionId: string, body: string): string;
  /** 网络恢复：按会话补发积压 */
  flush(): Promise<void>;
  /** 渠道失效：丢掉积压 */
  clear(): void;
  hasPending(sessionId?: string): boolean;
}

/** 通道只需要「发卡片」和「发提示」，测试可以只实现这两个 */
export type ChannelSender = Pick<Sender, 'text' | 'card'>;

/**
 * 分片发送（命令回复 / 公告共用）：与 Sender.text 同一条路径，
 * 只是命令层拿不到 Sender（SDK 只注入 bot 与 replyTarget），这里直接从 bot 组一个。
 */
export async function sendChunkedText(
  bot: QQBotSender,
  target: ReplyTarget,
  body: string,
  limit: number = TEXT_CHUNK_LIMIT,
): Promise<void> {
  if (body === '') return;
  await createDelivery(createPlatform(bot), { limit }).markdown(target, body);
}

export interface CreateSenderOptions {
  bot: QQBotSender;
  /** 分片上限；生产不传，测试注入小值 */
  limit?: number;
  logger: Logger;
  sessions: SessionView;
  /** 失败队列：bootstrap 创建（渠道失效回调要同时释放会话），测试可自建 */
  outbox: Outbox;
}

/** 组装发送端口：持有平台层、切分上限、会话视图与失败队列 */
export function createSender(options: CreateSenderOptions): Sender {
  const { bot, logger, sessions, outbox } = options;
  const limit = options.limit ?? TEXT_CHUNK_LIMIT;

  const decorate = (sessionId: string, body: string): string => (sessions.isCurrent(sessionId)
    ? body
    : decorateSessionMessage(
      body,
      sessionId,
      sessions.titleOf(sessionId),
      sessions.canArchive(),
      sessions.canReference?.() ?? false,
    ));

  const delivery = createDelivery(createPlatform(bot), {
    limit,
    logger,
    outbox,
    decorate,
  });

  return {
    text: (target, body) => delivery.markdown(target, body),
    session: (sessionId, target, body, tag) => delivery.markdown(target, body, { sessionId, tag }),
    card: (target, body, keyboard, fallbackBody) => delivery.keyboard(target, body, keyboard, fallbackBody),
    decorate,
    flush: () => outbox.flush(),
    clear: () => outbox.clear(),
    hasPending: (sessionId?: string) => outbox.hasPending(sessionId),
  };
}
