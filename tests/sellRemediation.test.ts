import * as fs from 'fs';
import { SellExecutor, SellRequest, minAcceptableOut } from '../src/execution/sellExecutor';
import { verifySellFill } from '../src/execution/sellVerifier';
import { TOKEN_PROGRAM_ID } from '../src/execution/tokenUnits';
import {
  MINT, POSITION, DECIMALS, tmpLedgerPath, newLedger, seedVerifiedBuy, signSell, makeTransport, fakeClock, TransportScript,
} from './helpers/sellFixtures';

const HOLD = (raw: bigint) => ({ raw, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });

function setup(script: TransportScript = {}, opts: { raw?: bigint; allowance?: bigint } = {}) {
  const file = tmpLedgerPath();
  const ledger = newLedger(file);
  seedVerifiedBuy(ledger, { raw: opts.raw ?? 1000n });
  const transport = makeTransport(script);
  const exec = new SellExecutor(ledger, transport, { ...fakeClock(), confirmTimeoutMs: 5_000, pollIntervalMs: 1_000, simulationFeeAllowanceLamports: opts.allowance });
  return { file, ledger, transport, exec };
}
const req = (o: Partial<SellRequest> = {}): SellRequest => ({
  positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID, maxSlippageBps: 100, ...o,
});
const sells = (l: ReturnType<typeof newLedger>) => l.all().filter((e) => e.kind === 'SELL');

