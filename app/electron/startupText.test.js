// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { startupText } from './startupText.js';

const text = (...languages) => startupText(() => languages);
const english = text('en-US');
const chinese = text('zh-Hans-CN');

describe('startupText', () => {
  it.each(['zh', 'zh-CN', 'zh-Hans-CN', 'zh-Hant-TW', 'zh-HK', 'ZH-cn', 'zh_SG'])('is Chinese for %s', (language) => {
    expect(text(language, 'en-US')).toBe(chinese);
    expect(chinese).not.toBe(english);
  });

  it.each([['en-US'], ['ja'], ['en-US', 'zh-Hans-CN'], ['zha-CN'], []])('is English for %j', (...languages) => {
    expect(text(...languages)).toBe(english);
  });

  it('is English when the language can not be read', () => {
    expect(startupText(() => { throw new Error('no'); })).toBe(english);
    expect(startupText(() => undefined)).toBe(english);
    expect(startupText(undefined)).toBe(english);
  });

  it.each([['English', english], ['Chinese', chinese]])('has every dialog in %s', (_name, texts) => {
    for (const make of [texts.cannotStart, texts.dataReadOnly]) {
      const { title, message } = make('X:\\some\\folder');
      expect(title).toContain('VBLIS');
      expect(message).toContain('X:\\some\\folder');
    }
    const port = texts.portInUse(8123);
    expect(port.title).toContain('VBLIS');
    expect(port.message.match(/8123/g)).toHaveLength(2);
    const notice = texts.fallbackNotice('X:\\some\\folder');
    expect(notice.detail).toContain('X:\\some\\folder');
    expect(notice.message).toContain('VBLIS');
    expect(notice.buttons).toHaveLength(2);
  });
});
