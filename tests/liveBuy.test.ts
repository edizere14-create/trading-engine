import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runLiveBuy, registerPosition, LiveBuyDeps } from '../src/execution/liveBuy';
import { OrderReconciler } from '../src/execution/orderReconciler';
import { ExecutionPlan } from '../src/execution/executionEngine';
import { ExecutedBuy } from '../src/execution/buyRecorder';
import { TOKEN_PROGRAM_ID } from '../src/execution/tokenUnits';
import { PositionManager } from '../src/position/positionManager';
import { TradeSignal, SurvivalSnapshot } from '../src/core/types';
import { MINT, DECIMALS, tmpLedgerPath, newLedger } from './helpers/sellFixtures';

jest.mock('../src/core/eventBus', () => ({ bus: { emit: jest.fn(), on: jest.fn(), off: jest.fn() } }));
jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const mintInfo = { decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID };
const plan = (over: Partial<ExecutionPlan> = {}): ExecutionPlan => ({
  tokenCA: MINT, side: 'BUY', amountSOL: 0.1, strategy: 'IMMEDIATE', maxSlippageBps: 100, priority: 'MEDIUM',
  jitoProtection: false, forceJitoBundle: false, jitoTipLamports: 0, simulation: null, ...over,
});
const goodBuy: ExecutedBuy = { success: true, txSignature: 'BUY-SIG', fillAmountRaw: '123456789', fillVerified: true, fillRatio: 0.97, feeSOL: 0.00001 };
const incidentPath = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'incident-')), 'executionIncidents.log');

/** Ledger whose Nth and later (or specific) writes fail, to inject disk errors at an exact step. */
function flakyLedger(failWhen: (writeNumber: number) => boolean) {
  const file = tmpLedgerPath();
  let writes = 0;
  const ledger = newLedger(file, { beforeRename: () => { writes++; if (failWhen(writes)) throw new Error(`disk error on write ${writes}`); } });
  return { file, ledger, writes: () => writes };
}

function deps(ledger: ReturnType<typeof newLedger>, execute: LiveBuyDeps['execute'], extra: Partial<LiveBuyDeps> = {}): LiveBuyDeps {
  return { ledger, readMint: async () => mintInfo, execute, ...extra };
}
/** An engine double that signs (calling the hook like the real one) and then returns `result`. */
const engine = (result: ExecutedBuy, sig = 'BUY-SIG') => async (p: ExecutionPlan) => { p.onSigned?.(sig); return result; };
const run = (d: LiveBuyDeps, p = plan()) => runLiveBuy(d, { positionId: 'pos-A', tokenMint: MINT, plan: p });

