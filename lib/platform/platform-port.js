import { errorMessage, isOwner } from "../features/shared/utils.js";
// 官方未公布字数：实测 20000 字符可完整送达，取 16000 留余量；不开放配置，上限是通道事实。
export const TEXT_CHUNK_LIMIT = 16_000;
export class ChannelError extends Error {
    channelFault;
    constructor(message, fault) {
        super(message);
        this.name = 'ChannelError';
        this.channelFault = fault;
    }
}
const NOTICES = {
    blocked: '❌ 上一条消息被 QQ 拦截，未送达。',
    oversize: '❌ 上一条消息超过长度上限，未送达。',
    transient: undefined,
    unavailable: undefined,
};
export function noticeFor(fault) {
    return NOTICES[fault];
}
const IMAGE_NOTICES = {
    blocked: '❌ 图片未送达（被 QQ 拦截）。',
    oversize: '❌ 图片未送达（超过平台上限）。',
};
export function imageNotice(reason) {
    return IMAGE_NOTICES[reason];
}
export function createPlatformPort(bot, options) {
    const target = { scope: 'c2c', targetId: options.owner };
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
        classify: classifyDeliveryError,
        noticeFor,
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
function numbersOf(err, depth = 0, out = []) {
    if (typeof err !== 'object' || err === null || depth > 2)
        return out;
    const raw = err;
    for (const key of ['status', 'statusCode', 'httpStatus', 'code', 'errCode', 'bizCode']) {
        const value = raw[key];
        if (typeof value === 'number' && Number.isFinite(value))
            out.push(value);
        else if (typeof value === 'string' && /^\d{3,5}$/.test(value))
            out.push(Number(value));
    }
    const response = raw.response;
    if (typeof response === 'object' && response !== null) {
        const nested = response.status;
        if (typeof nested === 'number')
            out.push(nested);
    }
    return numbersOf(raw.cause, depth + 1, out);
}
function codeOf(err, depth = 0) {
    if (typeof err !== 'object' || err === null || depth > 2)
        return undefined;
    const raw = err;
    const code = raw.code;
    if (typeof code === 'string' && code !== '')
        return code;
    return codeOf(raw.cause, depth + 1);
}
// 业务码比 HTTP 状态更具体（内容违规也是 400）：先判死，判不准一律落回 transient。
export function classifyDeliveryError(err) {
    if (err instanceof ChannelError)
        return err.channelFault;
    const codes = numbersOf(err);
    if (codes.some(code => AUTH_CODES.has(code)))
        return 'unavailable';
    if (codes.some(code => TOO_LONG_CODES.has(code)))
        return 'oversize';
    if (codes.some(code => BLOCKED_CODES.has(code)))
        return 'blocked';
    const http = codes.find(code => code === 401 || code === 403 || code === 429 || (code >= 500 && code < 600));
    if (http === 401 || http === 403)
        return 'unavailable';
    if (codes.some(code => code === 429 || (code >= 500 && code < 600)))
        return 'transient';
    if (codes.some(code => RETRY_BIZ_CODES.has(code)))
        return 'transient';
    const code = codeOf(err);
    if (code !== undefined && TRANSIENT_CODES.has(code))
        return 'transient';
    const message = errorMessage(err);
    if (TOO_LONG_RE.test(message))
        return 'oversize';
    if (MEDIA_OVERSIZE_RE.test(message))
        return 'oversize';
    if (MEDIA_UNSUPPORTED_RE.test(message))
        return 'blocked';
    if (BLOCKED_RE.test(message))
        return 'blocked';
    return 'transient';
}
//# sourceMappingURL=platform-port.js.map