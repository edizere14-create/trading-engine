import * as fs from 'fs';
import { ExecutionLedger, LedgerError } from '../src/execution/executionLedger';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/execution/tokenUnits';
import { MINT, POSITION, DECIMALS, tmpLedgerPath, newLedger, seedVerifiedBuy, signSell } from './helpers/sellFixtures';

const confirmation = { evidence: 'CONFIRMED_ONCHAIN' as const, status: 'confirmed', checkedAt: '2026-01-01T00:00:00Z' };

function beginSell(l: ExecutionLedger, raw: bigint | string = 100n, mint = MINT, pos = POSITION) {
  return l.begin({ kind: 'SELL', positionId: pos, tokenMint: mint, rawAmount: raw, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
}

describe('ExecutionLedger: records and validation', () => {
  it('stores position, mint, raw quantity, decimals, program, state and timestamps', () => {
    const l = newLedger(tmpLedgerPath(), { now: () => new Date('2026-01-01T00:00:00Z') });
    const e = beginSell(l, 123456789012345678n);
    expect(e).toMatchObject({
      kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: '123456789012345678',
      decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID, state: 'INTENT', signature: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('rejects invalid quantities, decimals and token programs', () => {
    const l = newLedger(tmpLedgerPath());
    const base = { kind: 'SELL' as const, positionId: POSITION, tokenMint: MINT, rawAmount: 1n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID };
    expect(() => l.begin({ ...base, rawAmount: 0n })).toThrow();
    expect(() => l.begin({ ...base, rawAmount: 1.5 as unknown as bigint })).toThrow();
    expect(() => l.begin({ ...base, decimals: 19 })).toThrow(/decimals/);
    expect(() => l.begin({ ...base, decimals: 6.5 })).toThrow(/decimals/);
    expect(() => l.begin({ ...base, tokenProgram: 'NotAProgram' })).toThrow(/token program/);
    expect(() => l.begin({ ...base, positionId: null })).toThrow(/position/);
  });

  it('accepts Token-2022 as a distinct, recorded program', () => {
    const l = newLedger(tmpLedgerPath());
    const e = l.begin({ kind: 'BUY', positionId: 'p', tokenMint: MINT, rawAmount: 0n, decimals: 9, tokenProgram: TOKEN_2022_PROGRAM_ID });
    expect(e.tokenProgram).toBe(TOKEN_2022_PROGRAM_ID);
  });
});

describe('ExecutionLedger: duplicate prevention', () => {
  it('refuses a second BUY or SELL for the same mint while one is unresolved', () => {
    const l = newLedger(tmpLedgerPath());
    l.begin({ kind: 'BUY', positionId: 'a', tokenMint: MINT, rawAmount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID });
    expect(() => l.begin({ kind: 'BUY', positionId: 'b', tokenMint: MINT, rawAmount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID }))
      .toThrow(expect.objectContaining({ code: 'DUPLICATE' }));

    const l2 = newLedger(tmpLedgerPath());
    beginSell(l2);
    expect(() => beginSell(l2)).toThrow(expect.objectContaining({ code: 'DUPLICATE' }));
  });

  it('a BUY and a SELL on the same mint are different operations', () => {
    const l = newLedger(tmpLedgerPath());
    seedVerifiedBuy(l);
    expect(() => beginSell(l)).not.toThrow();
  });

  it('allows a new order once the previous one has definitely failed', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginSell(l);
    l.transition(e.id, 'FAILED', { note: 'never signed' });
    expect(() => beginSell(l)).not.toThrow();
  });

  it('an UNCERTAIN order blocks new orders for that mint', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginSell(l);
    signSell(l, e.id, 's');
    l.transition(e.id, 'UNCERTAIN', { note: 'unknown' });
    expect(() => beginSell(l)).toThrow(expect.objectContaining({ code: 'DUPLICATE' }));
  });

  it('an unresolved orphan blocks every new order for its mint until resolved', () => {
    const l = newLedger(tmpLedgerPath());
    const o = l.recordOrphan({ tokenMint: MINT, rawAmount: 5n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID, reason: 'test' });
    expect(() => beginSell(l)).toThrow(/orphan/);
    expect(() => l.begin({ kind: 'BUY', positionId: 'x', tokenMint: MINT, rawAmount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID })).toThrow(/orphan/);
    expect(() => l.resolveOrphan(o.id, '  ')).toThrow(/note/);
    l.resolveOrphan(o.id, 'moved to cold wallet by operator');
    expect(() => beginSell(l)).not.toThrow();
  });
});

describe('ExecutionLedger: state machine and evidence', () => {
  it('rejects illegal transitions', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginSell(l);
    expect(() => l.transition(e.id, 'VERIFIED', { fill: { tokenRaw: '1', lamports: '1' }, confirmation })).toThrow(/not allowed/);
    expect(() => l.transition(e.id, 'SUBMITTED')).toThrow(/not allowed/);
    l.transition(e.id, 'FAILED');
    expect(() => signSell(l, e.id, 's')).toThrow(/not allowed/);
  });

  it('SIGNED needs a signature, VERIFIED needs fill and confirmation, FAILED after signing needs evidence', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginSell(l);
    expect(() => l.transition(e.id, 'SIGNED')).toThrow(/signature/);
    signSell(l, e.id, 's');
    l.transition(e.id, 'SUBMITTED');
    expect(() => l.transition(e.id, 'FAILED')).toThrow(/evidence/);
    l.transition(e.id, 'CONFIRMED', { confirmation });
    expect(() => l.transition(e.id, 'VERIFIED')).toThrow(/fill/);
    l.transition(e.id, 'VERIFIED', { fill: { tokenRaw: '1', lamports: '1' } });
  });

  it('a signature cannot be replaced once recorded', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginSell(l);
    signSell(l, e.id, 'first');
    l.transition(e.id, 'SUBMITTED');
    l.transition(e.id, 'UNCERTAIN', { note: 'x' });
    expect(() => l.transition(e.id, 'CONFIRMED', { signature: 'second', confirmation })).toThrow(/signature/);
  });
});

describe('ExecutionLedger: tracked quantity', () => {
  it('is null (unknown holding) without a verified BUY', () => {
    const l = newLedger(tmpLedgerPath());
    expect(l.trackedRemaining(POSITION)).toBeNull();
    l.begin({ kind: 'BUY', positionId: POSITION, tokenMint: MINT, rawAmount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID });
    expect(l.trackedRemaining(POSITION)).toBeNull(); // INTENT only
  });

  it('is bought minus verified sold, in exact bigint arithmetic', () => {
    const l = newLedger(tmpLedgerPath());
    seedVerifiedBuy(l, { raw: 9_007_199_254_740_993n }); // 2^53 + 1
    expect(l.trackedRemaining(POSITION)).toBe(9_007_199_254_740_993n);
    const s = beginSell(l, 3n);
    signSell(l, s.id, 's');
    l.transition(s.id, 'SUBMITTED');
    l.transition(s.id, 'CONFIRMED', { confirmation });
    l.transition(s.id, 'VERIFIED', { fill: { tokenRaw: '3', lamports: '10' } });
    expect(l.trackedRemaining(POSITION)).toBe(9_007_199_254_740_990n);
  });
});

describe('ExecutionLedger: atomic persistence and crash recovery', () => {
  it('survives a restart with all fields intact', () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginSell(a, 77n);
    a.transition(e.id, 'SIGNED', { signature: 'sig-1', minOutLamports: '900', balanceBeforeRaw: '1000', lastValidBlockHeight: 321 });
    const b = newLedger(file);
    expect(b.get(e.id)).toMatchObject({ state: 'SIGNED', signature: 'sig-1', rawAmount: '77', minOutLamports: '900', balanceBeforeRaw: '1000', lastValidBlockHeight: 321 });
  });

  it('a failed write leaves the previous file untouched and rolls memory back', () => {
    const file = tmpLedgerPath();
    let fail = false;
    const l = newLedger(file, { beforeRename: () => { if (fail) throw new Error('disk full'); } });
    const e = beginSell(l);
    const before = fs.readFileSync(file, 'utf8');

    fail = true;
    expect(() => signSell(l, e.id, 's')).toThrow(expect.objectContaining({ code: 'WRITE_FAILED' }));
    expect(l.get(e.id)?.state).toBe('INTENT');           // memory not ahead of disk
    expect(fs.readFileSync(file, 'utf8')).toBe(before);  // file not half-written
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);    // temp cleaned up

    expect(() => beginSell(l, 5n, 'OtherMint', 'p2')).toThrow(expect.objectContaining({ code: 'WRITE_FAILED' }));
    expect(l.all()).toHaveLength(1);                     // the failed begin left no phantom entry
  });

  it('publishes each write by renaming a fully written temp file over the ledger', () => {
    const file = tmpLedgerPath();
    const published: Array<{ from: string; to: string; complete: boolean }> = [];
    const l = newLedger(file, {
      rename: (from, to) => {
        // at the moment of publishing, the temp file must already hold the complete, parseable ledger
        let complete = false;
        try { complete = Object.keys(JSON.parse(fs.readFileSync(from, 'utf8')).entries).length === 1; } catch { /* stays false */ }
        published.push({ from, to, complete });
        fs.renameSync(from, to);
      },
    });
    beginSell(l);
    expect(published).toEqual([{ from: `${file}.tmp`, to: file, complete: true }]);
    expect(newLedger(file).all()).toHaveLength(1);
  });

  it('ignores and removes a temp file left by a crash mid-write', () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginSell(a);
    fs.writeFileSync(`${file}.tmp`, '{"version":1,"entries":{"half'); // truncated write
    const b = newLedger(file);
    expect(b.get(e.id)?.state).toBe('INTENT');
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it('refuses to start on a corrupt ledger instead of silently starting empty', () => {
    const file = tmpLedgerPath();
    fs.writeFileSync(file, '{not json');
    expect(() => newLedger(file)).toThrow(expect.objectContaining({ code: 'CORRUPT' }));
    fs.writeFileSync(file, JSON.stringify({ version: 2, entries: {} }));
    expect(() => newLedger(file)).toThrow(expect.objectContaining({ code: 'CORRUPT' }));
  });

  it('crash BEFORE submission: INTENT is failed on restart, nothing can have landed', () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginSell(a);
    const b = newLedger(file); // "restart"
    const r = b.recoverAfterCrash();
    expect(r.failedIntents).toEqual([e.id]);
    expect(b.get(e.id)?.state).toBe('FAILED');
    expect(() => beginSell(b)).not.toThrow();
  });

  it.each(['SIGNED', 'SUBMITTED', 'CONFIRMED'] as const)('crash AFTER %s: becomes UNCERTAIN and blocks retries', (stage) => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginSell(a);
    signSell(a, e.id, 'sig');
    if (stage !== 'SIGNED') a.transition(e.id, 'SUBMITTED');
    if (stage === 'CONFIRMED') a.transition(e.id, 'CONFIRMED', { confirmation });

    const b = newLedger(file);
    const r = b.recoverAfterCrash();
    expect(r.nowUncertain).toEqual([e.id]);
    expect(b.get(e.id)?.state).toBe('UNCERTAIN');
    expect(b.get(e.id)?.signature).toBe('sig');
    expect(() => beginSell(b)).toThrow(expect.objectContaining({ code: 'DUPLICATE' }));
  });

  it('recovery is idempotent and reports orphans', () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    a.recordOrphan({ tokenMint: MINT, rawAmount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID, reason: 'r' });
    const r1 = a.recoverAfterCrash();
    const r2 = a.recoverAfterCrash();
    expect(r1.orphans).toHaveLength(1);
    expect(r2.orphans).toHaveLength(1);
    expect(r2.nowUncertain).toHaveLength(0);
  });
});

