/**
 * 命令面类型 — 插件自己定义，命令文件不认 SDK
 *
 * 命令只拿到这条消息的事实：命令名、原文、正文、发送者与引用的内容。
 * 平台事件怎么变成这些字段，由 gateway 的适配器负责。
 */
import type { OutboundPort, SendText } from '../features/ports.ts';
import type { Quote } from '../features/inbound.ts';
import type { SessionManager } from '../features/session/index.ts';
import type { QQTermConfig } from '../config.ts';
import type { Reloader } from '../reload/index.ts';
import type { PluginInstaller } from '../plugins/index.ts';
import type { Logger } from '../types.ts';
import type { OutboundFeature } from '../features/outbound.ts';
import type { GitRunner } from '../shell/git.ts';

export interface CommandDeps {
  manager: SessionManager;
  config: QQTermConfig;
  logger?: Logger;
  /** 热重载能力：profile 未启用 HMR 时 available=false，单测可缺省 */
  reloader?: Reloader;
  /** 插件安装能力：宿主没有 pluginManager 时缺省，单测可注入假实现 */
  installer?: PluginInstaller;
  /** 出站重发入口（\/pull 用）：网关注入真实出站链，单测可缺省 */
  replay?: Pick<OutboundFeature, 'replayDelivery'>;
  /** 无会话归属的回复：命令文本统一从这里发出 */
  sendText: SendText;
  /** 发送端口（\/get 的文件）：与正文共用同一条队列，单测可缺省 */
  send?: Pick<OutboundPort, 'file'>;
  /** 只读 git 执行器：/diff 用；缺省走真实 git，单测注入假实现 */
  git?: GitRunner;
}

export interface CommandContext {
  /** 命令名，不含前缀 */
  readonly name: string;
  /** 整行原文，含命令名 */
  readonly raw: string;
  /** 这条消息的正文 */
  readonly text: string;
  readonly senderId: string;
  /** 随消息一起来的引用；没引用就是缺省 */
  readonly quote?: Quote;
}

export type CommandResult = string | { kind: 'noop' } | void;

export interface SlashCommand {
  name: string | string[];
  description?: string;
  usage?: string;
  hidden?: boolean;
  scope?: 'c2c' | 'group' | 'all';
  /**
   * 这条命令会把随消息一起来的引用并进 prompt（见 commands/quote.ts）。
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
