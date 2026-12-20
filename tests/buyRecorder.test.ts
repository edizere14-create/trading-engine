import { beginBuy, signedHook, completeBuy, persistOrphanAfterRegistrationFailure, ExecutedBuy } from '../src/execution/buyRecorder';
import { SellExecutor } from '../src/execution/sellExecutor';
import { PositionManager } from '../src/position/positionManager';
import { TradeSignal, SurvivalSnapshot } from '../src/core/types';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/execution/tokenUnits';
import { MINT, tmpLedgerPath, newLedger, makeTransport, fakeClock } from './helpers/sellFixtures';

jest.mock('../src/core/eventBus', () => ({ bus: { emit: jest.fn(), on: jest.fn(), off: jest.fn() } }));
jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const mintInfo = { decimals: 6, tokenProgram: TOKEN_PROGRAM_ID };
const okBuy = (over: Partial<ExecutedBuy> = {}): ExecutedBuy => ({
  success: true, txSignature: 'BUY-SIG', fillAmountRaw: '123456789', fillVerified: true, fillRatio: 0.98, feeSOL: 0.000005, ...over,
});

function start(file = tmpLedgerPath(), positionId = 'pos-A') {
  const ledger = newLedger(file);
  const entry = beginBuy(ledger, { positionId, tokenMint: MINT, mintInfo });
  const hook = signedHook(ledger, entry.id);
  return { file, ledger, entry, hook, positionId };
}

describe('BUY recording: every real BUY has a durable record', () => {
  it('writes the INTENT before anything is signed', () => {
    const { file, entry } = start();
    expect(newLedger(file).get(entry.id)).toMatchObject({ kind: 'BUY', state: 'INTENT', decimals: 6, tokenProgram: TOKEN_PROGRAM_ID });
  });

  it('if the intent cannot be written, there is no entry and the BUY must not happen', () => {
    const ledger = newLedger(tmpLedgerPath(), { beforeRename: () => { throw new Error('read-only disk'); } });
    expect(() => beginBuy(ledger, { positionId: 'p', tokenMint: MINT, mintInfo })).toThrow(/write failed/);
    expect(ledger.all()).toHaveLength(0);
  });

  it('persists the signature before the broadcast, and a failing write aborts the send', () => {
    const { ledger, entry, hook } = start();
    hook('BUY-SIG');
    expect(ledger.get(entry.id)).toMatchObject({ state: 'SIGNED', signature: 'BUY-SIG' });

    let fail = false;
    const l2 = newLedger(tmpLedgerPath(), { beforeRename: () => { if (fail) throw new Error('disk full'); } });
    const e2 = beginBuy(l2, { positionId: 'p2', tokenMint: 'M2', mintInfo });
    fail = true;
    expect(() => signedHook(l2, e2.id)('SIG')).toThrow(/write failed/); // engine's onSigned throws -> nothing is sent
  });

  it('F3: records the actual fill (exact base units), signature, decimals and program', () => {
    const { ledger, entry, hook, positionId } = start();
    hook('BUY-SIG');
    const out = completeBuy(ledger, entry.id, okBuy({ fillAmountRaw: '9007199254740993' }));
    expect(out).toMatchObject({ kind: 'RECORDED', fill: { positionId, signature: 'BUY-SIG', tokenRaw: '9007199254740993', decimals: 6, tokenProgram: TOKEN_PROGRAM_ID } });
    expect(ledger.get(entry.id)).toMatchObject({ state: 'VERIFIED', fill: { tokenRaw: '9007199254740993' } });
    expect(ledger.trackedRemaining(positionId)).toBe(9_007_199_254_740_993n);
  });

  it('a BUY that failed before signing is closed as FAILED and does not block a later BUY', () => {
    const { ledger, entry } = start();
    expect(completeBuy(ledger, entry.id, { success: false, error: 'Jupiter 500' }).kind).toBe('NOT_EXECUTED');
    expect(ledger.get(entry.id)?.state).toBe('FAILED');
    expect(() => beginBuy(ledger, { positionId: 'pos-B', tokenMint: MINT, mintInfo })).not.toThrow();
  });

  it('a BUY reported failed AFTER signing may have landed: UNCERTAIN, and it blocks a second BUY of that mint', () => {
    const { ledger, entry, hook } = start();
    hook('BUY-SIG');
    const out = completeBuy(ledger, entry.id, { success: false, txSignature: 'BUY-SIG', error: 'Fill verification failed: transaction details unavailable' });
    expect(out.kind).toBe('UNCERTAIN');
    expect(ledger.get(entry.id)?.state).toBe('UNCERTAIN');
    expect(() => beginBuy(ledger, { positionId: 'pos-B', tokenMint: MINT, mintInfo })).toThrow(/already UNCERTAIN/);
  });

  it('F4: a successful BUY with an unknown exact quantity becomes an orphan, never an untracked position', () => {
    const { ledger, entry, hook } = start();
    hook('BUY-SIG');
    const out = completeBuy(ledger, entry.id, okBuy({ fillAmountRaw: undefined }));
    expect(out.kind).toBe('ORPHANED');
    expect(ledger.unresolvedOrphans()).toHaveLength(1);
    expect(ledger.trackedRemaining('pos-A')).toBeNull();
  });

  it('a successful BUY whose fill was not verified is an orphan too', () => {
    const { ledger, entry, hook } = start();
    hook('BUY-SIG');
    expect(completeBuy(ledger, entry.id, okBuy({ fillVerified: false })).kind).toBe('ORPHANED');
  });

  it('a successful BUY with no signature persisted before send is an orphan, and the intent is closed', () => {
    const { ledger, entry } = start(); // hook never called
    expect(completeBuy(ledger, entry.id, okBuy()).kind).toBe('ORPHANED');
    expect(ledger.get(entry.id)?.state).toBe('FAILED');
    expect(ledger.unresolvedOrphans()).toHaveLength(1);
  });
});

