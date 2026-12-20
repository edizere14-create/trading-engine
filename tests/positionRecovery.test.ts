import * as fs from 'fs';
import * as path from 'path';
import { recoverPositions, runStartupRecovery, RecoveryGate, openLedger, RecoveryChain, PositionSink } from '../src/execution/positionRecovery';
import { runLiveBuy } from '../src/execution/liveBuy';
import { beginBuy, signedHook, completeBuy, ExecutedBuy } from '../src/execution/buyRecorder';
import { ExecutionLedger, EntryContext, LedgerError } from '../src/execution/executionLedger';
import { ExecutionPlan } from '../src/execution/executionEngine';
import { ChainReader, WalletHolding } from '../src/execution/chainReader';
import { SignatureStatus } from '../src/execution/sellExecutor';
import { SellTxFacts } from '../src/execution/sellVerifier';
import { PositionManager } from '../src/position/positionManager';
import { TradeSignal, SurvivalSnapshot } from '../src/core/types';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/execution/tokenUnits';
import { tmpLedgerPath, newLedger, signSell } from './helpers/sellFixtures';
import { bus } from '../src/core/eventBus';

jest.mock('../src/core/eventBus', () => ({ bus: { emit: jest.fn(), on: jest.fn(), off: jest.fn() } }));
jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const MINT_A = 'MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const MINT_B = 'MintBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const DEC = 6;
const T0 = Date.parse('2026-01-01T00:00:00Z');
const mintInfo = { decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID };

const ctx = (o: Partial<EntryContext> = {}): EntryContext => ({
  entryPriceSOL: 0.00002, costBasisSOL: 0.5, sizeUSD: 75, entryTimestamp: '2026-01-01T00:00:00.000Z',
  sourceWallets: ['walletA', 'walletB'], maxHoldMs: 180_000, stopLossPct: 0.4, ...o,
});

/** A BUY the way a real one ends: intent -> signed -> confirmed -> verified, with entry context. */
function verifiedBuy(l: ExecutionLedger, o: { pos?: string; mint?: string; raw?: bigint; context?: EntryContext | null; sig?: string } = {}): string {
  const pos = o.pos ?? 'pos-1';
  const e = l.begin({
    kind: 'BUY', positionId: pos, tokenMint: o.mint ?? MINT_A, rawAmount: 0n, decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID,
    ...(o.context === null ? {} : { entryContext: o.context ?? ctx() }),
  });
  l.transition(e.id, 'SIGNED', { signature: o.sig ?? `buy-sig-${e.id}` });
  l.transition(e.id, 'SUBMITTED');
  l.transition(e.id, 'CONFIRMED', { confirmation: { evidence: 'CONFIRMED_ONCHAIN', status: 'confirmed', checkedAt: new Date(T0).toISOString() } });
  l.transition(e.id, 'VERIFIED', { fill: { tokenRaw: (o.raw ?? 1000n).toString(), lamports: '500000000' } });
  return e.id;
}

/** A SELL in a given state, with the evidence a real one carries. */
function sellOrder(l: ExecutionLedger, o: { pos?: string; mint?: string; raw: bigint; end: 'VERIFIED' | 'SIGNED' | 'SUBMITTED' | 'UNCERTAIN' }): string {
  const e = l.begin({ kind: 'SELL', positionId: o.pos ?? 'pos-1', tokenMint: o.mint ?? MINT_A, rawAmount: o.raw, decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID });
  signSell(l, e.id, `sell-sig-${e.id}`);
  if (o.end === 'SIGNED') return e.id;
  l.transition(e.id, 'SUBMITTED');
  if (o.end === 'SUBMITTED') return e.id;
  if (o.end === 'UNCERTAIN') { l.transition(e.id, 'UNCERTAIN', { note: 'x' }); return e.id; }
  l.transition(e.id, 'CONFIRMED', { confirmation: { evidence: 'CONFIRMED_ONCHAIN', status: 'confirmed', checkedAt: new Date(T0).toISOString() } });
  l.transition(e.id, 'VERIFIED', { fill: { tokenRaw: o.raw.toString(), lamports: '300000000' } });
  return e.id;
}

type Held = { raw: bigint; decimals?: number; tokenProgram?: string };
interface ChainScript {
  wallet?: Record<string, Held | null>;
  balanceError?: Error;
  scanError?: Error;
  extra?: WalletHolding[];
  status?: SignatureStatus | Error;
  facts?: Partial<SellTxFacts> | null;
}
function chain(s: ChainScript = {}): RecoveryChain & ChainReader {
  const held = (m: string) => (s.wallet ?? {})[m] ?? null;
  return {
    async getTokenBalance(mint) {
      if (s.balanceError) throw s.balanceError;
      const h = held(mint);
      return h ? { raw: h.raw, decimals: h.decimals ?? DEC, tokenProgram: h.tokenProgram ?? TOKEN_PROGRAM_ID } : null;
    },
    async listTokenBalances() {
      if (s.scanError) throw s.scanError;
      const out: WalletHolding[] = [];
      for (const [mint, h] of Object.entries(s.wallet ?? {})) if (h) out.push({ mint, raw: h.raw, decimals: h.decimals ?? DEC, tokenProgram: h.tokenProgram ?? TOKEN_PROGRAM_ID });
      return [...out, ...(s.extra ?? [])];
    },
    async getSignatureStatus() { if (s.status instanceof Error) throw s.status; return s.status ?? { state: 'confirmed' }; },
    async getBlockHeight() { return 1; },
    async getSellFacts() {
      if (s.facts === null) return null;
      return { err: null, feeLamports: 5_000n, preLamports: 2_000_000_000n, postLamports: 1_900_000_000n, preTokenRaw: 0n, postTokenRaw: 500n, ...(s.facts ?? {}) };
    },
  };
}