describe('D2: slippage bound uses integer floor, not a rounded-up bound', () => {
  it('computes floor(out * (10000 - bps) / 10000)', () => {
    expect(minAcceptableOut(1_000_000n, 100)).toBe(990_000n);
    expect(minAcceptableOut(1_000_001n, 100)).toBe(990_000n); // 990000.99 -> 990000 (the old code demanded 990001)
    expect(minAcceptableOut(999_999n, 100)).toBe(989_999n);   // 989999.01
    expect(minAcceptableOut(1n, 100)).toBe(0n);
    expect(minAcceptableOut(10_000n, 1)).toBe(9_999n);
    expect(minAcceptableOut(10_000n, 9_999)).toBe(1n);
  });

  it('a threshold that is exactly the floor is accepted; one lamport lower is refused (non-round amounts)', async () => {
    for (const [out, bps] of [[1_000_001n, 100], [999_999n, 100], [123_456_789n, 37], [7_777_777n, 250], [1_999_999n, 1], [5_000_003n, 1_000]] as const) {
      const floor = minAcceptableOut(out, bps);
      const ok = setup({ quote: { outAmount: out, otherAmountThreshold: floor }, simulateOutcome: { lamportDelta: floor } });
      await ok.exec.sell(req({ maxSlippageBps: bps }));
      // accepted = the swap was built and sent; the exact floor is the boundary
      expect({ out, bps, built: ok.transport.calls.buildSignedSwap, sent: ok.transport.calls.send }).toEqual({ out, bps, built: 1, sent: 1 });

      const bad = setup({ quote: { outAmount: out, otherAmountThreshold: floor - 1n } });
      const r = await bad.exec.sell(req({ maxSlippageBps: bps }));
      expect({ out, bps, code: r.code }).toEqual({ out, bps, code: 'EXCESSIVE_SLIPPAGE' });
      expect(bad.transport.calls.send).toBeUndefined();
    }
  });

  it('boundary sweep: for many outputs and tolerances, floor is the exact accept/refuse boundary', async () => {
    let checked = 0;
    for (const bps of [1, 10, 50, 100, 333, 1_000, 5_000, 9_999]) {
      for (let out = 1_000_000n; out < 1_000_000n + 25n; out++) {
        const floor = minAcceptableOut(out, bps);
        if (floor <= 0n) continue;
        const a = setup({ quote: { outAmount: out, otherAmountThreshold: floor }, simulateOutcome: { lamportDelta: floor } });
        await a.exec.sell(req({ maxSlippageBps: bps }));
        expect(a.transport.calls.buildSignedSwap).toBe(1);
        const b = setup({ quote: { outAmount: out, otherAmountThreshold: floor - 1n } });
        expect((await b.exec.sell(req({ maxSlippageBps: bps }))).code).toBe('EXCESSIVE_SLIPPAGE');
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(150);
  });

  it('never raises slippage: one quote at the requested tolerance, even when it is refused', async () => {
    const { exec, transport } = setup({ quote: { outAmount: 1_000_001n, otherAmountThreshold: 500_000n } });
    await exec.sell(req({ maxSlippageBps: 100 }));
    expect(transport.calls.getQuote).toBe(1);
    expect(transport.lastQuoteArgs?.slippageBps).toBe(100);
  });
});

describe('D4: a failure is only accepted with wallet-balance evidence', () => {
  it('status says failed but the wallet balance dropped: stays UNCERTAIN', async () => {
    const { exec, ledger, transport } = setup({ status: { state: 'failed', err: 'x' }, balances: [HOLD(1000n), HOLD(0n)] });
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'UNCERTAIN', code: 'FAILED_NEEDS_BALANCE_EVIDENCE' });
    expect(sells(ledger)[0].state).toBe('UNCERTAIN');
    expect(await exec.sell(req())).toMatchObject({ status: 'REFUSED', code: 'DUPLICATE' });
    expect(transport.calls.send).toBe(1);
  });

  it('status says failed but the balance cannot be read: stays UNCERTAIN', async () => {
    const { exec, transport, ledger } = setup({ status: { state: 'failed', err: 'x' } });
    const orig = transport.getTokenBalance.bind(transport);
    let n = 0;
    transport.getTokenBalance = async (m) => { if (n++ === 0) return orig(m); throw new Error('rpc 503'); };
    expect((await exec.sell(req())).code).toBe('FAILED_NEEDS_BALANCE_EVIDENCE');
    expect(sells(ledger)[0].state).toBe('UNCERTAIN');
  });

  it('expired + unseen but the wallet balance changed: NOT failed, an unseen sale may have happened', async () => {
    const { exec, ledger, transport } = setup({ send: new Error('x'), status: { state: 'not_found' }, blockHeight: 100 });
    await exec.sell(req());
    transport.script.blockHeight = 999;
    transport.script.balances = [HOLD(400n)];
    const r = await exec.settle(sells(ledger)[0].id);
    expect(r).toMatchObject({ status: 'UNCERTAIN', code: 'FAILED_NEEDS_BALANCE_EVIDENCE' });
    expect(sells(ledger)[0].state).toBe('UNCERTAIN');
  });

  it('an unreadable balance never unlocks an expired order', async () => {
    const { exec, ledger, transport } = setup({ send: new Error('x'), status: { state: 'not_found' }, blockHeight: 100 });
    await exec.sell(req());
    transport.script.blockHeight = 999;
    transport.getTokenBalance = async () => { throw new Error('timeout'); };
    expect((await exec.settle(sells(ledger)[0].id)).status).toBe('UNCERTAIN');
    expect(sells(ledger)[0].state).toBe('UNCERTAIN');
  });

  it('once the same evidence is consistent, the order resolves and a retry is allowed', async () => {
    const { exec, ledger, transport } = setup({ status: { state: 'failed', err: 'x' }, balances: [HOLD(1000n), HOLD(0n)] });
    await exec.sell(req());
    transport.script.balances = [HOLD(1000n)]; // balance read again: nothing was sold
    const r = await exec.settle(sells(ledger)[0].id);
    expect(r).toMatchObject({ status: 'FAILED', code: 'TX_FAILED' });
    expect(sells(ledger)[0].confirmation?.evidence).toBe('ONCHAIN_ERROR');
  });

  it('restart: an UNCERTAIN SELL that actually landed is verified from the chain, never resent', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    seedVerifiedBuy(a);
    const e = a.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    signSell(a, e.id);
    a.transition(e.id, 'SUBMITTED');

    const b = newLedger(file);
    b.recoverAfterCrash();
    const t = makeTransport({ status: { state: 'confirmed', slot: 5 }, balances: [null] });
    const [r] = await new SellExecutor(b, t, fakeClock()).reconcileAll();
    expect(r).toMatchObject({ status: 'VERIFIED', fullyClosed: true });
    expect(t.calls.send).toBeUndefined();
  });
});

