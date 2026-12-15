/**
 * 端口契约 — 功能层定义、其它层实现或调用
 *
 * 出站由 OutboundPort 统一表达：正文、文件、图片与提问；每次提问返回按题的
 * AskHandle，等待回答、提交文本、放弃与回放都落在本次提问上。目标聊天由装配处
 * 绑定，署名与尾部动作由功能层在调用前拼好；投递层不判断会话是否当前。
 *
 * 入站只有 InboundPort：会话层建会话、把带 sessionId 的消息交给功能层路由。
 * 契约跟功能层放在一起：其它层依赖功能层，功能层不依赖其它层。
 */
import type { Attachment, Quote } from './inbound.ts';

/** 没送达的原因；expired / overflow 只来自队列。 */
export type DropReason = 'transient' | 'blocked' | 'oversize' | 'unavailable' | 'expired' | 'overflow';

/** 按回执有效期发送的便捷形态（命令回复、公告）。 */
export type SendText = (markdown: string, ttlMs?: number) => void;

/** 一个可选项：功能层给 label 与回传值，按钮形态由投递层决定。 */
export interface AskOption {
  readonly label: string;
  readonly value: string;
  /** 点击后的回显；缺省用 label */
  readonly visitedLabel?: string;
  /** 危险动作用默认样式，其余用建议样式 */
  readonly danger?: boolean;
}

/** 作答结果：选项值，或允许自由文本时的回答。 */
export interface AskAnswer {
  readonly values: readonly string[];
  readonly custom?: string;
}

export type AskResponse =
  | { readonly state: 'answered'; readonly answer: AskAnswer }
  | { readonly state: 'not-asked' }
  | { readonly state: 'timeout' }
  | { readonly state: 'cancelled' };

/**
 * 一次提问的句柄。response 是唯一终态；按钮点击由投递层自行配对并结算同一个
 * response。submit 是文本输入入口：返回 true 表示这条文本归本题管（含不支持
 * 文本时的回绝），false 表示空文本或本题已经结束，文本继续走普通消息。
 */
export interface AskHandle {
  readonly response: Promise<AskResponse>;
  submit(text: string): boolean;
  /** 按题放弃：以 cancelled 结算并摘掉按钮与定时器 */
  abandon(): void;
  /** 重发本题的卡片；失败由投递层告知，不返回结果 */
  replay(): void;
}

/**
 * 出站端口。正文、文件与图片只把成形内容交给投递层：切分、排队、重试、丢弃
 * 与告知都在投递层完成，调用点不等结果。
 *
 * ask 的 allowCustom 由每次提问显式声明，不按有没有选项猜：为 false 时用户输入
 * 认不出的文本只会被回绝并保持待答，不会结算成自由回答。ttlMs 不填表示不过期，
 * 正数同时是卡片有效期与回答截止时间。
 */
export interface OutboundPort {
  /**
   * 正文；ttlMs 不填表示不过期，正文按上限切分、不整帧保留。
   * 调用前必须已经拼好署名与尾部动作。
   */
  text(markdown: string, ttlMs?: number): void;
  /**
   * 本地文件；路径即内容，文件名从路径取，排队轮到时才读取。
   * 轮到发送时文件已消失由投递层记日志并按已接手结束。
   */
  file(path: string): void;
  /**
   * 图片；mediaType 是图片 MIME，bytes 是内容。
   * 投递层只按字节发送，不据此改写内容。
   */
  image(mediaType: string, bytes: Uint8Array): void;
  /**
   * 向用户要一次作答。sessionId 只是配对关联键；按钮、编号、文本解析与超时
   * 都由投递层决定。文本作答与按钮点击都汇入同一个 response。
   */
  ask(
    sessionId: string | undefined,
    markdown: string,
    options: readonly AskOption[] | undefined,
    multiSelect: boolean,
    allowCustom: boolean,
    ttlMs?: number,
  ): AskHandle;
}

export interface InboundMessage {
  readonly senderId: string;
  readonly text: string;
  readonly attachments: readonly Attachment[];
  /** 这条消息引用了别的消息；即使内容取不到也在 */
  readonly quote?: Quote;
}

/**
 * 会话层入站：两类帧各有接收方。
 *
 * 一条入站消息只进其中一个方法——回答文本被问句消费后就不再当普通消息。
 * submitText 在 concurrencyGuard 之前调用；message 先建会话、补 sessionId，
 * 再交给功能层。按钮点击按请求 id 直接配对，不进会话层。
 */
export interface InboundPort {
  /** 待答问题的回答；返回 true 表示这条消息已被消费 */
  submitText(senderId: string, text: string): boolean;
  /** 普通消息：落到某个会话，产出一轮对话 */
  message(message: InboundMessage): Promise<void> | void;
}