const pmConfig = () => ({
  mode: 'LIVE' as const, capitalUSD: 1000, sizePct: 0.05, maxConcurrent: 5, maxTradesPerDay: 20, stopLossPct: 0.4, maxHoldMs: 180_000,
  solPriceUSD: 150, tightStopWindowMs: 10_000, tightStopPct: 0.25,
});
const newPm = () => new PositionManager(pmConfig());
const run = (ledger: ExecutionLedger, c: RecoveryChain, pm: PositionSink = newPm()) =>
  recoverPositions({ ledger, chain: c, positions: pm, now: () => new Date(T0 + 60_000) });
const outcomeOf = (r: Awaited<ReturnType<typeof run>>, pos = 'pos-1') => r.positions.find((p) => p.positionId === pos)?.outcome;

beforeEach(() => { (bus.emit as jest.Mock).mockClear(); });

describe('clean restart', () => {
  it('an empty ledger and an empty wallet recover COMPLETE with nothing restored', async () => {
    const pm = newPm();
    const r = await run(newLedger(tmpLedgerPath()), chain(), pm);
    expect(r).toMatchObject({ status: 'COMPLETE', blockers: [], positions: [], unknownHoldings: [] });
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('the gate starts closed and opens only on a COMPLETE report', async () => {
    const gate = new RecoveryGate();
    expect(gate.buyGate()).toMatchObject({ allowed: false, reason: expect.stringMatching(/not completed/) });
    gate.recordFailure('boom');
    expect(gate.buyGate().reason).toMatch(/failed: boom/);
    gate.record(await run(newLedger(tmpLedgerPath()), chain()));
    expect(gate.buyGate().allowed).toBe(true);
    gate.recordFailure('rpc down on the next pass');
    expect(gate.buyGate()).toMatchObject({ allowed: false, reason: expect.stringMatching(/rpc down/) }); // a failure revokes an earlier COMPLETE
    expect(gate.complete).toBe(false);
    const l = newLedger(tmpLedgerPath());
    verifiedBuy(l);
    gate.record(await run(l, chain({ balanceError: new Error('503') })));
    expect(gate.buyGate()).toMatchObject({ allowed: false, reason: expect.stringMatching(/BLOCKED.*RPC_UNAVAILABLE/) });
  });
});

describe('restart with open positions', () => {
  it('rebuilds the position from the verified BUY, with its cost basis and fill details', async () => {
    const file = tmpLedgerPath();
    const buyId = verifiedBuy(newLedger(file), { raw: 1000n });
    // "process restart": a brand-new ledger instance from disk and a brand-new position manager
    const ledger = newLedger(file);
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1000n } } }), pm);

    expect(r.status).toBe('COMPLETE');
    expect(outcomeOf(r)).toBe('RESTORED');
    const [p] = pm.getOpenPositions();
    expect(p).toMatchObject({
      id: 'pos-1', tokenCA: MINT_A, status: 'OPEN', entryPriceSOL: 0.00002, sizeSOL: 0.5, sizeUSD: 75, maxHoldMs: 180_000, stopLossPct: 0.4,
      sourceWallets: ['walletA', 'walletB'], entryTokenRaw: '1000', entryDecimals: DEC, entryTokenProgram: TOKEN_PROGRAM_ID, entryLedgerId: buyId,
      restoredFromLedger: { originalTokenRaw: '1000', remainingTokenRaw: '1000' },
    });
    expect(p.entrySignature).toBe(`buy-sig-${buyId}`);
    expect(p.entryTimestamp.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(p.takeProfitTiers.every((t) => !t.triggered)).toBe(true);
    expect(bus.emit).toHaveBeenCalledWith('position:restored', expect.objectContaining({ id: 'pos-1' }));
    expect(bus.emit).not.toHaveBeenCalledWith('position:opened', expect.anything());
  });

  it('does not restore twice: a second pass (retry or double start) finds it already present', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    const pm = newPm();
    const c = chain({ wallet: { [MINT_A]: { raw: 1000n } } });
    await run(ledger, c, pm);
    const again = await run(ledger, c, pm);
    expect(outcomeOf(again)).toBe('ALREADY_PRESENT');
    expect(pm.getOpenPositions()).toHaveLength(1);
    expect((bus.emit as jest.Mock).mock.calls.filter((c2) => c2[0] === 'position:restored')).toHaveLength(1);
  });

  it('the position manager itself refuses a duplicate token or position id, and a restore never counts as a new trade', () => {
    const pm = newPm();
    const input = {
      positionId: 'p', tokenCA: MINT_A, ledgerEntryId: 'e', signature: 's', decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID,
      originalTokenRaw: '1000', remainingTokenRaw: '1000', entryPriceSOL: 0.1, costBasisSOL: 1, sizeUSD: 150,
      entryTimestamp: new Date(T0), sourceWallets: [], maxHoldMs: 1000, stopLossPct: 0.4, recoveredAt: new Date(T0),
    };
    expect(pm.restorePosition(input)).toBe(true);
    expect(pm.restorePosition(input)).toBe(false);
    expect(pm.restorePosition({ ...input, tokenCA: MINT_B })).toBe(false); // same position id
    expect(pm.restorePosition({ ...input, positionId: 'other' })).toBe(false); // same token, different position id
    expect(pm.getOpenPositions()).toHaveLength(1);
    expect(pm.getOpenPositions()[0].id).toBe('p');
    expect(pm.getStats().tradesToday).toBe(0);
    expect(pm.restorePosition({ ...input, positionId: 'q', tokenCA: MINT_B, remainingTokenRaw: '0' })).toBe(false);
    expect(pm.restorePosition({ ...input, positionId: 'q', tokenCA: MINT_B, remainingTokenRaw: '1001' })).toBe(false);
  });

  it('two different positions on two tokens both come back', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { pos: 'p1', mint: MINT_A, raw: 100n });
    verifiedBuy(ledger, { pos: 'p2', mint: MINT_B, raw: 200n });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 100n }, [MINT_B]: { raw: 200n } } }), pm);
    expect(r.status).toBe('COMPLETE');
    expect(pm.getOpenPositions().map((p) => p.id).sort()).toEqual(['p1', 'p2']);
  });
});

