import type { CommandDeps, SlashCommand } from './types.ts';
import { ArgError, parseArgs, usageHint } from './args.ts';
import { commandLink } from '../format/inline.ts';
import {
  sessionArchiveLink,
  sessionDiffLink,
  sessionPullLink,
  sessionReferenceLink,
  sessionReplyLink,
  sessionResumeLink,
  sessionStatusLink,
  sessionStopLink,
  sessionTargetLabel,
  sessionTasksLink,
} from '../session-source.ts';
import { openTargetSession } from './sessions.ts';
import { errorMessage } from '../../errors.ts';

interface ActionSection {
  title: string;
  links: string[];
}

function settingsLinks(sessionId: string | undefined, presetsAvailable: boolean): string[] {
  const suffix = sessionId === undefined ? '' : ` ${sessionId}`;
  const links: string[] = [
    commandLink(`/model${suffix}`, '模型'),
    commandLink(`/reasoning${suffix}`, '思考'),
    commandLink(`/permission${suffix}`, '权限'),
  ];
  if (presetsAvailable) {
    links.push(commandLink(`/preset${suffix}`, '预设'));
  }
  return links;
}

function sectionsFor(sessionId: string | undefined, options: {
  referenceable: boolean;
  presetsAvailable: boolean;
}): ActionSection[] {
  if (sessionId === undefined) {
    return [
      {
        title: '查看',
        links: [
          commandLink('/status', '状态'),
          commandLink('/tasks', '任务'),
          commandLink('/diff', '差异'),
        ],
      },
      { title: '配置', links: settingsLinks(undefined, options.presetsAvailable) },
    ];
  }

  const messages: string[] = [sessionReplyLink(sessionId)];
  if (options.referenceable) {
    messages.push(sessionReferenceLink(sessionId));
  }
  return [
    { title: '消息', links: messages },
    {
      title: '查看',
      links: [
        sessionPullLink(sessionId),
        sessionStatusLink(sessionId),
        sessionTasksLink(sessionId),
        sessionDiffLink(sessionId),
      ],
    },
    { title: '配置', links: settingsLinks(sessionId, options.presetsAvailable) },
    {
      title: '会话',
      links: [
        sessionResumeLink(sessionId),
        sessionStopLink(sessionId),
        sessionArchiveLink(sessionId),
      ],
    },
  ];
}

function renderActions(sessionId: string | undefined, title: string | undefined, sections: ActionSection[]): string {
  const count = sections.reduce((sum, section) => sum + section.links.length, 0);
  const lines: string[] = [`### 🗂 会话操作（${count} 个）`, ''];
  lines.push(`**会话**: ${sessionId === undefined ? '新会话' : sessionTargetLabel(sessionId, title)}`);
  for (const section of sections) {
    lines.push(`**${section.title}**: ${section.links.join(' · ')}`);
  }
  return lines.join('\n');
}

/** 会话操作总览：只给出可点击入口，不在这里重复各命令的行为。 */
export function actionsCommand({ manager, logger }: CommandDeps): SlashCommand {
  return {
    name: 'actions',
    group: '会话',
    description: '查看会话操作',
    usage: [
      '### 📖 /actions 用法',
      '',
      '`/actions` 查看当前会话的操作',
      '`/actions <id>` 查看指定会话的操作',
    ].join('\n'),
    handler: async (cmdCtx) => {
      let parsed: ReturnType<typeof parseArgs>;
      try {
        parsed = parseArgs((cmdCtx.raw ?? '').trim(), { command: 'actions' });
      } catch (error) {
        if (!(error instanceof ArgError)) throw error;
        return error.message;
      }
      if (parsed.words.length > 1) {
        return `⚠️ 只能看一个会话${usageHint('actions')}`;
      }

      let sessionId: string | undefined;
      const targetArg = parsed.words[0];
      if (targetArg !== undefined) {
        try {
          const opened = await openTargetSession(manager, targetArg, '读取会话操作');
          if (!opened.ok) return opened.text;
          sessionId = opened.record.sessionId;
        } catch (err) {
          const message = errorMessage(err);
          logger?.warn(`/actions 失败: ${message}`);
          return `❌ 读取会话操作失败: ${message}`;
        }
      } else {
        sessionId = manager.getSessionRecord()?.sessionId;
      }

      let title: string | undefined;
      if (sessionId !== undefined) {
        try {
          title = await manager.sessionTitle(sessionId);
        } catch (err) {
          logger?.warn(`/actions 读取标题失败: ${errorMessage(err)}`);
        }
      }

      const sections = sectionsFor(sessionId, {
        referenceable: sessionId !== undefined && manager.sessionReferencesAvailable(),
        presetsAvailable: manager.presetsAvailable(),
      });
      return renderActions(sessionId, title, sections);
    },
  };
}
