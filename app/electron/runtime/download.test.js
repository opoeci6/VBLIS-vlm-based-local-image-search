// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError } from './errors.js';
import { checkFreeSpace, createSpeedMeter, deleteDownloads, downloadPart, remainingDownloadBytes } from './download.js';
import { FETCH_BAD_PORTS, makeTempDir, noSleep, removeTempDir, sha256, startServer } from './test-helpers.js';

const BODY = Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 7 + 3) % 251));
const part = { name: 'part.tar.xz', size: BODY.length, sha256: sha256(BODY) };

// Nothing here may depend on the speed of the machine: the stall timeout is long, and only the test
// about a real stall uses a short one (the server really stops sending, so the wait is certain to end)
vi.setConfig({ testTimeout: 60_000 });

// The failure message carries the whole error, so a surprise (say "network" instead of "cancelled") says why
async function expectCode(promise, code) {
  const error = await promise.then(() => null, (reason) => reason);
  expect(error?.code, error ? `${error.code}: ${error.detail ?? error.message}` : 'it did not fail').toBe(code);
}

let dir;
let server;
const files = () => fs.readdirSync(dir).sort();

beforeEach(async () => {
  dir = makeTempDir();
  server = await startServer({ '/part.tar.xz': { body: BODY, etag: '"v1"', plan: [] } });
});
afterEach(async () => {
  await server.close();
  removeTempDir(dir);
});

const options = (extra = {}) => ({
  part,
  url: server.url('/part.tar.xz'),
  dir,
  fetch: (url, init) => fetch(url, init),
  sleep: noSleep,
  backoffMs: [0, 0, 0],
  stallMs: 60_000,
  progressIntervalMs: 0,
  ...extra,
});

const run = (extra) => downloadPart(options(extra));
const plan = (...steps) => server.routes['/part.tar.xz'].plan.push(...steps);

