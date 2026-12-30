import express, { Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { gunzipSync } from 'zlib';
import { promises as fsp, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { WhitelistManager } from './whitelist.js';
import { NeverShow, REMOVED_TAG } from './never-show.js';
import { FeedCache, SEEDED_FEED_MANIFESTS, isManifestHash, isSeededFeedManifest, refreshFeedManifest, type CacheOptions, type FeedInfo } from './feed-cache.js';
import { readFeedUpdate, walkFeedForward, type FeedPoint } from './feed-walk.js';
import { secretMatches } from './upload-secret.js';
import { requestOrigin } from './request-origin.js';
import { isBatchId, isFeedAddress, isWholeNumber, subpathStaysInside } from './bee-path.js';
import { noStoreOnErrors } from './no-store-errors.js';
import { copyBeeHeaders, EXPOSED_HEADERS } from './bee-headers.js';
import { pictureType } from './picture-type.js';
import { BUNDLE_MAX_ROOTS, beeBlobReader, buildBundle, encodeBundle, parseBundleRequest } from './bundle.js';
import { PageGate, clearBoth, guardedPages, listAs, pageGateStartProblem, parseListKind, parsePageGateMode, unlist } from './page-gate.js';

const app = express();
// First, so every answer below it - a limiter's 429 included - is covered.
app.use(noStoreOnErrors);
const port = process.env.PORT ?? 3000;
const beeApiUrl = process.env.BEE_API_URL ?? 'http://localhost:1633';
const whitelistPath = process.env.WHITELIST_PATH ?? '/data/whitelist.json';

const whitelist = new WhitelistManager(whitelistPath, { allowEmptyStart: process.env.WHITELIST_ALLOW_EMPTY === '1' });

// What WoCo has taken down (never-show.ts). Asked before every list below.
const neverShow = new NeverShow(process.env.NEVER_SHOW_PATH ?? join(dirname(whitelistPath), 'never-show.json'));

/** Taken down - except our own app's feeds: no mistake in a list may switch the app off. */
function isRemoved(hash: string): boolean {
  return neverShow.has(hash) && !isOwnFeedManifest(hash);
}

/** Answers the request when `hash` has been taken down. The caller stops on true. */
function refuseRemoved(hash: string, res: Response): boolean {
  if (!isRemoved(hash)) return false;
  console.warn(`Refused, taken down: ${hash}`);
  res.setHeader('X-Chunk-Gate', REMOVED_TAG);
  res.status(410).json({ error: 'Removed', code: 'REMOVED', message: 'This content has been removed' });
  return true;
}

/** The same for what a feed points at now, when the feed itself is not on the list. */
function refuseRemovedTarget(feedManifest: string, ref: string, res: Response): boolean {
  return !isOwnFeedManifest(feedManifest) && refuseRemoved(ref, res);
}

// A KNOWN feed manifest from these owners (seeded in feed-cache.ts, or registered by
// the /bzz 404 fallback) is served without a whitelist entry. An unknown one is not:
// isHashAllowed never asks bee about a hash, so a new feed goes into the seed list.
// GET /feeds serves only these owners' feeds too.
const ALLOWED_FEED_OWNERS = new Set([
  'f8af4904c6e4f08ce5f7deab7f01221280b23a80' // WoCo main feed owner
]);

// Known feed manifests - when Bee can't resolve these due to missing trie nodes,
// we fall back to querying the feed directly. The seeded manifests live in
// feed-cache.ts; manifests detected at runtime are registered here for owner/topic
// lookup only. feed-cache.ts also owns the content-ref cache and decides every TTL:
// 24h for a seeded manifest, 60s for everything else and for the /bzz 404 fallback.
const feedCache = new FeedCache({ onMarkAdvance: () => scheduleMarksWrite() });

// Which listed addresses /bzz serves as a page (page-gate.ts). The pages list sits beside the
// whitelist and never changes its format. A missing one starts empty; `enforce` then refuses
// to start (pageGateStartProblem), since an empty list would refuse every real page.
const pageGateMode = parsePageGateMode(process.env.PAGE_GATE);
const pagesPath = process.env.PAGES_PATH ?? join(dirname(whitelistPath), 'pages.json');
const pages = new WhitelistManager(pagesPath, { allowEmptyStart: true });
// Set when the pages list does not load (off and log carry on without it; enforce refuses).
let pagesError: string | null = null;
const pagesStore = guardedPages(pages, () => pagesError !== null);

// Only a SEEDED manifest (feed-cache.ts, fixed at build time) of our own owner. Not one detected
// at runtime: detection matches text in an address's bytes, which bee may read as something else.
function isOwnFeedManifest(hash: string): boolean {
  if (!isSeededFeedManifest(hash)) return false;
  return ALLOWED_FEED_OWNERS.has(SEEDED_FEED_MANIFESTS[hash.toLowerCase()].owner.toLowerCase());
}

const pageGate = new PageGate({ mode: pageGateMode, list: whitelist, pages: pagesStore, isOwnFeedManifest });

/**
 * What one of our own feeds points at, listed. A page's content is a page; the content of a
 * manifest that is not a page (detected at runtime, never listed as one) is listed for reading
 * only. Written only when not listed so yet: a request never waits on a write it does not need.
 */
async function listOwnContent(manifest: string, contentRef: string): Promise<void> {
  const kind = pageGate.isPage(manifest) ? 'page' : 'data';
  if (whitelist.isWhitelisted(contentRef) && (kind === 'data' || pagesStore.isWhitelisted(contentRef))) return;
  await listAs(kind, whitelist, pagesStore, [contentRef]);
}

/** Said when a removal could not reach the unreadable pages list: repair it, then remove again. */
function pagesUnreadableWarning(what: string): string | null {
  if (pagesError === null) return null;
  const warning = `${what}; the pages list is unreadable and was not changed: after repairing it, remove again`;
  console.error(`[page-gate] ${warning}`);
  return warning;
}

// The high-water marks, saved next to the whitelist so a restart resumes from the last
// verified update instead of re-deriving it from bee's lookup, which can land short.
const marksPath = process.env.FEED_MARKS_PATH ?? join(dirname(whitelistPath), 'feed-marks.json');
let marksWrite: ReturnType<typeof setTimeout> | null = null;

function scheduleMarksWrite(): void {
  if (marksWrite) return;
  marksWrite = setTimeout(async () => {
    marksWrite = null;
    try {
      const tmp = `${marksPath}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(feedCache.exportMarks()), { mode: 0o600 });
      await fsp.rename(tmp, marksPath);
    } catch (err) {
      console.error('Could not save feed marks:', err);
    }
  }, 1000);
}

function loadMarks(): void {
  try {
    const restored = feedCache.restoreMarks(JSON.parse(readFileSync(marksPath, 'utf8')));
    console.log(`Restored ${restored} feed marks from ${marksPath}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Could not read feed marks:', err);
  }
}

// One background re-resolve per manifest at a time; requests meanwhile get the mark.
const refreshing = new Map<string, Promise<void>>();

function refreshInBackground(hash: string, info: FeedInfo, opts: CacheOptions = {}): void {
  const key = hash.toLowerCase();
  if (refreshing.has(key)) return;
  refreshing.set(key, resolveLatest(info, feedCache.latest(key))
    .then((point) => {
      if (point) feedCache.set(key, point.ref, opts, point.index);
    })
    .catch((err) => console.error(`Background feed refresh failed for ${key}:`, err))
    .finally(() => refreshing.delete(key)));
}

// Hashes the /bzz 404 fallback found are NOT feed manifests (to avoid repeated checks).
// Only hashes already allowed reach that fallback, so this stays within the whitelist's size.
const NOT_FEED_MANIFEST_CACHE = new Set<string>();

// Pre-warm the seeded feed cache at startup so the first user after restart
// never pays bee's ~3s cold feed-resolve cost. Fire-and-forget per feed.
async function prewarmRegistryFeeds(): Promise<void> {
  const entries = Object.entries(SEEDED_FEED_MANIFESTS);
  console.log(`Pre-warming feed cache for ${entries.length} registry feeds...`);
  await Promise.all(entries.map(async ([manifestHash, info]) => {
    try {
      const point = await resolveLatest(info, feedCache.latest(manifestHash));
      if (point) {
        feedCache.set(manifestHash, point.ref, {}, point.index);
        console.log(`  warmed ${manifestHash} -> ${point.ref} (index ${point.index})`);
      } else {
        console.log(`  WARN: failed to resolve ${manifestHash} during pre-warm`);
      }
    } catch (err) {
      console.log(`  WARN: pre-warm error for ${manifestHash}:`, err);
    }
  }));
}

/**
 * Try to detect feed manifest metadata from the raw bytes of a manifest
 * Feed manifests contain JSON like: {"swarm-feed-owner":"...","swarm-feed-topic":"..."}
 * @param hash - The manifest hash to check
 * @returns Feed info if detected, null otherwise
 */
async function detectFeedManifest(hash: string): Promise<{ owner: string; topic: string } | null> {
  // Skip if already checked and not a feed manifest
  if (NOT_FEED_MANIFEST_CACHE.has(hash)) {
    return null;
  }

  // Already known feed manifest
  const known = feedCache.lookup(hash);
  if (known) {
    return known;
  }

  try {
    console.log(`Attempting to detect feed manifest for: ${hash}`);
    const bytesUrl = `${beeApiUrl}/bytes/${hash}`;
    const response = await fetchWithTimeout(bytesUrl, {}, 5000); // Short timeout

    if (!response.ok) {
      console.log(`Could not fetch bytes for ${hash}: ${response.status}`);
      NOT_FEED_MANIFEST_CACHE.add(hash);
      return null;
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    // Convert to string and look for feed manifest JSON pattern
    const text = new TextDecoder().decode(bytes);

    // Look for the feed manifest JSON pattern
    const ownerMatch = text.match(/"swarm-feed-owner"\s*:\s*"([a-fA-F0-9]{40})"/);
    const topicMatch = text.match(/"swarm-feed-topic"\s*:\s*"([a-fA-F0-9]{64})"/);

    if (ownerMatch && topicMatch) {
      const feedInfo = {
        owner: ownerMatch[1].toLowerCase(),
        topic: topicMatch[1].toLowerCase()
      };
      console.log(`Detected feed manifest! Owner: ${feedInfo.owner}, Topic: ${feedInfo.topic}`);

      // Cache for future use (owner/topic lookup only - never lengthens a TTL)
      feedCache.registerDetected(hash, feedInfo);
      return feedInfo;
    }

    console.log(`Hash ${hash} is not a feed manifest`);
    NOT_FEED_MANIFEST_CACHE.add(hash);
    return null;
  } catch (error) {
    console.error(`Error detecting feed manifest for ${hash}:`, error);
    return null;
  }
}

/**
 * Bee's own answer for a feed's latest update: its index and content ref. A HINT
 * only - bee's lookup can land short (feed-walk.ts) - so callers verify it and
 * walk forward from it, and nothing caches it as it stands.
 */
async function beeFeedHint(owner: string, topic: string, timeoutMs: number = BEE_REQUEST_TIMEOUT): Promise<FeedPoint | null> {
  try {
    const response = await fetchWithTimeout(`${beeApiUrl}/feeds/${owner}/${topic}`, {}, timeoutMs);
    if (!response.ok) {
      console.log(`Feed lookup failed with status: ${response.status}`);
      return null;
    }
    // Drain body so the connection can be reused
    await response.arrayBuffer();
    const etag = response.headers.get('etag')?.replace(/"/g, '') ?? '';
    const indexHex = response.headers.get('swarm-feed-index') ?? '';
    if (/^[0-9a-f]{64}$/i.test(etag) && /^[0-9a-f]{1,16}$/i.test(indexHex)) {
      return { index: Number(BigInt(`0x${indexHex}`)), ref: etag.toLowerCase() };
    }
    console.log(`Feed lookup: missing or malformed etag/index headers: ${etag} ${indexHex}`);
    return null;
  } catch (error) {
    console.error('Feed lookup error:', error);
    return null;
  }
}

/** A raw chunk from our bee, or null when absent, slow or failing. */
async function readChunk(address: string, timeoutMs: number): Promise<Uint8Array | null> {
  try {
    const response = await fetchWithTimeout(`${beeApiUrl}/chunks/${address}`, {}, timeoutMs);
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  } catch {
    return null;
  }
}

const FEED_PROBE_TIMEOUT_MS = 3000;
// bee's lookup on a user's request: above the ~6 s it takes on a 241-update feed, well
// under the 15 s read timeout.
const REQUEST_HINT_TIMEOUT_MS = 8000;

/**
 * The newest verified update of a feed, never below `from`. `expectIndex` (a deploy
 * saying which index it wrote) is read directly first. With nothing held yet, bee's
 * lookup gives the starting point, verified before it is used. `inline` (a user is
 * waiting): bee's lookup is time-boxed, and with no verified start the answer is null -
 * the request falls through to bee - rather than a walk of the whole feed from zero.
 */
async function resolveLatest(
  info: FeedInfo,
  from: FeedPoint | undefined,
  expectIndex?: number,
  opts: { inline?: boolean } = {},
): Promise<FeedPoint | null> {
  const walk = { owner: info.owner, topic: info.topic, read: readChunk, probeTimeoutMs: FEED_PROBE_TIMEOUT_MS };
  let base: FeedPoint | null = from ?? null;
  if (expectIndex !== undefined && (!base || expectIndex > base.index)) {
    base = (await readFeedUpdate(walk, expectIndex)) ?? base;
  }
  if (!base) {
    const hint = await beeFeedHint(info.owner, info.topic, opts.inline ? REQUEST_HINT_TIMEOUT_MS : BEE_REQUEST_TIMEOUT);
    if (hint) base = await readFeedUpdate(walk, hint.index);
    if (!base && opts.inline) return null;
  }
  const ahead = await walkFeedForward({ ...walk, fromIndex: base?.index ?? -1 });
  return ahead ?? base;
}

// Timeout for fetch requests to bee node (15 seconds)
// This prevents requests from hanging when bee-node is slow/unresponsive
// and ensures we fail gracefully before Cloudflare's 30-second timeout
const BEE_REQUEST_TIMEOUT = 15000;
// Uploads need their own, much larger budget. bee blocks a non-deferred upload
// until the whole collection is PUSHED TO THE NETWORK, which for a multi-MB tar
// is tens of seconds — so the 15s read timeout above silently made large uploads
// impossible. Measured 2026-08-20: the WoCo frontend deploy (a ~10MB collection)
// failed with "bee node took longer than 15000ms", and organiser site publishes
// go through the same /bzz path.
const BEE_UPLOAD_TIMEOUT = 180000;

/**
 * Helper function to create a fetch request with timeout
 * @param url - The URL to fetch
 * @param options - Fetch options
 * @param timeout - Timeout in milliseconds (default: 15 seconds)
 * @returns Promise that resolves with Response or rejects on timeout
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeout: number = BEE_REQUEST_TIMEOUT
) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);
    if ((error as Error).name === 'AbortError') {
      throw new Error(`Request timeout: bee node took longer than ${timeout}ms to respond`);
    }
    throw error;
  }
}

/**
 * Helper function to stream response with timeout protection
 * Wraps each reader.read() call with a timeout to prevent hanging
 * @param reader - ReadableStream reader
 * @param res - Express response object
 * @param timeout - Timeout in milliseconds for each read operation
 */
async function streamWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  res: Response,
  timeout: number = BEE_REQUEST_TIMEOUT,
  /** Sees the first bytes before anything is sent: the last moment to set a header. */
  onFirst?: (first: Uint8Array) => void
): Promise<void> {
  while (true) {
    // Race between read() and timeout
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Stream read timeout')), timeout);
    });

    try {
      const result = await Promise.race([
        reader.read(),
        timeoutPromise
      ]);

      if (result.done) {
        res.end();
        return;
      }

      onFirst?.(result.value);
      onFirst = undefined;
      res.write(Buffer.from(result.value));
    } catch (error) {
      reader.cancel();
      throw error;
    }
  }
}

// Trust proxy headers (required for Cloudflare Tunnel and rate limiting)
// Trust only the first proxy (Cloudflare Tunnel)
app.set('trust proxy', 1);

// Helper function to check if request is from localhost/local network
function isLocalRequest(req: Request): boolean {
  const raw = req.ip || req.socket.remoteAddress || '';
  // NORMALISE THE IPv4-MAPPED IPv6 FORM FIRST. This listener is dual-stack
  // (`app.listen(port)` binds `:::3000`), so Node presents an IPv4 peer as
  // `::ffff:172.18.0.3`. The localhost arm below was written knowing that —
  // it spells out `::ffff:127.0.0.1` — but the PRIVATE-RANGE arms were not,
  // so `startsWith('172.')` never matched and every in-cluster Docker call
  // read as REMOTE and fell under the rate limiters.
  //
  // Measured 2026-08-20 (WoCo #332): the API server calls this proxy at
  // http://bee-proxy:3000 from 172.18.0.3 and was being rate-limited anyway —
  // `ratelimit-limit: 1000` came back on an in-cluster probe, proving the skip
  // never fired. Its SOC whitelist calls then 429'd against the 50-per-15-min
  // admin cap, ~50 failures in 6 hours, each swallowed by the caller. Freshly
  // written chunks were left unwhitelisted and 403'd on read until a
  // server-fallback read repaired them one at a time.
  const ip = raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;

  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  // 172.16.0.0/12 is the actual private block — 172.16.x to 172.31.x. The old
  // bare `startsWith('172.')` also exempted PUBLIC 172.x space (e.g. 172.217.x
  // is Google), which widened the exemption well past the intent. Docker's
  // default bridge pools sit inside 172.16/12, so this still covers the case
  // it exists for.
  const m = /^172\.(\d{1,3})\./.exec(ip);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

// Rate limiting configuration
// General rate limit - 1000 requests per 1 minute per IP (burst-friendly for browsing)
const generalLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 1000, // Limit each IP to 1000 requests per window
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  skip: (req: Request) => isLocalRequest(req), // Skip rate limiting for local requests
});

// Upload rate limit - 2000 requests per hour per IP
// Event creation needs: N ticket uploads + metadata + image + feed writes
// A 500-ticket event needs ~510 requests, so 2000 gives comfortable headroom
const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 2000,
  message: 'Too many upload requests, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => isLocalRequest(req), // Skip rate limiting for local requests
});

