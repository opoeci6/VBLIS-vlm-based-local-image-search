// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROXY_BYPASS_RULES,
  ProxyError,
  chromiumProxyConfig,
  createProxyController,
  normalizeProxyAddress,
  parseProxyChoice,
  parseResolvedProxy,
  readProxySettings,
  registerProxyIpc,
  writeProxySettings,
} from './proxy.js';
import { makeTempDir, removeTempDir } from './runtime/test-helpers.js';

describe('normalizeProxyAddress', () => {
  it.each([
    ['proxy.example.com:8080', 'http://proxy.example.com:8080'],
    ['http://proxy.example.com:8080', 'http://proxy.example.com:8080'],
    ['  http://proxy.example.com:8080/  ', 'http://proxy.example.com:8080'],
    ['proxy:3128/', 'http://proxy:3128'],
    ['HTTP://Proxy.Example.COM:8080', 'http://proxy.example.com:8080'],
    ['PROXY.example.com:8080', 'http://proxy.example.com:8080'],
    ['192.168.1.5:3128', 'http://192.168.1.5:3128'],
    ['http://10.0.0.1:1', 'http://10.0.0.1:1'],
    ['127.0.0.1:7890', 'http://127.0.0.1:7890'],
    ['localhost:7890', 'http://localhost:7890'],
    ['[::1]:7890', 'http://[::1]:7890'],
    ['http://[2001:DB8::1]:3128', 'http://[2001:db8::1]:3128'],
    ['proxy.corp:65535', 'http://proxy.corp:65535'],
    ['proxy.corp:08080', 'http://proxy.corp:8080'],
    // the default port is kept: new URL() alone would drop it
    ['proxy.corp:80', 'http://proxy.corp:80'],
    ['http://proxy.corp:80/', 'http://proxy.corp:80'],
    ['[::1]:80', 'http://[::1]:80'],
  ])('accepts %s', (input, expected) => {
    expect(normalizeProxyAddress(input)).toBe(expected);
  });

  it('is stable: normalising the result changes nothing', () => {
    const once = normalizeProxyAddress('PROXY.Example.com:80');
    expect(normalizeProxyAddress(once)).toBe(once);
  });

  it.each([
    [''],
    ['   '],
    [42],
    [null],
    [undefined],
    [{}],
    ['https://proxy.example.com:8080'],
    ['socks5://proxy.example.com:1080'],
    ['socks4://proxy.example.com:1080'],
    ['ftp://proxy.example.com:21'],
    ['file:///C:/proxy'],
    ['javascript:alert(1)'],
    ['http://user@proxy.example.com:8080'],
    ['http://user:secret@proxy.example.com:8080'],
    ['user:secret@proxy.example.com:8080'],
    ['http://proxy.example.com:8080/path'],
    ['proxy.example.com:8080/path/'],
    ['http://proxy.example.com:8080//'],
    ['http://proxy.example.com:8080?x=1'],
    ['http://proxy.example.com:8080/?'],
    ['http://proxy.example.com:8080#frag'],
    ['http://proxy.example.com:8080/#'],
    ['proxy.example.com'],
    ['http://proxy.example.com'],
    ['proxy.example.com:'],
    ['http://[::1]'],
    ['[::1]'],
    ['proxy.example.com:0'],
    ['proxy.example.com:65536'],
    ['proxy.example.com:99999'],
    ['proxy.example.com:123456'],
    ['proxy.example.com:-1'],
    ['proxy.example.com:80a'],
    ['proxy.example.com:8o80'],
    [':8080'],
    ['http://:8080'],
    ['pro xy.example.com:8080'],
    ['proxy.example.com :8080'],
    ['proxy.example.com:80 80'],
    ['proxy.example.com\u0007:8080'],
    ['proxy.example.com\t:8080'],
    ['prox\u0000y:8080'],
    ['999.1.1.1:8080'],
    ['proxy%41.example.com:8080'],
    ['[::1:8080'],
    ['[zz]:8080'],
    ['a:b:8080'],
    ['http://a' + 'b'.repeat(600) + '.com:8080'],
  ])('refuses %j', (input) => {
    expect(() => normalizeProxyAddress(input)).toThrow(ProxyError);
  });

  it('refuses an address of 513 characters and accepts a shorter one', () => {
    const tail = '.example.com:8080';
    const host = (length) => `${'a'.repeat(63)}.`.repeat(Math.ceil(length / 64)).slice(0, length);
    expect(() => normalizeProxyAddress(host(513 - tail.length) + tail)).toThrow(ProxyError);
    expect(normalizeProxyAddress('a'.repeat(60) + tail)).toBe(`http://${'a'.repeat(60)}${tail}`);
  });
});

