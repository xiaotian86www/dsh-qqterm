import type { OutboundPort } from '../ports.ts';
import type { Quote } from '../inbound.ts';
import type { SessionManager } from '../session/index.ts';
import type { OutboundFeature } from '../outbound.ts';
import type { Logger } from '../../types.ts';
import type { PluginInstaller } from './plugin-admin.ts';
import type { ShellPort } from '../shell-port.ts';
import type { SchedulePort } from '../schedule-port.ts';


export interface CommandDeps {
  manager: SessionManager;
  logger?: Logger;
  /** 宿主没有 pluginManager 时缺省 */
  installer?: PluginInstaller;
  /** 出站重发入口（/pull 用）；单测可缺省 */
  replay?: Pick<OutboundFeature, 'replayDelivery'>;
  /** 无会话归属的回复：命令文本统一从这里发出 */
  sendText: OutboundPort['text'];
  shell: ShellPort;
  /** 发送本地文件（/get）：与正文共用出站队列，缺省时回「发送通道不可用」 */
  sendFile?: OutboundPort['file'];
  gitSummaryMaxFiles: number;
  /** 会话功能开关变化后让 QQ 菜单与面板按最新可见命令刷新 */
  refreshCommands?: () => void | Promise<void>;
  /** 宿主没有 schedule 服务时缺省 */
  schedule?: () => SchedulePort | undefined;
}

export interface CommandContext {
  readonly name: string;
  /** 命令名之后的原始参数，保留换行与引号 */
  readonly raw: string;
  readonly text: string;
  readonly quote?: Quote;
}

export type CommandResult = string | void;

/** label 是展示文案，args 是点击后附加的固定参数 */
export interface CommandMenuItem {
  readonly label: string;
  readonly args?: string;
}

export interface CommandMenu {
  readonly label: string;
  /** 顶层项排序，按升序排列 */
  readonly order: number;
  /** 点击时使用的命令名（不含斜杠）；缺省用命令主名 */
  readonly command?: string;
  /** 有子项时渲染为折叠菜单；缺省为单个按钮 */
  readonly items?: readonly CommandMenuItem[];
}

export interface SlashCommand {
  name: string | string[];
  group: string;
  description?: string;
  usage?: string;
  /** QQ 菜单入口（菜单按钮只从这里生成） */
  menu?: CommandMenu;
  /** 这条命令会把引用并进 prompt；其它命令无视引用，不做「取不到」判断 */
  acceptsQuote?: boolean;
  /** 可选能力门控：每次调用现查；缺服务时按未知指令处理，不解释、不提示；不填表示始终可用 */
  available?: () => boolean;
  handler(ctx: CommandContext): CommandResult | Promise<CommandResult>;
  authorized?(ctx: CommandContext): boolean | string;
}
