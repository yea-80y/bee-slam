// Which listed addresses /bzz serves as a web page. Kept free of express and fetch so the
// rules can be tested on their own (test/page-gate.test.ts).
//
// Every page served at /bzz/<hash>/ shares this gateway's one browser origin, so what runs
// there is held to what the platform built. Listing an address (it may be READ, at /bytes and
// /chunks) and serving it as a page are two separate grants. The second is kept on its own
// list, `pages.json`, beside the unchanged whitelist: an older build reads the whitelist alone,
// so a rollback needs no conversion, and an entry is a page only while it is on both.
//
// Only what the platform built itself is a page: an upload through POST /bzz (upload secret),
// an address the platform's server lists as `page`, or the content of one of the platform's
// own feeds. Everything else is data, which is what a caller gets when it names no kind.

export type PageGateMode = 'off' | 'log' | 'enforce';
export type ListKind = 'page' | 'data';

const MODES: readonly PageGateMode[] = ['off', 'log', 'enforce'];

/** PAGE_GATE: unset means off. Anything else unknown is refused, so a typo cannot open the gate. */
export function parsePageGateMode(raw: string | undefined): PageGateMode {
  if (raw === undefined || raw === '') return 'off';
  if ((MODES as readonly string[]).includes(raw)) return raw as PageGateMode;
  throw new Error(`PAGE_GATE must be one of ${MODES.join(', ')} (got ${JSON.stringify(raw)})`);
}

/** A list request's kind. None given is `data`: being shown as a page is never a default. */
export function parseListKind(raw: unknown): ListKind {
  if (raw === undefined) return 'data';
  if (raw === 'page' || raw === 'data') return raw;
  throw new Error('kind must be "page" or "data"');
}

export interface HashSet {
  isWhitelisted(hash: string): boolean;
}

export interface WritableHashSet extends HashSet {
  addMany(hashes: string[]): Promise<void>;
  remove(hash: string): Promise<void>;
  clear(): Promise<void>;
}

export interface PageGateOptions {
  mode: PageGateMode;
  list: HashSet;
  pages: HashSet;
  /** A known feed manifest of one of the platform's own feed owners: its content is the platform's. */
  isOwnFeedManifest: (hash: string) => boolean;
}

export interface PageGateStats {
  mode: PageGateMode;
  /** /bzz requests for a listed address that is not a page, since start. */
  notPage: number;
  /** Of those, refused (enforce only). */
  refused: number;
}

export class PageGate {
  readonly mode: PageGateMode;
  private readonly list: HashSet;
  private readonly pages: HashSet;
  private readonly isOwnFeedManifest: (hash: string) => boolean;
  private notPage = 0;
  private refused = 0;

  constructor(options: PageGateOptions) {
    this.mode = options.mode;
    this.list = options.list;
    this.pages = options.pages;
    this.isOwnFeedManifest = options.isOwnFeedManifest;
  }

  /** May /bzz serve `hash` as a page. Both lists and the feed lookup ignore casing themselves. */
  isPage(hash: string): boolean {
    if (this.isOwnFeedManifest(hash)) return true;
    return this.list.isWhitelisted(hash) && this.pages.isWhitelisted(hash);
  }

  /**
   * The /bzz decision, counted. Off and log both serve; log also says so in the log, so the
   * period before enforcing shows every page the backfill missed.
   */
  check(hash: string): { serve: boolean } {
    if (this.isPage(hash)) return { serve: true };
    this.notPage++;
    if (this.mode === 'enforce') {
      this.refused++;
      console.warn(`[page-gate] refused /bzz/${hash.toLowerCase()}: listed as data, not a page`);
      return { serve: false };
    }
    if (this.mode === 'log') console.warn(`[page-gate] would refuse /bzz/${hash.toLowerCase()}: listed as data, not a page`);
    return { serve: true };
  }

  stats(): PageGateStats {
    return { mode: this.mode, notPage: this.notPage, refused: this.refused };
  }
}

/**
 * List `hashes` as `kind`. The whitelist first, then the pages list: a crash between the two
 * leaves an address listed as data, which is the safe side.
 */
export async function listAs(kind: ListKind, list: WritableHashSet, pages: WritableHashSet, hashes: string[]): Promise<void> {
  await list.addMany(hashes);
  if (kind === 'page') await pages.addMany(hashes);
}

/** Remove `hash` from both lists: the pages list first, so a crash between leaves data. */
export async function unlist(list: WritableHashSet, pages: WritableHashSet, hash: string): Promise<void> {
  await pages.remove(hash);
  await list.remove(hash);
}

/** Empty both lists, the pages list first. */
export async function clearBoth(list: WritableHashSet, pages: WritableHashSet): Promise<void> {
  await pages.clear();
  await list.clear();
}