describe('parseProxyChoice', () => {
  it('accepts system and none, with no address', () => {
    expect(parseProxyChoice({ mode: 'system' })).toEqual({ mode: 'system', address: null });
    expect(parseProxyChoice({ mode: 'none', address: 'ignored:1' })).toEqual({ mode: 'none', address: null });
  });

  it('normalises a custom address', () => {
    expect(parseProxyChoice({ mode: 'custom', address: ' Proxy:80/ ' })).toEqual({ mode: 'custom', address: 'http://proxy:80' });
  });

  it('returns only the stored fields', () => {
    expect(Object.keys(parseProxyChoice({ mode: 'custom', address: 'p:1', extra: 1 })).sort()).toEqual(['address', 'mode']);
  });

  it.each([
    [undefined],
    [null],
    ['system'],
    [42],
    [[]],
    [{}],
    [{ mode: 'auto' }],
    [{ mode: 'SYSTEM' }],
    [{ mode: 'custom' }],
    [{ mode: 'custom', address: '' }],
    [{ mode: 'custom', address: 'https://p:1' }],
    [{ mode: 'custom', address: 'socks5://p:1' }],
    [{ mode: '__proto__' }],
  ])('refuses %j', (choice) => {
    expect(() => parseProxyChoice(choice)).toThrow(ProxyError);
  });
});

describe('proxy settings file', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = makeTempDir('vblis-proxy-');
    file = path.join(dir, 'proxy-settings.json');
  });
  afterEach(() => removeTempDir(dir));

  it('round-trips every mode', () => {
    for (const settings of [
      { mode: 'system', address: null },
      { mode: 'none', address: null },
      { mode: 'custom', address: 'http://proxy.example.com:8080' },
    ]) {
      expect(writeProxySettings(file, settings)).toBe(true);
      expect(readProxySettings(file)).toEqual(settings);
    }
  });

  it('writes the documented shape and leaves no temp file', () => {
    writeProxySettings(file, { mode: 'custom', address: 'http://p:80' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ mode: 'custom', address: 'http://p:80' });
    expect(fs.readdirSync(dir)).toEqual(['proxy-settings.json']);
  });

  it('creates the folder when it is missing', () => {
    const nested = path.join(dir, 'a', 'b', 'proxy-settings.json');
    expect(writeProxySettings(nested, { mode: 'none', address: null })).toBe(true);
    expect(readProxySettings(nested).mode).toBe('none');
  });

  it('means system when the file is missing', () => {
    expect(readProxySettings(file)).toEqual({ mode: 'system', address: null });
  });

  it.each([
    ['not json'],
    [''],
    ['null'],
    ['[]'],
    ['{"mode":"auto"}'],
    ['{"mode":"custom"}'],
    ['{"mode":"custom","address":"https://p:1"}'],
    ['{"mode":"custom","address":"p"}'],
    ['{"mode":"custom","address":42}'],
  ])('means system when the file holds %j', (text) => {
    fs.writeFileSync(file, text);
    expect(readProxySettings(file)).toEqual({ mode: 'system', address: null });
  });

  it('normalises an address that was edited by hand', () => {
    fs.writeFileSync(file, '{"mode":"custom","address":"Proxy:80"}');
    expect(readProxySettings(file)).toEqual({ mode: 'custom', address: 'http://proxy:80' });
  });

  it('returns false when the file cannot be written, and leaves nothing behind', () => {
    // a folder where the file should be: the rename fails
    fs.mkdirSync(file);
    expect(writeProxySettings(file, { mode: 'none', address: null })).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['proxy-settings.json']);
  });

  it('returns false when the parent is a file', () => {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, '');
    expect(writeProxySettings(path.join(blocker, 'proxy-settings.json'), { mode: 'none', address: null })).toBe(false);
  });
});