describe('ExecutionLedger: P6 evidence required before a SELL is signed', () => {
  const signed = (l: ExecutionLedger, patch: object) => {
    const e = beginSell(l);
    return () => l.transition(e.id, 'SIGNED', { signature: 's', ...patch });
  };
  it.each([
    ['no minimum output', { balanceBeforeRaw: '1000' }],
    ['a zero minimum output', { minOutLamports: '0', balanceBeforeRaw: '1000' }],
    ['a non-numeric minimum output', { minOutLamports: 'abc', balanceBeforeRaw: '1000' }],
    ['no pre-order balance', { minOutLamports: '990000' }],
  ])('refuses SIGNED with %s', (_n, patch) => {
    expect(signed(newLedger(tmpLedgerPath()), patch)).toThrow(expect.objectContaining({ code: 'MISSING_EVIDENCE' }));
  });
  it('accepts SIGNED with both', () => {
    expect(signed(newLedger(tmpLedgerPath()), { minOutLamports: '990000', balanceBeforeRaw: '1000' })).not.toThrow();
  });
  it('BUYs are not required to carry SELL-only evidence', () => {
    const l = newLedger(tmpLedgerPath());
    const e = l.begin({ kind: 'BUY', positionId: 'p', tokenMint: MINT, rawAmount: 0n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID });
    expect(() => l.transition(e.id, 'SIGNED', { signature: 's' })).not.toThrow();
  });
});