describe('partial exits are preserved', () => {
  it('a verified partial SELL leaves the remainder, its share of the cost, and the used take-profit tiers', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { raw: 1000n });
    sellOrder(ledger, { raw: 400n, end: 'VERIFIED' });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 600n } } }), pm);
    expect(r.status).toBe('COMPLETE');
    expect(r.positions[0]).toMatchObject({ outcome: 'RESTORED', remainingRaw: '600' });
    const p = pm.getOpenPositions()[0];
    expect(p.restoredFromLedger).toMatchObject({ originalTokenRaw: '1000', remainingTokenRaw: '600' });
    expect(p.sizeSOL).toBeCloseTo(0.3, 9);
    expect(p.sizeUSD).toBeCloseTo(45, 9);
    expect(p.takeProfitTiers.map((t) => t.triggered)).toEqual([true, false, false, false]); // 40% sold: the 30% tier is used
  });

  it('two verified partial SELLs add up', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { raw: 1000n });
    sellOrder(ledger, { raw: 300n, end: 'VERIFIED' });
    sellOrder(ledger, { raw: 300n, end: 'VERIFIED' });
    const pm = newPm();
    await run(ledger, chain({ wallet: { [MINT_A]: { raw: 400n } } }), pm);
    expect(pm.getOpenPositions()[0].restoredFromLedger?.remainingTokenRaw).toBe('400');
    expect(pm.getOpenPositions()[0].takeProfitTiers.map((t) => t.triggered)).toEqual([true, true, false, false]); // 60% sold
  });

  it('a fully sold position is CLOSED and never restored', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { raw: 1000n });
    sellOrder(ledger, { raw: 1000n, end: 'VERIFIED' });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 0n } } }), pm);
    expect(outcomeOf(r)).toBe('CLOSED');
    expect(pm.getOpenPositions()).toHaveLength(0);
    expect(r.status).toBe('COMPLETE');
  });
});