// Bundle rate limit - 300 bundles per minute per IP, up to BUNDLE_MAX_ROOTS blobs
// each. Route-level, so it runs after the general limiter and its RateLimit-*
// headers are the ones a bundle reader sees (the budget that matters to it).
// 300, not 120 (WoCo #1061): an organiser's dashboard reads one sealed order per
// sale, and WoCo's reader stops at 75% of this budget. At 120 a 20,000-order event
// (200 bundles) paused twice for the next window, ~2 minutes in all; at 300 it
// fits one window, ~50 s, bounded by the bee reads themselves. Ceiling per IP:
// 30,000 whitelisted blobs a minute - the same blobs GET /bytes serves one at a
// time; WoCo's attendee orders among them are sealed to their organiser's key.
const bundleLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  message: 'Too many bundle requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => isLocalRequest(req),
});

// Admin endpoint rate limit - 50 requests per 15 minutes per IP. Placed BEFORE
// requireUploadSecret on every admin route, so a wrong secret is counted too:
// guessing it costs the same budget as using it.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50,
  message: 'Too many admin requests, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => isLocalRequest(req), // Skip rate limiting for local requests
});

// Upload secret — required on every write and admin route, from EVERY caller:
// local requests are exempt from the rate limiters only, never from this, so
// the in-cluster WoCo server sends it too. Set UPLOAD_SECRET on the server;
// leave it unset for local dev.
const uploadSecret = process.env.UPLOAD_SECRET || '';

