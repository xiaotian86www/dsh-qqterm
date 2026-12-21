/** /goal 只转发宿主：不存目标、不判状态机；宿主文本自带标题行，所以只在第一行加状态图标 */
import type { CommandDeps, SlashCommand } from './types.ts';
import { parseRest } from './args.ts';

export function goalCommand({ manager }: CommandDeps): SlashCommand {
  return {
    name: 'goal',
    group: '会话',
    description: '查看或设定长期目标',
    usage: [
      '### 📖 /goal 用法',
      '',
      '`/goal` 查看当前目标',
      '`/goal <目标>` 设定目标',
      '`/goal edit <目标>` 修改目标',
      '`/goal pause` · `/goal resume` · `/goal clear` 暂停 / 继续 / 清除',
    ].join('\n'),
    handler: async (cmdCtx) => {
      const raw = parseRest(cmdCtx.raw ?? '');
      // 目标挂在会话上：没有活跃会话也要拉起记录
      const record = await manager.getOrCreate();
      const run = await manager.runHostCommand(record.sessionId, 'goal', raw === '' ? [] : [raw]);

      if (run.kind === 'unsupported') return '⚠️ 当前 preset 没有目标能力';
      if (run.kind === 'threw') return `❌ 目标操作失败: ${run.message}`;
      if (run.kind === 'success') return run.text ? `✅ ${run.text}` : '✅ 目标';
      return run.text ? `❌ ${run.text}` : '❌ 目标操作失败';
    },
  };
}
