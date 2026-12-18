import { describe, expect, it } from 'vitest';
import { pickLatestVersion } from '../../../src/host/plugins/version.ts';
import type { PluginVersionLike } from '../../../src/host/plugins/types.ts';

const version = (over: Partial<PluginVersionLike> & { version: string }): PluginVersionLike => ({
  tags: [],
  prerelease: false,
  bundle: true,
  ...over,
});

describe('pickLatestVersion', () => {
  it('优先 latest 标签', () => {
    const picked = pickLatestVersion([version({ version: '2.0.0' }), version({ version: '3.0.0', tags: ['latest'] })]);
    expect(picked?.version).toBe('3.0.0');
  });

  it('没有标签时跳过预发布，退到最新正式版', () => {
    const picked = pickLatestVersion([version({ version: '3.0.0-rc.1', prerelease: true }), version({ version: '2.1.0' })]);
    expect(picked?.version).toBe('2.1.0');
  });

  it('只考虑兼容且未废弃的版本', () => {
    const picked = pickLatestVersion([
      version({ version: '3.0.0', deprecated: 'broken' }),
      version({ version: '2.5.0', incompatible: { reason: 'dsh' } }),
      version({ version: '2.0.0', prerelease: true }),
    ]);
    expect(picked?.version).toBe('2.0.0');
  });

  it('全部不可用时返回 undefined', () => {
    expect(pickLatestVersion([version({ version: '2.0.0', bundle: false })])).toBeUndefined();
  });
});