describe('D6: a full close is judged on quantities attributable to the position', () => {
  it('closes even though the wallet holds unrelated dust of the same mint', async () => {
    const { exec, ledger } = setup({ balances: [HOLD(1005n), HOLD(5n)], facts: { preTokenRaw: 1005n, postTokenRaw: 5n } });
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'VERIFIED', fullyClosed: true, remainingTrackedRaw: 0n, remainingWalletRaw: 5n, untrackedResidualRaw: 5n });
    expect(ledger.trackedRemaining(POSITION)).toBe(0n);
  });

  it('does NOT close while the ledger still tracks quantity for the position', async () => {
    const { exec } = setup({ balances: [HOLD(1000n), HOLD(600n)], facts: { preTokenRaw: 1000n, postTokenRaw: 600n } });
    expect(await exec.sell(req({ rawAmount: 400n }))).toMatchObject({ status: 'VERIFIED', fullyClosed: false, remainingTrackedRaw: 600n });
  });

  it('does NOT close after a partial fill even if the wallet is empty of everything else', async () => {
    const { exec } = setup({ balances: [HOLD(1000n), HOLD(400n)], facts: { preTokenRaw: 1000n, postTokenRaw: 400n } });
    expect(await exec.sell(req())).toMatchObject({ code: 'PARTIAL_FILL', fullyClosed: false });
  });

  it('a wallet balance that is not explained by the sale is still never accepted silently', async () => {
    // wallet held 1005, sale took 1000, but 500 remain: consistent arithmetic fails -> UNCERTAIN
    const { exec } = setup({ balances: [HOLD(1005n), HOLD(500n)], facts: { preTokenRaw: 1005n, postTokenRaw: 5n } });
    expect((await exec.sell(req())).status).toBe('UNCERTAIN');
  });
});

describe('P1: the signed swap is checked against its quote before anything is sent', () => {
  it('refuses when the simulation returns no wallet changes (cannot be verified)', async () => {
    const { exec, transport, ledger } = setup({ simulateOutcome: null });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'SIMULATION_UNVERIFIABLE' });
    expect(transport.calls.send).toBeUndefined();
    expect(sells(ledger)[0]).toMatchObject({ state: 'FAILED', signature: null });
  });

  it.each([[999n], [1001n], [0n]])('refuses a swap that would move %s token units instead of 1000', async (moved) => {
    const { exec, transport } = setup({ simulateOutcome: { tokenDeltaRaw: -moved } });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'SWAP_QUOTE_MISMATCH' });
    expect(transport.calls.send).toBeUndefined();
  });

  it('refuses a swap that moves tokens the wrong way', async () => {
    const { exec } = setup({ simulateOutcome: { tokenDeltaRaw: 1000n } });
    expect((await exec.sell(req())).code).toBe('SWAP_QUOTE_MISMATCH');
  });

  it('SOL bound: minimum 990_000 with a 200_000 allowance accepts 790_000 and refuses 789_999', async () => {
    const ok = setup({ simulateOutcome: { lamportDelta: 790_000n } });
    await ok.exec.sell(req());
    expect(ok.transport.calls.send).toBe(1);
    const bad = setup({ simulateOutcome: { lamportDelta: 789_999n } });
    expect(await bad.exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'SWAP_QUOTE_MISMATCH' });
    expect(bad.transport.calls.send).toBeUndefined();
  });

  it('a swap that would pay far less than the quote guarantees is refused', async () => {
    const { exec, transport } = setup({ simulateOutcome: { lamportDelta: 10_000n } });
    expect((await exec.sell(req())).code).toBe('SWAP_QUOTE_MISMATCH');
    expect(transport.calls.send).toBeUndefined();
  });

  it('the allowance is configurable and defaults to a bounded value', async () => {
    const tight = setup({ simulateOutcome: { lamportDelta: 980_000n } }, { allowance: 0n });
    expect((await tight.exec.sell(req())).code).toBe('SWAP_QUOTE_MISMATCH'); // 980_000 < 990_000, no allowance
  });

  it('simulation unavailable or failed still blocks sending', async () => {
    expect((await setup({ simulate: new Error('rpc') }).exec.sell(req())).code).toBe('SIMULATION_FAILED');
    expect((await setup({ simulate: { ok: false, err: 'x' } }).exec.sell(req())).code).toBe('SIMULATION_FAILED');
  });
});

