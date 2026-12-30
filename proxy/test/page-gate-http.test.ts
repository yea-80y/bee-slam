// The page gate end to end: the real proxy (src/index.ts, started as a process) in front of a
// stand-in bee. index-wiring.test.ts reads the source; this sends real requests.
//
// MUTATION: let the gate trust a feed manifest detected at runtime, skip the /bzz page check,
// copy bee's X-Content-Type-Options, or start enforce on an empty list, and a case goes red.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROXY_DIR = new URL('..', import.meta.url).pathname;
const SECRET = 'test-secret';
const PAGE = 'a'.repeat(64);
const DATA = 'b'.repeat(64);
// Stored data whose bytes name our feed owner: the 404 fallback detects it as a feed manifest.
const BLOB = 'c'.repeat(64);
const OWNER = 'f8af4904c6e4f08ce5f7deab7f01221280b23a80';
const WEBP = 'e'.repeat(64);
const PAGE_AS_BYTES = 'f'.repeat(64);

let bee: Server;
let beePort = 0;

before(async () => {
  bee = createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith(`/bzz/${BLOB}`)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 404, message: 'address not found' }));
    } else if (url.startsWith('/bzz/')) {
      res.writeHead(200, { 'content-type': 'text/html', 'x-content-type-options': 'sniff-away' });
      res.end(`<html>page at ${url}</html>`);
    } else if (url === `/bytes/${BLOB}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(`{"swarm-feed-owner":"${OWNER}","swarm-feed-topic":"${'d'.repeat(64)}"}`);
    } else if (url === `/bytes/${WEBP}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(200_000, 7)]));
    } else if (url === `/bytes/${PAGE_AS_BYTES}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('<html><script>1</script></html>');
    } else if (url.startsWith('/bytes/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('data');
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"code":404,"message":"not found"}');
    }
  });
  await new Promise<void>((r) => bee.listen(0, '127.0.0.1', () => r()));
  beePort = (bee.address() as { port: number }).port;
});

after(() => { bee.close(); });

async function freePort(): Promise<number> {
  const s = netServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface Proxy { child: ChildProcess; base: string; out: () => string; exited: Promise<number | null> }

async function start(env: Record<string, string>, files: { whitelist?: string; pages?: string }): Promise<Proxy> {
  const dir = mkdtempSync(join(tmpdir(), 'page-gate-'));
  if (files.whitelist !== undefined) writeFileSync(join(dir, 'whitelist.json'), files.whitelist);
  if (files.pages !== undefined) writeFileSync(join(dir, 'pages.json'), files.pages);
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: PROXY_DIR,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), BEE_API_URL: `http://127.0.0.1:${beePort}`, WHITELIST_PATH: join(dir, 'whitelist.json'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', (b) => (out += b));
  child.stderr!.on('data', (b) => (out += b));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, base: `http://127.0.0.1:${port}`, out: () => out, exited, dir } as Proxy & { dir: string };
}

async function ready(p: Proxy): Promise<void> {
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`${p.base}/health`)).ok) return; } catch { /* not up yet */ }
    const gone = await Promise.race([p.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))]);
    if (gone) throw new Error(`proxy exited: ${p.out().slice(-400)}`);
  }
  throw new Error(`proxy did not come up: ${p.out().slice(-400)}`);
}

async function stop(p: Proxy): Promise<void> { p.child.kill('SIGTERM'); await p.exited; }

/** Started and refused: the exit code and what it said. */
async function refusedStart(env: Record<string, string>, files: { whitelist?: string; pages?: string }): Promise<string> {
  const p = await start(env, files);
  const code = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r('running'), 20000))]);
  if (code === 'running') { await stop(p); assert.fail('started when it should have refused'); }
  assert.notEqual(code, 0);
  return p.out();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (r: Response): Promise<any> => r.json();