describe('chromiumProxyConfig', () => {
  it('system', () => {
    expect(chromiumProxyConfig({ mode: 'system', address: null })).toEqual({ mode: 'system' });
  });

  it('none is direct', () => {
    expect(chromiumProxyConfig({ mode: 'none', address: null })).toEqual({ mode: 'direct' });
  });

  it('custom uses fixed servers, host:port without a scheme, and the bypass rules', () => {
    expect(chromiumProxyConfig({ mode: 'custom', address: 'http://proxy.example.com:8080' })).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'proxy.example.com:8080',
      proxyBypassRules: PROXY_BYPASS_RULES,
    });
    expect(chromiumProxyConfig({ mode: 'custom', address: 'http://[::1]:3128' }).proxyRules).toBe('[::1]:3128');
  });

  it('the bypass rules keep this computer and the home network off the proxy', () => {
    const rules = PROXY_BYPASS_RULES.split(';');
    expect(rules).toEqual([
      '<local>', '*.local', 'localhost', '127.0.0.0/8', '[::1]', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
      '169.254.0.0/16', 'fc00::/7', 'fe80::/10',
    ]);
  });
});

describe('parseResolvedProxy', () => {
  it.each([
    ['DIRECT', 'direct'],
    ['direct', 'direct'],
    ['PROXY 1.2.3.4:80', '1.2.3.4:80'],
    ['PROXY 1.2.3.4:80; DIRECT', '1.2.3.4:80'],
    ['PROXY proxy.corp:8080;PROXY other:1', 'proxy.corp:8080'],
    ['  PROXY   [::1]:3128 ; DIRECT', '[::1]:3128'],
    ['HTTPS secure.corp:443', 'https://secure.corp:443'],
    ['SOCKS5 h:1080', 'socks5://h:1080'],
    ['SOCKS4 h:1080', 'socks4://h:1080'],
    ['SOCKS h:1080', 'socks4://h:1080'],
    ['DIRECT; PROXY 1.2.3.4:80', 'direct'],
    ['', null],
    ['   ', null],
    [';', null],
    ['PROXY', null],
    ['QUIC h:443', null],
    ['PROXY a b', null],
    [undefined, null],
    [null, null],
    [42, null],
  ])('%j -> %j', (text, expected) => {
    expect(parseResolvedProxy(text)).toBe(expected);
  });
});

function fakeSession({ resolve = 'DIRECT', setProxy } = {}) {
  return {
    setProxy: vi.fn(setProxy ?? (async () => {})),
    resolveProxy: vi.fn(typeof resolve === 'function' ? resolve : async () => resolve),
    closeAllConnections: vi.fn(async () => {}),
  };
}

const silentLogger = () => ({ error: vi.fn(), warn: vi.fn(), log: vi.fn() });

