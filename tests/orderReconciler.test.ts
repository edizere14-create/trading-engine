import { PublicKey } from '@solana/web3.js';
import { OrderReconciler } from '../src/execution/orderReconciler';
import { createChainReader, ChainReader } from '../src/execution/chainReader';
import { SignatureStatus, SellResult } from '../src/execution/sellExecutor';
import { SellTxFacts } from '../src/execution/sellVerifier';
import { beginBuy, signedHook, completeBuy } from '../src/execution/buyRecorder';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/execution/tokenUnits';
import { MINT, POSITION, DECIMALS, tmpLedgerPath, newLedger, seedVerifiedBuy, signSell } from './helpers/sellFixtures';

const mintInfo = { decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID };
const T0 = Date.parse('2026-01-01T00:00:00Z');

interface ChainScript {
  status?: SignatureStatus | Error;
  balance?: { raw: bigint; decimals?: number; tokenProgram?: string } | null | Error;
  facts?: Partial<SellTxFacts> | null | Error;
}
function chain(s: ChainScript = {}): ChainReader & { calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const hit = (n: string) => { calls[n] = (calls[n] ?? 0) + 1; };
  return {
    calls,
    async getSignatureStatus() { hit('status'); if (s.status instanceof Error) throw s.status; return s.status ?? { state: 'confirmed' }; },
    async getTokenBalance() {
      hit('balance');
      if (s.balance instanceof Error) throw s.balance;
      if (s.balance === null) return null;
      const b = s.balance ?? { raw: 500n };
      return { raw: b.raw, decimals: b.decimals ?? DECIMALS, tokenProgram: b.tokenProgram ?? TOKEN_PROGRAM_ID };
    },
    async getBlockHeight() { hit('height'); return 1; },
    async getSellFacts() {
      hit('facts');
      if (s.facts instanceof Error) throw s.facts;
      if (s.facts === null) return null;
      return { err: null, feeLamports: 5_000n, preLamports: 2_000_000_000n, postLamports: 1_900_000_000n, preTokenRaw: 0n, postTokenRaw: 500n, ...(s.facts ?? {}) };
    },
  };
}

/** An UNCERTAIN BUY, as left by a crash right after the transaction was signed. */
function uncertainBuy(opts: { createdAt?: Date; alreadyHeld?: bigint; beforeRename?: () => void } = {}) {
  const file = tmpLedgerPath();
  const a = newLedger(file, { now: () => opts.createdAt ?? new Date(T0) });
  if (opts.alreadyHeld) seedVerifiedBuy(a, { positionId: 'other', raw: opts.alreadyHeld }); // an earlier, verified position in the same mint
  const e = beginBuy(a, { positionId: POSITION, tokenMint: MINT, mintInfo });
  signedHook(a, e.id)('BUY-SIG');
  const ledger = newLedger(file, { now: () => new Date(T0), beforeRename: opts.beforeRename }); // restart
  ledger.recoverAfterCrash();
  return { file, ledger, id: e.id };
}
const rec = (ledger: ReturnType<typeof newLedger>, c: ChainReader, nowMs = T0 + 60_000, extra = {}) =>
  new OrderReconciler(ledger, c, { now: () => nowMs, ...extra });

