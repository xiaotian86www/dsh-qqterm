// 发送端口实现：出站唯一对外的门；发给谁在装配处绑定，调用点看不到。
// 正文与文件之外的载荷形状（卡片、ack、面板）各归各的生命周期，不再走这里。
import { basename } from 'node:path';
import { createDelivery } from "./delivery.js";
import { errorMessage } from "../features/shared/utils.js";
export function createOutbound(options) {
    const { chat, logger, outbox, sendFile, sendImage } = options;
    const delivery = createDelivery({
        chat,
        outbox,
        ...(logger === undefined ? {} : { logger }),
    });
    const deliverText = (markdown, keyboard, ttlMs) => delivery.text({
        markdown,
        ...(keyboard === undefined ? {} : { keyboard }),
        ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
    });
    // 正文、文件、图片只走到「交给投递层」为止；终态与告知都在投递层，
    // 这里只兜住意外抛错，免得变成宿主侧的致命未捕获 rejection。
    const fire = (work) => work.catch((err) => {
        logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
        return 'transient';
    });
    return {
        text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
        card: (markdown, keyboard, ttlMs) => deliverText(markdown, keyboard, ttlMs),
        file: (path) => fire(delivery.file({
            name: basename(path),
            run: () => sendFile(path),
        })),
        image: (mediaType, bytes) => fire(delivery.file({
            name: '图片',
            run: () => sendImage(mediaType, bytes),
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