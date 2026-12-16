/**
 * 入站命令解析与分发 — 功能层从消息正文解析命令，不依赖平台命令中间件。
 *
 * 解析只看消息正文：支持 / 与 ／ 前缀、命令名与别名、大小写不敏感、跨行参数；
 * 匹配到已注册命令就调用 handler，匹配不到再看它是不是待答回答或未知指令，
 * 其余交给普通提示词路径。命令不建会话、不进普通消息队列。
 */
import type { Logger } from '../../types.ts';
import type { InboundMessage, OutboundPort } from '../ports.ts';
import type { SessionManager } from '../session/index.ts';
import { errorMessage } from '../shared/utils.ts';
import { visibleCommands } from './availability.ts';
import {
  COMMAND_PREFIXES,
  buildUnknownCommandReply,
  collectCommandNames,
  parseCommandCandidate,
  suggestCommand,
} from './unknown-command.ts';
import type { CommandContext, SlashCommand } from './types.ts';

const COMMAND_RE = /^(\S+)(?:\s+([\s\S]*))?$/;

export interface CommandInvocation {
  readonly command: SlashCommand;
  /** 用户实际敲的命令名（小写，保留别名） */
  readonly name: string;
  /** 命令名之后的原始参数，保留换行与引号 */
  readonly raw: string;
}

function commandNamesOf(command: SlashCommand): readonly string[] {
  return Array.isArray(command.name) ? command.name : [command.name];
}

function cleanContent(content: string): string {
  return content.trim().replace(/<@!?[^>]+>\s*/g, '').trim();
}

export function findCommandInvocation(
  content: string,
  commands: readonly SlashCommand[],
): CommandInvocation | undefined {
  const cleaned = cleanContent(content);
  if (cleaned === '') return undefined;
  const prefix = COMMAND_PREFIXES.find((candidate) => cleaned.startsWith(candidate));
  if (prefix === undefined) return undefined;
  const match = COMMAND_RE.exec(cleaned.slice(prefix.length));
  if (match === null) return undefined;
  const typed = match[1] ?? '';
  const raw = match[2] ?? '';
  const name = typed.toLowerCase();
  const command = commands.find((candidate) =>
    commandNamesOf(candidate).some((candidateName) => candidateName.toLowerCase() === name),
  );
  if (command === undefined) return undefined;
  return { command, name, raw };
}

export interface CommandRouter {
  /** 返回 true 表示这条消息已被命令、回答或未知指令消费 */
  handle(message: InboundMessage): Promise<boolean>;
}

export interface CommandRouterOptions {
  manager: SessionManager;
  sendText: OutboundPort['text'];
  logger?: Logger;
}

export function createCommandRouter(
  commands: readonly SlashCommand[],
  options: CommandRouterOptions,
): CommandRouter {
  const { manager, sendText, logger } = options;
  return {
    async handle(message) {
      const invocation = findCommandInvocation(message.text, commands);
      if (invocation !== undefined) {
        const context: CommandContext = {
          name: invocation.name,
          raw: invocation.raw,
          text: message.text,
          ...(message.quote === undefined ? {} : { quote: message.quote }),
        };
        try {
          await invocation.command.handler(context);
        } catch (err) {
          logger?.error?.(`qqterm: 命令执行失败 (${invocation.name}): ${errorMessage(err)}`);
          sendText('⚠️ 处理指令时出现异常');
        }
        return true;
      }

      if (manager.questionChannel?.tryAnswer(message.text.trim()) ?? false) return true;

      const candidate = parseCommandCandidate(message.text);
      if (candidate !== undefined) {
        const names = collectCommandNames(visibleCommands(commands));
        const suggestion = suggestCommand(candidate.name, names);
        logger?.debug?.(`[qqterm] unknown command: ${candidate.prefix}${candidate.raw}`);
        sendText(buildUnknownCommandReply(candidate, suggestion));
        return true;
      }
      return false;
    },
  };
}
