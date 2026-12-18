/**
 * 插件操作与热重载结果的呈现：功能层负责把状态渲染成文案并交给出站门面。
 * 宿主只决定什么时候需要呈现，不渲染、不直接发消息。
 */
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
