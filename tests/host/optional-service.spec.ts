import { describe, expect, it } from 'vitest';
import { optionalService } from '../../src/host/optional-service.ts';

describe('optionalService', () => {
  it('只认 ctx.get：属性访问会抛的 Cordis 形态照样拿得到', () => {
    const service = { list: async () => [] };
    const ctx = { get: (name: string) => (name === 'workspaceRegistry' ? service : undefined) };
    Object.defineProperty(ctx, 'workspaceRegistry', {
      get() {
        throw new Error('cannot get property "workspaceRegistry" without inject');
      },
    });

    expect(optionalService(ctx, 'workspaceRegistry')).toBe(service);
  });

  it('ctx.get 返回 undefined 就是缺失，不再回退属性读取', () => {
    const ctx = { get: () => undefined, workspaceRegistry: { list: async () => [] } };

    expect(optionalService(ctx, 'workspaceRegistry')).toBeUndefined();
  });
});