describe('BUY recording: duplicate entries', () => {
  it('refuses a second BUY for the same mint while the first is open', () => {
    const { ledger } = start();
    expect(() => beginBuy(ledger, { positionId: 'pos-B', tokenMint: MINT, mintInfo })).toThrow(/already INTENT/);
  });

  it('survives a restart: the duplicate guard is durable', () => {
    const { file } = start();
    const reloaded = newLedger(file);
    expect(() => beginBuy(reloaded, { positionId: 'pos-B', tokenMint: MINT, mintInfo })).toThrow(/already INTENT/);
  });

  it('records Token-2022 mints with their program', () => {
    const l = newLedger(tmpLedgerPath());
    const e = beginBuy(l, { positionId: 'p', tokenMint: MINT, mintInfo: { decimals: 9, tokenProgram: TOKEN_2022_PROGRAM_ID } });
    expect(e).toMatchObject({ decimals: 9, tokenProgram: TOKEN_2022_PROGRAM_ID });
  });
});

describe('F4: position registration failure persists an orphan and blocks automatic selling', () => {
  it('stores the holding and refuses to sell it', async () => {
    const { ledger, entry, hook, positionId } = start();
    hook('BUY-SIG');
    const out = completeBuy(ledger, entry.id, okBuy());
    if (out.kind !== 'RECORDED') throw new Error('expected RECORDED');

    const stored = persistOrphanAfterRegistrationFailure(ledger, out.fill, MINT, 'openTrade refused: MAX_CONCURRENT');
    expect(stored.ok).toBe(true);
    const orphan = ledger.unresolvedOrphans()[0];
    expect(orphan).toMatchObject({ tokenMint: MINT, rawAmount: '123456789', signature: 'BUY-SIG' });
    expect(orphan.note).toMatch(/POSITION_REGISTRATION_FAILED/);

    // The verified BUY still exists, but the orphan blocks any automatic SELL of that mint.
    const transport = makeTransport();
    const r = await new SellExecutor(ledger, transport, fakeClock()).sell({
      positionId, tokenMint: MINT, rawAmount: 123456789n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID, maxSlippageBps: 100,
    });
    expect(r).toMatchObject({ status: 'REFUSED', code: 'DUPLICATE' });
    expect(transport.calls.send).toBeUndefined();
  });

  it('survives a restart as an unresolved orphan', () => {
    const { file, ledger, entry, hook } = start();
    hook('BUY-SIG');
    const out = completeBuy(ledger, entry.id, okBuy());
    if (out.kind !== 'RECORDED') throw new Error('x');
    persistOrphanAfterRegistrationFailure(ledger, out.fill, MINT, 'boom');
    const reloaded = newLedger(file);
    expect(reloaded.recoverAfterCrash().orphans).toHaveLength(1);
  });

  it('reports (does not throw) when even the orphan cannot be persisted, so the caller can alert', () => {
    const { ledger, entry, hook } = start();
    hook('BUY-SIG');
    const out = completeBuy(ledger, entry.id, okBuy());
    if (out.kind !== 'RECORDED') throw new Error('x');
    const broken = newLedger(tmpLedgerPath(), { beforeRename: () => { throw new Error('disk gone'); } });
    const res = persistOrphanAfterRegistrationFailure(broken, out.fill, MINT, 'boom');
    expect(res.ok).toBe(false);
  });
});

describe('PositionManager records the real fill (F3)', () => {
  const survival: SurvivalSnapshot = { state: 'NORMAL', dailyPnLPct: 0, weeklyPnLPct: 0, consecutiveLosses: 0, sizeMultiplier: 1, highVarianceEnabled: true, message: '' };
  const cfg = { mode: 'LIVE' as const, maxConcurrent: 5, maxTradesPerDay: 20, capitalUSD: 1000, sizePct: 0.05, solPriceUSD: 150, maxHoldMs: 180_000, stopLossPct: 0.4, tightStopWindowMs: 10_000, tightStopPct: 0.25 };
  const signal = (): TradeSignal => ({
    tokenCA: MINT, source: 'AUTONOMOUS', triggerWallet: 'w', walletTier: 'A', walletPnL30d: 1, convictionSOL: 1,
    clusterWallets: [], clusterSize: 1, totalClusterSOL: 1, entryPriceSOL: 0.000001, timestamp: new Date(), slot: 1, score: 7, confidence: 0.8,
  });

  it('keeps the ledger position id and stores quantity, decimals, program and signature', () => {
    const pm = new PositionManager(cfg);
    const fill = { positionId: 'pos-A', ledgerEntryId: 'led-1', signature: 'BUY-SIG', tokenRaw: '123456789', decimals: 6, tokenProgram: TOKEN_PROGRAM_ID };
    expect(pm.openTrade(signal(), survival, fill)).toBe(true);
    expect(pm.getOpenPositions()[0]).toMatchObject({ id: 'pos-A', entryTokenRaw: '123456789', entryDecimals: 6, entryTokenProgram: TOKEN_PROGRAM_ID, entrySignature: 'BUY-SIG', entryLedgerId: 'led-1' });
  });

  it('paper-mode regression: without a fill nothing changes and no real-fill fields appear', () => {
    const pm = new PositionManager({ ...cfg, mode: 'PAPER' });
    expect(pm.openTrade(signal(), survival)).toBe(true);
    const p = pm.getOpenPositions()[0];
    expect(p.entryTokenRaw).toBeUndefined();
    expect(p.entrySignature).toBeUndefined();
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