function requireUploadSecret(req: Request, res: Response, next: NextFunction): void {
  if (!uploadSecret) { next(); return; } // dev: no secret set, allow all
  if (!secretMatches(req.headers['x-upload-secret'], uploadSecret)) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  next();
}

// CORS middleware - allow all origins (must be BEFORE body parsers)
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-upload-secret, swarm-postage-batch-id, swarm-deferred-upload, swarm-redundancy-level, swarm-encrypt, swarm-index-document, swarm-error-document, swarm-collection, swarm-pin, swarm-tag');
  // X-Chunk-Gate and the RateLimit headers must be exposed or a browser cannot
  // read them at all (CORS hides every non-safelisted response header by default).
  // Routes that relay bee keep this list: copyBeeHeaders never copies bee's CORS.
  res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
  // A browser runs a script or applies a style only when its declared type says so, never
  // by guessing from the bytes (stored data cannot be loaded as one). Checked 2026-12-29: every
  // script and style of the live app, scanner and site runtime v15 is served with its type.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // A browser asks once per 10 minutes, not before every JSON POST (/bytes-bundle).
  res.setHeader('Access-Control-Max-Age', '600');
  if (_req.method === 'OPTIONS') {
    res.sendStatus(200);
    return;
  }
  next();
});

// Apply general rate limiting to all requests
app.use(generalLimiter);

// Body parsers - order matters!
// For /soc endpoints, we need raw binary data - do NOT apply any global parsers to these routes
// We'll use route-level middleware instead
// For other endpoints
app.use((req: Request, res: Response, next: NextFunction) => {
  // Skip body parsing entirely for /soc routes
  if (req.path.startsWith('/soc/')) {
    return next();
  }
  // For non-SOC routes, apply normal parsing
  // Parse JSON bodies
  express.json()(req, res, () => {
    // Parse raw binary for uploads (images, files, etc.)
    // Accept all content types as raw for /bzz and /bytes endpoints
    if (req.path.startsWith('/bzz') || req.path.startsWith('/bytes')) {
      express.raw({ type: '*/*', limit: '50mb' })(req, res, next);
    } else {
      // For other endpoints, parse specific types
      express.raw({ type: 'application/octet-stream', limit: '50mb' })(req, res, () => {
        express.text({ type: 'text/plain', limit: '50mb' })(req, res, next);
      });
    }
  });
});

// Logging middleware
app.use((req: Request, _res: Response, next: NextFunction) => {
  const timestamp = new Date().toISOString();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const isLocal = isLocalRequest(req);
  const origin = requestOrigin(req.headers.origin, req.headers.referer);
  const logMessage = `${timestamp} - ${req.method} ${req.path} [ip=${ip} local=${isLocal} origin=${origin}]`;
  console.log(logMessage);
  next();
});

/**
 * Health check endpoint
 */
app.get('/health', (_req: Request, res: Response) => {
  // The page gate's state is on GET /admin/pages only: whether it enforces is not public.
  res.json({ status: 'ok', whitelistSize: whitelist.count() });
});

/**
 * Get postage stamps from bee node
 */
app.get('/stamps', async (_req: Request, res: Response) => {
  try {
    const response = await fetchWithTimeout(`${beeApiUrl}/stamps`);
    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('Error fetching stamps:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: 'Failed to fetch stamps',
      message: (error as Error).message
    });
  }
});

/**
 * Buy a new postage stamp
 * POST /stamps/:amount/:depth
 */
