/** 交互端口：功能层声明「要用户此刻作答」，投递层负责注册、配对、超时与终态。 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { DropReason, SendResult } from './send.ts';

export type AskKind = 'approval' | 'question' | 'confirm' | 'retry';

/** 答案按 kind 闭合：审批、确认、重试是决策，提问是选中的选项 */
export type AskAnswer =
  | { readonly kind: 'approval'; readonly decision: 'allow' | 'deny' }
  | { readonly kind: 'question'; readonly selected: readonly string[]; readonly custom?: string }
  | { readonly kind: 'confirm'; readonly decision: 'yes' | 'no' }
  | { readonly kind: 'retry'; readonly decision: 'resend' | 'discard' };

export type AskResponse =
  | { readonly state: 'answered'; readonly answer: AskAnswer }
  | { readonly state: 'dropped'; readonly reason: DropReason }
  | { readonly state: 'timeout' }
  | { readonly state: 'cancelled' };

/** 提问可以没有按钮（等用户直接回复），有按钮时整条按卡片发出 */
export interface AskContent {
  readonly markdown: string;
  readonly keyboard?: InlineKeyboard;
}

export interface AskRequest {
  readonly kind: AskKind;
  /** 队列归属；没有会话归属的确认卡传 undefined */
  readonly sessionId?: string;
  readonly content: AskContent;
  /** 卡片的有效期；超时之后到达的卡片没有意义，调用方通常传与 timeoutMs 相同的值 */
  readonly ttlMs?: number;
  /** 不填表示不会自动超时（审批、确认、重发询问都要一直能点） */
  readonly timeoutMs?: number;
  /** 提问的选项标签，与键盘按钮顺序一致；按钮 label 会被截断，答案要完整文本 */
  readonly choices?: readonly string[];
  /** 直接回复的文本翻译成答案；缺省表示只能点按钮 */
  readonly readText?: (text: string) => AskAnswer | undefined;
  /** 发出去了没有：卡片被拒时早于结果给出，调用方据此决定还要不要继续等 */
  readonly onDispatch?: (result: SendResult) => void;
}

export interface Ask {
  ask(request: AskRequest): Promise<AskResponse>;
  /** 点击：按 button_data 里的 a 找回请求；返回是否消费这次点击 */
  handleButton(raw: string, clicker: string | undefined): boolean;
  /** 文本作答：按会话找回正在等回答的提问；返回是否消费这条文本 */
  answerText(sessionId: string, text: string): boolean;
  /** 重发该会话挂起的那张卡（/pull）；没有挂起项时 absent */
  replay(sessionId: string, kind: AskKind): Promise<'sent' | 'absent'>;
  /** 会话回收：该会话全部挂起项都按取消结束 */
  cancel(sessionId: string): void;
  /** 卸载：只结束某类请求（重发卡、确认卡没有会话归属） */
  cancelKind(kind: AskKind): void;
  dispose(): void;
}