describe('createProxyController', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = makeTempDir('vblis-proxy-');
    file = path.join(dir, 'proxy-settings.json');
  });
  afterEach(() => {
    vi.useRealTimers();
    removeTempDir(dir);
  });

  const make = (session, options = {}) => createProxyController({ session, file, logger: silentLogger(), ...options });

  describe('settings, apply and get', () => {
    it('starts from the file, system when there is none', () => {
      expect(make(fakeSession()).settings()).toEqual({ mode: 'system', address: null });
      writeProxySettings(file, { mode: 'custom', address: 'http://p:80' });
      expect(make(fakeSession()).settings()).toEqual({ mode: 'custom', address: 'http://p:80' });
    });

    it('apply() hands the session the config for the current mode, and never closes connections', async () => {
      writeProxySettings(file, { mode: 'custom', address: 'http://p:8080' });
      const session = fakeSession();
      await make(session).apply();
      expect(session.setProxy).toHaveBeenCalledWith(chromiumProxyConfig({ mode: 'custom', address: 'http://p:8080' }));
      expect(session.closeAllConnections).not.toHaveBeenCalled();
    });

    it('apply() never throws', async () => {
      const logger = silentLogger();
      const session = fakeSession({ setProxy: async () => { throw new Error('boom'); } });
      await expect(createProxyController({ session, file, logger }).apply()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalled();
    });

    it('apply() never throws when setProxy throws synchronously', async () => {
      const session = fakeSession();
      session.setProxy = () => { throw new Error('sync boom'); };
      await expect(make(session).apply()).resolves.toBeUndefined();
    });

    it('get() for none and custom does not ask the session', async () => {
      const session = fakeSession();
      writeProxySettings(file, { mode: 'none', address: null });
      expect(await make(session).get()).toEqual({ mode: 'none', address: null, effective: 'direct' });
      writeProxySettings(file, { mode: 'custom', address: 'http://proxy.corp:80' });
      expect(await make(session).get()).toEqual({ mode: 'custom', address: 'http://proxy.corp:80', effective: 'proxy.corp:80' });
      expect(session.resolveProxy).not.toHaveBeenCalled();
    });

    it.each([
      ['DIRECT', 'direct'],
      ['PROXY 1.2.3.4:80; DIRECT', '1.2.3.4:80'],
      ['HTTPS h:443', 'https://h:443'],
      ['SOCKS5 h:1080', 'socks5://h:1080'],
      ['SOCKS h:1080', 'socks4://h:1080'],
      ['', null],
    ])('get() in system mode resolves %j to %j', async (answer, effective) => {
      const session = fakeSession({ resolve: answer });
      expect(await make(session).get()).toEqual({ mode: 'system', address: null, effective });
      expect(session.resolveProxy).toHaveBeenCalledWith('https://github.com/');
    });

    it('get() reports null when resolveProxy throws or rejects', async () => {
      const rejecting = fakeSession({ resolve: async () => { throw new Error('no'); } });
      expect((await make(rejecting).get()).effective).toBeNull();
      const throwing = fakeSession({ resolve: () => { throw new Error('no'); } });
      expect((await make(throwing).get()).effective).toBeNull();
    });

    it('get() reports null when resolving takes longer than the timeout', async () => {
      vi.useFakeTimers();
      const session = fakeSession({ resolve: () => new Promise(() => {}) });
      const pending = make(session, { resolveTimeoutMs: 3000 }).get();
      await vi.advanceTimersByTimeAsync(2999);
      let settled = false;
      pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ mode: 'system', address: null, effective: null });
    });

    it('get() leaves no timer behind when resolving is quick', async () => {
      vi.useFakeTimers();
      await make(fakeSession()).get();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('set', () => {
    it('saves, applies and answers with the new state', async () => {
      const session = fakeSession();
      const controller = make(session);
      const result = await controller.set({ mode: 'custom', address: ' Proxy.Corp:80/ ' });
      expect(result).toEqual({
        success: true,
        proxy: { mode: 'custom', address: 'http://proxy.corp:80', effective: 'proxy.corp:80' },
      });
      expect(session.setProxy).toHaveBeenCalledWith({
        mode: 'fixed_servers',
        proxyRules: 'proxy.corp:80',
        proxyBypassRules: PROXY_BYPASS_RULES,
      });
      expect(readProxySettings(file)).toEqual({ mode: 'custom', address: 'http://proxy.corp:80' });
      expect(controller.settings()).toEqual({ mode: 'custom', address: 'http://proxy.corp:80' });
      expect(session.closeAllConnections).not.toHaveBeenCalled();
    });

    it('can go back to none and system', async () => {
      const session = fakeSession({ resolve: 'PROXY 9.9.9.9:3128' });
      const controller = make(session);
      await controller.set({ mode: 'custom', address: 'p:1' });
      expect(await controller.set({ mode: 'none' })).toEqual({
        success: true,
        proxy: { mode: 'none', address: null, effective: 'direct' },
      });
      expect(session.setProxy).toHaveBeenLastCalledWith({ mode: 'direct' });
      expect(await controller.set({ mode: 'system' })).toEqual({
        success: true,
        proxy: { mode: 'system', address: null, effective: '9.9.9.9:3128' },
      });
      expect(session.setProxy).toHaveBeenLastCalledWith({ mode: 'system' });
      expect(readProxySettings(file)).toEqual({ mode: 'system', address: null });
    });

    it.each([
      [{ mode: 'custom', address: 'https://p:1' }],
      [{ mode: 'custom', address: 'p' }],
      [{ mode: 'custom', address: 'u:pw@p:1' }],
      [{ mode: 'bogus' }],
      [null],
      ['system'],
    ])('refuses %j as invalid_address and changes nothing', async (choice) => {
      writeProxySettings(file, { mode: 'none', address: null });
      const before = fs.readFileSync(file, 'utf8');
      const session = fakeSession();
      const controller = make(session);
      expect(await controller.set(choice)).toEqual({ success: false, error: 'invalid_address' });
      expect(session.setProxy).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(controller.settings().mode).toBe('none');
    });

    it('fails and keeps the old settings when the file cannot be written', async () => {
      const session = fakeSession();
      // a folder where the file should be: reading it means system, writing it fails
      fs.mkdirSync(file);
      const controller = make(session);
      expect(await controller.set({ mode: 'none' })).toEqual({ success: false, error: 'failed' });
      expect(session.setProxy).not.toHaveBeenCalled();
      expect(controller.settings()).toEqual({ mode: 'system', address: null });
    });

    it('fails and rolls back the file when setProxy rejects', async () => {
      writeProxySettings(file, { mode: 'custom', address: 'http://old.corp:3128' });
      const before = fs.readFileSync(file, 'utf8');
      const session = fakeSession({ setProxy: async () => { throw new Error('bad config'); } });
      const logger = silentLogger();
      const controller = createProxyController({ session, file, logger });
      expect(await controller.set({ mode: 'custom', address: 'new.corp:80' })).toEqual({ success: false, error: 'failed' });
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(readProxySettings(file)).toEqual({ mode: 'custom', address: 'http://old.corp:3128' });
      expect(controller.settings()).toEqual({ mode: 'custom', address: 'http://old.corp:3128' });
      expect(logger.error).toHaveBeenCalled();
      // the session was only asked for the new config: nothing was applied, so the old one is still in force
      expect(session.setProxy).toHaveBeenCalledTimes(1);
    });

    it('a failed save does not stop the next one', async () => {
      let fail = true;
      const session = fakeSession({
        setProxy: async () => {
          if (fail) throw new Error('once');
        },
      });
      const controller = make(session);
      expect((await controller.set({ mode: 'none' })).success).toBe(false);
      fail = false;
      expect((await controller.set({ mode: 'none' })).success).toBe(true);
    });

    it('runs saves one after the other', async () => {
      const events = [];
      const gates = [];
      const session = fakeSession({
        setProxy: (config) => {
          events.push(`start ${config.mode}`);
          return new Promise((resolve) => {
            gates.push(() => {
              events.push(`end ${config.mode}`);
              resolve();
            });
          });
        },
      });
      const controller = make(session);
      const first = controller.set({ mode: 'none' });
      const second = controller.set({ mode: 'custom', address: 'p:1' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toEqual(['start direct']);
      gates[0]();
      await first;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toEqual(['start direct', 'end direct', 'start fixed_servers']);
      gates[1]();
      expect((await second).success).toBe(true);
      // the last save wins, in the file and in memory
      expect(readProxySettings(file)).toEqual({ mode: 'custom', address: 'http://p:1' });
      expect(controller.settings().mode).toBe('custom');
    });

    it('rolls back to the state the previous save left, not the one before it', async () => {
      const session = fakeSession({
        setProxy: async (config) => {
          if (config.mode === 'system') throw new Error('no');
        },
      });
      const controller = make(session);
      await controller.set({ mode: 'none' });
      await controller.set({ mode: 'system' });
      expect(readProxySettings(file)).toEqual({ mode: 'none', address: null });
      expect(controller.settings().mode).toBe('none');
    });
  });
});

describe('registerProxyIpc', () => {
  it('registers proxy:get and proxy:set through handleTrusted', async () => {
    const handlers = {};
    const handleTrusted = vi.fn((channel, handler) => {
      handlers[channel] = handler;
    });
    const controller = {
      get: vi.fn(async () => ({ mode: 'system', address: null, effective: 'direct' })),
      set: vi.fn(async () => ({ success: true })),
    };
    registerProxyIpc({ handleTrusted, controller });

    expect(Object.keys(handlers).sort()).toEqual(['proxy:get', 'proxy:set']);
    expect(await handlers['proxy:get']({})).toEqual({ mode: 'system', address: null, effective: 'direct' });
    const choice = { mode: 'custom', address: 'p:1' };
    expect(await handlers['proxy:set']({}, choice)).toEqual({ success: true });
    expect(controller.set).toHaveBeenCalledWith(choice);
  });

  it('the choice from the page is validated before anything changes', async () => {
    const dir = makeTempDir('vblis-proxy-');
    try {
      const file = path.join(dir, 'proxy-settings.json');
      const session = fakeSession();
      const controller = createProxyController({ session, file, logger: silentLogger() });
      const handlers = {};
      registerProxyIpc({ handleTrusted: (channel, handler) => { handlers[channel] = handler; }, controller });
      expect(await handlers['proxy:set']({}, { mode: 'custom', address: 'socks5://p:1' })).toEqual({
        success: false,
        error: 'invalid_address',
      });
      expect(session.setProxy).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      removeTempDir(dir);
    }
  });
});