describe('runLiveBuy: normal paths', () => {
  it('FILLED: durable fill with signature, exact quantity, decimals and program', async () => {
    const { ledger, file } = flakyLedger(() => false);
    const out = await run(deps(ledger, engine(goodBuy)));
    expect(out).toMatchObject({ kind: 'FILLED', fill: { positionId: 'pos-A', signature: 'BUY-SIG', tokenRaw: '123456789', decimals: DECIMALS } });
    expect(newLedger(file).trackedRemaining('pos-A')).toBe(123456789n);
  });

  it('NOT_EXECUTED when the engine fails before signing', async () => {
    const { ledger } = flakyLedger(() => false);
    const out = await run(deps(ledger, async () => ({ success: false, error: 'Jupiter 500' })));
    expect(out).toMatchObject({ kind: 'NOT_EXECUTED' });
  });

  it('blocks chunked strategies, an unreadable mint, an unwritable intent and duplicates, before any signing', async () => {
    const a = flakyLedger(() => false);
    const exec = jest.fn();
    expect(await run(deps(a.ledger, exec), plan({ strategy: 'TWAP' }))).toMatchObject({ kind: 'BLOCKED', code: 'CHUNKED_STRATEGY' });
    expect(await run(deps(a.ledger, exec, { readMint: async () => { throw new Error('mint not found'); } }))).toMatchObject({ kind: 'BLOCKED', code: 'LEDGER_UNAVAILABLE' });
    const dead = flakyLedger(() => true);
    expect(await run(deps(dead.ledger, exec))).toMatchObject({ kind: 'BLOCKED', code: 'LEDGER_UNAVAILABLE' });
    expect(exec).not.toHaveBeenCalled();

    const dup = flakyLedger(() => false);
    await run(deps(dup.ledger, engine({ success: false, error: 'x' }, 'SIG'))); // leaves an UNCERTAIN BUY (signed then failed)
    expect(await run(deps(dup.ledger, exec))).toMatchObject({ kind: 'BLOCKED', code: 'DUPLICATE' });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('D1: ledger failures while recording a BUY that may be on chain', () => {
  // Write order: 1 begin, 2 SIGNED (hook), then completeBuy: 3 SUBMITTED, 4 CONFIRMED, 5 VERIFIED, 6+ recovery writes.
  it.each([3, 4, 5])('write %i fails: the holding is preserved as an orphan with signature and quantity', async (failing) => {
    const { ledger, file } = flakyLedger((n) => n === failing);
    const out = await run(deps(ledger, engine(goodBuy), { incidentFile: incidentPath() }));
    expect(out.kind).toBe('NEEDS_RECONCILIATION');
    if (out.kind !== 'NEEDS_RECONCILIATION') return;
    expect(out.orphanId).toBeDefined();

    const reloaded = newLedger(file);
    const orphan = reloaded.unresolvedOrphans()[0];
    expect(orphan).toMatchObject({ signature: 'BUY-SIG', rawAmount: '123456789', tokenMint: MINT });
    expect(orphan.note).toMatch(/LEDGER_WRITE_FAILED_DURING_BUY_COMPLETION/);
    // The mint is blocked for both BUY and SELL until a human reconciles it.
    expect(() => reloaded.begin({ kind: 'BUY', positionId: 'x', tokenMint: MINT, rawAmount: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID })).toThrow();
    // The order itself is not a position-bearing verified buy.
    expect(reloaded.trackedRemaining('pos-A')).toBeNull();
  });

  it('every later write fails too: INTERVENTION_REQUIRED carries the signature and exact quantity, and an incident file is written', async () => {
    const { ledger } = flakyLedger((n) => n >= 3);
    const incidentFile = incidentPath();
    const out = await run(deps(ledger, engine(goodBuy), { incidentFile }));
    expect(out).toMatchObject({
      kind: 'INTERVENTION_REQUIRED', mayHaveExecuted: true, signature: 'BUY-SIG', rawAmount: '123456789', tokenMint: MINT, incidentWritten: true,
    });
    const line = JSON.parse(fs.readFileSync(incidentFile, 'utf8').trim().split('\n')[0]);
    expect(line).toMatchObject({ signature: 'BUY-SIG', fillAmountRaw: '123456789', tokenMint: MINT, engineSuccess: true });
    expect(line.ledgerError).toMatch(/disk error/);
  });

  it('INTERVENTION_REQUIRED still carries the data when no incident file can be written', async () => {
    const { ledger } = flakyLedger((n) => n >= 3);
    const out = await run(deps(ledger, engine(goodBuy), { incidentFile: path.join(os.tmpdir(), 'no-such-dir-\0bad', 'x.log') }));
    expect(out).toMatchObject({ kind: 'INTERVENTION_REQUIRED', signature: 'BUY-SIG', rawAmount: '123456789', incidentWritten: false });
  });

  it('the engine reported failure AFTER signing and the follow-up write fails: still preserved', async () => {
    const { ledger, file } = flakyLedger((n) => n === 3);
    const out = await run(deps(ledger, engine({ success: false, error: 'Fill verification failed', txSignature: 'BUY-SIG' })));
    expect(out.kind).toBe('NEEDS_RECONCILIATION');
    expect(newLedger(file).unresolvedOrphans()[0]).toMatchObject({ signature: 'BUY-SIG' });
  });

  it('the signature write fails (hook throws) so nothing is sent; if the ledger stays dead, intervention says nothing executed', async () => {
    const { ledger } = flakyLedger((n) => n >= 2);
    const sent = jest.fn();
    const exec = async (p: ExecutionPlan) => {
      try { p.onSigned?.('BUY-SIG'); } catch (err) { return { success: false, error: (err as Error).message } as ExecutedBuy; }
      sent();
      return goodBuy;
    };
    const out = await run(deps(ledger, exec));
    expect(sent).not.toHaveBeenCalled();
    expect(out).toMatchObject({ kind: 'INTERVENTION_REQUIRED', mayHaveExecuted: false });
  });

  it('a one-off signature write failure with a healthy ledger afterwards is a plain NOT_EXECUTED', async () => {
    const { ledger } = flakyLedger((n) => n === 2);
    const exec = async (p: ExecutionPlan) => {
      try { p.onSigned?.('BUY-SIG'); } catch (err) { return { success: false, error: (err as Error).message } as ExecutedBuy; }
      return goodBuy;
    };
    expect((await run(deps(ledger, exec))).kind).toBe('NOT_EXECUTED');
  });

  it('an engine that throws after signing leaves a recoverable UNCERTAIN order', async () => {
    const { ledger, file } = flakyLedger(() => false);
    const out = await run(deps(ledger, async (p) => { p.onSigned?.('BUY-SIG'); throw new Error('socket hang up'); }));
    expect(out.kind).toBe('NEEDS_RECONCILIATION');
    expect(newLedger(file).uncertain()).toHaveLength(1);
  });
});

describe('D1 + D4 restart: preserved holding is reconciled from the chain, never auto-sold', () => {
  it('crash mid-record -> restart -> reconcile', async () => {
    const { ledger, file } = flakyLedger((n) => n === 5);
    await run(deps(ledger, engine(goodBuy)));

    const restarted = newLedger(file);
    const summary = restarted.recoverAfterCrash();
    expect(summary.nowUncertain).toHaveLength(1); // the CONFIRMED entry
    expect(summary.orphans).toHaveLength(1);       // the preserved holding

    const chain = {
      getSignatureStatus: async () => ({ state: 'confirmed' as const }),
      getTokenBalance: async () => ({ raw: 123456789n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }),
      getBlockHeight: async () => 1,
      getSellFacts: async () => ({ err: null, feeLamports: 5_000n, preLamports: 2_000_000_000n, postLamports: 1_900_000_000n, preTokenRaw: 0n, postTokenRaw: 123456789n }),
    };
    const reports = await new OrderReconciler(restarted, chain).reconcileAll();
    expect(reports[0].outcome).toBe('VERIFIED');
    expect(restarted.unresolvedOrphans()).toHaveLength(1); // still a human decision: no duplicate orphan was added
  });
});

describe('D3: paper-mode exception behaviour is unchanged', () => {
  const survival = { state: 'NORMAL' } as SurvivalSnapshot;
  const signal = { tokenCA: MINT } as TradeSignal;

  it('paper mode: an openTrade exception propagates to the caller exactly as before', () => {
    const pm = { openTrade: jest.fn(() => { throw new Error('boom'); }) };
    expect(() => registerPosition(pm, signal, survival, undefined, true)).toThrow('boom');
  });

  it('paper mode: results and arguments are passed through unchanged', () => {
    const pm = { openTrade: jest.fn(() => true) };
    expect(registerPosition(pm, signal, survival, undefined, true)).toEqual({ opened: true });
    expect(pm.openTrade).toHaveBeenCalledWith(signal, survival, undefined);
    const refused = { openTrade: jest.fn(() => false) };
    expect(registerPosition(refused, signal, survival, undefined, true)).toEqual({ opened: false });
  });

  it('live mode: the exception is captured so the holding can be orphaned', () => {
    const pm = { openTrade: jest.fn(() => { throw new Error('boom'); }) };
    expect(registerPosition(pm, signal, survival, undefined, false)).toEqual({ opened: false, error: 'boom' });
  });

  it('a real PositionManager in paper mode still opens and closes (emergency exit works)', () => {
    const cfg = { mode: 'PAPER' as const, maxConcurrent: 5, maxTradesPerDay: 20, capitalUSD: 1000, sizePct: 0.05, solPriceUSD: 150, maxHoldMs: 180_000, stopLossPct: 0.4, tightStopWindowMs: 10_000, tightStopPct: 0.25 };
    const pm = new PositionManager(cfg);
    const sig = { tokenCA: 'T', source: 'AUTONOMOUS', triggerWallet: 'w', walletTier: 'A', walletPnL30d: 1, convictionSOL: 1, clusterWallets: [], clusterSize: 1, totalClusterSOL: 1, entryPriceSOL: 0.000001, timestamp: new Date(), slot: 1, score: 7, confidence: 0.8 } as TradeSignal;
    const surv = { state: 'NORMAL', dailyPnLPct: 0, weeklyPnLPct: 0, consecutiveLosses: 0, sizeMultiplier: 1, highVarianceEnabled: true, message: '' } as SurvivalSnapshot;
    expect(registerPosition(pm, sig, surv, undefined, true).opened).toBe(true);
    pm.emergencyCloseAll('halt');
    expect(pm.hasPosition('T')).toBe(false);
  });
});