describe('OrderReconciler: BUY confirmed after an uncertain outcome', () => {
  it('needs BOTH confirmed status and a covering wallet balance; then records VERIFIED plus an orphan', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ status: { state: 'confirmed' }, balance: { raw: 500n } })).reconcileBuy(id);
    expect(r).toMatchObject({ outcome: 'VERIFIED', kind: 'BUY' });
    expect(ledger.get(id)).toMatchObject({ state: 'VERIFIED', fill: { tokenRaw: '500' } });
    const orphans = ledger.unresolvedOrphans();
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({ signature: 'BUY-SIG', rawAmount: '500', tokenMint: MINT });
    // it is NOT a sellable position: the orphan blocks any automatic order for the mint
    expect(() => ledger.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 500n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID })).toThrow(/orphan/);
  });

  it('is idempotent: a second pass neither duplicates the orphan nor changes the order', async () => {
    const { ledger, id } = uncertainBuy();
    const r = rec(ledger, chain());
    await r.reconcileBuy(id);
    const again = await r.reconcileBuy(id);
    expect(again.outcome).toBe('VERIFIED');
    expect(ledger.unresolvedOrphans()).toHaveLength(1);
  });

  it('stays UNCERTAIN when the wallet holds less than the ledger plus this fill', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ balance: { raw: 200n } })).reconcileBuy(id);
    expect(r.outcome).toBe('STILL_UNCERTAIN');
    expect(ledger.get(id)?.state).toBe('UNCERTAIN');
    expect(ledger.unresolvedOrphans()).toHaveLength(0);
  });

  it('counts tokens the ledger already explains (another position in the same mint)', async () => {
    const { ledger, id } = uncertainBuy({ alreadyHeld: 300n });
    expect((await rec(ledger, chain({ balance: { raw: 700n } })).reconcileBuy(id)).outcome).toBe('STILL_UNCERTAIN'); // 300 + 500 > 700
    expect((await rec(ledger, chain({ balance: { raw: 800n } })).reconcileBuy(id)).outcome).toBe('VERIFIED');
  });

  it('stays UNCERTAIN when it confirmed without error but no tokens arrived', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ facts: { preTokenRaw: 0n, postTokenRaw: 0n } })).reconcileBuy(id);
    expect(r.outcome).toBe('STILL_UNCERTAIN');
  });
});

describe('OrderReconciler: a missing or errored answer never unlocks an order', () => {
  it.each([
    ['status throws', { status: new Error('429') }],
    ['balance throws', { balance: new Error('503') }],
    ['facts throw', { facts: new Error('timeout') }],
    ['facts unavailable', { facts: null }],
    ['decimals differ from the ledger', { balance: { raw: 500n, decimals: 9 } }],
    ['token program differs from the ledger', { balance: { raw: 500n, tokenProgram: TOKEN_2022_PROGRAM_ID } }],
    ['only processed', { status: { state: 'processed' } as SignatureStatus }],
  ] as Array<[string, ChainScript]>)('%s -> STILL_UNCERTAIN, order unchanged and still blocking', async (_n, script) => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain(script), T0 + 24 * 3_600_000).reconcileBuy(id);
    expect(r.outcome).toBe('STILL_UNCERTAIN');
    expect(ledger.get(id)?.state).toBe('UNCERTAIN');
    expect(() => beginBuy(ledger, { positionId: 'again', tokenMint: MINT, mintInfo })).toThrow(/UNCERTAIN/);
  });

  it('"processed" is never treated as "unseen", however old the order and however clean the wallet', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ status: { state: 'processed' }, balance: { raw: 0n } }), T0 + 24 * 3_600_000).reconcileBuy(id);
    expect(r).toMatchObject({ outcome: 'STILL_UNCERTAIN' });
    expect(r.reason).toMatch(/only processed/);
    expect(ledger.get(id)?.state).toBe('UNCERTAIN');
  });

  it('a wallet with no token account is a real answer (zero), not a missing one', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ status: { state: 'failed', err: 'x' }, balance: null })).reconcileBuy(id);
    expect(r.outcome).toBe('FAILED');
  });
});