describe('downloadPart', () => {
  it('downloads, verifies and renames the part', async () => {
    const progress = [];
    const file = await run({ onProgress: (p) => progress.push(p) });
    expect(file).toBe(path.join(dir, part.name));
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(files()).toEqual([part.name]); // no .partial, no .json
    expect(progress.at(-1)).toMatchObject({ bytesDone: BODY.length, bytesTotal: BODY.length });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].range).toBeNull();
  });

  it('follows a 302 redirect', async () => {
    server.routes['/blob'] = server.routes['/part.tar.xz'];
    plan({ redirect: '/blob' });
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests.map((r) => r.path)).toEqual(['/part.tar.xz', '/blob']);
  });

  it('resumes after a dropped connection, asking for the original url with Range and If-Range', async () => {
    server.routes['/blob'] = server.routes['/part.tar.xz'];
    plan({ redirect: '/blob' }, { dropAfter: 2500 }, { redirect: '/blob' });
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    const originals = server.requests.filter((r) => r.path === '/part.tar.xz');
    expect(originals).toHaveLength(2); // the first request and the resume: the redirect is not remembered
    // the first request already went through the redirect, then the connection dropped
    const resumed = server.requests.at(-1);
    expect(resumed.path).toBe('/blob');
    // Whether the client had read any of the 2500 bytes before the reset depends on timing (on a busy
    // machine the reset can win): with bytes it resumes with Range + If-Range, without bytes it starts over.
    // The sure case, bytes read and then silence, is the stall test below.
    if (resumed.range !== null) {
      expect(resumed.range).toMatch(/^bytes=\d+-$/);
      const offset = Number(/\d+/.exec(resumed.range)[0]);
      expect(offset).toBeGreaterThan(0);
      expect(offset).toBeLessThanOrEqual(2500);
      expect(resumed.ifRange).toBe('"v1"');
    }
  });

  it('resumes a partial file left by an earlier run (hashing it first)', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), BODY.subarray(0, 4000));
    fs.writeFileSync(path.join(dir, `${part.name}.json`), JSON.stringify({ url: 'x', size: part.size, etag: '"v1"', sha256: part.sha256 }));
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({ range: 'bytes=4000-', ifRange: '"v1"' });
  });

  it('starts over when the server answers a range request with 200 (ETag changed)', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), BODY.subarray(0, 4000));
    fs.writeFileSync(path.join(dir, `${part.name}.json`), JSON.stringify({ url: 'x', size: part.size, etag: '"old"', sha256: part.sha256 }));
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests[0].ifRange).toBe('"old"');
    expect(server.requests).toHaveLength(1);
  });

  it('starts over when the server ignores Range', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), BODY.subarray(0, 4000));
    fs.writeFileSync(path.join(dir, `${part.name}.json`), JSON.stringify({ url: 'x', size: part.size, etag: '"v1"', sha256: part.sha256 }));
    plan({ ignoreRange: true });
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
  });

  it('discards a partial file that has no matching description', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), Buffer.from('stale bytes'));
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests[0].range).toBeNull();
  });

  it('discards a partial file whose description belongs to another part', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), BODY.subarray(0, 1000));
    fs.writeFileSync(path.join(dir, `${part.name}.json`), JSON.stringify({ url: 'x', size: part.size, etag: '"v1"', sha256: 'f'.repeat(64) }));
    await run();
    expect(server.requests[0].range).toBeNull();
  });

  it('retries after a 503 and gives up with "network" after the last backoff', async () => {
    plan({ status: 503 }, { status: 503 });
    expect(fs.readFileSync(await run()).equals(BODY)).toBe(true);
    expect(server.requests).toHaveLength(3);

    fs.rmSync(path.join(dir, part.name));
    server.requests.length = 0;
    plan({ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 });
    await expectCode(run(), 'network');
    expect(server.requests).toHaveLength(4); // the first try and three retries
  });

  it('waits the backoff between retries', async () => {
    const sleep = vi.fn(async () => {});
    plan({ status: 503 }, { status: 503 }, { status: 503 });
    await run({ sleep, backoffMs: [2000, 5000, 15000] });
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([2000, 5000, 15000]);
  });

  it('does not retry a 404', async () => {
    server.routes['/part.tar.xz'].plan.length = 0;
    delete server.routes['/part.tar.xz'];
    await expectCode(run(), 'network');
    expect(server.requests).toHaveLength(1);
  });

  it('retries when the server is unreachable, then fails with "network"', async () => {
    const gone = await startServer({}); // a port that just had a server: connection refused
    const goneUrl = gone.url('/part.tar.xz');
    await gone.close();
    await expectCode(run({ url: goneUrl, backoffMs: [0, 0] }), 'network');
  });

  it('fails with hash_mismatch on wrong bytes, and deletes the partial file', async () => {
    plan({ garbage: true });
    await expectCode(run(), 'hash_mismatch');
    expect(files()).toEqual([]);
    expect(server.requests).toHaveLength(1); // not retried
  });

  it('fails with hash_mismatch when the server sends a body of another size', async () => {
    server.routes['/part.tar.xz'].body = BODY.subarray(0, 5000);
    await expectCode(run(), 'hash_mismatch');
    expect(files()).toEqual([]);
  });

  it('retries after a stall (no bytes for stallMs)', async () => {
    plan({ stallAfter: 1000 });
    const file = await run({ stallMs: 1500, backoffMs: [0, 0, 0, 0, 0] });
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1].range).toBe('bytes=1000-');
  });

  it('can be cancelled, keeps the partial file, and resumes in a later run', async () => {
    plan({ stallAfter: 2000 });
    const controller = new AbortController();
    const seen = [];
    const pending = run({
      signal: controller.signal,
      stallMs: 60_000,
      onProgress: (p) => {
        seen.push(p.bytesDone);
        if (p.bytesDone >= 2000) controller.abort();
      },
    });
    await expectCode(pending, 'cancelled');
    expect(files()).toEqual([`${part.name}.json`, `${part.name}.partial`]);
    expect(fs.statSync(path.join(dir, `${part.name}.partial`)).size).toBe(2000);

    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests.at(-1)).toMatchObject({ range: 'bytes=2000-', ifRange: '"v1"' });
  });

  it('is cancelled at once when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expectCode(run({ signal: controller.signal }), 'cancelled');
    expect(server.requests).toHaveLength(0);
  });

  it('is cancelled while it waits to retry', async () => {
    const controller = new AbortController();
    plan({ status: 503 });
    const sleep = async () => {
      controller.abort();
      throw new RuntimeError('cancelled');
    };
    await expectCode(run({ signal: controller.signal, sleep }), 'cancelled');
  });

  it('keeps a complete, verified file without a request', async () => {
    fs.writeFileSync(path.join(dir, part.name), BODY);
    await run();
    expect(server.requests).toHaveLength(0);
  });

  it('replaces a complete file whose hash is wrong', async () => {
    fs.writeFileSync(path.join(dir, part.name), Buffer.alloc(BODY.length, 1));
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests).toHaveLength(1);
  });

  it('finishes a .partial that already has every byte', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), BODY);
    fs.writeFileSync(path.join(dir, `${part.name}.json`), JSON.stringify({ url: 'x', size: part.size, etag: '"v1"', sha256: part.sha256 }));
    await run();
    expect(server.requests).toHaveLength(0);
    expect(files()).toEqual([part.name]);
  });

  it('restarts from zero when the server answers 416 to the range', async () => {
    fs.writeFileSync(path.join(dir, `${part.name}.partial`), BODY.subarray(0, 3000));
    fs.writeFileSync(path.join(dir, `${part.name}.json`), JSON.stringify({ url: 'x', size: part.size, etag: '"v1"', sha256: part.sha256 }));
    plan({ status: 416 });
    const file = await run();
    expect(fs.readFileSync(file).equals(BODY)).toBe(true);
    expect(server.requests.map((r) => r.range)).toEqual(['bytes=3000-', null]);
  });

  it('reports a full disk as disk_full', async () => {
    const realWrite = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await realWrite(...args);
      handle.write = async () => {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      };
      return handle;
    });
    try {
      await expectCode(run(), 'disk_full');
    } finally {
      spy.mockRestore();
    }
    expect(server.requests).toHaveLength(1); // not retried
  });
});