describe('P6: missing minimum-output data is never accepted as zero', () => {
  function tamper(file: string, mutate: (e: Record<string, unknown>) => void) {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const e of Object.values(json.entries) as Array<Record<string, unknown>>) if (e.kind === 'SELL') mutate(e);
    fs.writeFileSync(file, JSON.stringify(json));
  }

  async function confirmedSellWith(mutate: (e: Record<string, unknown>) => void) {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    seedVerifiedBuy(a);
    const e = a.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    signSell(a, e.id);
    a.transition(e.id, 'SUBMITTED');
    tamper(file, mutate);
    const b = newLedger(file);
    b.recoverAfterCrash();
    const t = makeTransport({ status: { state: 'confirmed', slot: 1 }, balances: [null] });
    const r = await new SellExecutor(b, t, fakeClock()).settle(e.id);
    return { r, entry: b.get(e.id), t };
  }

  it.each([
    ['null', (e: Record<string, unknown>) => { e.minOutLamports = null; }],
    ['"0"', (e: Record<string, unknown>) => { e.minOutLamports = '0'; }],
    ['empty', (e: Record<string, unknown>) => { e.minOutLamports = ''; }],
  ])('minimum output %s on a confirmed SELL -> UNCERTAIN, never VERIFIED', async (_n, mutate) => {
    const { r, entry } = await confirmedSellWith(mutate);
    expect(r).toMatchObject({ status: 'UNCERTAIN', code: 'MISSING_MIN_OUT' });
    expect(entry?.state).toBe('UNCERTAIN');
  });

  it('a missing pre-order balance on a confirmed SELL -> UNCERTAIN', async () => {
    const { r } = await confirmedSellWith((e) => { e.balanceBeforeRaw = null; });
    expect(r).toMatchObject({ status: 'UNCERTAIN', code: 'MISSING_BALANCE_BEFORE' });
  });

  it('a failure is NOT accepted when the pre-order balance was never recorded', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    seedVerifiedBuy(a);
    const e = a.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    signSell(a, e.id);
    a.transition(e.id, 'SUBMITTED');
    tamper(file, (x) => { x.balanceBeforeRaw = null; });
    const b = newLedger(file);
    b.recoverAfterCrash();
    const t = makeTransport({ status: { state: 'failed', err: 'x' }, balances: [HOLD(1000n)] });
    const r = await new SellExecutor(b, t, fakeClock()).settle(e.id);
    expect(r).toMatchObject({ status: 'UNCERTAIN', code: 'FAILED_NEEDS_BALANCE_EVIDENCE' });
    expect(b.get(e.id)?.state).toBe('UNCERTAIN');
  });

  it('the verifier itself refuses a zero minimum', () => {
    const v = verifySellFill({
      facts: { err: null, feeLamports: 5_000n, preLamports: 1n, postLamports: 1_000_000n, preTokenRaw: 1000n, postTokenRaw: 0n },
      requestedRaw: 1000n, minOutLamports: 0n, balanceBeforeRaw: 1000n, remainingRaw: 0n,
    });
    expect(v.outcome).toBe('MISMATCH');
    expect(v.reasons.join()).toMatch(/minimum output/);
  });
});