describe('restart during a BUY', () => {
  it('crash before the signature was stored: the intent fails, nothing is restored, nothing blocks', async () => {
    const file = tmpLedgerPath();
    beginBuy(newLedger(file), { positionId: 'pos-1', tokenMint: MINT_A, mintInfo, entryContext: ctx() });
    const ledger = newLedger(file);
    const gate = new RecoveryGate();
    const res = await runStartupRecovery({ ledger, chain: chain(), positions: newPm(), gate });
    expect(res.crash?.failedIntents).toHaveLength(1);
    expect(res.report?.status).toBe('COMPLETE');
    expect(gate.buyGate().allowed).toBe(true);
  });

  it('crash after signing, chain unreachable: the order stays UNCERTAIN, BLOCKED, live BUYs held, nothing restored', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginBuy(a, { positionId: 'pos-1', tokenMint: MINT_A, mintInfo, entryContext: ctx() });
    signedHook(a, e.id)('BUY-SIG');
    const ledger = newLedger(file);
    const gate = new RecoveryGate();
    const pm = newPm();
    const res = await runStartupRecovery({ ledger, chain: chain({ status: new Error('429') }), positions: pm, gate });
    expect(ledger.get(e.id)?.state).toBe('UNCERTAIN');
    expect(res.report?.status).toBe('BLOCKED');
    expect(res.report?.blockers[0]).toMatchObject({ code: 'UNCERTAIN_ORDER', tokenMint: MINT_A });
    expect(gate.buyGate().allowed).toBe(false);
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('crash after signing, chain shows it landed: verified, held as an ORPHAN for a human, never auto-restored or sold', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    const e = beginBuy(a, { positionId: 'pos-1', tokenMint: MINT_A, mintInfo, entryContext: ctx() });
    signedHook(a, e.id)('BUY-SIG');
    const ledger = newLedger(file);
    const gate = new RecoveryGate();
    const pm = newPm();
    const res = await runStartupRecovery({ ledger, chain: chain({ wallet: { [MINT_A]: { raw: 500n } } }), positions: pm, gate });
    expect(ledger.get(e.id)?.state).toBe('VERIFIED');
    expect(outcomeOf(res.report!)).toBe('ORPHAN_HELD');
    expect(pm.getOpenPositions()).toHaveLength(0);
    expect(ledger.unresolvedOrphans()).toHaveLength(1);
    expect(() => ledger.begin({ kind: 'SELL', positionId: 'pos-1', tokenMint: MINT_A, rawAmount: 500n, decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID })).toThrow(/orphan/);
    expect(res.report?.status).toBe('COMPLETE'); // the holding is recorded and fenced; other tokens are unaffected
  });

  it('retries must not re-run crash recovery (it would fail an order that is genuinely in flight)', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const e = beginBuy(ledger, { positionId: 'pos-1', tokenMint: MINT_A, mintInfo });
    const res = await runStartupRecovery({ ledger, chain: chain(), positions: newPm(), gate: new RecoveryGate(), firstRun: false });
    expect(res.crash).toBeUndefined();
    expect(ledger.get(e.id)?.state).toBe('INTENT');
    expect(res.report?.blockers[0].code).toBe('UNSETTLED_ORDER');
  });
});

describe('restart during a SELL', () => {
  it.each(['SIGNED', 'SUBMITTED', 'UNCERTAIN'] as const)('a SELL left %s is UNCERTAIN after restart: the token is blocked and the position is NOT restored', async (end) => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    verifiedBuy(a, { raw: 1000n });
    sellOrder(a, { raw: 1000n, end });
    const ledger = newLedger(file);
    const gate = new RecoveryGate();
    const pm = newPm();
    const res = await runStartupRecovery({ ledger, chain: chain({ wallet: { [MINT_A]: { raw: 1000n } } }), positions: pm, gate });
    expect(res.report?.status).toBe('BLOCKED');
    expect(res.report?.blockers.map((b) => b.code)).toContain('UNCERTAIN_ORDER');
    expect(outcomeOf(res.report!)).toBe('NOT_RESTORED');
    expect(pm.getOpenPositions()).toHaveLength(0);
    expect(gate.buyGate().allowed).toBe(false);
    expect(ledger.all().filter((x) => x.kind === 'SELL' && x.state === 'UNCERTAIN')).toHaveLength(1);
  });

  it('only the token with the unresolved SELL is held back; other positions still come back', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { pos: 'p1', mint: MINT_A, raw: 100n });
    sellOrder(ledger, { pos: 'p1', mint: MINT_A, raw: 100n, end: 'UNCERTAIN' });
    verifiedBuy(ledger, { pos: 'p2', mint: MINT_B, raw: 200n });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 100n }, [MINT_B]: { raw: 200n } } }), pm);
    expect(outcomeOf(r, 'p2')).toBe('RESTORED');
    expect(outcomeOf(r, 'p1')).toBe('NOT_RESTORED');
    expect(r.unknownHoldings).toEqual([]); // the held-back token's tokens are explained by the ledger, not unknown
    expect(ledger.unresolvedOrphans()).toHaveLength(0);
    expect(r.status).toBe('BLOCKED');
  });
});

