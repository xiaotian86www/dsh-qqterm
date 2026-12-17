// 发送端口与控制句柄：公共 OutboundPort 只交出成形内容与提问；卡片的注册、配对、补发与丢弃
// 是通道生命周期动作，留在控制句柄里由装配根持有。发给谁在装配处绑定，调用点看不到。
import { basename } from 'node:path';
import { createDelivery } from "./delivery.js";
import { errorMessage } from "../errors.js";
import { createAsk } from "./ask.js";
export function createOutbound(logger) {
    let built;
    const requireBuilt = () => {
        if (built === undefined)
            throw new Error('投递层尚未 wire');
        return built;
    };
    return {
        get port() { return requireBuilt().port; },
        get control() { return requireBuilt().control; },
        wire(deps) {
            if (built !== undefined)
                throw new Error('投递层已 wire');
            const { chat, outbox, sendFile, sendImage, isOwner } = deps;
            const delivery = createDelivery({
                chat,
                outbox,
                ...(logger === undefined ? {} : { logger }),
            });
            const deliverText = (markdown, keyboard, ttlMs, onDiscard) => delivery.text({
                markdown,
                ...(keyboard === undefined ? {} : { keyboard }),
                ...(ttlMs === undefined || ttlMs < 0 ? {} : { ttlMs }),
                ...(onDiscard === undefined ? {} : { onDiscard }),
            });
            // 正文、文件、图片只走到「交给投递层」为止；终态与告知都在投递层，
            // 这里只兜住意外抛错，免得变成宿主侧的致命未捕获 rejection。
            const fire = (work) => work.catch((err) => {
                logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
                return 'transient';
            });
            const noopLogger = { info: () => { }, warn: () => { }, error: () => { }, debug: () => { } };
            const askDelivery = createAsk({
                sendCard: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
                sendText: (markdown) => {
                    void fire(deliverText(markdown, undefined, undefined));
                },
                logger: logger ?? noopLogger,
                isOwner: isOwner ?? (() => false),
            });
            const control = {
                text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
                card: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
                handleButton: (raw, clicker) => askDelivery.handleButton(raw, clicker),
                file: (path) => fire(delivery.file({
                    name: basename(path),
                    run: () => sendFile(path),
                })),
                image: (bytes) => fire(delivery.file({
                    name: '图片',
                    run: () => sendImage(bytes),
                })),
                flush: async () => {
                    await outbox.flush();
                },
                drop: () => {
                    outbox.clear();
                },
                dispose: () => {
                    askDelivery.dispose();
                },
            };
            built = {
                control,
                port: {
                    text: (markdown, ttlMs) => {
                        void control.text(markdown, ttlMs);
                    },
                    file: (path) => {
                        void control.file(path);
                    },
                    image: (bytes) => {
                        void control.image(bytes);
                    },
                    ask: (request) => askDelivery.ask(request),
                },
            };
        },
    };
}
//# sourceMappingURL=send.js.map