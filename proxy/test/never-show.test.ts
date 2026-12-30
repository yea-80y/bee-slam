// What WoCo has taken down is refused on every read, by a tag no reader takes for "never stored",
// and nothing that lists an address brings it back. The real proxy (a process) in front of a
// stand-in bee, as in page-gate-http.test.ts.
//
// MUTATION: drop a refuseRemoved() call, let the bundle or the whitelist win, clear the list with
// the whitelist, or answer with the not-whitelisted tag, and a case goes red.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NeverShow } from '../src/never-show.js';
import { SEEDED_FEED_MANIFESTS } from '../src/feed-cache.js';

const PROXY_DIR = new URL('..', import.meta.url).pathname;
const SECRET = 'test-secret';
const PIC = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const PAGE = 'c3'.repeat(32);
const APP = Object.keys(SEEDED_FEED_MANIFESTS)[0];
const OWNER = SEEDED_FEED_MANIFESTS[APP].owner.toLowerCase();
/** An organiser's website: its feed, and what that points at. */
const TOPIC = 'e5'.repeat(32);
const LATEST = 'f6'.repeat(32);

describe('the list', () => {
  const at = () => join(mkdtempSync(join(tmpdir(), 'never-show-')), 'never-show.json');

  test('a refusal outlives a restart, in any case', async () => {
    const path = at();
    const a = new NeverShow(path);
    await a.initialize();
    await a.add([PIC.toUpperCase(), OTHER]);
    await a.remove(OTHER);
    const b = new NeverShow(path);
    await b.initialize();
    assert.deepEqual([b.has(PIC), b.has(PIC.toUpperCase()), b.has(OTHER), b.stats()], [true, true, false, { count: 1, setAside: null }]);
  });

  test('a copy that cannot be read is kept aside, and a new one is filled', async () => {
    const path = at();
    writeFileSync(path, '{ torn');
    const a = new NeverShow(path);
    await a.initialize(7);
    assert.deepEqual(a.stats(), { count: 0, setAside: `${path}.unreadable-7` });
    assert.equal(readFileSync(`${path}.unreadable-7`, 'utf8'), '{ torn');
    await a.add([PIC]);
    const b = new NeverShow(path);
    await b.initialize();
    assert.ok(b.has(PIC));
  });

  test('one malformed address refuses the whole call', async () => {
    const a = new NeverShow(at());
    await a.initialize();
    await assert.rejects(a.add([PIC, 'nope']));
    assert.ok(!a.has(PIC));
  });
});

