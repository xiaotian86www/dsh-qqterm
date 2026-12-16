/**
 * 命令面契约 — 功能层自己定义，命令文件不认 SDK
 *
 * 命令只拿到这条消息的事实：命令名、原文、正文与引用的内容。
 * 平台事件怎么变成这些字段，由 gateway 的适配器负责。
 */
import type { OutboundPort } from '../ports.ts';
import type { Quote } from '../inbound.ts';
import type { SessionManager } from '../session/index.ts';
import type { OutboundFeature } from '../outbound.ts';
import type { Logger } from '../../types.ts';
import type { PluginInstaller, Reloader } from './plugin-admin.ts';
import type { ShellPort } from '../shell-port.ts';


export interface CommandDeps {
  manager: SessionManager;
  logger?: Logger;
  /** 热重载能力：profile 未启用 HMR 时 available=false，单测可缺省 */
  reloader?: Reloader;
  /** 插件安装能力：宿主没有 pluginManager 时缺省，单测可注入假实现 */
  installer?: PluginInstaller;
  /** 出站重发入口（/pull 用）：网关注入真实出站链，单测可缺省 */
  replay?: Pick<OutboundFeature, 'replayDelivery'>;
  /** 无会话归属的回复：命令文本统一从这里发出 */
  sendText: OutboundPort['text'];
  /** 本地扩展能力（/diff、/get、/ls、/run）：工作目录与启动进程 */
  shell: ShellPort;
  /** 发送本地文件（/get）：与正文共用出站队列，缺省时回「发送通道不可用」 */
  sendFile?: OutboundPort['file'];
  /** `/diff #会话` 的改动清单最多列多少文件 */
  gitSummaryMaxFiles: number;
}

export interface CommandContext {
  /** 命令名，不含前缀 */
  readonly name: string;
  /** 整行原文，含命令名 */
  readonly raw: string;
  /** 这条消息的正文 */
  readonly text: string;
  /** 随消息一起来的引用；没引用就是缺省 */
  readonly quote?: Quote;
}

export type CommandResult = string | void;

/** 菜单里的一条按钮或子项；label 是展示文案，args 是点击后附加的固定参数 */
export interface CommandMenuItem {
  readonly label: string;
  readonly args?: string;
}

/** 命令在 QQ 菜单里的入口声明 */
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
  description?: string;
  usage?: string;
  scope?: 'c2c' | 'group' | 'all';
  /** QQ 菜单入口（菜单按钮只从这里生成） */
  menu?: CommandMenu;
  /**
   * 这条命令会把随消息一起来的引用并进 prompt（见 quote.ts）。
   * 只有需要引用内容的命令才标：其它命令无视引用，不做「取不到」判断。
   */
  acceptsQuote?: boolean;
  /**
   * 可选能力门控（不进 inject 的服务）：每次调用现查，不能存成构造期常量。
   * 缺失只让命令按未知指令处理，不解释、不提示；不填表示始终可用。
   */
  available?: () => boolean;
  handler(ctx: CommandContext): CommandResult | Promise<CommandResult>;
  authorized?(ctx: CommandContext): boolean | string;
}