describe('unknown wallet holdings are recorded, fenced and never sold', () => {
  it('a token the ledger has never seen becomes an ORPHAN with the exact unexplained quantity', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const r = await run(ledger, chain({ wallet: { [MINT_B]: { raw: 777n } } }));
    expect(r.status).toBe('COMPLETE');
    expect(r.unknownHoldings).toEqual([{ tokenMint: MINT_B, unexplainedRaw: '777', orphanId: expect.any(String), alreadyRecorded: false }]);
    const [o] = ledger.unresolvedOrphans();
    expect(o).toMatchObject({ tokenMint: MINT_B, rawAmount: '777', decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID });
    expect(o.note).toMatch(/UNKNOWN_HOLDING/);
    expect(ledger.all().filter((e) => e.kind === 'SELL')).toHaveLength(0);
    expect(() => ledger.begin({ kind: 'SELL', positionId: 'x', tokenMint: MINT_B, rawAmount: 777n, decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID })).toThrow();
  });

  it('is recorded once: a second pass reports it as already recorded', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const c = chain({ wallet: { [MINT_B]: { raw: 777n } } });
    await run(ledger, c);
    const again = await run(ledger, c);
    expect(again.unknownHoldings[0].alreadyRecorded).toBe(true);
    expect(ledger.unresolvedOrphans()).toHaveLength(1);
  });

  it('wrapped SOL, empty accounts and exactly-explained tokens are not unknown', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { pos: 'p', mint: MINT_A, raw: 50n });
    sellOrder(ledger, { pos: 'p', mint: MINT_A, raw: 50n, end: 'VERIFIED' });
    const r = await run(ledger, chain({
      wallet: { [MINT_B]: { raw: 0n } },
      extra: [{ mint: 'So11111111111111111111111111111111111111112', raw: 9_000n, decimals: 9, tokenProgram: TOKEN_PROGRAM_ID }],
    }));
    expect(r.unknownHoldings).toEqual([]);
    expect(ledger.unresolvedOrphans()).toHaveLength(0);
  });

  it('more in the wallet than the ledger explains: the explained part is restored, the excess is fenced as an orphan', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { raw: 1000n });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1300n } } }), pm);
    expect(r.positions[0]).toMatchObject({ outcome: 'RESTORED', flags: ['UNKNOWN_EXCESS'] });
    expect(pm.getOpenPositions()[0].restoredFromLedger?.remainingTokenRaw).toBe('1000');
    expect(r.unknownHoldings).toHaveLength(1); // reported once, not again by the wallet scan
    expect(r.unknownHoldings[0]).toMatchObject({ tokenMint: MINT_A, unexplainedRaw: '300', alreadyRecorded: false });
    expect(ledger.unresolvedOrphans()).toHaveLength(1);
    expect(ledger.unresolvedOrphans()[0].rawAmount).toBe('300');
    expect(ledger.all().filter((e) => e.kind === 'SELL')).toHaveLength(0);
  });

  it('a token whose BUY failed but that the wallet holds anyway is unknown', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const e = beginBuy(ledger, { positionId: 'p', tokenMint: MINT_A, mintInfo });
    ledger.transition(e.id, 'FAILED', { note: 'never signed' });
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 5n } } }));
    expect(r.unknownHoldings[0]).toMatchObject({ tokenMint: MINT_A, unexplainedRaw: '5' });
  });

  it('recovery itself has no way to trade: the module imports nothing that signs or sends', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'execution', 'positionRecovery.ts'), 'utf8');
    expect(src).not.toMatch(/buildSignedSwap|\.sell\(|\.send\(|sendRawTransaction|Keypair|new SellExecutor/);
    expect(src).not.toMatch(/import \{[^}]*SellExecutor/);
  });
});

describe('corrupt or unreadable ledger', () => {
  it.each([
    ['garbage', 'this is not json {{{'],
    ['wrong shape', JSON.stringify({ version: 1, entries: { a: { id: 'a', kind: 'BUY' } } })],
    ['an invalid entry context', 'ENTRY_CONTEXT'],
  ])('%s -> a structured CORRUPT result, not a crash and not a silent reset', (_n, body) => {
    const file = tmpLedgerPath();
    let content = body;
    if (body === 'ENTRY_CONTEXT') {
      const id = verifiedBuy(newLedger(file));
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      json.entries[id].entryContext.costBasisSOL = -3;
      content = JSON.stringify(json);
    }
    fs.writeFileSync(file, content);
    const before = fs.readFileSync(file, 'utf8');
    expect(openLedger(file)).toMatchObject({ ok: false, code: 'CORRUPT' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before); // never replaced
  });

  it('a directory in place of the file is UNREADABLE', () => {
    const file = path.join(path.dirname(tmpLedgerPath()), 'ledgerdir');
    fs.mkdirSync(file);
    expect(openLedger(file)).toMatchObject({ ok: false, code: 'UNREADABLE' });
  });

  it('a good or missing ledger opens', () => {
    expect(openLedger(tmpLedgerPath())).toMatchObject({ ok: true });
  });
});

describe('RPC unavailable', () => {
  it('an unreadable balance blocks recovery and the position is not restored on unverified data', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    const pm = newPm();
    const r = await run(ledger, chain({ balanceError: new Error('503') }), pm);
    expect(r.status).toBe('BLOCKED');
    expect(r.blockers[0]).toMatchObject({ code: 'RPC_UNAVAILABLE', tokenMint: MINT_A });
    expect(outcomeOf(r)).toBe('NOT_RESTORED');
    expect(pm.getOpenPositions()).toHaveLength(0);
    expect(r.blockers.map((b) => b.code)).not.toContain('WALLET_SHORTFALL'); // a missing answer is not an empty wallet
  });

  it('a failed wallet scan blocks recovery', async () => {
    const r = await run(newLedger(tmpLedgerPath()), chain({ scanError: new Error('timeout') }));
    expect(r.status).toBe('BLOCKED');
    expect(r.blockers[0]).toMatchObject({ code: 'RPC_UNAVAILABLE', detail: expect.stringMatching(/scan failed/) });
  });

  it('a later pass with a working RPC completes and restores, and the gate opens', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    const gate = new RecoveryGate();
    const pm = newPm();
    await runStartupRecovery({ ledger, chain: chain({ balanceError: new Error('503') }), positions: pm, gate });
    expect(gate.buyGate().allowed).toBe(false);
    const retry = await runStartupRecovery({ ledger, chain: chain({ wallet: { [MINT_A]: { raw: 1000n } } }), positions: pm, gate, firstRun: false });
    expect(retry.report?.status).toBe('COMPLETE');
    expect(gate.buyGate().allowed).toBe(true);
    expect(pm.getOpenPositions()).toHaveLength(1);
  });

  it('if the reconciliation pass itself throws, the result is BLOCKED even though no order is unresolved', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    jest.spyOn(ledger, 'uncertain').mockImplementation(() => { throw new Error('ledger index exploded'); });
    const gate = new RecoveryGate();
    const res = await runStartupRecovery({ ledger, chain: chain({ wallet: { [MINT_A]: { raw: 1000n } } }), positions: newPm(), gate, firstRun: false });
    expect(res.report?.status).toBe('BLOCKED');
    expect(res.report?.blockers[0]).toMatchObject({ code: 'RECONCILIATION_FAILED', detail: 'ledger index exploded' });
    expect(gate.buyGate().allowed).toBe(false);
  });
});