describe('ExecutionLedger: load validation', () => {
  const entryOf = (l: ExecutionLedger) => { const e = beginSell(l); return e.id; };
  function corrupt(mutate: (e: Record<string, unknown>) => void) {
    const file = tmpLedgerPath();
    const l = newLedger(file);
    const id = entryOf(l);
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    mutate(json.entries[id]);
    fs.writeFileSync(file, JSON.stringify(json));
    return () => newLedger(file);
  }
  it.each([
    ['a float quantity', (e: Record<string, unknown>) => { e.rawAmount = '1.5'; }],
    ['a numeric quantity', (e: Record<string, unknown>) => { e.rawAmount = 100; }],
    ['an unknown state', (e: Record<string, unknown>) => { e.state = 'DONE'; }],
    ['an unknown kind', (e: Record<string, unknown>) => { e.kind = 'HODL'; }],
    ['a mismatched id', (e: Record<string, unknown>) => { e.id = 'other'; }],
    ['missing decimals', (e: Record<string, unknown>) => { e.decimals = 'six'; }],
    ['a non-digit fill quantity', (e: Record<string, unknown>) => { e.fill = { tokenRaw: '1e6', lamports: '1' }; }],
  ])('refuses to start with %s', (_n, mutate) => {
    expect(corrupt(mutate)).toThrow(expect.objectContaining({ code: 'CORRUPT' }));
  });
  it('a valid ledger still loads', () => {
    expect(corrupt(() => undefined)).not.toThrow();
  });
});

