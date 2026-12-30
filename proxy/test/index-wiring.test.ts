// index.ts binds a port and loads the whitelist on import, so the rules that live
// at its call sites are checked against the source instead. Each assertion guards
// one rule that feed-cache.ts cannot enforce on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isBatchId, isWholeNumber } from '../src/bee-path.js';

const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function guardsOf(method: string, path: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const match = new RegExp(`app\\.${method}\\('${escaped}',((?:\\s*\\w+,)*)\\s*async`).exec(source);
  assert.ok(match, `route ${method.toUpperCase()} ${path} not found`);
  return match[1].replace(/\s+/g, ' ').trim();
}

function routeBody(method: string, path: string): string {
  const start = source.indexOf(`app.${method}('${path}'`);
  assert.ok(start >= 0, `route ${method.toUpperCase()} ${path} not found`);
  return source.slice(start, source.indexOf('\n});', start));
}

test('the refresh route is guarded exactly like the whitelist admin routes', () => {
  const refresh = guardsOf('post', '/admin/feeds/:hash/refresh');
  assert.equal(refresh, 'adminLimiter, requireUploadSecret,');
  assert.equal(refresh, guardsOf('post', '/admin/whitelist'));
  assert.equal(refresh, guardsOf('delete', '/admin/whitelist/:hash'));
});