describe('inconsistent wallet balances', () => {
  it('wallet holds less than the ledger says: BLOCKED, not restored, nothing sold or closed', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { raw: 1000n });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 400n } } }), pm);
    expect(r.status).toBe('BLOCKED');
    expect(r.blockers[0]).toMatchObject({ code: 'WALLET_SHORTFALL', detail: expect.stringMatching(/1000.*400/) });
    expect(pm.getOpenPositions()).toHaveLength(0);
    expect(ledger.trackedRemaining('pos-1')).toBe(1000n); // the ledger is not rewritten
  });

  it('no token account at all for a position the ledger says is held: shortfall', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    expect((await run(ledger, chain())).blockers[0].code).toBe('WALLET_SHORTFALL');
  });

  it.each([
    ['decimals', { raw: 1000n, decimals: 9 }],
    ['token program', { raw: 1000n, tokenProgram: TOKEN_2022_PROGRAM_ID }],
  ])('a different %s than the ledger recorded is a mismatch', async (_n, held) => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: held } }), pm);
    expect(r.blockers[0].code).toBe('WALLET_MISMATCH');
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('after a partial SELL the wallet must match the remainder, not the original quantity', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { raw: 1000n });
    sellOrder(ledger, { raw: 400n, end: 'VERIFIED' });
    expect((await run(ledger, chain({ wallet: { [MINT_A]: { raw: 400n } } }))).blockers[0].code).toBe('WALLET_SHORTFALL');
  });
});

describe('duplicate or unusable ledger entries', () => {
  it('one signature on two orders is a blocker and neither position is restored', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { pos: 'p1', mint: MINT_A, sig: 'SAME' });
    verifiedBuy(ledger, { pos: 'p2', mint: MINT_B, sig: 'SAME' });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1000n }, [MINT_B]: { raw: 1000n } } }), pm);
    expect(r.blockers.map((b) => b.code)).toContain('DUPLICATE_SIGNATURE');
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('two verified BUY records for one position are a blocker', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { pos: 'p1', raw: 500n });
    verifiedBuy(ledger, { pos: 'p1', raw: 500n });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1000n } } }), pm);
    expect(r.blockers[0].code).toBe('DUPLICATE_BUY_RECORD');
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('two open positions on one token are a blocker (one position per token is supported)', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { pos: 'p1', raw: 500n });
    verifiedBuy(ledger, { pos: 'p2', raw: 500n });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1000n } } }), pm);
    expect(r.blockers[0].code).toBe('MULTIPLE_POSITIONS_FOR_MINT');
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('a BUY with no recorded entry context cannot be rebuilt and blocks', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger, { context: null });
    const pm = newPm();
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1000n } } }), pm);
    expect(r.blockers[0].code).toBe('MISSING_ENTRY_CONTEXT');
    expect(pm.getOpenPositions()).toHaveLength(0);
  });

  it('a position manager that refuses is reported, not ignored', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    const sink: PositionSink = { hasPosition: () => false, hasPositionId: () => false, restorePosition: () => false };
    const r = await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1000n } } }), sink);
    expect(r.blockers[0].code).toBe('RESTORE_REFUSED');
  });

  it('an orphan write failure during recovery is a blocker', async () => {
    const ledger = newLedger(tmpLedgerPath(), { beforeRename: () => { throw new Error('disk full'); } });
    const r = await run(ledger, chain({ wallet: { [MINT_B]: { raw: 1n } } }));
    expect(r.blockers[0]).toMatchObject({ code: 'LEDGER_WRITE_FAILED' });
    expect(r.status).toBe('BLOCKED');
  });
});