describe('the test server', () => {
  it('never sits on a port that fetch refuses ("bad port")', async () => {
    const servers = await Promise.all(Array.from({ length: 20 }, () => startServer({})));
    try {
      for (const one of servers) expect(FETCH_BAD_PORTS.has(Number(new URL(one.base).port))).toBe(false);
      expect(FETCH_BAD_PORTS.has(6000)).toBe(true);
    } finally {
      await Promise.all(servers.map((one) => one.close()));
    }
  });
});

describe('free space', () => {
  const statfs = (free) => async () => ({ bavail: free / 4096, bsize: 4096 });

  it('needs the download, the unpacked size and 10% more', async () => {
    await expectCode(checkFreeSpace({ dir, downloadBytes: 1000, unpackedBytes: 3000, statfs: statfs(4400 - 4096) }), 'disk_full');
    const ok = await checkFreeSpace({ dir, downloadBytes: 1000, unpackedBytes: 3000, statfs: statfs(4400 + 4096) });
    expect(ok.needed).toBe(4400);
  });

  it('is fine when the free space can not be read', async () => {
    const failing = async () => {
      throw new Error('nope');
    };
    await expect(checkFreeSpace({ dir, downloadBytes: 1e12, unpackedBytes: 1e12, statfs: failing })).resolves.toMatchObject({ free: null });
  });

  it('asks the nearest folder that exists', async () => {
    const asked = [];
    const probe = async (folder) => {
      asked.push(folder);
      if (folder.includes('missing')) throw new Error('ENOENT');
      return { bavail: 1e9, bsize: 1 };
    };
    await checkFreeSpace({ dir: path.join(dir, 'missing', 'deeper'), downloadBytes: 1, unpackedBytes: 1, statfs: probe });
    expect(asked.at(-1)).toBe(dir);
  });
});

describe('what is left to download', () => {
  it('counts partial and complete files', async () => {
    const parts = [
      { name: 'a', size: 1000, sha256: '0' },
      { name: 'b', size: 2000, sha256: '0' },
      { name: 'c', size: 4000, sha256: '0' },
    ];
    fs.writeFileSync(path.join(dir, 'a'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(dir, 'b.partial'), Buffer.alloc(500));
    expect(await remainingDownloadBytes(dir, parts)).toBe(0 + 1500 + 4000);
    await deleteDownloads(dir, parts);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('createSpeedMeter', () => {
  it('measures over a window', () => {
    let time = 0;
    const meter = createSpeedMeter({ windowMs: 5000, now: () => time });
    expect(meter.speed()).toBe(0);
    expect(meter.eta(100)).toBeNull();
    meter.sample(0);
    time = 1000;
    meter.sample(500);
    expect(meter.speed()).toBe(500);
    expect(meter.eta(1000)).toBe(2);
    time = 10_000;
    meter.sample(5500);
    time = 11_000;
    meter.sample(6500);
    expect(meter.speed()).toBeCloseTo(1000, 0);
  });
});