app.post('/stamps/:amount/:depth', adminLimiter, requireUploadSecret, async (req: Request, res: Response) => {
  const { amount, depth } = req.params;

  try {
    if (!isWholeNumber(amount) || !isWholeNumber(depth)) {
      res.status(400).json({ error: 'Bad request', message: 'amount and depth are whole numbers' });
      return;
    }

    console.log(`Buying postage stamp: amount=${amount}, depth=${depth}`);

    const response = await fetchWithTimeout(`${beeApiUrl}/stamps/${amount}/${depth}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      }
    }, 120000); // 120 seconds for blockchain operation

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Stamp purchase failed:', errorText);
      res.status(response.status).json({
        error: 'Stamp purchase failed',
        message: errorText
      });
      return;
    }

    const data = await response.json() as { batchID: string };
    console.log(`Stamp purchased successfully: ${data.batchID}`);
    res.json(data);
  } catch (error) {
    console.error('Error buying stamp:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 500;
    res.status(statusCode).json({
      error: 'Failed to buy stamp',
      message: (error as Error).message
    });
  }
});

/**
 * Top up a postage batch
 */
app.patch('/stamps/topup/:batchId/:amount', adminLimiter, requireUploadSecret, async (req: Request, res: Response) => {
  const { batchId, amount } = req.params;

  try {
    if (!isBatchId(batchId) || !isWholeNumber(amount)) {
      res.status(400).json({ error: 'Bad request', message: 'not a batch id and an amount' });
      return;
    }

    console.log(`Topping up batch ${batchId} with ${amount}`);

    const response = await fetchWithTimeout(`${beeApiUrl}/stamps/topup/${batchId}/${amount}`, {
      method: 'PATCH'
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Topup failed:', errorText);
      res.status(response.status).json({
        error: 'Topup failed',
        message: errorText
      });
      return;
    }

    const data = await response.json();
    console.log(`Batch ${batchId} topped up successfully`);
    res.json(data);
  } catch (error) {
    console.error('Error topping up batch:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: 'Failed to top up batch',
      message: (error as Error).message
    });
  }
});

/**
 * Dilute a postage batch (increase depth to allow more storage)
 * PATCH /stamps/dilute/:batchId/:depth
 * Note: Dilution is irreversible and halves TTL for each depth increase
 */
app.patch('/stamps/dilute/:batchId/:depth', adminLimiter, requireUploadSecret, async (req: Request, res: Response) => {
  const { batchId, depth } = req.params;

  try {
    if (!isBatchId(batchId) || !isWholeNumber(depth)) {
      res.status(400).json({ error: 'Bad request', message: 'not a batch id and a depth' });
      return;
    }

    console.log(`Diluting batch ${batchId} to depth ${depth}`);

    const response = await fetchWithTimeout(`${beeApiUrl}/stamps/dilute/${batchId}/${depth}`, {
      method: 'PATCH'
    }, 120000); // 120 seconds for blockchain operation

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Dilution failed:', errorText);
      res.status(response.status).json({
        error: 'Dilution failed',
        message: errorText
      });
      return;
    }

    const data = await response.json();
    console.log(`Batch ${batchId} diluted to depth ${depth} successfully`);
    res.json(data);
  } catch (error) {
    console.error('Error diluting batch:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: 'Failed to dilute batch',
      message: (error as Error).message
    });
  }
});

/**
 * Upload endpoint for posting content to Swarm
 * Automatically whitelists the returned hash
 */
app.post('/bzz', requireUploadSecret, uploadLimiter, async (req: Request, res: Response) => {
  try {
    const contentType = req.headers['content-type'] ?? 'application/octet-stream';
    const swarmPostageBatchId = req.headers['swarm-postage-batch-id'] as string;

    console.log(`BZZ POST - Content-Type: ${contentType}`);
    console.log(`BZZ POST - Body type: ${typeof req.body}, isBuffer: ${Buffer.isBuffer(req.body)}`);
    console.log(`BZZ POST - Body length: ${Buffer.isBuffer(req.body) ? req.body.length : 'N/A'}`);

    if (!swarmPostageBatchId) {
      res.status(400).json({
        error: 'Bad request',
        message: 'swarm-postage-batch-id header is required'
      });
      return;
    }

    console.log(`Uploading content with batch ID: ${swarmPostageBatchId}`);

    // Extract query string for bee node (includes name, index document params, etc.)
    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
    const beeUrl = `${beeApiUrl}/bzz${queryString}`;
    console.log(`Forwarding to: ${beeUrl}`);

    // Forward the upload to bee node
    // Build headers - forward all swarm-* headers from bee-js
    const forwardHeaders: Record<string, string> = {
      'Content-Type': contentType,
      'swarm-postage-batch-id': swarmPostageBatchId,
    };

    // Forward website-specific headers (from bee-js source: src/utils/headers.ts)
    // Check both lowercase and capitalized versions
    const swarmHeaders = [
      { incoming: 'swarm-index-document', outgoing: 'swarm-index-document' },
      { incoming: 'swarm-error-document', outgoing: 'swarm-error-document' },
      { incoming: 'swarm-collection', outgoing: 'swarm-collection' },
      { incoming: 'swarm-redundancy-level', outgoing: 'swarm-redundancy-level' },
      { incoming: 'swarm-encrypt', outgoing: 'swarm-encrypt' },
      { incoming: 'swarm-deferred-upload', outgoing: 'swarm-deferred-upload' },
      { incoming: 'swarm-pin', outgoing: 'swarm-pin' },
      { incoming: 'swarm-tag', outgoing: 'swarm-tag' }
    ];
    for (const { incoming, outgoing } of swarmHeaders) {
      const value = req.headers[incoming] || req.headers[incoming.toLowerCase()];
      if (value) {
        forwardHeaders[outgoing] = String(value);
        console.log(`Forwarding header: ${outgoing} = ${value}`);
      }
    }

    const uploadResponse = await fetchWithTimeout(beeUrl, {
      method: 'POST',
      headers: forwardHeaders,
      body: req.body as Buffer
    }, BEE_UPLOAD_TIMEOUT);

    if (!uploadResponse.ok) {
      const errorText = await uploadResponse.text();
      console.error('Upload failed:', errorText);
      res.status(uploadResponse.status).json({
        error: 'Upload failed',
        message: errorText
      });
      return;
    }

    const result = await uploadResponse.json() as { reference: string };
    const hash = result.reference;

    // Listed as a page: only the platform's own deploys come through here (upload secret).
    await listAs('page', whitelist, pagesStore, [hash]);
    console.log(`Content uploaded and whitelisted as a page: ${hash}`);

    res.json({
      success: true,
      reference: hash,
      message: 'Content uploaded and automatically whitelisted'
    });
  } catch (error) {
    console.error('Error uploading content:', error);
    res.status(500).json({
      error: 'Upload failed',
      message: (error as Error).message
    });
  }
});

/**
 * POST /bytes endpoint for uploading raw bytes
 * Automatically whitelists the returned hash
 */
app.post('/bytes', requireUploadSecret, uploadLimiter, async (req: Request, res: Response) => {
  try {
    const contentType = req.headers['content-type'] ?? 'application/octet-stream';
    const swarmPostageBatchId = req.headers['swarm-postage-batch-id'] as string;

    if (!swarmPostageBatchId) {
      res.status(400).json({
        error: 'Bad request',
        message: 'swarm-postage-batch-id header is required'
      });
      return;
    }

    console.log(`Uploading bytes with batch ID: ${swarmPostageBatchId}`);

    const bytesForwardHeaders: Record<string, string> = {
      'Content-Type': contentType,
      'swarm-postage-batch-id': swarmPostageBatchId,
    };
    const bytesPassthrough = [
      'swarm-redundancy-level',
      'swarm-encrypt',
      'swarm-deferred-upload',
      'swarm-pin',
      'swarm-tag',
    ];
    for (const h of bytesPassthrough) {
      const v = req.headers[h] || req.headers[h.toLowerCase()];
      if (v) {
        bytesForwardHeaders[h] = String(v);
        console.log(`Forwarding header: ${h} = ${v}`);
      }
    }

    const uploadResponse = await fetchWithTimeout(`${beeApiUrl}/bytes`, {
      method: 'POST',
      headers: bytesForwardHeaders,
      body: req.body as Buffer
    }, BEE_UPLOAD_TIMEOUT);

    if (!uploadResponse.ok) {
      const errorText = await uploadResponse.text();
      console.error('Upload failed:', errorText);
      res.status(uploadResponse.status).json({
        error: 'Upload failed',
        message: errorText
      });
      return;
    }

    const result = await uploadResponse.json() as { reference: string };
    const hash = result.reference;

    // Automatically whitelist the uploaded hash
    await whitelist.add(hash);
    console.log(`Bytes uploaded and whitelisted: ${hash}`);

    res.json({
      success: true,
      reference: hash,
      message: 'Bytes uploaded and automatically whitelisted'
    });
  } catch (error) {
    console.error('Error uploading bytes:', error);
    res.status(500).json({
      error: 'Upload failed',
      message: (error as Error).message
    });
  }
});

/**
 * Is this hash served: on the whitelist, or a KNOWN feed manifest (seeded in
 * feed-cache.ts, or registered by the /bzz 404 fallback for a hash that was already
 * allowed) from an owner in ALLOWED_FEED_OWNERS. No network: an unknown hash is
 * refused without bee ever being asked about it.
 *
 * WHY NO DETECTION HERE (WoCo, 2026-12-28). This used to fetch any unknown hash's
 * bytes from bee to see whether it was one of our feed manifests. For an address bee
 * does not hold, that is a retrieval from the Swarm network, paid from bee's
 * chequebook: anyone could make us download other people's files, a new address each
 * time, before refusing them. In 25 days of logs it admitted nothing of ours - our
 * feed manifests are seeded or whitelisted. A new feed of ours goes into
 * SEEDED_FEED_MANIFESTS or onto the whitelist.
 */
function isHashAllowed(hash: string): boolean {
  const normalizedHash = hash.toLowerCase();

  if (whitelist.isWhitelisted(normalizedHash)) {
    return true;
  }

  const knownFeedInfo = feedCache.lookup(normalizedHash);
  if (knownFeedInfo && ALLOWED_FEED_OWNERS.has(knownFeedInfo.owner.toLowerCase())) {
    console.log(`Feed manifest ${hash} allowed via registry + ALLOWED_FEED_OWNERS`);
    return true;
  }

  return false;
}

/**
 * GET /bytes/:hash endpoint for retrieving raw bytes
 * Only allows access to whitelisted hashes
 */
app.get('/bytes/:hash', async (req: Request<{ hash: string }>, res: Response) => {
  const hash = req.params.hash;

  if (refuseRemoved(hash, res)) return;
  if (!isHashAllowed(hash)) {
    console.warn(`Blocked access to non-whitelisted hash: ${hash}`);
    res.status(403).json({
      error: 'Access denied',
      message: 'This hash is not whitelisted'
    });
    return;
  }

  try {
    const url = `${beeApiUrl}/bytes/${hash}`;
    console.log(`Proxying request to: ${url}`);

    const response = await fetchWithTimeout(url);

    // Copy headers
    copyBeeHeaders(response.headers, (k, v) => res.setHeader(k, v));

    res.status(response.status);

    if (response.body) {
      const reader = response.body.getReader();
      await streamWithTimeout(reader, res, undefined, (first) => {
        const type = response.status === 200 ? pictureType(first) : null;
        if (type) res.setHeader('Content-Type', type);
      });
    } else {
      res.end();
    }
  } catch (error) {
    console.error('Error proxying /bytes request:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: statusCode === 504 ? 'Gateway timeout' : 'Bad gateway',
      message: (error as Error).message
    });
  }
});

/**
 * POST /bytes-bundle — many whitelisted /bytes blobs in one request (bundle.ts:
 * wire format, gate and delisting rules). Never cached: what the list allows
 * changes, and a delisted blob must stop being served.
 */
const readBundleBlob = beeBlobReader(beeApiUrl);
app.post('/bytes-bundle', bundleLimiter, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const roots = parseBundleRequest(req.body);
  if (!roots) {
    res.status(400).json({
      error: 'Bad request',
      message: `Body must be {"v":1,"roots":[...]} with 1-${BUNDLE_MAX_ROOTS} distinct 64-hex references`,
    });
    return;
  }
  const { items, blobs } = await buildBundle(roots, {
    isListed: (root) => whitelist.isWhitelisted(root) && !isRemoved(root),
    readBlob: readBundleBlob,
  });
  res.status(200).type('application/octet-stream').send(encodeBundle(items, blobs));
});

/**
 * GET /chunks/:hash — raw chunk passthrough.
 *
 * Needed by the WoCo server when writing site-pointer feeds in modern
 * (inline) SOC form: it fetches the just-uploaded root manifest's raw
 * chunk bytes and embeds them as the SOC payload, so anonymous /bzz
 * resolution works on Beehive (Etherna) which dropped legacy SOC support.
 *
 * Whitelist-gated like /bytes — only chunks of already-public hashes are
 * served. Internal caller (events-api) hits this immediately after a /bzz
 * upload that auto-whitelisted the hash.
 */
app.get('/chunks/:hash', async (req: Request<{ hash: string }>, res: Response) => {
  const hash = req.params.hash;

  if (refuseRemoved(hash, res)) return;
  if (!isHashAllowed(hash)) {
    // No network before this refusal (see isHashAllowed). This route skipped the old
    // manifest probe before any other did: the SOC version scan asks about novel
    // addresses constantly, and the probe cost ~2.76s per never-seen hash (measured
    // 2026-08-20).
    console.warn(`Blocked access to non-whitelisted chunk: ${hash}`);
    // SELF-IDENTIFYING DENIAL. A bare 403 is ambiguous — Cloudflare, a WAF, or
    // any intermediary can produce one — so a client must never read "403" as
    // "this chunk does not exist". Tagging OUR gate lets a reader distinguish
    // "the gate refused, and the gate is authoritative about what exists here"
    // from "somebody upstream said no", and only trust the former. The header
    // is for well-behaved clients; the body `code` is what survives libraries
    // that surface an error body but not headers.
    res.setHeader('X-Chunk-Gate', 'not-whitelisted');
    res.status(403).json({
      error: 'Access denied',
      code: 'NOT_WHITELISTED',
      message: 'This hash is not whitelisted'
    });
    return;
  }

  try {
    const url = `${beeApiUrl}/chunks/${hash}`;
    const response = await fetchWithTimeout(url);

    copyBeeHeaders(response.headers, (k, v) => res.setHeader(k, v));
    res.status(response.status);

    if (response.body) {
      const reader = response.body.getReader();
      await streamWithTimeout(reader, res);
    } else {
      res.end();
    }
  } catch (error) {
    console.error('Error proxying /chunks request:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: statusCode === 504 ? 'Gateway timeout' : 'Bad gateway',
      message: (error as Error).message
    });
  }
});

/**
 * GET /feeds/:owner/:topic endpoint for reading Swarm feeds
 * Feeds are public and don't require whitelisting
 * They are used to retrieve feed updates which contain references to actual content
 */
app.get('/feeds/:owner/:topic', async (req: Request, res: Response) => {
  const { owner, topic } = req.params;

  // Params are pasted into the bee URL, and express decodes %2f inside one: without
  // this, `/feeds/%2e%2e/bytes%2f<hash>` reached bee as `/bytes/<hash>` (bee-path.ts).
  if (!isFeedAddress(owner, topic)) {
    res.status(400).json({
      error: 'Bad request',
      message: 'A feed is a 40-hex owner and a 64-hex topic'
    });
    return;
  }

  // Bee answers a feed read with the WHOLE file the latest entry points to, fetched
  // from the network on bee's chequebook when it is not here, and anyone can write a
  // feed entry pointing at any content. So this route was a way past the whitelist:
  // only our own feeds are served (every feed read here was one, 2026-12-28).
  if (!ALLOWED_FEED_OWNERS.has(String(owner).toLowerCase())) {
    console.warn(`Blocked feed read for owner ${owner}`);
    res.status(403).json({
      error: 'Access denied',
      message: 'This gateway serves only its own feeds'
    });
    return;
  }

  try {
    // Forward query parameters (like ?type=sequence)
    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
    const url = `${beeApiUrl}/feeds/${owner}/${topic}${queryString}`;
    console.log(`Proxying feed request to: ${url}`);

    const response = await fetchWithTimeout(url);

    // Bee sends the content itself, named only in its etag.
    const ref = response.headers.get('etag')?.replace(/"/g, '') ?? '';
    if (isRemoved(ref)) {
      await response.body?.cancel();
      refuseRemoved(ref, res);
      return;
    }

    // Copy headers
    copyBeeHeaders(response.headers, (k, v) => res.setHeader(k, v));

    res.status(response.status);

    if (response.body) {
      const reader = response.body.getReader();
      await streamWithTimeout(reader, res);
    } else {
      res.end();
    }
  } catch (error) {
    console.error('Error proxying feed request:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: statusCode === 504 ? 'Gateway timeout' : 'Bad gateway',
      message: (error as Error).message
    });
  }
});

/**
 * POST /feeds endpoint for creating feed manifests
 * Creates a manifest that always resolves to the latest feed update
 * Used for ENS and other permanent addressing scenarios
 */
app.post('/feeds', requireUploadSecret, uploadLimiter, async (req: Request, res: Response) => {
  try {
    const swarmPostageBatchId = req.headers['swarm-postage-batch-id'] as string;

    if (!swarmPostageBatchId) {
      res.status(400).json({
        error: 'Bad request',
        message: 'swarm-postage-batch-id header is required'
      });
      return;
    }

    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
    const url = `${beeApiUrl}/feeds${queryString}`;
    console.log(`Creating feed manifest: ${url}`);

    // Forward all relevant headers
    const headers: Record<string, string> = {
      'swarm-postage-batch-id': swarmPostageBatchId,
    };

    // Copy other Swarm-related headers if present
    const relevantHeaders = ['content-type', 'swarm-pin', 'swarm-tag'];
    relevantHeaders.forEach(headerName => {
      const value = req.headers[headerName];
      if (value) {
        headers[headerName] = Array.isArray(value) ? value[0] : value;
      }
    });

    const response = await fetchWithTimeout(url, {
      method: 'POST',
      headers,
      body: req.body as Buffer
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Feed manifest creation failed:', errorText);
      res.status(response.status).json({
        error: 'Feed manifest creation failed',
        message: errorText
      });
      return;
    }

    const result = await response.json() as { reference: string };
    const manifestRef = result.reference;

    // Auto-whitelist the feed manifest reference
    await whitelist.add(manifestRef);
    console.log(`Feed manifest created and whitelisted: ${manifestRef}`);

    res.json({
      success: true,
      reference: manifestRef,
      message: 'Feed manifest created and automatically whitelisted'
    });
  } catch (error) {
    console.error('Error creating feed manifest:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 500;
    res.status(statusCode).json({
      error: statusCode === 504 ? 'Gateway timeout' : 'Feed manifest creation failed',
      message: (error as Error).message
    });
  }
});

/**
 * POST /feeds/:owner/:topic endpoint for updating Swarm feeds
 * This allows users to update their own feeds
 */
app.post('/feeds/:owner/:topic', requireUploadSecret, uploadLimiter, async (req: Request, res: Response) => {
  const { owner, topic } = req.params;

  try {
    if (!isFeedAddress(owner, topic)) {
      res.status(400).json({ error: 'Bad request', message: 'not a feed address' });
      return;
    }

    const swarmPostageBatchId = req.headers['swarm-postage-batch-id'] as string;

    if (!swarmPostageBatchId) {
      res.status(400).json({
        error: 'Bad request',
        message: 'swarm-postage-batch-id header is required'
      });
      return;
    }

    const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
    const url = `${beeApiUrl}/feeds/${owner}/${topic}${queryString}`;
    console.log(`Proxying feed update to: ${url}`);

    // Forward all relevant headers
    const headers: Record<string, string> = {
      'swarm-postage-batch-id': swarmPostageBatchId,
    };

    // Copy other Swarm-related headers if present
    const relevantHeaders = ['content-type', 'swarm-pin', 'swarm-tag', 'swarm-deferred-upload'];
    relevantHeaders.forEach(headerName => {
      const value = req.headers[headerName];
      if (value) {
        headers[headerName] = Array.isArray(value) ? value[0] : value;
      }
    });

    const response = await fetchWithTimeout(url, {
      method: 'POST',
      headers,
      body: req.body as Buffer
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Feed request failed with status ${response.status}:`, errorText);
      console.error(`Request URL: ${url}`);
      console.error(`Request headers:`, headers);
      res.status(response.status).json({
        error: 'Feed update failed',
        message: errorText
      });
      return;
    }

    // For feed updates, read as buffer
    let responseBuffer = Buffer.from(await response.arrayBuffer());

    // Debug logging
    console.log('Feed response - headers:', JSON.stringify([...response.headers.entries()]));
    console.log('Feed response - buffer length:', responseBuffer.length);
    console.log('Feed response - first 100 bytes:', responseBuffer.subarray(0, 100).toString('utf8'));
    console.log('Feed response - first 10 hex:', responseBuffer.subarray(0, 10).toString('hex'));

    // Check if gzip-encoded - check both header AND magic bytes (0x1f 0x8b)
    const isGzipHeader = response.headers.get('content-encoding') === 'gzip';
    const isGzipData = responseBuffer.length >= 2 && responseBuffer[0] === 0x1f && responseBuffer[1] === 0x8b;

    console.log('Feed response - isGzipHeader:', isGzipHeader, ', isGzipData:', isGzipData);

    if (isGzipHeader && isGzipData) {
      try {
        responseBuffer = gunzipSync(responseBuffer);
        console.log('Decompressed gzip feed response, new length:', responseBuffer.length);
      } catch (e) {
        console.error('Failed to decompress gzip feed response:', e);
      }
    } else if (isGzipHeader && !isGzipData) {
      console.log('Header says gzip but data is not gzip-encoded, skipping decompression');
    }

    // Set content-type explicitly as JSON
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', responseBuffer.length.toString());
    res.status(response.status).send(responseBuffer);
    console.log('Feed response sent to client, length:', responseBuffer.length);
  } catch (error) {
    console.error('Error updating feed:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 500;
    res.status(statusCode).json({
      error: statusCode === 504 ? 'Gateway timeout' : 'Feed update failed',
      message: (error as Error).message
    });
  }
});