test('every admin route counts the attempt BEFORE it checks the secret', () => {
  // The other way round, a wrong secret is refused before the limiter sees it,
  // so guessing costs nothing against the admin budget.
  const admin = [
    ['post', '/stamps/:amount/:depth'],
    ['patch', '/stamps/topup/:batchId/:amount'],
    ['patch', '/stamps/dilute/:batchId/:depth'],
    ['post', '/admin/whitelist'],
    ['delete', '/admin/whitelist/:hash'],
    ['post', '/admin/never-show'],
    ['delete', '/admin/never-show/:hash'],
    ['post', '/admin/feeds/:hash/refresh'],
  ] as const;
  for (const [method, path] of admin) {
    assert.equal(guardsOf(method, path), 'adminLimiter, requireUploadSecret,', `${method} ${path}`);
  }
  // The sync/no-param admin routes, matched loosely (no `async` on the GETs).
  assert.match(source, /app\.get\('\/admin\/whitelist', adminLimiter, requireUploadSecret,/);
  assert.match(source, /app\.get\('\/admin\/pages', adminLimiter, requireUploadSecret,/);
  assert.match(source, /app\.delete\('\/admin\/whitelist', adminLimiter, requireUploadSecret,/);
  assert.match(source, /app\.get\('\/admin\/never-show', adminLimiter, requireUploadSecret,/);
  assert.doesNotMatch(source, /requireUploadSecret, adminLimiter/, 'no admin route may check the secret first');
});

test('the secret is compared in constant time, not with !==', () => {
  const guard = source.slice(source.indexOf('function requireUploadSecret('), source.indexOf('\n}\n', source.indexOf('function requireUploadSecret(')));
  assert.match(guard, /secretMatches\(req\.headers\['x-upload-secret'\], uploadSecret\)/);
  assert.doesNotMatch(guard, /!==\s*uploadSecret|===\s*uploadSecret/);
  assert.doesNotMatch(source, /172\.x from Docker server\) are exempt/, 'the false exemption comment is gone');
});

test('the refresh route rejects a malformed hash before touching the cache', () => {
  const body = routeBody('post', '/admin/feeds/:hash/refresh');
  const validate = body.indexOf('if (!isManifestHash(hash))');
  const reject = body.indexOf('res.status(400)');
  const refresh = body.indexOf('refreshFeedManifest(');
  assert.ok(validate >= 0 && reject > validate && refresh > reject, 'validation must come first');
});

test('the refresh route wires the real owner allowlist, resolver and whitelist', () => {
  const body = routeBody('post', '/admin/feeds/:hash/refresh');
  assert.match(body, /isAllowedOwner: \(owner\) => ALLOWED_FEED_OWNERS\.has\(owner\.toLowerCase\(\)\)/);
  assert.match(body, /^\s*resolveLatest,$/m);
  // An allowed owner's feed content: listed as a page (page-gate.ts).
  assert.match(body, /await listOwnContent\(hash, contentRef\)/);
});

test('the /bzz 404 fallback caches with viaFallback, so it never pins a ref for 24h', () => {
  const start = source.indexOf('if (response.status === 404) {');
  const end = source.indexOf('res.status(404).send(bodyText);', start);
  assert.ok(start >= 0 && end > start, 'could not find the /bzz 404 fallback block');
  const writes = source.slice(start, end).match(/feedCache\.set\([^)]*\)/g) ?? [];
  assert.ok(writes.length > 0, 'the fallback no longer caches through feedCache.set');
  for (const write of writes) {
    assert.match(write, /viaFallback:\s*true/);
  }
});

test('detected manifests are still registered for owner/topic lookup', () => {
  assert.match(source, /feedCache\.registerDetected\(hash, feedInfo\)/);
});

test('index.ts computes no expiry of its own; every TTL comes from feed-cache.ts', () => {
  assert.doesNotMatch(source, /expires/);
  assert.doesNotMatch(source, /Date\.now\(\)\s*\+/);
  assert.doesNotMatch(source, /24 \* 60 \* 60 \* 1000/);
});

test('bee\'s feed lookup is only a hint: nothing caches it without verifying and walking forward', () => {
  assert.doesNotMatch(source, /\bresolveFeed\(/, 'the old trust-bee resolver is gone');
  const hintCalls = source.match(/beeFeedHint\(/g) ?? [];
  assert.equal(hintCalls.length, 2, 'declared once, called once (inside resolveLatest)');
  const resolveLatest = source.slice(source.indexOf('async function resolveLatest('), source.indexOf('\n}\n', source.indexOf('async function resolveLatest(')));
  assert.match(resolveLatest, /beeFeedHint\(/);
  assert.match(resolveLatest, /readFeedUpdate\(walk, hint\.index\)/, 'the hint is verified before use');
  assert.match(resolveLatest, /walkFeedForward\(/);
});

test('every feed cache write carries its index, and serves what the cache holds after it', () => {
  const writes = source.match(/feedCache\.set\([^;]*\);/g) ?? [];
  assert.ok(writes.length >= 3, `found ${writes.length} writes`);
  for (const w of writes) assert.match(w, /point\.index\)/, w);
  for (const site of ['Registry fast-path', 'attempting direct feed resolution']) {
    const at = source.indexOf(site);
    const window = source.slice(Math.max(0, at - 1200), at + 1200);
    assert.match(window, /feedCache\.latest\(hash\)!\.ref/, `${site}: serves the high-water ref, not the raw answer`);
  }
});

test('every resolve starts from the high-water mark, or runs inline only when none is held', () => {
  const uses = source.split('\n').filter((l) => /resolveLatest\(/.test(l) && !/function resolveLatest\(/.test(l));
  assert.ok(uses.length >= 4, `found ${uses.length}`);
  for (const c of uses) {
    if (c.includes('{ inline: true }')) assert.match(c, /mark \?\? \(await resolveLatest\(\w+, undefined, undefined, \{ inline: true \}\)\)/, c);
    else assert.match(c, /resolveLatest\(info, feedCache\.latest\(/, c);
  }
});

test('an expired but held feed is served from its mark, and moved forward in the background', () => {
  for (const site of ['Registry fast-path', 'attempting direct feed resolution']) {
    const at = source.indexOf(site);
    const window = source.slice(Math.max(0, at - 1400), at + 1400);
    assert.match(window, /const mark = feedCache\.latest\(hash\);\n\s*if \(mark\) refreshInBackground\(hash,/, site);
    assert.match(window, /if \(!mark\) feedCache\.set\(hash, point\.ref, /, `${site}: a served mark is not re-cached as if fresh`);
  }
  const bg = source.slice(source.indexOf('function refreshInBackground('), source.indexOf('\n}\n', source.indexOf('function refreshInBackground(')));
  assert.match(bg, /if \(refreshing\.has\(key\)\) return;/, 'one re-resolve per manifest at a time');
  assert.match(bg, /resolveLatest\(info, feedCache\.latest\(key\)\)/);
  assert.match(bg, /\.finally\(\(\) => refreshing\.delete\(key\)\)/);
});

test('on a request, bee\'s lookup is time-boxed and nothing walks the whole feed from zero', () => {
  const rl = source.slice(source.indexOf('async function resolveLatest('), source.indexOf('\n}\n', source.indexOf('async function resolveLatest(')));
  assert.match(rl, /beeFeedHint\(info\.owner, info\.topic, opts\.inline \? REQUEST_HINT_TIMEOUT_MS : BEE_REQUEST_TIMEOUT\)/);
  assert.match(rl, /if \(!base && opts\.inline\) return null;/);
  assert.ok(rl.indexOf('if (!base && opts.inline) return null;') < rl.indexOf('walkFeedForward('));
});

test('marks are saved atomically next to the whitelist and restored before the prewarm', () => {
  assert.match(source, /join\(dirname\(whitelistPath\), 'feed-marks\.json'\)/);
  const save = source.slice(source.indexOf('function scheduleMarksWrite('), source.indexOf('\n}\n', source.indexOf('function scheduleMarksWrite(')));
  assert.match(save, /writeFile\(tmp, JSON\.stringify\(feedCache\.exportMarks\(\)\), \{ mode: 0o600 \}\)/);
  assert.match(save, /rename\(tmp, marksPath\)/);
  const start = source.slice(source.indexOf('async function start('));
  assert.ok(start.indexOf('loadMarks();') > 0 && start.indexOf('loadMarks();') < start.indexOf('await prewarmRegistryFeeds();'));
  assert.match(source, /new FeedCache\(\{ onMarkAdvance: \(\) => scheduleMarksWrite\(\) \}\)/);
});

test('the refresh route validates a deploy index before anything else, and passes it on', () => {
  const body = routeBody('post', '/admin/feeds/:hash/refresh');
  const check = body.indexOf('Number.isSafeInteger(expectIndex)');
  const call = body.indexOf('refreshFeedManifest(');
  assert.ok(check > 0 && call > check, 'index validated before the refresh runs');
  assert.match(body, /\}, expectIndex as number \| undefined\);/);
});

test('the request log names the site a request came from, through requestOrigin only', () => {
  const log = source.slice(source.indexOf('// Logging middleware'), source.indexOf('next();', source.indexOf('// Logging middleware')));
  assert.match(log, /const origin = requestOrigin\(req\.headers\.origin, req\.headers\.referer\);/);
  assert.match(log, /\[ip=\$\{ip\} local=\$\{isLocal\} origin=\$\{origin\}\]/, 'appended, so existing ip/local greps keep working');
  assert.doesNotMatch(log, /req\.headers\.(origin|referer)\}/, 'no raw header reaches the log');
});

test('shutdown folds the whitelist log into the snapshot before closing the server', () => {
  // server.close can wait out the stop timeout on keep-alive connections, and a rollback
  // to a build without the log reads whitelist.json alone.
  const start = source.indexOf('const shutdown = (): void => {');
  assert.ok(start >= 0, 'shutdown handler not found');
  const body = source.slice(start, source.indexOf('\n      };', start));
  assert.match(source, /const fold = \(\): Promise<void> => Promise\.all\(\[\s*whitelist\.flush\(\)[^\n]*\n\s*neverShow\.flush\(\)[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*pagesError === null \? pages\.flush\(\)/);
  const close = body.indexOf('server.close(');
  const first = body.indexOf('fold()');
  assert.ok(first >= 0 && first < close, 'server.close runs before the first fold');
  // And again once requests have drained, since one may have added meanwhile.
  const second = body.indexOf('fold()', close);
  assert.ok(second > close && second < body.indexOf('process.exit(0)'), 'no fold between draining and exit');
  assert.match(source, /process\.on\('SIGTERM', shutdown\);/);
  assert.match(source, /process\.on\('SIGINT', shutdown\);/);
});

test('an empty start needs WHITELIST_ALLOW_EMPTY=1, never a default', () => {
  // A wrong volume mount looks exactly like a fresh install.
  assert.match(source, /new WhitelistManager\(whitelistPath, \{ allowEmptyStart: process\.env\.WHITELIST_ALLOW_EMPTY === '1' \}\)/);
});

test('the bundle route: its own limiter, never cached, gated on the whitelist and the never-show list alone', () => {
  assert.equal(guardsOf('post', '/bytes-bundle'), 'bundleLimiter,');
  const body = routeBody('post', '/bytes-bundle');
  assert.ok(body.indexOf("res.setHeader('Cache-Control', 'no-store');") >= 0, 'no-store');
  assert.ok(
    body.indexOf("res.setHeader('Cache-Control', 'no-store');") < body.indexOf('parseBundleRequest('),
    'set first, so the 400 is not cacheable either',
  );
  assert.match(body, /isListed: \(root\) => whitelist\.isWhitelisted\(root\) && !isRemoved\(root\),/, 'the lists, never feed-manifest detection');
  assert.doesNotMatch(body, /isHashAllowed|detectFeedManifest/);
  const limiter = source.slice(source.indexOf('const bundleLimiter = rateLimit({'), source.indexOf('});', source.indexOf('const bundleLimiter = rateLimit({')));
  assert.match(limiter, /standardHeaders: true,/);
  assert.match(limiter, /skip: \(req: Request\) => isLocalRequest\(req\),/);
  // WoCo #1061: a 20,000-order dashboard (200 bundles) fits one window at 75% of this.
  assert.match(limiter, /windowMs: 60 \* 1000,\s*max: 300,/);
  assert.match(source, /console\.log\('  - Bundles: 300 req\/1min per IP'\);/, 'the startup line says what runs');
});

test('/bzz: what a feed points at is asked about before bee is asked for it, on all three ways there', () => {
  const start = source.indexOf("app.use('/bzz/:hash'");
  const body = source.slice(start, source.indexOf("app.get('/admin/whitelist'", start));
  const fetched = [...body.matchAll(/\/bzz\/\$\{(cachedContentRef|contentRef)\}\/\$\{subpath\}/g)];
  assert.equal(fetched.length, 3);
  let from = 0;
  for (const f of fetched) {
    const asked = body.slice(from, f.index).lastIndexOf(`if (refuseRemovedTarget(hash, ${f[1]}, res)) return;`);
    assert.ok(asked >= 0, `${f[1]} at ${f.index} is served without asking`);
    from = f.index;
  }
  assert.doesNotMatch(body, /listOwnContent\(hash, contentRef\);\s*if \(refuseRemovedTarget/, 'nor listed first');
  assert.match(source, /return !isOwnFeedManifest\(feedManifest\) && refuseRemoved\(ref, res\);/, 'our own app is out of its reach');
});

test('a browser caches the CORS preflight instead of asking before every bundle', () => {
  assert.match(source, /res\.setHeader\('Access-Control-Max-Age', '600'\);\s*if \(_req\.method === 'OPTIONS'\)/);
});

// WoCo 2026-12-28: the allow check used to fetch any unknown hash from bee to see
// whether it was one of our feed manifests. For an address bee did not hold, that
// was a paid retrieval from the Swarm network before the refusal - a drain on bee's
// chequebook, one new address at a time.
test('the allow check never asks bee: an unknown hash is refused with no network', () => {
  const start = source.indexOf('function isHashAllowed(');
  assert.ok(start >= 0, 'isHashAllowed not found');
  assert.doesNotMatch(source, /async\s+function isHashAllowed\(/, 'synchronous: nothing to wait for');
  const body = source.slice(start, source.indexOf('\n}\n', start));
  assert.doesNotMatch(body, /await|fetch|detectFeedManifest|beeApiUrl/);
  assert.match(body, /if \(whitelist\.isWhitelisted\(normalizedHash\)\) \{\s*return true;/);
  assert.match(body, /feedCache\.lookup\(normalizedHash\)/);
  assert.match(body, /knownFeedInfo && ALLOWED_FEED_OWNERS\.has\(knownFeedInfo\.owner\.toLowerCase\(\)\)/);
  assert.match(body, /\n {2}return false;$/, 'anything else is refused');
});

test('feed-manifest detection runs only on the /bzz 404 fallback, after the refusal', () => {
  // The definition plus exactly one call.
  assert.equal([...source.matchAll(/detectFeedManifest\(/g)].length, 2);
  const bzz = routeBody('use', '/bzz/:hash');
  const gate = bzz.indexOf('if (!isHashAllowed(hash)) {');
  assert.ok(gate >= 0, '/bzz has no gate');
  const detect = bzz.indexOf('detectFeedManifest(');
  assert.ok(detect > gate, 'detection only for a hash that is already allowed');
  assert.ok(bzz.indexOf('if (response.status === 404) {') < detect, 'and only after bee answered 404');
});

test('a /bzz subpath that leaves the approved hash is refused before any bee read', () => {
  const bzz = routeBody('use', '/bzz/:hash');
  const gate = bzz.indexOf('if (!isHashAllowed(hash)) {');
  const stays = bzz.indexOf('if (!subpathStaysInside(subpath)) {');
  assert.ok(stays > gate, 'checked after the gate');
  assert.ok(bzz.slice(stays, stays + 400).includes('res.status(400)'), 'refused');
  assert.ok(bzz.search(/fetchWithTimeout\(|fetch\(/) > stays, 'before the first bee read');
  // The subpath is computed once, before both checks, and never reassigned.
  assert.equal([...bzz.matchAll(/\bconst subpath = /g)].length, 1);
  assert.doesNotMatch(bzz, /^\s*subpath\s*\+?=(?!=)/m, 'never reassigned');
});

test('a feed read is a well-formed feed address before it is pasted into a bee URL', () => {
  const body = routeBody('get', '/feeds/:owner/:topic');
  const check = body.indexOf('if (!isFeedAddress(owner, topic)) {');
  assert.ok(check >= 0, 'no feed address check');
  assert.ok(body.slice(check, check + 300).includes('res.status(400)'), 'refused');
  assert.ok(body.indexOf('${beeApiUrl}/feeds/${owner}/${topic}') > check, 'checked before the URL is built');
});

test('a feed read is one of our own feeds before bee is asked', () => {
  // Bee answers a feed read with the whole file the entry points to: a stranger's feed
  // would have bee fetch anything on our chequebook.
  const body = routeBody('get', '/feeds/:owner/:topic');
  const owners = body.indexOf('if (!ALLOWED_FEED_OWNERS.has(String(owner).toLowerCase())) {');
  assert.ok(owners >= 0, 'no owner check');
  assert.ok(body.slice(owners, owners + 300).includes('res.status(403)'), 'refused');
  assert.ok(owners > body.indexOf('if (!isFeedAddress(owner, topic)) {'), 'after the shape check');
  assert.ok(body.indexOf('${beeApiUrl}/feeds/${owner}/${topic}') > owners, 'before the URL is built');
  assert.ok(body.search(/fetchWithTimeout\(|fetch\(/) > owners, 'before the first bee read');
});

test('every route that reads bee for a client hash refuses before its first bee read', () => {
  for (const [method, path] of [['get', '/bytes/:hash'], ['get', '/chunks/:hash'], ['use', '/bzz/:hash']] as const) {
    const body = routeBody(method, path);
    const gate = body.indexOf('if (!isHashAllowed(hash)) {');
    assert.ok(gate >= 0, `${path}: no gate`);
    const firstRead = body.search(/fetchWithTimeout\(|fetch\(/);
    assert.ok(firstRead > gate, `${path}: bee is read before the gate`);
  }
});

// The page gate (page-gate.ts): a listed address is shown as a web page only when it is a page.

test('/bzz asks the page gate after the list check and before any bee read', () => {
  const bzz = routeBody('use', '/bzz/:hash');
  const listed = bzz.indexOf('if (!isHashAllowed(hash)) {');
  const page = bzz.indexOf('if (!pageGate.check(hash).serve) {');
  assert.ok(page > listed, 'after the list check');
  assert.ok(bzz.slice(page, page + 300).includes('res.status(403)'), 'refused');
  assert.ok(bzz.search(/fetchWithTimeout\(|fetch\(|resolveLatest\(|feedCache\.latest\(/) > page, 'before any bee read or cached answer');
  // /bzz is the only route that serves pages, so the only one that asks.
  assert.equal([...source.matchAll(/pageGate\.check\(/g)].length, 1);
});

test('only our own uploads and our own feeds\' content are listed as pages', () => {
  // POST /bzz (upload secret), and listOwnContent: the three places that list an allowed
  // owner's feed content (the fast path, the 404 fallback, the refresh route).
  assert.equal([...source.matchAll(/listAs\('page'/g)].length, 1);
  assert.ok(routeBody('post', '/bzz').includes("listAs('page', whitelist, pagesStore, [hash])"));
  const helper = source.slice(source.indexOf('async function listOwnContent('), source.indexOf('\n}', source.indexOf('async function listOwnContent(')));
  // A page's content is a page; a manifest that is not one lists its content as data only.
  assert.match(helper, /const kind = pageGate\.isPage\(manifest\) \? 'page' : 'data';/);
  assert.match(helper, /await listAs\(kind, whitelist, pagesStore, \[contentRef\]\);/);
  assert.equal([...source.matchAll(/await listOwnContent\(hash, contentRef\)/g)].length, 3);
  for (const [method, path] of [['post', '/bytes'], ['post', '/feeds']] as const) {
    const body = routeBody(method, path);
    assert.ok(body.includes('await whitelist.add('), `${path} still lists what it stores`);
    assert.doesNotMatch(body, /listAs\(|pages\./, `${path} lists data only`);
  }
  // The SOC route closes with `\n  }\n);`, not `\n});`: take it up to the next route.
  const socStart = source.indexOf("app.post('/soc/:owner/:id'");
  const soc = source.slice(socStart, source.indexOf("app.use('/bzz/:hash'", socStart));
  assert.ok(soc.includes('await whitelist.add(imageRef);'), 'a SOC\'s picture is still listed');
  assert.doesNotMatch(soc, /listAs\(|pages\./, 'a SOC\'s picture is data');
  // The pages list is written through listAs/unlist/clearBoth alone.
  assert.doesNotMatch(source, /pages\.(add|addMany|remove|clear)\(/);
});

test('the /bzz 404 fallback resolves and lists only our own feeds', () => {
  const bzz = routeBody('use', '/bzz/:hash');
  const detect = bzz.indexOf('const feedInfo = await detectFeedManifest(hash);');
  const owner = bzz.indexOf('if (feedInfo && ALLOWED_FEED_OWNERS.has(feedInfo.owner.toLowerCase())) {');
  assert.ok(detect >= 0 && owner > detect, 'owner checked right after detection');
  const listed = bzz.indexOf('listOwnContent(', owner);
  assert.ok(listed > owner, 'the fallback lists content only inside the owner check');
  assert.equal(bzz.slice(detect, owner).indexOf('listOwnContent('), -1, 'and never before it');
  assert.ok(bzz.indexOf('resolveLatest(feedInfo', owner) > owner, 'and resolves only inside it');
});

test('the registry fast path and the refresh route list content only for allowed owners', () => {
  const bzz = routeBody('use', '/bzz/:hash');
  const fast = bzz.indexOf("console.log(`Registry fast-path:");
  const fastList = bzz.lastIndexOf('listOwnContent(', fast);
  const ownerCheck = bzz.lastIndexOf('ALLOWED_FEED_OWNERS.has(', fastList);
  assert.ok(ownerCheck >= 0 && ownerCheck < fastList, 'fast path is behind an owner check');
  const refresh = routeBody('post', '/admin/feeds/:hash/refresh');
  assert.match(refresh, /isAllowedOwner: \(owner\) => ALLOWED_FEED_OWNERS\.has\(owner\.toLowerCase\(\)\)/);
});

test('the list route takes a kind, data unless it says page, and refuses any other', () => {
  const body = routeBody('post', '/admin/whitelist');
  const parse = body.indexOf('kind = parseListKind(rawKind);');
  assert.ok(parse >= 0, 'kind parsed');
  assert.ok(body.slice(parse, parse + 250).includes('res.status(400)'), 'a bad kind is refused');
  const writes = [...body.matchAll(/listAs\(kind, whitelist, pagesStore, /g)].map((m) => m.index!);
  assert.equal(writes.length, 2, 'both the one and the many form');
  assert.ok(writes.every((i) => i > parse), 'written only after the kind is known');
  assert.doesNotMatch(body, /whitelist\.(add|addMany)\(/, 'never around the kind');
  // A page that could not be recorded is not answered 200 (the pages list is unreadable).
  assert.equal([...body.matchAll(/if \(notRecorded\(\)\) return;/g)].length, 2);
  assert.match(body, /if \(kind !== 'page' \|\| pagesError === null\) return false;\s*res\.status\(503\)/);
});

test('removing an address or clearing the list takes it off both lists', () => {
  assert.match(routeBody('delete', '/admin/whitelist/:hash'), /await unlist\(whitelist, pagesStore, hash\);/);
  assert.doesNotMatch(routeBody('delete', '/admin/whitelist/:hash'), /whitelist\.remove\(/);
  const clearStart = source.indexOf("app.delete('/admin/whitelist', ");
  const clear = source.slice(clearStart, source.indexOf('\n});', clearStart));
  assert.match(clear, /await clearBoth\(whitelist, pagesStore\);/);
  assert.doesNotMatch(clear, /whitelist\.clear\(/);
});

test('the pages list loads with the whitelist, and the start rules run before listening', () => {
  assert.match(source, /const pageGateMode = parsePageGateMode\(process\.env\.PAGE_GATE\);/);
  // A missing list starts empty; pageGateStartProblem refuses an empty one under enforce.
  assert.match(source, /new WhitelistManager\(pagesPath, \{ allowEmptyStart: true \}\)/);
  const start = source.indexOf('await whitelist.initialize();');
  const init = source.indexOf('await pages.initialize();');
  const rule = source.indexOf('if (startProblem) throw new Error(startProblem);');
  assert.ok(start >= 0 && init > start && rule > init, 'pages loaded, then the rules');
  assert.ok(rule < source.indexOf('app.listen(', start), 'before listening');
  const call = source.slice(source.indexOf('const startProblem = pageGateStartProblem({'), rule);
  assert.match(call, /pagesCount: pages\.count\(\),/);
  assert.match(call, /pagesError,/);
  assert.match(call, /uploadSecretSet: uploadSecret !== '',/);
  assert.match(call, /allowEmpty: process\.env\.PAGES_ALLOW_EMPTY === '1',/);
  // An unreadable list is recorded, never folded over on shutdown.
  assert.match(source.slice(init, rule), /pagesError = \(err as Error\)\.message;/);
  assert.match(source, /pagesError === null \? pages\.flush\(\)/);
});

test('the gate reads the real whitelist, the guarded pages list, and only SEEDED feeds of ours', () => {
  assert.match(source, /new PageGate\(\{ mode: pageGateMode, list: whitelist, pages: pagesStore, isOwnFeedManifest \}\)/);
  assert.match(source, /const pagesStore = guardedPages\(pages, \(\) => pagesError !== null\);/);
  const start = source.indexOf('function isOwnFeedManifest(hash: string): boolean {');
  const body = source.slice(start, source.indexOf('\n}', start));
  // Never the runtime registry (feedCache.lookup): detection matches text in a hash's bytes.
  assert.doesNotMatch(body, /feedCache|lookup/);
  assert.match(body, /if \(!isSeededFeedManifest\(hash\)\) return false;/);
  assert.match(body, /ALLOWED_FEED_OWNERS\.has\(SEEDED_FEED_MANIFESTS\[hash\.toLowerCase\(\)\]\.owner\.toLowerCase\(\)\)/);
});

test('the page gate state is admin-only, and never a partial list', () => {
  const health = source.slice(source.indexOf("app.get('/health'"), source.indexOf('\n});', source.indexOf("app.get('/health'")));
  assert.doesNotMatch(health, /pageGate\.|pages\.|pagesStore|pagesError/);
  const admin = source.slice(source.indexOf("app.get('/admin/pages'"), source.indexOf('\n});', source.indexOf("app.get('/admin/pages'")));
  const broken = admin.indexOf('if (pagesError !== null) {');
  assert.ok(broken >= 0 && admin.slice(broken, broken + 250).includes('res.status(503)'));
  assert.ok(admin.indexOf('pages.getAll()') > broken, 'the list only when it loaded');
});

test('own feed content is written only when it is not a page yet', () => {
  const helper = source.slice(source.indexOf('async function listOwnContent('), source.indexOf('\n}', source.indexOf('async function listOwnContent(')));
  assert.match(helper, /if \(whitelist\.isWhitelisted\(contentRef\) && \(kind === 'data' \|\| pagesStore\.isWhitelisted\(contentRef\)\)\) return;/);
});

test('a removal while the pages list is unreadable still succeeds, with a warning', () => {
  for (const body of [routeBody('delete', '/admin/whitelist/:hash'),
    source.slice(source.indexOf("app.delete('/admin/whitelist', "), source.indexOf('\n});', source.indexOf("app.delete('/admin/whitelist', ")))]) {
    assert.match(body, /const warning = pagesUnreadableWarning\(/);
    assert.match(body, /\.\.\.\(warning \? \{ warning \} : \{\}\)/);
    assert.doesNotMatch(body, /res\.status\(503\)/, 'an order erasure must not fail on it');
  }
  const fn = source.slice(source.indexOf('function pagesUnreadableWarning('), source.indexOf('\n}', source.indexOf('function pagesUnreadableWarning(')));
  assert.match(fn, /if \(pagesError === null\) return null;/);
  assert.match(fn, /console\.error\(/);
});

test('no log line prints the headers a caller sent: they carry the upload secret', () => {
  assert.doesNotMatch(source, /console\.\w+\([^\n]*req\.headers\b(?!\[)/);
});

test('every address from the caller is checked before it goes into a bee url', () => {
  for (const [method, path, check] of [
    ['post', '/feeds/:owner/:topic', 'if (!isFeedAddress(owner, topic)) {'],
    ['post', '/soc/:owner/:id', 'if (!isFeedAddress(owner, id)) {'],
    ['post', '/stamps/:amount/:depth', 'if (!isWholeNumber(amount) || !isWholeNumber(depth)) {'],
    ['patch', '/stamps/topup/:batchId/:amount', 'if (!isBatchId(batchId) || !isWholeNumber(amount)) {'],
    ['patch', '/stamps/dilute/:batchId/:depth', 'if (!isBatchId(batchId) || !isWholeNumber(depth)) {'],
  ]) {
    const start = source.indexOf(`app.${method}('${path}'`);
    assert.ok(start >= 0, path);
    const at = source.indexOf(check, start);
    const used = source.indexOf('fetchWithTimeout(', start);
    assert.ok(at > start && at < used, `${path}: checked before use`);
  }
});

test('a batch id and an amount are what bee takes, and never a path', () => {
  assert.ok(isBatchId('ab'.repeat(32)) && isWholeNumber('500000000') && isWholeNumber('19'));
  for (const no of ['../stamps', 'ab'.repeat(31), '0x' + 'ab'.repeat(32), '', undefined]) assert.ok(!isBatchId(no), String(no));
  for (const no of ['../1', '1/2', '-1', '1.5', '1e9', '', undefined]) assert.ok(!isWholeNumber(no), String(no));
});
