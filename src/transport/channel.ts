/**
 * 通道层：唯一直接调用 QQ bot 的地方，也是唯一知道「通道怎么了」的地方。
 *
 * 它提供三件事，都在这一层收口：
 *   1. 发一条已经成形的消息（带不带键盘只是同一个动作的两种形态）；
 *   2. 一次能装多少字（容量是通道事实，对上层只体现为 `capacity`）；
 *   3. 把平台异常翻译成通道语言（ChannelFault），并给出这条失败该对用户说的一句话
 *      ——整条消息一句，单张图片另有一句。
 *
 * 分类与措辞是纯函数：一条部署只有一份答案，不随建了几个连接而变，所以不挂在
 * 连接对象上。不切分、不改写内容、不重试、不判成败——那些在内容层与传输层。
 * 被动回复凭证由 reply-bot 在装饰 bot 实例时补齐，这里不感知。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { ReplyTarget } from '../types.ts';
import type { Frame } from './content.ts';
import { errorMessage } from '../shared/utils.ts';

/** QQ Bot 发送接口：只发静态 markdown（被动凭证由 reply-bot 补齐） */
export interface QQBotSender {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

/**
 * 单条消息字符上限：官方未公布字数，实测 20000 字符可完整送达，取 16000 留余量。
 * 不开放配置——上限是通道事实，换部署不该换出另一种切分行为。
 */
export const TEXT_CHUNK_LIMIT = 16_000;

/**
 * 通道语言：一次失败对这条通道意味着什么。
 *   transient    还能再试
 *   blocked      内容被拒（风控 / 拒收），重发没有意义
 *   oversize     长度超限，切分假设失效
 *   unavailable  整条通道不可用（鉴权 / 机器人下线）
 */
export type ChannelFault = 'transient' | 'blocked' | 'oversize' | 'unavailable';

/**
 * 发送方已经知道失败原因时（媒体上传、文件缺失等），直接把通道语言带在错误上，
 * 不再让分类器从码表或文案里猜。
 */
export class ChannelError extends Error {
  public readonly channelFault: ChannelFault;

  public constructor(message: string, fault: ChannelFault) {
    super(message);
    this.name = 'ChannelError';
    this.channelFault = fault;
  }
}

/** 内容类失败只写事实，不把 Web 会话当兜底；其余失败没有面向用户的措辞 */
const NOTICES: Record<ChannelFault, string | undefined> = {
  blocked: '❌ 上一条消息被 QQ 拦截，未送达。',
  oversize: '❌ 上一条消息超过长度上限，未送达。',
  transient: undefined,
  unavailable: undefined,
};

/** 这条失败该对用户说什么；没有就 undefined */
export function noticeFor(fault: ChannelFault): string | undefined {
  return NOTICES[fault];
}

/**
 * 图片自己没送到：与「上一条消息」分开说，由发起方按件讲清哪一张。
 * 键也可以来自队列的丢弃原因（过期、溢出），不在这张表里就返回 undefined，只记日志。
 */
const IMAGE_NOTICES: Readonly<Record<string, string>> = {
  blocked: '❌ 图片未送达（被 QQ 拦截）。',
  oversize: '❌ 图片未送达（超过平台上限）。',
};

/** 这张图片的失败该对用户说什么；没有就 undefined */
export function imageNotice(reason: string): string | undefined {
  return IMAGE_NOTICES[reason];
}

/** 一条连接：能装多少字、怎么发一条。失败原样抛出，由调用方分类 */
export interface Channel {
  /** 一条消息最多能装多少字符 */
  readonly capacity: number;
  /** 发一条已经成形的消息；失败原样抛出，由调用方分类 */
  send(target: ReplyTarget, frame: Frame): Promise<void>;
}

export interface ChannelOptions {
  /** 容量覆盖；生产不传，测试注入小值 */
  limit?: number;
}

/** 把 bot 包成通道层：发送只做转发，失败原样抛出 */
export function createChannel(bot: QQBotSender, options: ChannelOptions = {}): Channel {
  return {
    capacity: options.limit ?? TEXT_CHUNK_LIMIT,
    async send(target, frame) {
      if (frame.keyboard === undefined) {
        await bot.sendMarkdown(target, frame.markdown);
        return;
      }
      await bot.sendMarkdown(target, frame.markdown, { keyboard: frame.keyboard });
    },
  };
}

/** 网络类错误码：重试有意义 */
const TRANSIENT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/**
 * 「消息太长」：QQ 单聊 v2 明确的两个码，切小重发即可。
 * 文档：发送单聊消息 → 错误码 40054007 / 40054018。
 */
const TOO_LONG_CODES = new Set([40054007, 40054018]);

/**
 * 内容侧确定性拒绝：只能发替代消息告知，重发多少次都一样。
 * 40034006 消息内容违规、40054013 用户拒收消息、40054004 无好友关系。
 */
const BLOCKED_CODES = new Set([40034006, 40054004, 40054013]);

/**
 * 渠道级失效（不只是这条消息发不出去）：机器人已下线、应用权限被封。
 * 401/403 走 HTTP 状态判断，这里补业务码。
 */
const AUTH_CODES = new Set([40054016, 11253, 11254, 11265]);

/** 业务码里明确可重试的：主动消息频控、媒体转存失败、发送异常 */
const RETRY_BIZ_CODES = new Set([40034100, 40034004, 50055002]);

const TOO_LONG_RE = /(too|exceed)\w*\s*(long|length)|length\s*(limit|exceed)|超长|过长|长度\s*(超|限)|消息\s*过长/i;

/** 媒体体积超限：平台按文件大小拒收，切分与重发都改变不了结果 */
const MEDIA_OVERSIZE_RE = /(?:file|image|video|media|upload)[^.。]{0,40}(?:too large|exceed|size limit)|(?:文件|图片|视频|媒体)[^。]{0,20}(?:过大|太大|超出|超过)|(?:大小|体积)[^。]{0,10}(?:超|限)/i;

/** 媒体格式不支持：换编码才有意义，重发没有 */
const MEDIA_UNSUPPORTED_RE = /(?:unsupported|invalid|unknown)[^.。]{0,30}(?:format|file ?type|extension|mime)|(?:格式|文件类型|扩展名)[^。]{0,10}(?:不支持|不合法|错误|非法)/i;

const BLOCKED_RE = /(sensitive|violat|forbidden|blocked|risk)|审核|风控|敏感|违规|拦截|拒收/i;

/**
 * 收集错误对象里的全部数字码。
 *
 * SDK 的 ApiError 字段是 httpStatus / bizCode / bizMessage（见
 * @tencent-connect/qqbot-nodejs 的 protocol/types.ts），业务码不在 code 上；
 * 这里把 HTTP 状态与业务码一起收，谁命中都算。
 */
function numbersOf(err: unknown, depth = 0, out: number[] = []): number[] {
  if (typeof err !== 'object' || err === null || depth > 2) return out;
  const raw = err as Record<string, unknown>;
  for (const key of ['status', 'statusCode', 'httpStatus', 'code', 'errCode', 'bizCode']) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value)) out.push(value);
    else if (typeof value === 'string' && /^\d{3,5}$/.test(value)) out.push(Number(value));
  }
  const response = raw.response;
  if (typeof response === 'object' && response !== null) {
    const nested = (response as Record<string, unknown>).status;
    if (typeof nested === 'number') out.push(nested);
  }
  return numbersOf(raw.cause, depth + 1, out);
}