describe('live BUYs are blocked until recovery completes', () => {
  const plan = (): ExecutionPlan => ({
    tokenCA: MINT_A, side: 'BUY', amountSOL: 0.5, strategy: 'IMMEDIATE', maxSlippageBps: 100, priority: 'MEDIUM',
    jitoProtection: false, forceJitoBundle: false, jitoTipLamports: 0, simulation: null,
  } as unknown as ExecutionPlan);
  const good: ExecutedBuy = { success: true, txSignature: 'SIG', fillAmountRaw: '12345', fillVerified: true, fillRatio: 1 };

  it('a closed gate stops the BUY before anything is written or sent', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const execute = jest.fn();
    const out = await runLiveBuy({ ledger, readMint: async () => mintInfo, execute, buyGate: new RecoveryGate().buyGate }, { positionId: 'p', tokenMint: MINT_A, plan: plan() });
    expect(out).toMatchObject({ kind: 'BLOCKED', code: 'RECOVERY_INCOMPLETE' });
    expect(execute).not.toHaveBeenCalled();
    expect(ledger.all()).toHaveLength(0);
  });

  it('after a COMPLETE pass the same BUY goes through and records its entry context and planned cost', async () => {
    const file = tmpLedgerPath();
    const ledger = newLedger(file);
    const gate = new RecoveryGate();
    gate.record(await run(ledger, chain()));
    const execute = async (p: ExecutionPlan) => { p.onSigned?.('SIG'); return good; };
    const out = await runLiveBuy({ ledger, readMint: async () => mintInfo, execute, buyGate: gate.buyGate }, { positionId: 'p', tokenMint: MINT_A, plan: plan(), entryContext: ctx() });
    expect(out.kind).toBe('FILLED');
    const stored = newLedger(file).all()[0];
    expect(stored.entryContext).toEqual(ctx());
    expect(stored.fill).toMatchObject({ tokenRaw: '12345', lamports: '500000000' });
  });

  it('a BLOCKED pass keeps the gate shut, with the reason', async () => {
    const ledger = newLedger(tmpLedgerPath());
    verifiedBuy(ledger);
    const gate = new RecoveryGate();
    gate.record(await run(ledger, chain({ wallet: { [MINT_A]: { raw: 1n } } })));
    const out = await runLiveBuy({ ledger, readMint: async () => mintInfo, execute: jest.fn(), buyGate: gate.buyGate }, { positionId: 'p2', tokenMint: MINT_B, plan: plan() });
    expect(out).toMatchObject({ kind: 'BLOCKED', code: 'RECOVERY_INCOMPLETE', reason: expect.stringMatching(/WALLET_SHORTFALL/) });
  });

  it('without a gate (older callers) behaviour is unchanged', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const execute = async (p: ExecutionPlan) => { p.onSigned?.('SIG'); return good; };
    expect((await runLiveBuy({ ledger, readMint: async () => mintInfo, execute }, { positionId: 'p', tokenMint: MINT_A, plan: plan() })).kind).toBe('FILLED');
  });
});

describe('entry information persisted for cost basis', () => {
  it('survives a restart exactly, and the BUY records the planned lamports', () => {
    const file = tmpLedgerPath();
    const l = newLedger(file);
    const e = beginBuy(l, { positionId: 'p', tokenMint: MINT_A, mintInfo, entryContext: ctx({ costBasisSOL: 0.123456789 }) });
    signedHook(l, e.id)('S');
    completeBuy(l, e.id, { success: true, txSignature: 'S', fillAmountRaw: '999', fillVerified: true, fillRatio: 1 });
    const back = newLedger(file).get(e.id)!;
    expect(back.entryContext?.costBasisSOL).toBe(0.123456789);
    expect(back.fill?.lamports).toBe('123456789');
  });

  it.each([
    ['zero cost', { costBasisSOL: 0 }],
    ['NaN price', { entryPriceSOL: NaN }],
    ['bad timestamp', { entryTimestamp: 'yesterday' }],
    ['stop-loss of 100%', { stopLossPct: 1 }],
    ['zero hold time', { maxHoldMs: 0 }],
  ])('an invalid context (%s) refuses the order before anything is signed', async (_n, bad) => {
    const ledger = newLedger(tmpLedgerPath());
    const execute = jest.fn();
    const out = await runLiveBuy({ ledger, readMint: async () => mintInfo, execute }, {
      positionId: 'p', tokenMint: MINT_A, entryContext: ctx(bad), plan: { tokenCA: MINT_A, side: 'BUY', amountSOL: 1, strategy: 'IMMEDIATE' } as unknown as ExecutionPlan,
    });
    expect(out).toMatchObject({ kind: 'BLOCKED', code: 'LEDGER_UNAVAILABLE' });
    expect(execute).not.toHaveBeenCalled();
    expect(ledger.all()).toHaveLength(0);
  });

  it('only a BUY may carry an entry context', () => {
    const l = newLedger(tmpLedgerPath());
    expect(() => l.begin({ kind: 'SELL', positionId: 'p', tokenMint: MINT_A, rawAmount: 1n, decimals: DEC, tokenProgram: TOKEN_PROGRAM_ID, entryContext: ctx() })).toThrow(LedgerError);
  });
});

