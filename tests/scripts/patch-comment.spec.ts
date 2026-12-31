import { describe, expect, it } from 'vitest';
import { writeReloadComment } from '../../scripts/lib/patch-comment.mjs';

const artifact = 'dsh-qqterm-0.0.2-20261231-103000.tgz';

describe('writeReloadComment', () => {
  const source = [
    '# user note',
    '- id: ui-settings-general',
    '  config:',
    '    enabled: true',
    '- id: qqterm',
    '  config:',
    '    appId: "1"',
    '    access:',
    '      owner: "u"',
    '- id: plugin-market',
    '  config:',
    '    indexes: []',
    '',
  ].join('\n');

  it('writes the tgz filename inside the qqterm config block', () => {
    const result = writeReloadComment(source, artifact);
    expect(result).toContain('      owner: "u"\n    # ' + artifact + '\n- id: plugin-market');
    expect(result).toContain('# user note');
    expect(result).not.toContain('deploy reload trigger');
  });

  it('replaces its previous comment and removes old markers', () => {
    const previous = writeReloadComment(source + '# deploy reload trigger 2026-12-30T00:00:00.000Z\n', artifact);
    const next = writeReloadComment(previous, 'dsh-qqterm-0.0.3-20261231-110000.tgz');
    expect(next).not.toContain(artifact);
    expect(next).not.toContain('deploy reload trigger');
    expect(next.match(/# dsh-qqterm-0\.0\.3-20261231-110000\.tgz/g)).toHaveLength(1);
    expect(writeReloadComment(next, 'dsh-qqterm-0.0.3-20261231-110000.tgz')).toBe(next);
    const timestamped = writeReloadComment(source, '2026-12-30T00:00:00.000Z');
    expect(writeReloadComment(timestamped, artifact)).not.toContain('2026-12-30T00:00:00.000Z');
  });

  it('preserves user comments inside the qqterm block', () => {
    const marked = source.replace('    appId: "1"', '    # keep me\n    appId: "1"');
    expect(writeReloadComment(marked, artifact)).toContain('    # keep me\n');
  });

  it('falls back to a top-level comment without a qqterm entry', () => {
    const plain = ['- id: plugin-market', '  config:', '    indexes: []', ''].join('\n');
    expect(writeReloadComment(plain, artifact)).toBe(plain + '# ' + artifact + '\n');
    expect(writeReloadComment(plain + '# ' + artifact + '\n', artifact)).toBe(plain + '# ' + artifact + '\n');
  });

  it('keeps timestamp comments outside the qqterm block', () => {
    const outside = '# 2025-01-01T00:00:00.000Z\n';
    expect(writeReloadComment(outside + source, artifact).startsWith(outside)).toBe(true);
    const plain = ['- id: plugin-market', '  config:', '    indexes: []', ''].join('\n');
    expect(writeReloadComment(outside + plain, artifact)).toBe(outside + plain + '# ' + artifact + '\n');
  });

  it('removes a generated top-level artifact comment once qqterm exists', () => {
    const result = writeReloadComment('# ' + artifact + '\n' + source, artifact);
    expect(result.match(/# dsh-qqterm-.+\.tgz/g)).toHaveLength(1);
    expect(result.startsWith('# user note')).toBe(true);
  });
});