describe('the gateway', () => {
  let bee: Server;
  let child: ChildProcess;
  let base = '';
  let dir = '';
  let env: Record<string, string> = {};
  const beeAsked: string[] = [];

  const up = async (): Promise<void> => {
    let out = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: PROXY_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', (b) => (out += b));
    child.stderr!.on('data', (b) => (out += b));
    for (let i = 0; i < 150; i++) {
      try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* not up yet */ }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`proxy did not come up: ${out.slice(-400)}`);
  };
  const down = async (): Promise<void> => {
    const gone = new Promise((r) => child.on('exit', r));
    child.kill('SIGTERM');
    await gone;
  };

  before(async () => {
    bee = createServer((req, res) => {
      beeAsked.push(`${req.method} ${req.url}`);
      req.resume();
      if (req.method === 'POST' && req.url === '/bytes') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ reference: PIC }));
        return;
      }
      if (req.url === `/feeds/${OWNER}/${TOPIC}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', etag: `"${LATEST}"`, 'swarm-feed-index': '0000000000000000' });
        res.end('the page itself');
        return;
      }
      if (req.url?.startsWith('/feeds/')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"code":404,"message":"no update found"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('stored');
    });
    await new Promise<void>((r) => bee.listen(0, '127.0.0.1', () => r()));
    const s = netServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const port = (s.address() as { port: number }).port;
    await new Promise<void>((r) => s.close(() => r()));
    dir = mkdtempSync(join(tmpdir(), 'never-show-http-'));
    writeFileSync(join(dir, 'whitelist.json'), JSON.stringify([PIC, OTHER, PAGE]));
    base = `http://127.0.0.1:${port}`;
    env = {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), UPLOAD_SECRET: SECRET,
      BEE_API_URL: `http://127.0.0.1:${(bee.address() as { port: number }).port}`, WHITELIST_PATH: join(dir, 'whitelist.json'),
    };
    await up();
  });
  after(async () => { await down(); bee.close(); });

  const admin = (method: string, path: string, body?: unknown, secret = SECRET) =>
    fetch(`${base}${path}`, { method, headers: { 'x-upload-secret': secret, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const read = async (path: string) => {
    beeAsked.length = 0;
    const res = await fetch(`${base}${path}`);
    return { status: res.status, tag: res.headers.get('x-chunk-gate'), cache: res.headers.get('cache-control'), bee: [...beeAsked], body: await res.text() };
  };
  const refused = { status: 410, tag: 'removed', cache: 'no-store', bee: [], body: '{"error":"Removed","code":"REMOVED","message":"This content has been removed"}' };

  test('only with the secret, and only addresses', async () => {
    assert.equal((await admin('POST', '/admin/never-show', { hashes: [PIC] }, 'wrong')).status, 403);
    assert.equal((await admin('GET', '/admin/never-show', undefined, 'wrong')).status, 403);
    assert.equal((await admin('DELETE', `/admin/never-show/${PIC}`, undefined, 'wrong')).status, 403);
    for (const body of [{}, { hashes: 'x' }, { hashes: [PIC, 'x'] }, { hashes: [7] }]) assert.equal((await admin('POST', '/admin/never-show', body)).status, 400);
    assert.equal((await admin('DELETE', '/admin/never-show/xyz')).status, 400);
    assert.equal((await read(`/bytes/${PIC}`)).status, 200, 'none of those took anything down');
  });

  test('refused on every read, before bee is asked; its neighbour is not', async () => {
    assert.equal((await admin('POST', '/admin/never-show', { hashes: [PIC, PAGE.toUpperCase()] })).status, 200);
    assert.deepEqual(await read(`/bytes/${PIC}`), refused);
    assert.deepEqual(await read(`/bytes/${PIC.toUpperCase()}`), refused);
    assert.deepEqual(await read(`/chunks/${PIC}`), refused);
    assert.deepEqual(await read(`/bzz/${PAGE}/`), refused);
    assert.deepEqual(await read(`/bzz/${PAGE}/logo.png`), refused);
    assert.equal((await read(`/bytes/${OTHER}`)).status, 200);
    const bundle = await fetch(`${base}/bytes-bundle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ v: 1, roots: [PIC, OTHER] }) });
    const bytes = Buffer.from(await bundle.arrayBuffer());
    const { items } = JSON.parse(bytes.subarray(4, 4 + bytes.readUInt32BE(0)).toString()) as { items: Array<{ status: string }> };
    assert.deepEqual(items.map((i) => i.status), ['not-whitelisted', 'ok']);
  });

  test('listing it, uploading it again or clearing the whitelist does not bring it back; nor does a restart', async () => {
    assert.equal((await admin('POST', '/admin/whitelist', { hashes: [PIC, PAGE], kind: 'page' })).status, 200);
    const up2 = await fetch(`${base}/bytes`, { method: 'POST', headers: { 'x-upload-secret': SECRET, 'content-type': 'application/octet-stream', 'swarm-postage-batch-id': 'f'.repeat(64) }, body: 'same picture' });
    assert.equal(up2.status, 200, await up2.text());
    assert.deepEqual(await read(`/bytes/${PIC}`), refused);
    assert.equal((await admin('DELETE', '/admin/whitelist')).status, 200);
    assert.equal((await admin('POST', '/admin/whitelist', { hash: PIC })).status, 200);
    assert.deepEqual(await read(`/bytes/${PIC}`), refused);
    await down();
    await up();
    assert.deepEqual(await read(`/bytes/${PIC}`), refused);
    const list = (await (await admin('GET', '/admin/never-show')).json()) as { hashes: string[]; count: number; setAside: null };
    assert.deepEqual([list.hashes.sort(), list.count, list.setAside], [[PIC, PAGE].sort(), 2, null]);
  });

  // The page route's own three ways to a feed's content are pinned in index-wiring.test.ts: the
  // proxy checks the feed owner's signature, so a stand-in bee cannot answer for one.
  test('what a feed points at is refused through the raw feed too', async () => {
    const feed = `/feeds/${OWNER}/${TOPIC}`;
    assert.equal((await read(feed)).body, 'the page itself');
    assert.equal((await admin('POST', '/admin/never-show', { hashes: [LATEST] })).status, 200);
    const r = await read(feed);
    assert.deepEqual([r.status, r.tag, r.cache, r.body], [410, 'removed', 'no-store', refused.body]);
    assert.equal((await admin('DELETE', `/admin/never-show/${LATEST}`)).status, 200);
    assert.equal((await read(feed)).body, 'the page itself');
  });

  test('our own app cannot be switched off by it', async () => {
    await admin('POST', '/admin/never-show', { hashes: [APP] });
    assert.notEqual((await read(`/bzz/${APP}/`)).status, 410);
  });

  test('released: served again', async () => {
    assert.equal((await admin('DELETE', `/admin/never-show/${PIC}`)).status, 200);
    assert.equal((await read(`/bytes/${PIC}`)).status, 200);
  });

  test('an unreadable copy does not stop the gateway, and says it was set aside', async () => {
    await down();
    writeFileSync(join(dir, 'never-show.json'), 'torn');
    await up();
    const { setAside, count } = (await (await admin('GET', '/admin/never-show')).json()) as { setAside: string; count: number };
    assert.equal(count, 0);
    assert.ok(existsSync(setAside) && readdirSync(dir).some((n) => n.startsWith('never-show.json.unreadable-')));
  });
});
