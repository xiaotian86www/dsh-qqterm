// 发送端口实现：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 正文与文件之外的载荷形状（卡片、ack、面板）各归各的生命周期，不再走这里。
import { basename } from 'node:path';
import { createDelivery } from "./delivery.js";
import { errorMessage } from "../shared/utils.js";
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
    // 正文、文件、图片只走到「交给投递层」为止；终态与告知都在投递层，
    // 这里只兜住意外抛错，免得变成宿主侧的致命未捕获 rejection。
    const fire = (work) => work.catch((err) => {
        logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
        return 'transient';
    });
    return {
        text: (sessionId, markdown, ttlMs) => fire(deliverText(sessionId, markdown, undefined, ttlMs)),
        card: (sessionId, markdown, keyboard, ttlMs) => deliverText(sessionId, markdown, keyboard, ttlMs),
        file: (sessionId, path) => fire(delivery.file({
            name: basename(path),
            run: () => sendFile(path),
            ...(sessionId === undefined ? {} : { sessionId }),
        })),
        image: (sessionId, mediaType, bytes) => fire(delivery.file({
            name: '图片',
            run: () => sendImage(mediaType, bytes),
            ...(sessionId === undefined ? {} : { sessionId }),
        })),
        flush: async () => {
            await outbox.flush();
        },
        drop: () => {
            outbox.clear();
        },
    };
}
//# sourceMappingURL=send.js.map