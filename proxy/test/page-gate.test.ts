import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PageGate, clearBoth, guardedPages, listAs, pageGateStartProblem, parseListKind, parsePageGateMode, unlist, type WritableHashSet } from '../src/page-gate.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const FEED = 'f'.repeat(64);

/** A list that records the order of writes across both lists. */
function recordingSet(name: string, log: string[]): WritableHashSet & { has: Set<string> } {
  const has = new Set<string>();
  return {
    has,
    isWhitelisted: (h) => has.has(h.toLowerCase()),
    addMany: async (hs) => { log.push(`${name}+${hs.length}`); hs.forEach((h) => has.add(h.toLowerCase())); },
    remove: async (h) => { log.push(`${name}-`); has.delete(h.toLowerCase()); },
    clear: async () => { log.push(`${name}0`); has.clear(); },
  };
}

function gate(mode: 'off' | 'log' | 'enforce', listed: string[], paged: string[], ownFeeds: string[] = []) {
  const list = new Set(listed), pages = new Set(paged);
  return new PageGate({
    mode,
    list: { isWhitelisted: (h) => list.has(h.toLowerCase()) },
    pages: { isWhitelisted: (h) => pages.has(h.toLowerCase()) },
    isOwnFeedManifest: (h) => ownFeeds.includes(h.toLowerCase()),
  });
}

test('PAGE_GATE: unset is off, the three modes parse, anything else refuses to start', () => {
  assert.equal(parsePageGateMode(undefined), 'off');
  assert.equal(parsePageGateMode(''), 'off');
  for (const m of ['off', 'log', 'enforce'] as const) assert.equal(parsePageGateMode(m), m);
  for (const bad of ['on', 'ENFORCE', 'enforce ', 'true', '1']) assert.throws(() => parsePageGateMode(bad), /PAGE_GATE/);
});

test('a list request with no kind is data; only "page" and "data" are accepted', () => {
  assert.equal(parseListKind(undefined), 'data');
  assert.equal(parseListKind('data'), 'data');
  assert.equal(parseListKind('page'), 'page');
  for (const bad of ['Page', 'pages', '', null, true, 1, ['page'], { kind: 'page' }]) {
    assert.throws(() => parseListKind(bad), /kind/);
  }
});

test('a page is on BOTH lists; listed alone is data', () => {
  const g = gate('enforce', [A, B], [A]);
  assert.equal(g.isPage(A), true);
  assert.equal(g.isPage(B), false);
});

test('on the pages list but not the whitelist is not a page (removed, or a half-written add)', () => {
  assert.equal(gate('enforce', [], [A]).isPage(A), false);
});

test('one of our own feed manifests is a page without being on either list', () => {
  const g = gate('enforce', [], [], [FEED]);
  assert.equal(g.isPage(FEED), true);
  assert.equal(g.isPage(FEED.toUpperCase()), true);
});

test('casing does not change the answer', () => {
  const g = gate('enforce', [A, B], [A]);
  assert.equal(g.isPage(A.toUpperCase()), true);
  assert.equal(g.isPage(B.toUpperCase()), false);
});

test('enforce refuses data and counts it; pages are served and not counted', () => {
  const g = gate('enforce', [A, B], [A]);
  assert.deepEqual(g.check(A), { serve: true });
  assert.deepEqual(g.check(B), { serve: false });
  assert.deepEqual(g.check(B), { serve: false });
  assert.deepEqual(g.stats(), { mode: 'enforce', notPage: 2, refused: 2 });
});

test('log and off serve data but count it, so the census can run before enforcing', () => {
  for (const mode of ['log', 'off'] as const) {
    const g = gate(mode, [A, B], [A]);
    assert.deepEqual(g.check(B), { serve: true });
    assert.deepEqual(g.check(A), { serve: true });
    assert.deepEqual(g.stats(), { mode, notPage: 1, refused: 0 });
  }
});

test('listing as a page writes the whitelist first, then the pages list', async () => {
  const log: string[] = [];
  const list = recordingSet('list', log), pages = recordingSet('pages', log);
  await listAs('page', list, pages, [A, B]);
  assert.deepEqual(log, ['list+2', 'pages+2']);
  assert.ok(list.has.has(A) && pages.has.has(A));
});

test('listing as data never touches the pages list', async () => {
  const log: string[] = [];
  const list = recordingSet('list', log), pages = recordingSet('pages', log);
  await listAs('data', list, pages, [A]);
  assert.deepEqual(log, ['list+1']);
  assert.equal(pages.has.size, 0);
});

test('a failed whitelist write leaves nothing on the pages list', async () => {
  const log: string[] = [];
  const pages = recordingSet('pages', log);
  const list: WritableHashSet = { ...recordingSet('list', log), addMany: async () => { throw new Error('disk full'); } };
  await assert.rejects(listAs('page', list, pages, [A]), /disk full/);
  assert.equal(pages.has.size, 0);
});

test('removing and clearing take the pages list first, so a crash between leaves data', async () => {
  const log: string[] = [];
  const list = recordingSet('list', log), pages = recordingSet('pages', log);
  await listAs('page', list, pages, [A]);
  await unlist(list, pages, A);
  assert.deepEqual(log.slice(2), ['pages-', 'list-']);
  assert.equal(list.has.size + pages.has.size, 0);
  await listAs('page', list, pages, [A, B]);
  await clearBoth(list, pages);
  assert.deepEqual(log.slice(-2), ['pages0', 'list0']);
  assert.equal(list.has.size + pages.has.size, 0);
});

const ok = { mode: 'enforce' as const, pagesCount: 3, pagesError: null, uploadSecretSet: true, allowEmpty: false };

test('enforce starts with a loaded, non-empty pages list and an upload secret', () => {
  assert.equal(pageGateStartProblem(ok), null);
});

test('enforce refuses to start on an unreadable pages list, naming the restore', () => {
  assert.match(pageGateStartProblem({ ...ok, pagesError: 'pages.json is not valid JSON' }) ?? '', /pages list.*not valid JSON.*backup/);
});

test('enforce refuses to start without an upload secret: every admin call would be allowed', () => {
  assert.match(pageGateStartProblem({ ...ok, uploadSecretSet: false }) ?? '', /UPLOAD_SECRET/);
});

test('enforce refuses an empty pages list unless PAGES_ALLOW_EMPTY says it is a fresh install', () => {
  const empty = pageGateStartProblem({ ...ok, pagesCount: 0 }) ?? '';
  assert.match(empty, /empty pages list.*PAGES_ALLOW_EMPTY=1/);
  assert.doesNotMatch(empty, /WHITELIST_ALLOW_EMPTY/);
  assert.equal(pageGateStartProblem({ ...ok, pagesCount: 0, allowEmpty: true }), null);
});

test('off and log never stop the gateway over the pages list', () => {
  for (const mode of ['off', 'log'] as const) {
    assert.equal(pageGateStartProblem({ mode, pagesCount: 0, pagesError: 'broken', uploadSecretSet: false, allowEmpty: false }), null);
  }
});

test('an unreadable pages list makes nothing a page and is never written', async () => {
  const log: string[] = [];
  const inner = recordingSet('pages', log);
  inner.has.add(A);
  let broken = true;
  const guarded = guardedPages(inner, () => broken);
  assert.equal(guarded.isWhitelisted(A), false);
  await guarded.addMany([B]);
  await guarded.remove(A);
  await guarded.clear();
  assert.deepEqual(log, [], 'nothing written while broken');
  broken = false;
  assert.equal(guarded.isWhitelisted(A), true);
  await guarded.addMany([B]);
  assert.deepEqual(log, ['pages+1']);
});