describe('ExecutionLedger: heldByMint and operator resolution', () => {
  it('heldByMint is verified buys minus verified sells for the mint only', () => {
    const l = newLedger(tmpLedgerPath());
    seedVerifiedBuy(l, { raw: 700n });
    seedVerifiedBuy(l, { positionId: 'p2', mint: 'OtherMint', raw: 50n });
    expect(l.heldByMint(MINT)).toBe(700n);
    expect(l.heldByMint('OtherMint')).toBe(50n);
    expect(l.heldByMint('Nothing')).toBe(0n);
  });

  function uncertainSell(l: ExecutionLedger) {
    const e = beginSell(l);
    signSell(l, e.id);
    l.transition(e.id, 'UNCERTAIN', { note: 'x' });
    return e.id;
  }
  it('an operator can fail or verify an UNCERTAIN order, only with a note, recorded as OPERATOR evidence', () => {
    const l = newLedger(tmpLedgerPath());
    const id = uncertainSell(l);
    expect(() => l.operatorResolveUncertain(id, { outcome: 'FAILED', note: ' ' })).toThrow(/note/);
    const done = l.operatorResolveUncertain(id, { outcome: 'FAILED', note: 'checked explorer: tx never landed' });
    expect(done).toMatchObject({ state: 'FAILED', confirmation: { evidence: 'OPERATOR' } });
    expect(done.note).toMatch(/^OPERATOR:/);

    const l2 = newLedger(tmpLedgerPath());
    const id2 = uncertainSell(l2);
    const v = l2.operatorResolveUncertain(id2, { outcome: 'VERIFIED', note: 'confirmed on explorer', fill: { tokenRaw: '1000', lamports: '1000000' } });
    expect(v.state).toBe('VERIFIED');
  });
  it('refuses to operator-resolve an order that is not UNCERTAIN, or an unknown id', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginSell(l);
    expect(() => l.operatorResolveUncertain(e.id, { outcome: 'FAILED', note: 'x' })).toThrow(/not UNCERTAIN/);
    expect(() => l.operatorResolveUncertain('nope', { outcome: 'FAILED', note: 'x' })).toThrow(/not found/);
  });
});
