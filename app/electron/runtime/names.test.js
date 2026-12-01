// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isSafeComponent, isSafeRelativePosixPath } from './names.js';

describe('isSafeComponent', () => {
  it.each([
    ['vblis-rt-base-0123456789abcdef.tar.xz.001'],
    ['base-0123456789abcdef'],
    ['data.bin'],
    ['modül.日本.py'],
    ['with space.txt'],
    ['.hidden'],
    ['console.txt'], // starts like CON but is not a device name
    ['COM10.txt'],
    ['a'.repeat(255)],
  ])('accepts %s', (name) => {
    expect(isSafeComponent(name)).toBe(true);
  });

  it.each([
    [''],
    ['.'],
    ['..'],
    ['a/b'],
    ['a\\b'],
    ['C:x'],
    ['a<b'],
    ['a>b'],
    ['a"b'],
    ['a|b'],
    ['a?b'],
    ['a*b'],
    ['a\u0001b'],
    ['a\u007fb'],
    ['trailing.'],
    ['trailing '],
    ['NUL'],
    ['nul'],
    ['NUL.tar.xz.001'],
    ['Nul.txt'],
    ['CON'],
    ['PRN.x'],
    ['AUX'],
    ['COM1'],
    ['com9.tar'],
    ['LPT1.txt'],
    ['COM\u00b9'],
    ['CONIN$'],
    ['CONOUT$.x'],
    ['NUL .txt'], // Windows ignores the space before the dot
    ['a'.repeat(256)],
    [null],
    [undefined],
    [7],
  ])('rejects %j', (name) => {
    expect(isSafeComponent(name)).toBe(false);
  });
});

describe('isSafeRelativePosixPath', () => {
  it('accepts plain relative paths', () => {
    expect(isSafeRelativePosixPath('data.bin')).toBe(true);
    expect(isSafeRelativePosixPath('torch/lib/torch_cpu.dll')).toBe(true);
    expect(isSafeRelativePosixPath('site-packages/pkg dir/mod.py')).toBe(true);
  });

  it.each([[''], ['/abs'], ['a//b'], ['a/'], ['./a'], ['a/./b'], ['a/../b'], ['..'], ['a\\b'], ['C:/x'], ['a/NUL'], ['a/b.'], [3]])('rejects %j', (value) => {
    expect(isSafeRelativePosixPath(value)).toBe(false);
  });
});
