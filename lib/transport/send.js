import { basename } from 'node:path';
import { createDelivery } from "./delivery.js";
import { Outbox } from "./outbox.js";
import { errorMessage } from "../errors.js";
import { createAsk } from "./ask.js";
const STOP_WAIT_MS = 3000;
const NOOP_LOGGER = { info: () => { }, warn: () => { }, error: () => { }, debug: () => { } };
export function createOutbound(logger, options = {}) {
    const outbox = options.outbox ?? new Outbox({ logger: logger ?? NOOP_LOGGER });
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
            const { chat, classify, sendFile, sendImage, isOwner, onChannelBroken } = deps;
            outbox.wire({ classify });
            if (onChannelBroken !== undefined)
                outbox.onChannelBroken(onChannelBroken);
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
            // 终态与告知都在投递层，这里只兜意外抛错，免得成为宿主侧致命未捕获 rejection。
            const fire = (work) => work.catch((err) => {
                logger?.error(`qqterm: send failed: ${errorMessage(err)}`);
                return 'transient';
            });
            const askDelivery = createAsk({
                sendCard: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
                sendText: (markdown) => {
                    void fire(deliverText(markdown, undefined, undefined));
                },
                logger: logger ?? NOOP_LOGGER,
                isOwner: isOwner ?? (() => false),
            });
            const control = {
                text: (markdown, ttlMs) => fire(deliverText(markdown, undefined, ttlMs)),
                card: (markdown, keyboard, ttlMs, onDiscard) => deliverText(markdown, keyboard, ttlMs, onDiscard),
                file: (path) => fire(delivery.file({
                    name: basename(path),
                    run: () => sendFile(path),
                })),
                image: (bytes) => fire(delivery.file({
                    name: '图片',
                    run: () => sendImage(bytes),
                })),
            };
            built = {
                control,
                handleButton: (raw, clicker) => askDelivery.handleButton(raw, clicker),
                stop: async () => {
                    let timer;
                    try {
                        await Promise.race([
                            outbox.settle(),
                            new Promise((resolve) => {
                                timer = setTimeout(resolve, STOP_WAIT_MS);
                                timer.unref?.();
                            }),
                        ]);
                    }
                    catch (err) {
                        logger?.warn(`退出通知发送失败: ${errorMessage(err)}`);
                    }
                    finally {
                        if (timer !== undefined)
                            clearTimeout(timer);
                    }
                    askDelivery.dispose();
                    outbox.clear();
                },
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
            return { port: built.port, button: built.handleButton };
        },
        stop() { return requireBuilt().stop(); },
    };
}
//# sourceMappingURL=send.js.map