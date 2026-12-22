/**
 * Mints already reported, one per line in an append-only file, so that a restart does not report them again.
 * A mint graduates once, so entries are never removed. With no file the record lasts as long as the process.
 */
import fs from 'fs';
import { logger } from '../core/logger';

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export class SeenMints {
  private readonly mints = new Set<string>();
  private unreadable = false;
  /** The file ends in a half-written line, which the next entry must not be joined to. */
  private needsNewline = false;

  constructor(private readonly file: string | null) {
    if (!file) return;
    try {
      const text = fs.readFileSync(file, 'utf8');
      for (const line of text.split('\n')) if (MINT.test(line)) this.mints.add(line);
      this.needsNewline = text.length > 0 && !text.endsWith('\n');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.unreadable = true;
      logger.error('SeenMints: cannot read the file', { file, err: err instanceof Error ? err.message : String(err) });
    }
  }

  get size(): number {
    return this.mints.size;
  }

  /** 'new' the first time a mint is claimed, 'seen' afterwards, 'failed' if it could not be recorded. */
  claim(mint: string): 'new' | 'seen' | 'failed' {
    if (this.unreadable) return 'failed';
    if (this.mints.has(mint)) return 'seen';
    if (this.file) {
      try {
        fs.appendFileSync(this.file, `${this.needsNewline ? '\n' : ''}${mint}\n`);
        this.needsNewline = false;
      } catch (err) {
        logger.warn('SeenMints: cannot write the file', {
          file: this.file, err: err instanceof Error ? err.message : String(err),
        });
        return 'failed';
      }
    }
    this.mints.add(mint);
    return 'new';
  }
}
