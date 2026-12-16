import { describe, expect, it } from 'vitest';
import {
  buildUnknownCommandReply,
  collectCommandNames,
  parseCommandCandidate,
  suggestCommand,
} from '../../../src/features/commands/unknown-command.ts';

const COMMANDS = ['new', 'reset', 'clear', 'compact', 'goal', 'sessions', 'session', 'to', 'ls', 'model', 'reasoning', 'think', 'cost', 'status', 'preset', 'permission', 'stop', 'help'];

describe('parseCommandCandidate（只把明确的指令形态当指令）', () => {
  it('识别半角与全角前缀', () => {
    expect(parseCommandCandidate('/model')).toEqual({ raw: 'model', name: 'model', prefix: '/' });
    expect(parseCommandCandidate('／help')).toEqual({ raw: 'help', name: 'help', prefix: '／' });
  });

  it('保留大小写与尾部标点用于回显，名字归一化成小写', () => {
    expect(parseCommandCandidate('/Model?')).toEqual({ raw: 'Model?', name: 'model', prefix: '/' });
    expect(parseCommandCandidate('/status。')).toEqual({ raw: 'status。', name: 'status', prefix: '/' });
  });

  it('只要以命令前缀开头就是候选，路径、中文、纯斜杠和前缀后空格也一样', () => {
    expect(parseCommandCandidate('/usr/local/bin')).toEqual({ raw: '/usr/local/bin'.slice(1), name: 'usr/local/bin', prefix: '/' });
    expect(parseCommandCandidate('/今天天气怎么样')).toEqual({ raw: '今天天气怎么样', name: '今天天气怎么样', prefix: '/' });
    expect(parseCommandCandidate('/')).toEqual({ raw: '', name: '', prefix: '/' });
    expect(parseCommandCandidate('/ model')).toEqual({ raw: ' model', name: 'model', prefix: '/' });
    expect(parseCommandCandidate('// model')).toEqual({ raw: '/', name: '/', prefix: '/' });
  });

  it('没有前缀的文本不是指令候选', () => {
    for (const content of ['hello /model', '帮我看看 /etc/hosts', 'hello']) {
      expect(parseCommandCandidate(content), content).toBeUndefined();
    }
  });

  it('忽略 QQ 的 @ 标记后再判定', () => {
    expect(parseCommandCandidate('<@!123456> /modle')).toEqual({ raw: 'modle', name: 'modle', prefix: '/' });
  });
});

describe('suggestCommand（编辑距离建议）', () => {
  it('给出最接近的指令', () => {
    expect(suggestCommand('modle', COMMANDS)).toBe('model');
    expect(suggestCommand('stp', COMMANDS)).toBe('stop');
    expect(suggestCommand('sesions', COMMANDS)).toBe('sessions');
    expect(suggestCommand('hel', COMMANDS)).toBe('help');
    expect(suggestCommand('model', COMMANDS)).toBe('model');
  });

  it('差得太远就不硬给建议', () => {
    expect(suggestCommand('zzzzzzz', COMMANDS)).toBeUndefined();
    expect(suggestCommand('foo', COMMANDS)).toBeUndefined();
  });

  it('别名也算建议目标', () => {
    expect(suggestCommand('resett', COMMANDS)).toBe('reset');
  });
});

describe('buildUnknownCommandReply', () => {
  const base = { raw: 'modle', name: 'modle', prefix: '/' };

  it('有建议时带可点击指令按钮', () => {
    const reply = buildUnknownCommandReply(base, 'model');
    expect(reply).toContain('没有 `/modle` 这个指令');
    expect(reply).toContain('text="/model"');
    expect(reply.split('\n')).toHaveLength(2);
  });

  it('没有建议时提示去掉斜杠再发', () => {
    const reply = buildUnknownCommandReply({ raw: 'zzzzzzz', name: 'zzzzzzz', prefix: '/' }, undefined);
    expect(reply).toContain('如果只是普通文本');
    expect(reply).toContain('/help');
    expect(reply).not.toContain('qqbot-cmd-input');
  });

  it('用法页语境只指向指令清单，不解释普通文本', () => {
    const reply = buildUnknownCommandReply(
      { raw: 'nope', name: 'nope', prefix: '/' },
      undefined,
      { context: 'help' },
    );
    expect(reply).toBe('⚠️ 没有 `/nope` 这个指令。\n全部指令见 `/help`。');
    expect(reply).not.toContain('如果只是普通文本');
  });

  it('全角前缀额外提示用半角', () => {
    const reply = buildUnknownCommandReply({ raw: 'sesions', name: 'sesions', prefix: '／' }, 'sessions');
    expect(reply).toContain('半角');
    expect(reply).toContain('没有 `／sesions` 这个指令');
  });
});

describe('collectCommandNames', () => {
  it('展平别名且保留顺序', () => {
    expect(collectCommandNames([{ name: 'new' }, { name: ['sessions', 'session'] }])).toEqual([
      'new',
      'sessions',
      'session',
    ]);
  });
});