/**
 * POST /soc/:owner/:id - Single Owner Chunk endpoint
 * Used for feed updates (forum posts, profiles, etc.)
 * Public access - no whitelist check needed for writing
 */
app.post('/soc/:owner/:id',
  requireUploadSecret,
  uploadLimiter,
  express.raw({ type: '*/*', limit: '50mb' }), // Route-level raw body parser
  async (req: Request, res: Response) => {
    const { owner, id } = req.params;

    try {
      // Same shape as a feed: a 20-byte owner and 32 bytes. A decoded `../` here would reach any bee route.
      if (!isFeedAddress(owner, id)) {
        res.status(400).json({ error: 'Bad request', message: 'not a chunk address' });
        return;
      }

      const contentType = req.headers['content-type'] ?? 'application/octet-stream';
      const swarmPostageBatchId = req.headers['swarm-postage-batch-id'] as string;

      if (!swarmPostageBatchId) {
        res.status(400).json({
          error: 'Bad request',
          message: 'swarm-postage-batch-id header is required'
        });
        return;
      }

      // Extract query string (includes sig parameter required by Bee)
      // Try multiple sources to get the full URL with query params
      const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
      const originalUrl = (req as any).originalUrl || req.url;

      // Debug logging. Never the headers: they carry the upload secret.
      console.log(`SOC POST - req.url: ${req.url}`);
      console.log(`SOC POST - req.originalUrl: ${originalUrl}`);
      console.log(`SOC POST - Content-Type: ${contentType}`);
      console.log(`SOC POST - Query string: ${queryString}`);
      console.log(`SOC POST - Body type: ${typeof req.body}, isBuffer: ${Buffer.isBuffer(req.body)}`);
      console.log(`SOC POST - Body length: ${Buffer.isBuffer(req.body) ? req.body.length : 'N/A'}`);
      if (Buffer.isBuffer(req.body) && req.body.length < 200) {
        console.log(`SOC POST - Body hex: ${req.body.toString('hex')}`);
      }
      console.log(`Proxying SOC POST to: ${beeApiUrl}/soc/${owner}/${id}${queryString}`);

      const response = await fetchWithTimeout(`${beeApiUrl}/soc/${owner}/${id}${queryString}`, {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          'swarm-postage-batch-id': swarmPostageBatchId,
        },
        body: req.body as Buffer
      });

      console.log(`Bee response status: ${response.status}`);
      console.log(`Bee response headers:`, JSON.stringify([...response.headers.entries()], null, 2));

      // If error, send error response
      if (!response.ok) {
        const errorText = await response.text();
        console.error(`Bee error response: ${errorText}`);
        res.status(response.status).send(errorText);
        return;
      }

      // For successful responses, read the body as buffer and decompress if gzip-encoded
      let responseBuffer = Buffer.from(await response.arrayBuffer());

      // Decompress if gzip-encoded - check both header AND magic bytes (0x1f 0x8b)
      const isGzipHeader = response.headers.get('content-encoding') === 'gzip';
      const isGzipData = responseBuffer.length >= 2 && responseBuffer[0] === 0x1f && responseBuffer[1] === 0x8b;

      if (isGzipHeader && isGzipData) {
        try {
          responseBuffer = gunzipSync(responseBuffer);
          console.log('Decompressed gzip SOC response');
        } catch (e) {
          console.error('Failed to decompress gzip SOC response:', e);
        }
      } else if (isGzipHeader && !isGzipData) {
        console.log('Header says gzip but data is not gzip-encoded, skipping decompression');
      }
      console.log(`Bee response body length: ${responseBuffer.length} bytes`);

      // Auto-whitelist any content references in the SOC body
      // SOC body format: <span (8 bytes)><payload>
      // We need to extract and parse the payload to find imageRef/avatarRef
      if (Buffer.isBuffer(req.body) && req.body.length > 8) {
        try {
          // Skip the first 8 bytes (span) and parse the JSON payload
          const payloadStart = 8;
          const payloadBytes = req.body.subarray(payloadStart);
          const payloadText = payloadBytes.toString('utf8');
          const payload = JSON.parse(payloadText);

          // Check for image references (profile avatars, forum attachments, etc.)
          const imageRef = payload.imageRef || payload.avatarRef;
          if (imageRef && typeof imageRef === 'string' && /^[0-9a-f]{64}$/i.test(imageRef)) {
            await whitelist.add(imageRef);
            console.log(`Auto-whitelisted imageRef from SOC: ${imageRef}`);
          }
        } catch (e) {
          // If parsing fails, just continue - not all SOC uploads contain refs
          console.log('Could not parse SOC payload for auto-whitelisting (this is ok)');
        }
      }

      // Copy headers from Bee response, but skip content-encoding and content-length
      // since we may have decompressed the data
      copyBeeHeaders(
        response.headers,
        (k, v) => res.setHeader(k, v),
        // Don't copy content-encoding or content-length as we're sending decompressed data
        (k) => k === 'content-encoding' || k === 'content-length',
      );

      // Set correct content-length for the actual buffer we're sending
      res.setHeader('content-length', responseBuffer.length.toString());

      // Send success response with the buffer
      res.status(response.status).send(responseBuffer);
    } catch (error) {
      console.error('Error proxying SOC request:', error);
      res.status(500).json({
        error: 'SOC upload failed',
        message: (error as Error).message
      });
    }
  }
);

