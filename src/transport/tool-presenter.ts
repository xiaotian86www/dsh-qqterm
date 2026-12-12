/** 工具结果 → QQ markdown；只负责排版，showToolResults 开关在 outbound 层判定。 */

export interface ToolsRegistryLike {
  get(name: string, scope?: unknown): {
    presentResult?(args: unknown, result: unknown): unknown;
  } | undefined;
}

export interface ToolResultData {
  message: {
    content: Array<{ type: string; content?: unknown; isError?: boolean }>;
    source: { callId: string };
  };
  error?: { name: string; code: string };
  meta?: unknown;
}

type ToolResultView =
  | { card: 'generic'; title?: string; content?: ReadonlyArray<{ type: string; text?: string }> }
  | { card: 'terminal'; title?: string; output?: string; exitCode?: number }
  | { card: 'diff'; title?: string; diffs: ReadonlyArray<unknown> }
  | { card: 'read'; title?: string; path?: string; content?: ReadonlyArray<{ type: string; text?: string }> };

const RESULT_PREVIEW_LIMIT = 1500;
const ERROR_TARGET_LIMIT = 80;
const ERROR_DETAIL_LIMIT = 200;

export function formatToolResult(
  name: string,
  rawArgs: string,
  data: ToolResultData,
  toolsRegistry: ToolsRegistryLike | undefined,
  agent: unknown,
): string | null {
  if (data.error) {
    return formatError(name, rawArgs, data, data.error);
  }

  const view = presentResultView(name, rawArgs, data, toolsRegistry, agent);
  if (view) {
    const rendered = renderView(name, view);
    if (rendered) return rendered;
  }

  const block = data.message.content[0];
  const result = block !== undefined && block.type === 'tool-result' ? textOf(block.content) : '';
  if (!result) return null;

  return `🔧 \`${name}\` 完成\n${truncate(result)}`;
}

function formatError(
  name: string,
  rawArgs: string,
  data: ToolResultData,
  error: { name: string; code: string },
): string {
  const target = errorTarget(rawArgs);
  const head = target === undefined
    ? `❌ 工具 \`${name}\` 执行失败`
    : `❌ 工具 \`${name}\` 执行失败: \`${target}\``;
  const code = `\`${error.name}: ${error.code}\``;
  const detail = errorDetail(data);
  return detail === '' ? `${head}\n原因: ${code}` : `${head}\n原因: ${code} · ${detail}`;
}

const TARGET_ARG_KEYS = ['file_path', 'path', 'notebook_path', 'command', 'url', 'pattern', 'query'] as const;

function errorTarget(rawArgs: string): string | undefined {
  let args: unknown;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return undefined;
  }
  if (typeof args !== 'object' || args === null) return undefined;
  for (const key of TARGET_ARG_KEYS) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim() !== '') return inline(value.trim(), ERROR_TARGET_LIMIT);
  }
  return undefined;
}

function errorDetail(data: ToolResultData): string {
  const block = data.message.content[0];
  const raw = block !== undefined && block.type === 'tool-result' ? textOf(block.content) : '';
  const text = raw.replace(/^Error:\s*/, '').replace(/\s+/g, ' ').trim();
  return text === '' ? '' : inline(text, ERROR_DETAIL_LIMIT);
}

function inline(text: string, limit: number): string {
  const oneLine = text.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").trim();
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit)}…`;
}

function presentResultView(
  name: string,
  rawArgs: string,
  data: ToolResultData,
  toolsRegistry: ToolsRegistryLike | undefined,
  agent: unknown,
): ToolResultView | undefined {
  if (!toolsRegistry) return undefined;

  try {
    const tool = toolsRegistry.get(name, agent);
    if (tool?.presentResult === undefined) return undefined;

    const block = data.message.content[0];
    const content = block !== undefined && block.type === 'tool-result' ? block.content : [];
    return tool.presentResult(JSON.parse(rawArgs), {
      content,
      isError: block?.isError === true,
      ...(data.meta !== undefined ? { meta: data.meta } : {}),
    }) as ToolResultView | undefined;
  } catch {
    return undefined;
  }
}

function renderView(name: string, view: ToolResultView): string | null {
  const header = `🔧 \`${name}\` 完成`;

  switch (view.card) {
    case 'terminal': {
      const output = (view.output ?? '').trimEnd();
      if (!output) return null;
      const exit = view.exitCode !== undefined && view.exitCode !== 0 ? `\n退出码 ${view.exitCode}` : '';
      return `${header}\n\`\`\`\n${output}\n\`\`\`${exit}`;
    }
    case 'diff': {
      return `${header}\n\`\`\`diff\n${truncate(renderDiffs(view.diffs))}\n\`\`\``;
    }
    case 'read': {
      const content = view.content ? textOf(view.content) : '';
      if (!content) return null;
      const path = view.path ? ` (${view.path})` : '';
      return `${header}${path}\n\`\`\`\n${truncate(content)}\n\`\`\``;
    }
    case 'generic':
    default: {
      const content = view.content ? textOf(view.content) : '';
      if (!content) return null;
      return `${header}\n${truncate(content)}`;
    }
  }
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text') {
        return (b as { text?: string }).text ?? '';
      }
      return '';
    })
    .filter(Boolean)
    .join('');
}

function renderDiffs(diffs: ReadonlyArray<unknown>): string {
  return diffs
    .map((d) => {
      if (typeof d === 'object' && d !== null) {
        const { path, hunks } = d as { path?: string; hunks?: ReadonlyArray<{ text?: string }> };
        const body = (hunks ?? []).map((h) => h.text ?? '').join('\n');
        return path ? `--- ${path} ---\n${body}` : body;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function truncate(text: string): string {
  if (text.length <= RESULT_PREVIEW_LIMIT) return text;
  return `${text.slice(0, RESULT_PREVIEW_LIMIT)}\n…（已截断）`;
}
