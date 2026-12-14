// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compareVersions, isPrerelease, parseVersion } from './version.js';

describe('parseVersion', () => {
  it('reads a version with or without the leading v', () => {
    expect(parseVersion('0.10.1')).toEqual({ major: 0, minor: 10, patch: 1, prerelease: [], text: '0.10.1' });
    expect(parseVersion('v0.10.1')).toMatchObject({ major: 0, minor: 10, patch: 1, prerelease: [], text: '0.10.1' });
  });

  it('reads prerelease identifiers', () => {
    expect(parseVersion('v0.10.1-rc.1')).toMatchObject({ prerelease: ['rc', '1'], text: '0.10.1-rc.1' });
    expect(parseVersion('1.0.0-alpha-1.x-y')).toMatchObject({ prerelease: ['alpha-1', 'x-y'] });
    expect(parseVersion('1.0.0-0.3.7').prerelease).toEqual(['0', '3', '7']);
  });

  it.each([
    '',
    'v',
    '1',
    '1.2',
    '1.2.3.4',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.3-',
    '1.2.3-rc.',
    '1.2.3-.rc',
    '1.2.3-rc..1',
    '1.2.3-rc.01',
    '1.2.3-rc_1',
    '1.2.3+build',
    '1.2.3-rc.1+build.5',
    'vv1.2.3',
    'V1.2.3',
    ' 1.2.3',
    '1.2.3 ',
    'runtime-packs',
    '1.2.x',
    '-1.2.3',
    '99999999999999999999.0.0',
  ])('rejects %j', (text) => {
    expect(parseVersion(text)).toBeNull();
  });

  it('rejects what is not text', () => {
    for (const value of [null, undefined, 1, {}, [], ['1.2.3']]) expect(parseVersion(value)).toBeNull();
  });
});

describe('compareVersions', () => {
  const ordered = [
    '0.9.2',
    '0.10.0',
    '0.10.1-alpha',
    '0.10.1-alpha.1',
    '0.10.1-alpha.beta',
    '0.10.1-beta',
    '0.10.1-beta.2',
    '0.10.1-beta.11',
    '0.10.1-rc.1',
    '0.10.1-rc.2',
    '0.10.1',
    '0.10.2',
    '0.10.10',
    '0.11.0',
    '1.0.0',
  ];

  it('orders the list by semver precedence, in both directions', () => {
    for (let low = 0; low < ordered.length; low += 1) {
      for (let high = low + 1; high < ordered.length; high += 1) {
        expect(compareVersions(ordered[low], ordered[high]), `${ordered[low]} < ${ordered[high]}`).toBe(-1);
        expect(compareVersions(ordered[high], ordered[low]), `${ordered[high]} > ${ordered[low]}`).toBe(1);
      }
      expect(compareVersions(ordered[low], ordered[low])).toBe(0);
    }
  });

  it('compares numbers as numbers, not as text', () => {
    expect(compareVersions('0.10.1', '0.10.10')).toBe(-1);
    expect(compareVersions('0.9.0', '0.10.0')).toBe(-1);
    expect(compareVersions('1.0.0-rc.9', '1.0.0-rc.10')).toBe(-1);
  });

  it('puts numeric identifiers below alphanumeric ones, and a shorter list below a longer one', () => {
    expect(compareVersions('1.0.0-1', '1.0.0-a')).toBe(-1);
    expect(compareVersions('1.0.0-rc', '1.0.0-rc.1')).toBe(-1);
  });

  it('ignores the leading v and accepts parsed versions', () => {
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions(parseVersion('1.2.4'), 'v1.2.3')).toBe(1);
  });

  it('throws for something that is not a version', () => {
    expect(() => compareVersions('1.2', '1.2.3')).toThrow(TypeError);
    expect(() => compareVersions('1.2.3', 'x')).toThrow(TypeError);
  });
});

describe('isPrerelease', () => {
  it('is true with a prerelease part only', () => {
    expect(isPrerelease('0.10.1-rc.1')).toBe(true);
    expect(isPrerelease(parseVersion('v1.0.0-0'))).toBe(true);
    expect(isPrerelease('0.10.1')).toBe(false);
    expect(isPrerelease('nonsense')).toBe(false);
  });
});