describe('paper-mode regression', () => {
  const survival = { state: 'NORMAL', dailyPnLPct: 0, weeklyPnLPct: 0, consecutiveLosses: 0, sizeMultiplier: 1, highVarianceEnabled: true, message: '' } as SurvivalSnapshot;
  const signal = { tokenCA: 'T', source: 'AUTONOMOUS', triggerWallet: 'w', walletTier: 'A', walletPnL30d: 1, convictionSOL: 1, clusterWallets: [], clusterSize: 1, totalClusterSOL: 1, entryPriceSOL: 0.000001, timestamp: new Date(), slot: 1, score: 7, confidence: 0.8 } as unknown as TradeSignal;

  it('openTrade still opens, emits position:opened, counts the trade, rejects duplicates and closes', () => {
    const pm = new PositionManager({ ...pmConfig(), mode: 'PAPER' });
    expect(pm.openTrade(signal, survival)).toBe(true);
    expect(bus.emit).toHaveBeenCalledWith('position:opened', expect.objectContaining({ tokenCA: 'T', mode: 'PAPER' }));
    expect(pm.openTrade(signal, survival)).toBe(false);
    expect(pm.getStats().tradesToday).toBe(1);
    expect(pm.getOpenPositions()[0].restoredFromLedger).toBeUndefined();
    pm.emergencyCloseAll('halt');
    expect(pm.hasPosition('T')).toBe(false);
  });

  it('paper mode never opens the ledger, runs recovery or alters the BUY gate (index wiring)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8');
    expect(src).toMatch(/if \(!cfg\.isPaperMode && liveGate\.enabled && executionLedger && executionWallet\) \{\s*const ledger = executionLedger;/);
    expect(src).toMatch(/if \(!cfg\.isPaperMode && liveGate\.enabled\) \{\s*executionWallet = loadExecutionWallet/);
    expect(src).toMatch(/buyGate: recoveryGate\.buyGate/);
    expect((src.match(/runStartupRecovery\(/g) ?? []).length).toBe(1);
  });

  it('live execution is still disabled', () => {
    const gate = fs.readFileSync(path.join(__dirname, '..', 'src', 'execution', 'liveGate.ts'), 'utf8');
    expect(gate).toMatch(/LIVE_EXECUTION_SUPPORTED = false/);
  });
});

describe('createChainReader.listTokenBalances (wallet scan)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createChainReader } = require('../src/execution/chainReader');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PublicKey } = require('@solana/web3.js');
  const WALLET = '11111111111111111111111111111112';
  const MINT_X = 'So11111111111111111111111111111111111111112';
  const MINT_Y = 'SysvarRent111111111111111111111111111111111';
  const acct = (mint: unknown, amount: string, decimals: number, program: string) => ({
    account: { owner: new PublicKey(program), data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } },
  });
  const conn = (byProgram: Record<string, unknown[]> | Error) => ({
    getParsedTokenAccountsByOwner: jest.fn(async (_o: unknown, f: { programId: { toBase58(): string } }) => {
      if (byProgram instanceof Error) throw byProgram;
      return { value: byProgram[f.programId.toBase58()] ?? [] };
    }),
  });
  const reader = (c: unknown) => createChainReader({ ...(c as object), getSignatureStatuses: jest.fn(), getBlockHeight: jest.fn(), getParsedTransaction: jest.fn() }, WALLET);

  it('lists both token programs and sums several accounts of one mint without losing precision', async () => {
    const c = conn({
      [TOKEN_PROGRAM_ID]: [acct(MINT_X, '9007199254740993', 6, TOKEN_PROGRAM_ID), acct(MINT_X, '7', 6, TOKEN_PROGRAM_ID)],
      [TOKEN_2022_PROGRAM_ID]: [acct(MINT_Y, '5', 9, TOKEN_2022_PROGRAM_ID)],
    });
    const out = await reader(c).listTokenBalances();
    expect(out).toEqual([
      { mint: MINT_X, raw: 9_007_199_254_741_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID },
      { mint: MINT_Y, raw: 5n, decimals: 9, tokenProgram: TOKEN_2022_PROGRAM_ID },
    ]);
    expect(c.getParsedTokenAccountsByOwner).toHaveBeenCalledTimes(2);
  });

  it('throws on an RPC error, a malformed account or inconsistent decimals instead of returning a partial list', async () => {
    await expect(reader(conn(new Error('503'))).listTokenBalances()).rejects.toThrow('503');
    await expect(reader(conn({ [TOKEN_PROGRAM_ID]: [acct(undefined, '1', 6, TOKEN_PROGRAM_ID)] })).listTokenBalances()).rejects.toThrow(/without a mint/);
    await expect(reader(conn({ [TOKEN_PROGRAM_ID]: [acct(MINT_X, 'abc', 6, TOKEN_PROGRAM_ID)] })).listTokenBalances()).rejects.toThrow();
    await expect(reader(conn({ [TOKEN_PROGRAM_ID]: [acct(MINT_X, '1', 6, TOKEN_PROGRAM_ID), acct(MINT_X, '1', 9, TOKEN_PROGRAM_ID)] })).listTokenBalances()).rejects.toThrow(/inconsistent/);
  });

  it('an empty wallet is an empty list', async () => {
    expect(await reader(conn({})).listTokenBalances()).toEqual([]);
  });
});