describe('OrderReconciler: BUY failure needs status AND balance evidence', () => {
  it('failed on chain + nothing unexplained in the wallet -> FAILED, and a new BUY is then allowed', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ status: { state: 'failed', err: '{"x":1}' }, balance: { raw: 0n } })).reconcileBuy(id);
    expect(r.outcome).toBe('FAILED');
    expect(ledger.get(id)?.confirmation?.evidence).toBe('ONCHAIN_ERROR');
    expect(() => beginBuy(ledger, { positionId: 'again', tokenMint: MINT, mintInfo })).not.toThrow();
  });

  it('failed on chain but the wallet holds tokens the ledger cannot explain -> STILL_UNCERTAIN', async () => {
    const { ledger, id } = uncertainBuy();
    const r = await rec(ledger, chain({ status: { state: 'failed', err: 'x' }, balance: { raw: 700n } })).reconcileBuy(id);
    expect(r.outcome).toBe('STILL_UNCERTAIN');
    expect(r.reason).toMatch(/explains only/);
  });

  it('a confirmed-with-error transaction is treated as failed, with the same balance rule', async () => {
    const a = uncertainBuy();
    expect((await rec(a.ledger, chain({ facts: { err: { InstructionError: [0, 'x'] } }, balance: { raw: 0n } })).reconcileBuy(a.id)).outcome).toBe('FAILED');
    const b = uncertainBuy();
    expect((await rec(b.ledger, chain({ facts: { err: { InstructionError: [0, 'x'] } }, balance: { raw: 9n } })).reconcileBuy(b.id)).outcome).toBe('STILL_UNCERTAIN');
  });

  it('no trace on chain: not failed while young, failed only past the age bound and with a clean balance', async () => {
    const { ledger, id } = uncertainBuy();
    const unseen = chain({ status: { state: 'not_found' }, balance: { raw: 0n } });
    expect((await rec(ledger, unseen, T0 + 5 * 60_000).reconcileBuy(id)).outcome).toBe('STILL_UNCERTAIN');
    const dirty = chain({ status: { state: 'not_found' }, balance: { raw: 5n } });
    expect((await rec(ledger, dirty, T0 + 3_600_000).reconcileBuy(id)).outcome).toBe('STILL_UNCERTAIN');
    const r = await rec(ledger, unseen, T0 + 16 * 60_000).reconcileBuy(id);
    expect(r.outcome).toBe('FAILED');
    expect(ledger.get(id)?.confirmation?.evidence).toBe('BLOCKHASH_EXPIRED_NOT_FOUND');
  });

  it('the age bound is exactly minUnseenAgeMs', async () => {
    const mk = () => uncertainBuy();
    const c = chain({ status: { state: 'not_found' }, balance: { raw: 0n } });
    const a = mk();
    expect((await rec(a.ledger, c, T0 + 899_999, { minUnseenAgeMs: 900_000 }).reconcileBuy(a.id)).outcome).toBe('STILL_UNCERTAIN');
    const b = mk();
    expect((await rec(b.ledger, c, T0 + 900_000, { minUnseenAgeMs: 900_000 }).reconcileBuy(b.id)).outcome).toBe('FAILED');
  });
});

describe('OrderReconciler: ledger write failure during resolution', () => {
  it('reports STILL_UNCERTAIN (never throws); the holding is protected and the retry completes without duplicates', async () => {
    let writes = 0;
    // writes after restart: 1 = recoverAfterCrash, 2 = orphan, 3 = VERIFIED
    const { ledger, id } = uncertainBuy({ beforeRename: () => { writes++; if (writes === 3) throw new Error('disk error'); } });
    const r = rec(ledger, chain());

    const first = await r.reconcileBuy(id);
    expect(first.outcome).toBe('STILL_UNCERTAIN');
    expect(first.reason).toMatch(/could not be recorded/);
    expect(ledger.get(id)?.state).toBe('UNCERTAIN');
    expect(ledger.unresolvedOrphans()).toHaveLength(1); // the holding is already protected

    const second = await r.reconcileBuy(id);
    expect(second.outcome).toBe('VERIFIED');
    expect(ledger.unresolvedOrphans()).toHaveLength(1); // not duplicated
  });
});

describe('OrderReconciler: reporting and SELL delegation', () => {
  it('flags orders unresolved past the intervention age', async () => {
    const { ledger, id } = uncertainBuy();
    const c = chain({ status: { state: 'processed' } });
    expect((await rec(ledger, c, T0 + 30 * 60_000).reconcileBuy(id)).needsIntervention).toBe(false);
    expect((await rec(ledger, c, T0 + 61 * 60_000).reconcileBuy(id)).needsIntervention).toBe(true);
  });

  it('reconcileAll visits only UNCERTAIN orders', async () => {
    const { ledger } = uncertainBuy();
    seedVerifiedBuy(ledger, { positionId: 'done', mint: 'OtherMint' });
    const reports = await rec(ledger, chain()).reconcileAll();
    expect(reports).toHaveLength(1);
  });

  function uncertainSell() {
    const l = newLedger(tmpLedgerPath());
    seedVerifiedBuy(l);
    const e = l.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    signSell(l, e.id);
    l.transition(e.id, 'UNCERTAIN', { note: 'x' });
    return { l, id: e.id };
  }
  const res = (status: SellResult['status']): SellResult => ({ status, code: 'X', message: 'm' });

  it.each([['VERIFIED', 'VERIFIED'], ['FAILED', 'FAILED'], ['UNCERTAIN', 'STILL_UNCERTAIN'], ['REFUSED', 'STILL_UNCERTAIN']] as const)(
    'a SELL settled as %s is reported as %s', async (st, expected) => {
      const { l, id } = uncertainSell();
      const r = await rec(l, chain(), T0, { settleSell: async () => res(st) }).reconcileSell(id);
      expect(r.outcome).toBe(expected);
    });

  it('without a settlement transport, or if settlement throws, a SELL stays UNCERTAIN', async () => {
    const { l, id } = uncertainSell();
    expect((await rec(l, chain()).reconcileSell(id)).outcome).toBe('STILL_UNCERTAIN');
    const boom = await rec(l, chain(), T0, { settleSell: async () => { throw new Error('rpc'); } }).reconcileSell(id);
    expect(boom.outcome).toBe('STILL_UNCERTAIN');
    expect(l.get(id)?.state).toBe('UNCERTAIN');
  });
});