/**
 * Proxy endpoint for accessing Swarm content
 * Only allows access to whitelisted hashes
 * Handles both /bzz/:hash and /bzz/:hash/subpath/...
 */
app.use('/bzz/:hash', async (req: Request<{ hash: string }>, res: Response) => {
  const hash = req.params.hash;
  // Extract the subpath by removing /bzz/:hash from the full path
  // Use req.originalUrl to get the complete path
  const hashIndex = req.originalUrl.indexOf(hash);
  const subpath = hashIndex >= 0 ? req.originalUrl.substring(hashIndex + hash.length + 1).split("?")[0] : ""; // +1 for the leading slash
  console.log("DEBUG: req.originalUrl =", req.originalUrl);
  console.log("DEBUG: hash =", hash);
  console.log("DEBUG: subpath =", subpath);

  if (refuseRemoved(hash, res)) return;
  if (!isHashAllowed(hash)) {
    console.warn(`Blocked access to non-whitelisted hash: ${hash}`);
    res.status(403).json({
      error: 'Access denied',
      message: 'This hash is not whitelisted'
    });
    return;
  }

  // Listed is not enough to be shown as a page (page-gate.ts). Before any bee read below.
  if (!pageGate.check(hash).serve) {
    res.status(403).json({
      error: 'Not a page',
      message: 'This address holds stored data and is not served as a web page'
    });
    return;
  }

  // The gate approved `hash`; a subpath that climbs out of it would have bee serve
  // whatever it climbs to (bee-path.ts). Before any bee read below.
  if (!subpathStaysInside(subpath)) {
    console.warn(`Blocked a path that leaves ${hash}: ${subpath.slice(0, 200)}`);
    res.status(400).json({
      error: 'Bad request',
      message: 'The path leaves the requested content'
    });
    return;
  }

  try {
    // Fast path: check if we have a cached feed content reference for this hash
    const cachedContentRef = feedCache.get(hash);
    if (cachedContentRef) {
      if (refuseRemovedTarget(hash, cachedContentRef, res)) return;
      const proxyUrl = subpath
        ? `${beeApiUrl}/bzz/${cachedContentRef}/${subpath}`
        : `${beeApiUrl}/bzz/${cachedContentRef}/`;
      console.log(`Using cached feed content: ${proxyUrl}`);

      const contentResponse = await fetchWithTimeout(proxyUrl);
      copyBeeHeaders(contentResponse.headers, (k, v) => res.setHeader(k, v));
      res.status(contentResponse.status);

      if (contentResponse.body) {
        const reader = contentResponse.body.getReader();
        await streamWithTimeout(reader, res);
      } else {
        res.end();
      }
      return;
    }

    // Fast path for known registry feed manifests: skip the slow /bzz manifest
    // walk and resolve via /feeds + etag directly. Cached for 24h if the
    // manifest is seeded, 60s if it was detected. The /bzz path on bee can
    // take seconds because manifest trie nodes may need
    // network retrieval on a cold or restarted node; /feeds + content-ref
    // fetch is consistently faster once the content chunks are local.
    const knownFeedInfo = feedCache.lookup(hash);
    if (knownFeedInfo && ALLOWED_FEED_OWNERS.has(knownFeedInfo.owner.toLowerCase())) {
      // Expired but held: serve the verified mark now and move forward in the
      // background, so no request waits on a re-resolve. Nothing held: resolve inline.
      const mark = feedCache.latest(hash);
      if (mark) refreshInBackground(hash, knownFeedInfo);
      const point = mark ?? (await resolveLatest(knownFeedInfo, undefined, undefined, { inline: true }));
      if (point) {
        if (!mark) feedCache.set(hash, point.ref, {}, point.index);
        const contentRef = feedCache.latest(hash)!.ref;
        if (refuseRemovedTarget(hash, contentRef, res)) return;
        // One of our own feeds (checked above): what it points at is ours, a page.
        await listOwnContent(hash, contentRef);
        const proxyUrl = subpath
          ? `${beeApiUrl}/bzz/${contentRef}/${subpath}`
          : `${beeApiUrl}/bzz/${contentRef}/`;
        console.log(`Registry fast-path: ${hash} -> ${contentRef} (${proxyUrl})`);

        const contentResponse = await fetchWithTimeout(proxyUrl);
        copyBeeHeaders(contentResponse.headers, (k, v) => res.setHeader(k, v));
        res.status(contentResponse.status);
        if (contentResponse.body) {
          const reader = contentResponse.body.getReader();
          await streamWithTimeout(reader, res);
        } else {
          res.end();
        }
        return;
      }
      // Resolution failed — fall through to legacy /bzz path
      console.log(`Registry fast-path failed for ${hash}, falling back to /bzz`);
    }

    // Build URL with subpath if present
    const url = subpath
      ? `${beeApiUrl}/bzz/${hash}/${subpath}`
      : `${beeApiUrl}/bzz/${hash}`;
    console.log(`Proxying request to: ${url}`);

    const response = await fetchWithTimeout(url);

    // Check if this is a feed manifest resolution failure
    if (response.status === 404) {
      const bodyText = await response.text();
      // Check for feed-related errors that indicate the manifest trie node is missing
      if (bodyText.includes('no update found') || bodyText.includes('address not found')) {
        // Try to detect if this is a feed manifest (checks registry first, then attempts detection)
        const feedInfo = await detectFeedManifest(hash);

        // Only our own feeds: whoever holds another feed's key decides what it points at,
        // and the content would be listed (below) and served as a page.
        if (feedInfo && ALLOWED_FEED_OWNERS.has(feedInfo.owner.toLowerCase())) {
          console.log(`Feed manifest ${hash} failed, attempting direct feed resolution...`);
          const mark = feedCache.latest(hash);
          if (mark) refreshInBackground(hash, feedInfo, { viaFallback: true });
          const point = mark ?? (await resolveLatest(feedInfo, undefined, undefined, { inline: true }));

          if (point) {
            // Cache the resolved content reference for faster subsequent requests.
            // viaFallback caps this at 60s even for a seeded manifest: this path
            // only runs when bee could not walk the manifest, i.e. bee is unhealthy.
            if (!mark) feedCache.set(hash, point.ref, { viaFallback: true }, point.index);
            const contentRef = feedCache.latest(hash)!.ref;
            if (refuseRemovedTarget(hash, contentRef, res)) return;

            // List the content as a page so subpath requests work (one of our own feeds).
            await listOwnContent(hash, contentRef);

            // Proxy directly to the content (don't redirect - keeps feed URL in browser)
            const proxyUrl = subpath
              ? `${beeApiUrl}/bzz/${contentRef}/${subpath}`
              : `${beeApiUrl}/bzz/${contentRef}/`;
            console.log(`Proxying feed content from: ${proxyUrl}`);

            try {
              const contentResponse = await fetchWithTimeout(proxyUrl);

              // Copy headers from content response
              copyBeeHeaders(contentResponse.headers, (k, v) => res.setHeader(k, v));

              res.status(contentResponse.status);

              if (contentResponse.body) {
                const reader = contentResponse.body.getReader();
                await streamWithTimeout(reader, res);
              } else {
                res.end();
              }
              return;
            } catch (proxyError) {
              console.error('Error proxying feed content:', proxyError);
              // Fall through to return original error
            }
          }
          console.log('Feed resolution fallback failed, returning original error');
        }
      }
      // Return the original error if fallback didn't work or not a feed manifest
      res.status(404).send(bodyText);
      return;
    }

    // Copy headers
    copyBeeHeaders(response.headers, (k, v) => res.setHeader(k, v));

    res.status(response.status);

    if (response.body) {
      const reader = response.body.getReader();
      await streamWithTimeout(reader, res);
    } else {
      res.end();
    }
  } catch (error) {
    console.error('Error proxying request:', error);
    const statusCode = (error as Error).message.includes('timeout') ? 504 : 502;
    res.status(statusCode).json({
      error: statusCode === 504 ? 'Gateway timeout' : 'Bad gateway',
      message: (error as Error).message
    });
  }
});

