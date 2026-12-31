import { describe, expect, it } from 'vitest';
import type { OpenApiLike } from '../../src/types.ts';
import { buildCommandRegistry } from '../../src/features/commands/index.ts';
import type { CommandDeps } from '../../src/features/commands/types.ts';
import type { ShellPort } from '../../src/features/shell-port.ts';
import type { SessionManager } from '../../src/features/session/index.ts';
import { findCommandInvocation } from '../../src/features/commands/dispatch.ts';
import {
  MENU_MAX_CHILDREN,
  MENU_MAX_ITEMS,
  menuEntries,
  menuItems,
  syncCommandMenu,
  type MenuItemPayload,
} from '../../src/platform/command-menu.ts';

function commandList() {
  const manager = new Proxy({}, { get: () => () => false }) as unknown as SessionManager;
  const shell: ShellPort = {
    root: () => '',
    async run() { throw new Error('shell not used'); },
    async start() { throw new Error('shell not used'); },
  };
  return buildCommandRegistry({ manager, shell, sendText: () => {}, gitSummaryMaxFiles: 20 } as unknown as CommandDeps).all;
}

const COMMANDS = commandList();
const OUR_ITEMS = menuItems(COMMANDS);

interface Call {
  method: 'get' | 'put';
  path: string;
  body?: unknown;
}

function makeApi(items?: Array<Record<string, unknown>>) {
  const calls: Call[] = [];
  const api = {
    get: async (path: string) => {
      calls.push({ method: 'get', path });
      return items === undefined ? { version: 1 } : { version: 1, menu: { items } };
    },
    post: async () => ({}),
    put: async (path: string, body?: unknown) => {
      calls.push({ method: 'put', path, body });
      return { version: 2 };
    },
  } as unknown as OpenApiLike;
  return { api, calls };
}

function putItems(calls: Call[]): MenuItemPayload[] {
  const put = calls.find((call) => call.method === 'put');
  return (put?.body as { menu: { items: MenuItemPayload[] } }).menu.items;
}

describe('菜单来自功能层命令目录', () => {
  it('两个平铺按钮 + 权限预设 / 思考强度两个折叠项', () => {
    expect(menuEntries(COMMANDS).map((item) => item.name)).toEqual([
      '会话状态', '会话列表', '权限预设', '思考强度',
    ]);
    expect(OUR_ITEMS.filter((item) => item.type === 'menu').map((item) => item.name)).toEqual(['权限预设', '思考强度']);
  });

  it('权限子菜单列出查看与四个预设', () => {
    const permission = OUR_ITEMS.find((item) => item.name === '权限预设');
    expect(permission?.sub_menu_items?.map((child) => child.send_message)).toEqual([
      '/permission',
      '/permission\u3000read-only',
      '/permission\u3000workspace-write',
      '/permission\u3000danger-full-access',
      '/permission\u3000auto',
    ]);
  });

  it('思考强度子菜单列出查看与四个档位', () => {
    const reasoning = OUR_ITEMS.find((item) => item.name === '思考强度');
    expect(reasoning?.sub_menu_items?.map((child) => child.send_message)).toEqual([
      '/reasoning',
      '/reasoning\u3000off',
      '/reasoning\u3000low',
      '/reasoning\u3000high',
      '/reasoning\u3000max',
    ]);
  });

  it('符合平台限制：顶层 ≤10 项、折叠项 1–5 个子菜单、名字长度', () => {
    expect(menuEntries(COMMANDS).length).toBeLessThanOrEqual(MENU_MAX_ITEMS);
    for (const item of OUR_ITEMS) {
      expect(item.name.length * 2).toBeLessThanOrEqual(10);
      if (item.type === 'menu') {
        const children = item.sub_menu_items ?? [];
        expect(children.length).toBeGreaterThan(0);
        expect(children.length).toBeLessThanOrEqual(MENU_MAX_CHILDREN);
        for (const child of children) {
          expect(child.type).toBe('send_message');
          expect(child.name.length * 2).toBeLessThanOrEqual(14);
          // 半角空格会被 QQ 客户端显示成 `+`，菜单文字不能含半角空格。
          expect(child.send_message).not.toContain(' ');
        }
      }
    }
  });

  it('折叠项点击后填入的命令能被命令解析识别出参数', () => {
    for (const item of OUR_ITEMS) {
      for (const child of item.sub_menu_items ?? []) {
        const invocation = findCommandInvocation(child.send_message ?? '', COMMANDS);
        expect(invocation?.command.name).toBeDefined();
      }
    }
    const permissionAuto = OUR_ITEMS
      .find((item) => item.name === '权限预设')
      ?.sub_menu_items?.find((child) => child.name === '自动审查');
    expect(findCommandInvocation(permissionAuto?.send_message ?? '', COMMANDS)?.raw).toBe('auto');
  });
});

describe('syncCommandMenu', () => {
  it('空菜单时写入命令目录生成的入口', async () => {
    const { api, calls } = makeApi();
    const result = await syncCommandMenu(api, COMMANDS);

    expect(result).toEqual({ action: 'updated', count: 4 });
    const put = calls.find((call) => call.method === 'put');
    expect(put?.path).toBe('/v2/menu');
    expect(put?.body).toEqual({ menu: { items: OUR_ITEMS } });
  });

  it('菜单已是目标状态时不再 PUT', async () => {
    const { api, calls } = makeApi(OUR_ITEMS);
    const result = await syncCommandMenu(api, COMMANDS);

    expect(result).toEqual({ action: 'unchanged', count: 4 });
    expect(calls.some((call) => call.method === 'put')).toBe(false);
  });

  it('服务端补了 icon 之类字段时仍判定为一致', async () => {
    const withIcon = OUR_ITEMS.map((item) => ({
      ...item,
      icon: 'https://example.com/a.png',
      ...(item.sub_menu_items
        ? { sub_menu_items: item.sub_menu_items.map((child) => ({ ...child, icon: 'https://example.com/b.png' })) }
        : {}),
    }));
    const { api, calls } = makeApi(withIcon);
    const result = await syncCommandMenu(api, COMMANDS);

    expect(result).toEqual({ action: 'unchanged', count: 4 });
    expect(calls.some((call) => call.method === 'put')).toBe(false);
  });

  it('整表覆盖：已有其它按钮时直接写本插件入口', async () => {
    const manual = { type: 'link', name: '官网', link: 'https://example.com' };
    const { api, calls } = makeApi([manual]);
    const result = await syncCommandMenu(api, COMMANDS);

    expect(result).toEqual({ action: 'updated', count: 4 });
    expect(putItems(calls)).toEqual(OUR_ITEMS);
  });

  it('已有按钮被整表覆盖，不残留', async () => {
    const legacy = Array.from({ length: 12 }, (_, i) => ({
      type: 'send_message',
      name: `m${i}`,
      send_message: `/m${i}`,
    }));
    const { api, calls } = makeApi(legacy);
    const result = await syncCommandMenu(api, COMMANDS);

    expect(result).toEqual({ action: 'updated', count: 4 });
    expect(putItems(calls)).toEqual(OUR_ITEMS);
  });
});
