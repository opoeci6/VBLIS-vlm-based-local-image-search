// Shared by the tests only (nothing in the app imports this file): a local HTTP server that behaves
// like a download host, a fake "Python" (Node scripts standing in for runtime_extract.py and
// runtime_boot.py) and a small manifest builder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

export function makeTempDir(prefix = 'vblis-rt-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export const noSleep = async () => {};

// ---- the HTTP server -----

// fetch (undici, and Chromium too) refuses these ports with "bad port". The dynamic port range of a
// Windows PC can be set to start low (1024-15000 here), so listen(0) now and then hands one out, and a
// whole install then fails with "network". That, not the load, was the flaky "wrong error code" of the
// manager tests: the server must never sit on such a port.
export const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

async function listenOnUsablePort(server) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (!FETCH_BAD_PORTS.has(server.address().port)) return;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error('no usable port for the test server');
}

/**
 * routes: {'/a.bin': {body: Buffer, etag: '"v1"', plan: [ {…}, … ]}}
 * Each request takes the next entry of `plan` (default: behave). An entry may hold:
 *   status         answer with this status and no body
 *   redirect       answer 302 to this path
 *   dropAfter      send this many body bytes, then destroy the socket
 *   stallAfter     send this many body bytes, then say nothing
 *   ignoreRange    answer 200 with the whole body
 *   garbage        send the right number of wrong bytes
 * Plain requests honour Range and If-Range (ETag).
 */
export async function startServer(routes) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    // No keep-alive: fetch's connection pool must never hand a later test a socket of a closed server
    // (an ephemeral port can come back), which made "fetch failed" appear under the load of the whole suite
    res.setHeader('Connection', 'close');
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = routes[url.pathname];
    requests.push({ path: url.pathname, range: req.headers.range ?? null, ifRange: req.headers['if-range'] ?? null });
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    const step = route.plan?.shift() ?? {};
    if (step.status) {
      res.writeHead(step.status).end();
      return;
    }
    if (step.redirect) {
      res.writeHead(302, { Location: step.redirect }).end();
      return;
    }
    let body = step.garbage ? Buffer.alloc(route.body.length, 0x41) : route.body;
    const headers = { 'Content-Type': 'application/octet-stream', ETag: route.etag ?? '"v1"', 'Accept-Ranges': 'bytes' };
    let status = 200;
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    const ifRange = req.headers['if-range'];
    if (range && !step.ignoreRange && (!ifRange || ifRange === (route.etag ?? '"v1"'))) {
      const start = Number(range[1]);
      if (start >= body.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${body.length}` }).end();
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
      body = body.subarray(start);
    }
    headers['Content-Length'] = body.length;
    res.writeHead(status, headers);
    if (step.dropAfter !== undefined || step.stallAfter !== undefined) {
      const cut = step.dropAfter ?? step.stallAfter;
      res.write(body.subarray(0, cut));
      if (step.dropAfter !== undefined) setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    res.end(body);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await listenOnUsablePort(server);
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}/`,
    url: (urlPath) => `http://127.0.0.1:${port}${urlPath}`,
    requests,
    routes,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  };
}

// ---- manifest and packs -----------------------------------------------------------------------

export const fakeId = (seed) => sha256(`pack-${seed}`).slice(0, 16);

// Deterministic bytes for a part
const makeBytes = (seed, size) =>
  Buffer.concat(Array.from({ length: Math.ceil(size / 32) }, (_, block) => crypto.createHash('sha256').update(`${seed}-${block}`).digest())).subarray(0, size);

// A pack of one or more parts. Returns the manifest entry, the part descriptions and their bytes.
export function makePack(kind, { seed = kind, partSizes = [1500], unpackedBytes = 4000 } = {}) {
  const id = fakeId(seed);
  const buffers = partSizes.map((size, index) => makeBytes(`${seed}-${index}`, size));
  const parts = buffers.map((buffer, index) => ({
    name: `vblis-rt-${kind}-${id}.tar.xz${partSizes.length > 1 ? `.${String(index + 1).padStart(3, '0')}` : ''}`,
    size: buffer.length,
    sha256: sha256(buffer),
  }));
  return { key: `${kind}-${id}`, id, kind, entry: { kind, id, unpacked_bytes: unpackedBytes, files: 2, parts }, buffers, parts };
}

// The manifest (raw JSON form) with all four packs and three variants. Returns {raw, packs}
export function makeManifest({ base_url = 'http://127.0.0.1:1/', multipartTorch = false } = {}) {
  const packs = {
    base: makePack('base', { partSizes: [1200, 900], unpackedBytes: 5000 }),
    'torch-cuda': makePack('torch-cuda', { partSizes: multipartTorch ? [1300, 1300, 400] : [2600], unpackedBytes: 9000 }),
    'torch-cpu': makePack('torch-cpu', { partSizes: [1800], unpackedBytes: 6000 }),
    'ort-dml': makePack('ort-dml', { partSizes: [1100], unpackedBytes: 3000 }),
  };
  const raw = {
    schema: 1,
    python: '3.11.18+20261124',
    base_url,
    release_page: 'https://github.com/example/example/releases/tag/runtime-packs',
    packs: Object.fromEntries(Object.values(packs).map((pack) => [pack.key, pack.entry])),
    variants: {
      cuda: { engine: 'torch', packs: [packs.base.key, packs['torch-cuda'].key] },
      cpu: { engine: 'torch', packs: [packs.base.key, packs['torch-cpu'].key] },
      dml: { engine: 'onnx', packs: [packs.base.key, packs['ort-dml'].key] },
    },
  };
  return { raw, packs };
}

// A server that has every part of every pack at /<part name>
export function routesFor(packs) {
  const routes = {};
  for (const pack of Object.values(packs)) {
    pack.parts.forEach((part, index) => {
      routes[`/${part.name}`] = { body: pack.buffers[index], plan: [] };
    });
  }
  return routes;
}

// ---- the fake Python -------------------------------------------------------------------------------

/**
 * A spawn function for the manager's `spawn` option. The manager runs `<python> -I -B -u <script> ...`;
 * this runs the Node stand-in for that script instead. `fake.extractMode` / `fake.backendMode` pick
 * what it does: 'ok', or an exit code/error for the extractor ('fail:4:corrupt_archive'), or for the
 * backend 'exit:3'.
 */
export function createFakePython() {
  const fake = {
    extractMode: 'ok',
    backendMode: 'run',
    calls: [],
    spawn(command, args, options) {
      const script = args.find((arg) => /runtime_(extract|boot)\.py$/.test(arg));
      const index = args.indexOf(script);
      const standIn = path.join(HERE, script.endsWith('runtime_extract.py') ? 'fake-extract.mjs' : 'fake-backend.mjs');
      fake.calls.push({ command, args, options });
      const env = { ...(options?.env ?? process.env), FAKE_EXTRACT_MODE: fake.extractMode, FAKE_BACKEND_MODE: fake.backendMode };
      return nodeSpawn(process.execPath, [standIn, ...args.slice(index + 1)], { ...options, env });
    },
  };
  return fake;
}
