/**
 * 端口契约 — 功能层与投递层之间唯一的接口文件
 *
 * 出站（Send / Ask）由投递层实现、功能层调用；入站（ChatPort）由功能层实现、
 * 网关适配器调用。两者方向相反，所以是同一份契约里的两组门面，不是一个类：
 * 一个类只能由一个实现方提供，另一侧就必然越界。功能层调用投递层只 import 本文件。
 */

// ── 出站：Send ──

/** 没送达的原因；expired / overflow 只来自队列。 */
export type DropReason = 'transient' | 'blocked' | 'oversize' | 'unavailable' | 'expired' | 'overflow';

/**
 * 投递层的交接结果：accepted 表示它接过去了（已发、已排队或按规则静默结束），
 * 功能层不需要再收尾；accepted:false 表示内容被拒，原因可能影响功能层的说法。
 */
export type SendResult =
  | { readonly accepted: true; readonly sent: boolean }
  | { readonly accepted: false; readonly reason: DropReason };

export interface Send {
  /**
   * 正文；sessionId 是队列归属，没有归属传 undefined。
   * ttlMs 不填表示不过期；正文按上限切分，不整帧保留。
   */
  text(sessionId: string | undefined, markdown: string, ttlMs?: number): Promise<SendResult>;
  /**
   * 本地文件；路径即内容，文件名从路径取，排队轮到时才读取。
   * 轮到发送时文件已消失由投递层记日志并按已接手结束，不向功能层回报。
   */
  file(sessionId: string | undefined, path: string): Promise<SendResult>;
  /**
   * 图片；mediaType 是图片 MIME，bytes 是内容。
   * 投递层只按字节发送，不据此改写内容。
   */
  image(sessionId: string | undefined, mediaType: string, bytes: Uint8Array): Promise<SendResult>;
}

/** 没有会话归属、按回执有效期发送的便捷形态（命令回复、公告）。 */
export type SendText = (markdown: string, ttlMs?: number) => Promise<void>;

// ── 出站：Ask ──

/** 一个可选项：功能层给 label 与回传值，按钮形态由 Ask 决定。 */
export interface AskOption {
  readonly label: string;
  readonly value: string;
  /** 点击后的回显；缺省用 label */
  readonly visitedLabel?: string;
  /** 危险动作用默认样式，其余用建议样式 */
  readonly danger?: boolean;
}

/** 作答结果：选项值，或纯文本提问的自由回答。 */
export interface AskAnswer {
  readonly values: readonly string[];
  readonly custom?: string;
}

export type AskResponse =
  | { readonly state: 'answered'; readonly answer: AskAnswer }
  | { readonly state: 'dropped'; readonly reason: DropReason }
  | { readonly state: 'timeout' }
  | { readonly state: 'cancelled' };

/**
 * 向用户要一次作答。
 *
 * 功能层只说问什么、有哪些选项、单选还是多选；按钮、编号、文本解析与超时
 * 都由投递层决定。ttlMs 不填表示不过期，正数同时是卡片有效期与回答截止时间。
 */
export interface Ask {
  ask(
    sessionId: string | undefined,
    markdown: string,
    options: readonly AskOption[] | undefined,
    multiSelect: boolean,
    onDispatch?: (result: SendResult) => void,
    ttlMs?: number,
  ): Promise<AskResponse>;
  /** 点击：按 button_data 里的请求 id 找回提问；返回是否消费这次点击 */
  handleButton(raw: string, clicker: string | undefined): boolean;
  /** 文本作答：按会话找回正在等回答的提问；返回是否消费这条文本 */
  answerText(sessionId: string, text: string): boolean;
  /** 重发该会话挂起的那张卡（/pull）；没有挂起项时 absent */
  replay(sessionId: string): Promise<'sent' | 'absent'>;
  /** 会话回收：该会话的挂起项按取消结束；无归属传 undefined */
  cancel(sessionId: string | undefined): void;
  dispose(): void;
}

// ── 入站：ChatPort ──

/** 附件类型；平台给什么就归成这一类，下载与否不改变类型 */
export type InboundKind = 'image' | 'video' | 'file' | 'voice';

export interface InboundAttachment {
  readonly kind: InboundKind;
  /** QQ 下发的原始文件名；只作来源标注，判类型用 kind */
  readonly filename: string;
  /** 平台直链；下载关闭或失败时也可能缺省 */
  readonly url?: string;
  /** 已落到本地的路径；下载关闭或失败时缺省 */
  readonly localPath?: string;
  readonly size?: number;
  /** 语音时长（秒） */
  readonly seconds?: number;
  /** 语音转写；平台没给就是空 */
  readonly transcript?: string;
}

export interface InboundQuote {
  /** 被引用的正文；取不到时为空串 */
  readonly text: string;
  /** 平台侧正文被截断过（渲染时补省略号） */
  readonly truncated: boolean;
  readonly attachments: readonly InboundAttachment[];
}

export interface InboundMessage {
  readonly senderId: string;
  readonly text: string;
  readonly attachments: readonly InboundAttachment[];
  /** 这条消息引用了别的消息；即使内容取不到也在 */
  readonly quote?: InboundQuote;
}

export interface InboundClick {
  /** 按钮 action 的 data（平台原样） */
  readonly data: string;
  /** 点击者 openid；平台没给时缺省，身份校验由装配处先做 */
  readonly clicker?: string;
}

/**
 * 三类入站帧，各有接收方：回答文本、普通消息、按钮点击。
 *
 * 一条入站消息只进其中一个方法——回答文本被问句消费后就不再当普通消息。
 */
export interface ChatPort {
  /** 待答问题的回答；返回 true 表示这条消息已被消费 */
  answer(senderId: string, text: string): boolean;
  /** 普通消息：交给会话，产出一轮对话 */
  message(message: InboundMessage): Promise<void> | void;
  /** 按钮点击；点击者身份由适配器先校验，返回是否命中待答项 */
  click(click: InboundClick): boolean;
}
