/**
 * Dedup layer tests for MigrationAccountStream.
 *
 * The signature filter (5s TTL) via white-box access to the private method, and the record of reported
 * mints, which does not expire.
 */

import { MigrationAccountStream } from '../src/ingestion/migrationAccountStream';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Connection } from '@solana/web3.js';
import { SeenMints } from '../src/ingestion/seenMints';

// Minimal Connection stub — we don't subscribe in these tests
function makeConn(): Connection {
  return {
    onLogs: jest.fn().mockReturnValue(1),
    removeOnLogsListener: jest.fn().mockResolvedValue(undefined),
    getSlot: jest.fn().mockResolvedValue(100),
  } as unknown as Connection;
}

// Access private methods via type cast
type StreamAny = {
  isDuplicateSignature(sig: string): boolean;
  signatureSeen: Map<string, number>;
};

const SIG_DEDUP_TTL_MS   = 5_000;

describe('MigrationAccountStream — dedup', () => {
  let stream: StreamAny;

  beforeEach(() => {
    const raw = new MigrationAccountStream(makeConn());
    stream = raw as unknown as StreamAny;
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ── Signature dedup ────────────────────────────────────────────────────────

  describe('isDuplicateSignature', () => {
    it('returns false on first call — not a duplicate', () => {
      expect(stream.isDuplicateSignature('sig-aaa')).toBe(false);
    });

    it('returns true on second call within TTL — duplicate', () => {
      stream.isDuplicateSignature('sig-bbb');
      expect(stream.isDuplicateSignature('sig-bbb')).toBe(true);
    });

    it('returns false after TTL expires — no longer duplicate', () => {
      stream.isDuplicateSignature('sig-ccc');
      jest.advanceTimersByTime(SIG_DEDUP_TTL_MS + 1);
      expect(stream.isDuplicateSignature('sig-ccc')).toBe(false);
    });

    it('different signatures are independent — both return false on first call', () => {
      expect(stream.isDuplicateSignature('sig-x')).toBe(false);
      expect(stream.isDuplicateSignature('sig-y')).toBe(false);
    });

    it('map does not retain expired entries past the next call', () => {
      // Insert N entries
      for (let i = 0; i < 50; i++) stream.isDuplicateSignature(`old-sig-${i}`);
      expect(stream.signatureSeen.size).toBe(50);

      // Expire all
      jest.advanceTimersByTime(SIG_DEDUP_TTL_MS + 1);

      // Trigger lazy eviction via a new call
      stream.isDuplicateSignature('trigger');

      // All old entries evicted, only 'trigger' remains
      expect(stream.signatureSeen.size).toBe(1);
    });
  });

  // ── Reported mints ──────────────────────────────────────────────────────────

  describe('SeenMints', () => {
    const MINT = 'So11111111111111111111111111111111111111112';
    const OTHER = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

    it('is new once and seen ever after', () => {
      const mints = new SeenMints(null);
      expect(mints.claim(MINT)).toBe('new');
      expect(mints.claim(MINT)).toBe('seen');
      jest.advanceTimersByTime(30 * 24 * 3_600_000);
      expect(mints.claim(MINT)).toBe('seen');
      expect(mints.claim(OTHER)).toBe('new');
      expect(mints.size).toBe(2);
    });

    const fileWith = (text: string) => {
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'seen-')), 'mints.txt');
      fs.writeFileSync(file, text);
      return file;
    };

    it('loads only lines that are addresses', () => {
      const mints = new SeenMints(fileWith(`\n${MINT}\nnot a mint\n123\n`));
      expect(mints.size).toBe(1);
      expect(mints.claim(MINT)).toBe('seen');
    });

    it('records nothing and refuses every claim if the file could not be read', () => {
      const file = fileWith(`${MINT}\n`);
      jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
      const mints = new SeenMints(file);
      expect(mints.claim(OTHER)).toBe('failed');
      expect(fs.readFileSync(file, 'utf8')).toBe(`${MINT}\n`);
    });

    it('does not share anything with the signature filter', () => {
      expect(stream.isDuplicateSignature(MINT)).toBe(false);
      expect(new SeenMints(null).claim(MINT)).toBe('new');
    });
  });
});
