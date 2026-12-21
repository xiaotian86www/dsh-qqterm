/** 宿主只决定何时呈现；渲染与出站都在功能层。 */
import type { OutboundPort } from '../ports.ts';
import type { PluginOpState, ReloadState } from './plugin-admin.ts';
import { renderPluginResult, renderReloadResult } from './plugin-format.ts';

export interface PluginResultPresenter {
  pluginOp(state: PluginOpState): void;
  reload(state: ReloadState): void;
}

export function createPluginResultPresenter(outbound: OutboundPort): PluginResultPresenter {
  return {
    pluginOp(state) {
      const text = renderPluginResult(state);
      if (text !== undefined) outbound.text(text);
    },
    reload(state) {
      const text = renderReloadResult(state);
      if (text !== undefined) outbound.text(text);
    },
  };
}