/** 从错误对象里取字符串错误码 */
function codeOf(err: unknown, depth = 0): string | undefined {
  if (typeof err !== 'object' || err === null || depth > 2) return undefined;
  const raw = err as Record<string, unknown>;
  const code = raw.code;
  if (typeof code === 'string' && code !== '') return code;
  return codeOf(raw.cause, depth + 1);
}

/**
 * 默认分类。
 *
 * 平台错误码来自 QQ 开放平台「发送单聊消息」错误码表（40034006 内容违规、
 * 40054007/40054018 超长、40054016 机器人下线等），字段名对齐 SDK v1.0.5 的
 * ApiError(httpStatus, bizCode)。判不准的一律落回 transient（多试一次，再排队），
 * 不会把可恢复的失败判死。
 */
export function classifyDeliveryError(err: unknown): ChannelFault {
  // 发送方已经给出判定：媒体层与文件层比码表更清楚这条失败意味着什么
  if (err instanceof ChannelError) return err.channelFault;

  const codes = numbersOf(err);

  // 先判死的：业务码比 HTTP 状态更具体（内容违规也是 400）
  if (codes.some(code => AUTH_CODES.has(code))) return 'unavailable';
  if (codes.some(code => TOO_LONG_CODES.has(code))) return 'oversize';
  if (codes.some(code => BLOCKED_CODES.has(code))) return 'blocked';

  const http = codes.find(code => code === 401 || code === 403 || code === 429 || (code >= 500 && code < 600));
  if (http === 401 || http === 403) return 'unavailable';
  if (codes.some(code => code === 429 || (code >= 500 && code < 600))) return 'transient';
  if (codes.some(code => RETRY_BIZ_CODES.has(code))) return 'transient';

  const code = codeOf(err);
  if (code !== undefined && TRANSIENT_CODES.has(code)) return 'transient';

  const message = errorMessage(err);
  if (TOO_LONG_RE.test(message)) return 'oversize';
  if (MEDIA_OVERSIZE_RE.test(message)) return 'oversize';
  if (MEDIA_UNSUPPORTED_RE.test(message)) return 'blocked';
  if (BLOCKED_RE.test(message)) return 'blocked';
  return 'transient';
}
