import { promises as fs } from 'fs';
import { WhitelistManager } from './whitelist.js';

// Addresses this gateway never serves, whatever lists them again: WoCo has taken them down.
//
// Taking an address off the whitelist does not hold. A second upload of the same file, a
// republished page or a relayed feed entry puts it back. So this list wins over the whitelist and
// the pages list, and nothing but its own admin route shortens it - clearing the
// whitelist does not touch it.
//
// The WoCo server holds the reasons and sends the whole list again every few minutes, so this copy
// is only what keeps the refusal through a restart. That is why, unlike the whitelist, a copy that
// cannot be read does not stop the gateway: it is set aside, and the next send fills a new one.
export class NeverShow {
  private readonly path: string;
  private list: WhitelistManager;
  /** Where the unreadable copy was put, when there was one. */
  private setAside: string | null = null;

  constructor(path: string) {
    this.path = path;
    this.list = new WhitelistManager(path, { allowEmptyStart: true });
  }

  async initialize(now: number = Date.now()): Promise<void> {
    try {
      await this.list.initialize();
    } catch (error) {
      const aside = `${this.path}.unreadable-${now}`;
      console.error(`Never-show list unreadable (${(error as Error).message}). Set aside as ${aside}; empty until the server sends it again`);
      for (const suffix of ['', '.log']) {
        await fs.rename(`${this.path}${suffix}`, `${aside}${suffix}`).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
      }
      this.setAside = aside;
      this.list = new WhitelistManager(this.path, { allowEmptyStart: true });
      await this.list.initialize();
    }
  }

  has(hash: string): boolean {
    return this.list.isWhitelisted(hash);
  }

  /** All or nothing: one malformed address refuses the call before anything is written. */
  add(hashes: string[]): Promise<void> {
    return this.list.addMany(hashes);
  }

  remove(hash: string): Promise<void> {
    return this.list.remove(hash);
  }

  getAll(): string[] {
    return this.list.getAll();
  }

  stats(): { count: number; setAside: string | null } {
    return { count: this.list.count(), setAside: this.setAside };
  }

  flush(): Promise<void> {
    return this.list.flush();
  }
}

/** For `X-Chunk-Gate`. Never `not-whitelisted`: a reader takes that as "nothing was ever stored
 *  here", and a writer would then start a feed's history over the one it cannot see. */
export const REMOVED_TAG = 'removed';
