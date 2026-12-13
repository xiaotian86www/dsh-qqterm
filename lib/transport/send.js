// 发送端口实现：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 正文与文件之外的载荷形状（卡片、ack、面板）各归各的生命周期，不再走这里。
import { basename } from 'node:path';
import { createDelivery } from "./delivery.js";
export function createOutbound(options) {
    const { chat, logger, outbox, decorate, sendFile, sendImage } = options;
    const delivery = createDelivery({
        chat,
        outbox,
        ...(logger === undefined ? {} : { logger }),
    });
    const deliverText = (sessionId, markdown, keyboard, ttlMs) => {
        // 卡片不带署名尾部：尾部动作会混进键盘上方的正文
        const shown = sessionId !== undefined && decorate !== undefined
            ? decorate(sessionId, markdown, keyboard === undefined)
            : markdown;
        return delivery.text({
            markdown: shown,
            ...(keyboard === undefined ? {} : { keyboard }),
            ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
            ...(sessionId === undefined ? {} : { sessionId }),
        });
    };
    return {
        text: async (sessionId, markdown, ttlMs) => deliverText(sessionId, markdown, undefined, ttlMs),
        card: async (sessionId, markdown, keyboard, ttlMs) => deliverText(sessionId, markdown, keyboard, ttlMs),
        file: async (sessionId, path) => delivery.file({
            name: basename(path),
            run: () => sendFile(path),
            ...(sessionId === undefined ? {} : { sessionId }),
        }),
        image: async (sessionId, mediaType, bytes) => {
            return delivery.file({
                name: '图片',
                run: () => sendImage(mediaType, bytes),
                ...(sessionId === undefined ? {} : { sessionId }),
            });
        },
        flush: async () => {
            await outbox.flush();
        },
        drop: () => {
            outbox.clear();
        },
    };
}
//# sourceMappingURL=send.js.map