// Admin API endpoints - with strict rate limiting

/**
 * Get all whitelisted hashes
 */
app.get('/admin/whitelist', adminLimiter, requireUploadSecret, (_req: Request, res: Response) => {
  res.json({
    hashes: whitelist.getAll(),
    count: whitelist.count()
  });
});

/**
 * The addresses /bzz may serve as pages (page-gate.ts): each must also be on the whitelist.
 */
app.get('/admin/pages', adminLimiter, requireUploadSecret, (_req: Request, res: Response) => {
  if (pagesError !== null) {
    // Never a partial list: a backfill or census must not read one as the whole.
    res.status(503).json({ error: 'Pages list unreadable', message: pagesError, gate: pageGate.stats() });
    return;
  }
  res.json({
    hashes: pages.getAll(),
    count: pages.count(),
    gate: pageGate.stats()
  });
});

/**
 * Add a hash to the whitelist
 */
app.post('/admin/whitelist', adminLimiter, requireUploadSecret, async (req: Request, res: Response) => {
  const { hash, hashes, kind: rawKind } = req.body as { hash?: string; hashes?: string[]; kind?: unknown };

  // `kind: "page"` also lets /bzz show the address as a web page; none given is data.
  let kind: ReturnType<typeof parseListKind>;
  try {
    kind = parseListKind(rawKind);
  } catch (error) {
    res.status(400).json({ error: 'Bad request', message: (error as Error).message });
    return;
  }

  try {
    // A page while the pages list is unreadable: listed for reading only, and the caller is
    // told, so a deploy knows its page was not recorded (page-gate.ts guardedPages).
    const notRecorded = (): boolean => {
      if (kind !== 'page' || pagesError === null) return false;
      res.status(503).json({ error: 'Pages list unreadable', message: `listed for reading only, not as a page: ${pagesError}` });
      return true;
    };
    if (hashes && Array.isArray(hashes)) {
      await listAs(kind, whitelist, pagesStore, hashes);
      if (notRecorded()) return;
      res.json({
        success: true,
        message: `Added ${hashes.length} hashes to whitelist as ${kind}`,
        kind,
        count: whitelist.count()
      });
    } else if (hash && typeof hash === 'string') {
      await listAs(kind, whitelist, pagesStore, [hash]);
      if (notRecorded()) return;
      res.json({
        success: true,
        message: `Hash added to whitelist as ${kind}`,
        hash,
        kind,
        count: whitelist.count()
      });
    } else {
      res.status(400).json({
        error: 'Bad request',
        message: 'Provide either "hash" (string) or "hashes" (array)'
      });
    }
  } catch (error) {
    res.status(400).json({
      error: 'Invalid hash',
      message: (error as Error).message
    });
  }
});

