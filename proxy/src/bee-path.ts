// Parts of a request path are pasted into bee URLs, and both fetch() and bee resolve dot
// segments. So `/bzz/<listed>/../<other>/` reached bee as `/bzz/<other>/`,
// `/bzz/<listed>/..%2f<other>/` came back from bee as a redirect there that fetch
// followed, `/feeds/%2e%2e/bytes%2f<other>` reached bee as `/bytes/<other>`, and
// `/bzz/<listed>/../../wallet` as bee's own `/wallet`: content the whitelist never
// approved, fetched from the network on bee's chequebook, and every read-only bee page
// besides (measured 2026-12-28). Kept free of express so it can be tested on its own
// (test/bee-path.test.ts).

const PROBE_REF = '0'.repeat(64);
const PROBE_PREFIX = `/bzz/${PROBE_REF}/`;

/** True when dot segments climb above the start, at any point. */
function climbsOut(segments: string[]): boolean {
  let depth = 0;
  for (const s of segments) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      depth -= 1;
      if (depth < 0) return true;
      continue;
    }
    depth += 1;
  }
  return false;
}

/**
 * Does a /bzz subpath stay inside the reference it follows? Checked twice, because
 * two parsers read it:
 * 1. fetch() - the WHATWG URL parser resolves `..`, `%2e%2e`, `.%2e` and `\` before
 *    sending. Asked of that same parser.
 * 2. bee - it decodes the path once and resolves dot segments in THAT, answering a
 *    301 to the result, which fetch() follows: `..%2f<other>/` came back as
 *    `/bzz/<other>/` (measured on our bee 2.8.3). Checked on the path exactly as
 *    fetch sends it, decoded once, split as bee splits it; any climb above the
 *    reference is refused, even one that would come back down.
 * A subpath can only climb by its own segments, so the answer is the same whatever
 * the reference.
 */
export function subpathStaysInside(subpath: string): boolean {
  // Cannot throw: the base is fixed and valid, and the path parser has no failure
  // state (1.4M fuzzed inputs, 0 throws, 2026-12-28).
  const sent = new URL(`http://bee.invalid${PROBE_PREFIX}${subpath}`).pathname;
  if (!sent.startsWith(PROBE_PREFIX)) return false;
  let asBeeReadsIt: string;
  try {
    asBeeReadsIt = decodeURIComponent(sent.slice(PROBE_PREFIX.length));
  } catch {
    return false;
  }
  // Bee splits on `/` only (`..%5c` stays inside on 2.8.3). Counting `\` as a split
  // too would read `a\b/../../x` as two levels down where bee sees one: an escape.
  // No real file name needs one, so a backslash is refused outright.
  if (asBeeReadsIt.includes('\\')) return false;
  return !climbsOut(asBeeReadsIt.split('/'));
}

const FEED_OWNER = /^[0-9a-fA-F]{40}$/;
const FEED_TOPIC = /^[0-9a-fA-F]{64}$/;

/** A feed is a 20-byte owner and a 32-byte topic, both hex: anything else is not one. */
export function isFeedAddress(owner: unknown, topic: unknown): boolean {
  return typeof owner === 'string' && typeof topic === 'string' && FEED_OWNER.test(owner) && FEED_TOPIC.test(topic);
}

export function isBatchId(id: unknown): boolean {
  return typeof id === 'string' && FEED_TOPIC.test(id);
}

/** Digits only: what bee takes for an amount or a depth, and nothing that could be a path. */
export function isWholeNumber(n: unknown): boolean {
  return typeof n === 'string' && /^[0-9]{1,30}$/.test(n);
}