describe('createChainReader (read-only, throws instead of defaulting)', () => {
  const wallet = new PublicKey('11111111111111111111111111111112');
  const MINT = 'So11111111111111111111111111111111111111112'; // any valid public key
  const conn = (over: Record<string, unknown> = {}) => ({
    getParsedTokenAccountsByOwner: jest.fn().mockResolvedValue({ value: [] }),
    getSignatureStatuses: jest.fn().mockResolvedValue({ value: [null] }),
    getBlockHeight: jest.fn().mockResolvedValue(77),
    getParsedTransaction: jest.fn().mockResolvedValue(null),
    ...over,
  });
  const reader = (c: ReturnType<typeof conn>) => createChainReader(c as never, wallet.toBase58());

  it('maps signature statuses and searches history', async () => {
    const c = conn();
    const r = reader(c);
    expect(await r.getSignatureStatus('s')).toEqual({ state: 'not_found' });
    expect(c.getSignatureStatuses).toHaveBeenCalledWith(['s'], { searchTransactionHistory: true });
    c.getSignatureStatuses.mockResolvedValue({ value: [{ err: { x: 1 }, slot: 3, confirmationStatus: 'confirmed' }] });
    expect(await r.getSignatureStatus('s')).toMatchObject({ state: 'failed' });
    for (const [cs, state] of [['finalized', 'finalized'], ['confirmed', 'confirmed'], ['processed', 'processed']]) {
      c.getSignatureStatuses.mockResolvedValue({ value: [{ err: null, slot: 3, confirmationStatus: cs }] });
      expect((await r.getSignatureStatus('s')).state).toBe(state);
    }
  });

  it('propagates RPC errors instead of inventing an answer', async () => {
    const c = conn({
      getSignatureStatuses: jest.fn().mockRejectedValue(new Error('429')),
      getParsedTokenAccountsByOwner: jest.fn().mockRejectedValue(new Error('503')),
      getParsedTransaction: jest.fn().mockRejectedValue(new Error('timeout')),
      getBlockHeight: jest.fn().mockRejectedValue(new Error('down')),
    });
    const r = reader(c);
    await expect(r.getSignatureStatus('s')).rejects.toThrow('429');
    await expect(r.getTokenBalance(MINT)).rejects.toThrow('503');
    await expect(r.getSellFacts('s', MINT)).rejects.toThrow('timeout');
    await expect(r.getBlockHeight()).rejects.toThrow('down');
  });

  it('returns null facts for an unknown transaction and a block height otherwise', async () => {
    const r = reader(conn());
    expect(await r.getSellFacts('s', MINT)).toBeNull();
    expect(await r.getBlockHeight()).toBe(77);
    expect(await r.getTokenBalance(MINT)).toBeNull(); // no token account
  });
});

describe('integration: BUY crash -> restart -> reconcile -> orphan, no auto-sell', () => {
  it('survives the whole sequence and never becomes sellable by code', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginBuy(a, { positionId: POSITION, tokenMint: MINT, mintInfo });
    signedHook(a, e.id)('BUY-SIG');
    // process dies here: nothing else was recorded

    const b = newLedger(file);
    expect(b.recoverAfterCrash().nowUncertain).toEqual([e.id]);
    const reports = await new OrderReconciler(b, chain({ balance: { raw: 500n } }), { now: () => T0 + 60_000 }).reconcileAll();
    expect(reports[0].outcome).toBe('VERIFIED');

    const c = newLedger(file); // restart again: state is durable
    expect(c.get(e.id)?.state).toBe('VERIFIED');
    expect(c.recoverAfterCrash().orphans).toHaveLength(1);
    expect(completeBuy).toBeDefined();
  });
});