/**
 * Remove a hash from the whitelist
 */
app.delete('/admin/whitelist/:hash', adminLimiter, requireUploadSecret, async (req: Request<{ hash: string }>, res: Response) => {
  const hash = req.params.hash;

  try {
    await unlist(whitelist, pagesStore, hash);
    // Off the whitelist is off the pages too (a page needs both), so this succeeds even while
    // the pages list is unreadable: an order erasure must not fail on it. Its stale entry
    // there can only make this same address a page again if it is listed again.
    const warning = pagesUnreadableWarning(`${hash} removed from the whitelist`);
    res.json({
      success: true,
      message: 'Hash removed from whitelist',
      hash,
      count: whitelist.count(),
      ...(warning ? { warning } : {})
    });
  } catch (error) {
    res.status(500).json({
      error: 'Server error',
      message: (error as Error).message
    });
  }
});

/**
 * Clear the entire whitelist
 */
app.delete('/admin/whitelist', adminLimiter, requireUploadSecret, async (_req: Request, res: Response) => {
  try {
    await clearBoth(whitelist, pagesStore);
    const warning = pagesUnreadableWarning('the whitelist cleared');
    res.json({
      success: true,
      message: 'Whitelist cleared',
      count: 0,
      ...(warning ? { warning } : {})
    });
  } catch (error) {
    res.status(500).json({
      error: 'Server error',
      message: (error as Error).message
    });
  }
});

/**
 * The addresses this gateway never serves (never-show.ts).
 */
app.get('/admin/never-show', adminLimiter, requireUploadSecret, (_req: Request, res: Response) => {
  res.json({ hashes: neverShow.getAll(), ...neverShow.stats() });
});

app.post('/admin/never-show', adminLimiter, requireUploadSecret, async (req: Request, res: Response) => {
  const { hashes } = (req.body ?? {}) as { hashes?: unknown };
  if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string' && isManifestHash(h))) {
    res.status(400).json({ error: 'Bad request', message: '"hashes" is a list of 64-hex addresses' });
    return;
  }
  try {
    await neverShow.add(hashes as string[]);
    res.json({ success: true, count: neverShow.stats().count });
  } catch (error) {
    res.status(500).json({ error: 'Server error', message: (error as Error).message });
  }
});

app.delete('/admin/never-show/:hash', adminLimiter, requireUploadSecret, async (req: Request<{ hash: string }>, res: Response) => {
  if (!isManifestHash(req.params.hash)) {
    res.status(400).json({ error: 'Bad request', message: 'hash must be 64 hex characters' });
    return;
  }
  try {
    await neverShow.remove(req.params.hash);
    res.json({ success: true, count: neverShow.stats().count });
  } catch (error) {
    res.status(500).json({ error: 'Server error', message: (error as Error).message });
  }
});

/**
 * Drop a feed manifest's cached content ref and re-resolve it now.
 * Call after publishing a new version of a feed, so the proxy stops serving the
 * previous one without a restart (a seeded manifest is otherwise cached for 24h).
 * Optional JSON body { index }: the feed index the deploy just wrote, read directly.
 * Response: { ok: true, hash, refreshed, contentRef, index }. refreshed=false means
 * nothing at or above `index` was verified: the hash is unknown to the proxy, its
 * owner is not in ALLOWED_FEED_OWNERS, or the update could not be read yet.
 */
app.post('/admin/feeds/:hash/refresh', adminLimiter, requireUploadSecret, async (req: Request<{ hash: string }>, res: Response) => {
  const hash = req.params.hash;

  if (!isManifestHash(hash)) {
    res.status(400).json({
      ok: false,
      error: 'Bad request',
      message: 'hash must be 64 hex characters'
    });
    return;
  }

  const expectIndex = (req.body as { index?: unknown } | undefined)?.index;
  if (expectIndex !== undefined && !(Number.isSafeInteger(expectIndex) && (expectIndex as number) >= 0)) {
    res.status(400).json({
      ok: false,
      error: 'Bad request',
      message: 'index must be a non-negative integer'
    });
    return;
  }

  try {
    const result = await refreshFeedManifest(feedCache, hash, {
      isAllowedOwner: (owner) => ALLOWED_FEED_OWNERS.has(owner.toLowerCase()),
      resolveLatest,
      // Reached only for an allowed owner's feed (isAllowedOwner): its content is a page.
      whitelist: async (contentRef) => {
        await listOwnContent(hash, contentRef);
      }
    }, expectIndex as number | undefined);
    console.log(`Feed refresh ${result.hash}: refreshed=${result.refreshed} contentRef=${result.contentRef} index=${result.index}`);
    res.json(result);
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: 'Server error',
      message: (error as Error).message
    });
  }
});

// Initialize and start server
async function start(): Promise<void> {
  try {
    await whitelist.initialize();
    await neverShow.initialize();
    try {
      await pages.initialize();
    } catch (err) {
      pagesError = (err as Error).message;
      console.error(`Page gate: the pages list did not load (${pagesError}). Nothing is a page, and the file is left untouched until it is repaired`);
    }
    const startProblem = pageGateStartProblem({
      mode: pageGateMode,
      pagesCount: pages.count(),
      pagesError,
      uploadSecretSet: uploadSecret !== '',
      allowEmpty: process.env.PAGES_ALLOW_EMPTY === '1',
    });
    if (startProblem) throw new Error(startProblem);
    console.log(`Page gate: ${pageGateMode}, ${pagesError === null ? `${pages.count()} pages` : 'pages list unreadable'}`);
    loadMarks();

    // Pre-warm feed cache so first user request after restart hits cache, not bee's ~3s cold path
    await prewarmRegistryFeeds();

    // Wrap app.listen in a Promise to ensure it completes
    await new Promise<void>((resolve, reject) => {
      const server = app.listen(port, () => {
        console.log(`Bee Gateway Proxy listening on port ${port}`);
        console.log(`Proxying to Bee API at: ${beeApiUrl}`);
        console.log(`Whitelist size: ${whitelist.count()}`);
        console.log('Rate limiting enabled:');
        console.log('  - General: 1000 req/1min per IP');
        console.log('  - Uploads: 2000 req/1hour per IP');
        console.log('  - Admin: 50 req/15min per IP');
        console.log('  - Bundles: 300 req/1min per IP');
        resolve();
      });

      server.on('error', reject);

      // Keep the process alive and handle shutdown gracefully. The whitelist is folded into
      // whitelist.json first, before server.close can wait out the stop timeout: after a clean
      // stop that file alone is complete, which is all an older build reads on a rollback.
      const fold = (): Promise<void> => Promise.all([
        whitelist.flush().catch((err) => console.error('Could not fold the whitelist log on shutdown:', err)),
        neverShow.flush().catch((err) => console.error('Could not fold the never-show log on shutdown:', err)),
        // Never over an unreadable list: it is kept as it was for repair.
        pagesError === null ? pages.flush().catch((err) => console.error('Could not fold the pages log on shutdown:', err)) : undefined,
      ]).then(() => undefined);
      const shutdown = (): void => {
        console.log('\nShutting down gracefully...');
        void fold().finally(() => {
          server.close(() => {
            // Again: a request still draining may have added since the first fold.
            void fold().finally(() => {
              console.log('Server closed');
              process.exit(0);
            });
          });
        });
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });

    // Keep the event loop alive indefinitely
    console.log('Server is now running and will stay alive...');
    setInterval(() => {
      // This keeps the event loop active
    }, 1000 * 60 * 60); // Check every hour (basically forever)
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

start().catch(err => {
  console.error('Unhandled error:', err);
  process.exit(1);
});