const admin = (p: Proxy, path: string, init: RequestInit = {}) =>
  fetch(`${p.base}${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-upload-secret': SECRET, ...(init.headers ?? {}) } });
const listed = JSON.stringify([PAGE, DATA, BLOB]);

test('enforce: a page is served, data is refused at /bzz in any form and stays readable at /bytes', { timeout: 60000 }, async () => {
  const p = await start({ PAGE_GATE: 'enforce', UPLOAD_SECRET: SECRET }, { whitelist: listed, pages: JSON.stringify([PAGE]) });
  try {
    await ready(p);
    let r = await fetch(`${p.base}/bzz/${PAGE}/`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', "bee's value is never copied");
    assert.equal((await fetch(`${p.base}/bzz/${PAGE.toUpperCase()}/index.html`)).status, 200);
    for (const [method, path] of [['GET', `/bzz/${DATA}/`], ['GET', `/bzz/${DATA}`], ['GET', `/bzz/${DATA}/app.js`],
      ['HEAD', `/bzz/${DATA}/`], ['GET', `/bzz/${DATA.toUpperCase()}/`], ['GET', `/bzz/${BLOB}/`]] as const) {
      r = await fetch(`${p.base}${path}`, { method });
      assert.equal(r.status, 403, `${method} ${path}`);
      if (method === 'GET') assert.equal((await body(r)).error, 'Not a page', path);
    }
    r = await fetch(`${p.base}/bytes/${DATA}`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'data');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const health = await body(await fetch(`${p.base}/health`));
    assert.equal(health.pages, undefined, 'the gate state is not public');
    const pages = await body(await admin(p, '/admin/pages'));
    assert.deepEqual([pages.count, pages.gate.mode, pages.gate.refused], [1, 'enforce', 6]);
  } finally { await stop(p); }
});

test('a stored blob that names our feed owner stays data, however often it is asked for', { timeout: 60000 }, async () => {
  // Under log it reaches bee, and the 404 fallback detects it as a feed manifest of ours.
  // The gate must not then count it as a page: only a seeded manifest is one.
  const p = await start({ PAGE_GATE: 'log', UPLOAD_SECRET: SECRET }, { whitelist: listed, pages: JSON.stringify([PAGE]) });
  try {
    await ready(p);
    for (let i = 0; i < 3; i++) await (await fetch(`${p.base}/bzz/${BLOB}/`)).arrayBuffer();
    assert.match(p.out(), /Detected feed manifest/, 'the fallback did detect it');
    const pages = await body(await admin(p, '/admin/pages'));
    assert.equal(pages.gate.notPage, 3, 'every request still counted as data');
    assert.equal(pages.gate.refused, 0, 'log serves');
    assert.equal(pages.count, 1, 'and nothing was added to the pages list');
  } finally { await stop(p); }
});

test('a page listed through the admin route is served; one with no kind is not', { timeout: 60000 }, async () => {
  const p = await start({ PAGE_GATE: 'enforce', UPLOAD_SECRET: SECRET, PAGES_ALLOW_EMPTY: '1' }, { whitelist: '[]', pages: '[]' });
  try {
    await ready(p);
    assert.equal((await admin(p, '/admin/whitelist', { method: 'POST', body: JSON.stringify({ hashes: [PAGE], kind: 'page' }) })).status, 200);
    assert.equal((await admin(p, '/admin/whitelist', { method: 'POST', body: JSON.stringify({ hashes: [DATA] }) })).status, 200);
    assert.equal((await admin(p, '/admin/whitelist', { method: 'POST', body: JSON.stringify({ hash: DATA, kind: 'Page' }) })).status, 400);
    assert.equal((await admin(p, '/admin/whitelist', { method: 'POST', body: JSON.stringify({ hash: DATA, kind: 'page' }), headers: { 'x-upload-secret': 'wrong' } })).status, 403);
    assert.equal((await fetch(`${p.base}/bzz/${PAGE}/`)).status, 200);
    assert.equal((await fetch(`${p.base}/bzz/${DATA}/`)).status, 403);
    await admin(p, `/admin/whitelist/${PAGE}`, { method: 'DELETE' });
    await admin(p, '/admin/whitelist', { method: 'POST', body: JSON.stringify({ hash: PAGE }) });
    assert.equal((await fetch(`${p.base}/bzz/${PAGE}/`)).status, 403, 'removed, then listed as data: not a page');
  } finally { await stop(p); }
});

test('enforce refuses to start on an empty, unreadable or unguarded pages list', { timeout: 90000 }, async () => {
  const empty = await refusedStart({ PAGE_GATE: 'enforce', UPLOAD_SECRET: SECRET }, { whitelist: listed });
  assert.match(empty, /empty pages list/);
  assert.doesNotMatch(empty, /WHITELIST_ALLOW_EMPTY/);
  assert.match(await refusedStart({ PAGE_GATE: 'enforce', UPLOAD_SECRET: SECRET }, { whitelist: listed, pages: '{not json' }), /pages list, which did not load/);
  assert.match(await refusedStart({ PAGE_GATE: 'enforce' }, { whitelist: listed, pages: JSON.stringify([PAGE]) }), /UPLOAD_SECRET/);
  assert.match(await refusedStart({ PAGE_GATE: 'enforced', UPLOAD_SECRET: SECRET }, { whitelist: listed, pages: '[]' }), /PAGE_GATE must be one of/);
});

test('off with an unreadable pages list: the gateway serves, says so, and never writes over the file', { timeout: 60000 }, async () => {
  const p = await start({ UPLOAD_SECRET: SECRET }, { whitelist: listed, pages: '{not json' }) as Proxy & { dir: string };
  try {
    await ready(p);
    assert.equal((await fetch(`${p.base}/bzz/${PAGE}/`)).status, 200, 'off serves');
    assert.equal((await admin(p, '/admin/pages')).status, 503, 'never a partial list');
    const r = await admin(p, '/admin/whitelist', { method: 'POST', body: JSON.stringify({ hashes: [DATA], kind: 'page' }) });
    assert.equal(r.status, 503, 'a page that could not be recorded is not answered 200');
    assert.ok((await body(await admin(p, '/admin/whitelist'))).hashes.includes(DATA), 'still listed for reading');
  } finally { await stop(p); }
  assert.equal(readFileSync(join(p.dir, 'pages.json'), 'utf8'), '{not json', 'left exactly as it was');
});

test('a stored picture says it is one, whole; a stored page never does', { timeout: 60000 }, async () => {
  const p = await start({ UPLOAD_SECRET: SECRET }, { whitelist: JSON.stringify([WEBP, PAGE_AS_BYTES, DATA]) });
  try {
    await ready(p);
    let r = await fetch(`${p.base}/bytes/${WEBP}`);
    assert.equal(r.headers.get('content-type'), 'image/webp');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await r.arrayBuffer()).byteLength, 200_016);
    r = await fetch(`${p.base}/bytes/${WEBP}`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    for (const other of [PAGE_AS_BYTES, DATA]) {
      r = await fetch(`${p.base}/bytes/${other}`);
      assert.equal(r.headers.get('content-type'), 'application/octet-stream');
      await r.arrayBuffer();
    }
  } finally { await stop(p); }
});
