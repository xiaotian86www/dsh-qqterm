// PlatformPort：唯一直接调用 QQ bot 的地方；目标在创建时绑定，调用点只交一帧。
// 平台层只发帧、只翻译异常，不切分、不改写、不重试、不判成败；身份校验也收在这里。
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { ReplyTarget } from '../types.ts';
import { errorMessage, isOwner } from '../features/shared/utils.ts';
import type { Frame } from './content.ts';
import type { DropReason } from '../features/ports.ts';

export interface QQBotSender {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

// 官方未公布字数：实测 20000 字符可完整送达，取 16000 留余量；不开放配置，上限是通道事实。
export const TEXT_CHUNK_LIMIT = 16_000;

// 通道语言：transient 还能再试；blocked / oversize 重发没有意义；unavailable 整条通道不可用。
export type ChannelFault = Exclude<DropReason, 'expired' | 'overflow'>;

export class ChannelError extends Error {
  public readonly channelFault: ChannelFault;

  public constructor(message: string, fault: ChannelFault) {
    super(message);
    this.name = 'ChannelError';
    this.channelFault = fault;
  }
}

const NOTICES: Record<ChannelFault, string | undefined> = {
  blocked: '❌ 上一条消息被 QQ 拦截，未送达。',
  oversize: '❌ 上一条消息超过长度上限，未送达。',
  transient: undefined,
  unavailable: undefined,
};

export function noticeFor(fault: ChannelFault): string | undefined {
  return NOTICES[fault];
}

const IMAGE_NOTICES: Readonly<Record<string, string>> = {
  blocked: '❌ 图片未送达（被 QQ 拦截）。',
  oversize: '❌ 图片未送达（超过平台上限）。',
};

export function imageNotice(reason: string): string | undefined {
  return IMAGE_NOTICES[reason];
}

/** 帧里没有目标：发给谁由适配器在创建时绑定。 */
export interface PlatformPort {
  readonly capacity: number;
  send(frame: Frame): Promise<void>;
  /** 点击者校验：只有绑定用户能驱动交互 */
  isOwner(clicker: string | undefined): boolean;
}

export interface PlatformPortOptions {
  /** 唯一绑定用户；群消息在接入层拦掉，这里只发 C2C */
  owner: string;
  limit?: number;
}

export function createPlatformPort(bot: QQBotSender, options: PlatformPortOptions): PlatformPort {
  const target: ReplyTarget = { scope: 'c2c', targetId: options.owner };
  return {
    capacity: options.limit ?? TEXT_CHUNK_LIMIT,
    async send(frame) {
      if (frame.keyboard === undefined) {
        await bot.sendMarkdown(target, frame.markdown);
        return;
      }
      await bot.sendMarkdown(target, frame.markdown, { keyboard: frame.keyboard });
    },
    isOwner: (clicker) => isOwner(options.owner, clicker),
  };
}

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

// QQ 单聊 v2 的超长码：40054007 / 40054018，切小重发即可。
const TOO_LONG_CODES = new Set([40054007, 40054018]);

const BLOCKED_CODES = new Set([40034006, 40054004, 40054013]);

const AUTH_CODES = new Set([40054016, 11253, 11254, 11265]);

const RETRY_BIZ_CODES = new Set([40034100, 40034004, 50055002]);

const TOO_LONG_RE = /(too|exceed)\w*\s*(long|length)|length\s*(limit|exceed)|超长|过长|长度\s*(超|限)|消息\s*过长/i;

const MEDIA_OVERSIZE_RE = /(?:file|image|video|media|upload)[^.。]{0,40}(?:too large|exceed|size limit)|(?:文件|图片|视频|媒体)[^。]{0,20}(?:过大|太大|超出|超过)|(?:大小|体积)[^。]{0,10}(?:超|限)/i;

const MEDIA_UNSUPPORTED_RE = /(?:unsupported|invalid|unknown)[^.。]{0,30}(?:format|file ?type|extension|mime)|(?:格式|文件类型|扩展名)[^。]{0,10}(?:不支持|不合法|错误|非法)/i;

const BLOCKED_RE = /(sensitive|violat|forbidden|blocked|risk)|审核|风控|敏感|违规|拦截|拒收/i;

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

function codeOf(err: unknown, depth = 0): string | undefined {
  if (typeof err !== 'object' || err === null || depth > 2) return undefined;
  const raw = err as Record<string, unknown>;
  const code = raw.code;
  if (typeof code === 'string' && code !== '') return code;
  return codeOf(raw.cause, depth + 1);
}

// 业务码比 HTTP 状态更具体（内容违规也是 400）：先判死，判不准一律落回 transient。
export function classifyDeliveryError(err: unknown): ChannelFault {
  if (err instanceof ChannelError) return err.channelFault;

  const codes = numbersOf(err);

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
