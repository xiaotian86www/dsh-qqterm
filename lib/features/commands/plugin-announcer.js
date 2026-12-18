import { renderPluginResult, renderReloadResult } from "./plugin-format.js";
export function createPluginResultPresenter(outbound) {
    return {
        pluginOp(state) {
            const text = renderPluginResult(state);
            if (text !== undefined)
                outbound.text(text);
        },
        reload(state) {
            const text = renderReloadResult(state);
            if (text !== undefined)
                outbound.text(text);
        },
    };
}
//# sourceMappingURL=plugin-announcer.js.map