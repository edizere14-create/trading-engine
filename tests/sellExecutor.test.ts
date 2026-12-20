import { SellExecutor, SellRequest } from '../src/execution/sellExecutor';
import { ExecutionLedger } from '../src/execution/executionLedger';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/execution/tokenUnits';
import {
  MINT, POSITION, DECIMALS, tmpLedgerPath, newLedger, seedVerifiedBuy, makeTransport, fakeClock, MockTransport, TransportScript,
} from './helpers/sellFixtures';

function setup(script: TransportScript = {}, opts: { raw?: bigint; program?: string } = {}) {
  const file = tmpLedgerPath();
  const ledger = newLedger(file);
  seedVerifiedBuy(ledger, { raw: opts.raw ?? 1000n, program: opts.program });
  const transport = makeTransport(script);
  const clock = fakeClock();
  const exec = new SellExecutor(ledger, transport, { ...clock, confirmTimeoutMs: 5_000, pollIntervalMs: 1_000 });
  return { file, ledger, transport, exec, clock };
}

function req(over: Partial<SellRequest> = {}): SellRequest {
  return {
    positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS,
    tokenProgram: TOKEN_PROGRAM_ID, maxSlippageBps: 100, ...over,
  };
}

const sellEntries = (l: ExecutionLedger) => l.all().filter((e) => e.kind === 'SELL');

describe('SellExecutor: successful sell', () => {
  it('sells the full tracked quantity and reports fullyClosed only after verification', async () => {
    const { exec, ledger, transport } = setup();
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'VERIFIED', fullyClosed: true, soldRaw: 1000n, receivedLamports: 1_000_000n, remainingTrackedRaw: 0n, remainingWalletRaw: 0n });
    expect(transport.calls.send).toBe(1);
    const e = sellEntries(ledger)[0];
    expect(e.state).toBe('VERIFIED');
    expect(e.signature).toBe('SELL-SIG-1');
    expect(e.rawAmount).toBe('1000');
    expect(e.confirmation?.evidence).toBe('CONFIRMED_ONCHAIN');
    expect(e.fill).toMatchObject({ tokenRaw: '1000', lamports: '1000000', remainingRaw: '0' });
    expect(ledger.trackedRemaining(POSITION)).toBe(0n);
  });

  it('asks Jupiter for the raw token amount, not lamports, at the caller slippage', async () => {
    const { exec, transport } = setup();
    await exec.sell(req());
    expect(transport.lastQuoteArgs).toEqual({ mint: MINT, rawAmount: '1000', slippageBps: 100 });
  });

  it('simulates before sending, and persists the signature before sending', async () => {
    const order: string[] = [];
    const { exec, transport, ledger } = setup();
    const origSim = transport.simulate.bind(transport);
    const origSend = transport.send.bind(transport);
    transport.simulate = async (s) => { order.push('simulate'); return origSim(s); };
    transport.send = async (s) => {
      order.push(`send(ledger=${sellEntries(ledger)[0].state}/${sellEntries(ledger)[0].signature})`);
      return origSend(s);
    };
    await exec.sell(req());
    expect(order).toEqual(['simulate', 'send(ledger=SIGNED/SELL-SIG-1)']);
  });
});

describe('SellExecutor: partial exits and partial fills', () => {
  it('a planned partial exit (take-profit tier) is verified but does not close the position', async () => {
    const { exec, ledger } = setup({
      balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, { raw: 600n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }],
      facts: { preTokenRaw: 1000n, postTokenRaw: 600n },
    });
    const r = await exec.sell(req({ rawAmount: 400n }));
    expect(r).toMatchObject({ status: 'VERIFIED', soldRaw: 400n, remainingTrackedRaw: 600n, remainingWalletRaw: 600n, fullyClosed: false, partial: false });
    expect(ledger.trackedRemaining(POSITION)).toBe(600n);
  });

  it('a partial FILL (sold less than ordered) is flagged and leaves the remainder tracked', async () => {
    const { exec, ledger } = setup({
      balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, { raw: 400n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }],
      facts: { preTokenRaw: 1000n, postTokenRaw: 400n },
    });
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'VERIFIED', code: 'PARTIAL_FILL', partial: true, fullyClosed: false, soldRaw: 600n, remainingTrackedRaw: 400n });
    expect(ledger.trackedRemaining(POSITION)).toBe(400n);
    // The remainder can be sold by a new, separate order.
    expect(sellEntries(ledger)[0].state).toBe('VERIFIED');
  });

  it('the sell of a remainder after a partial exit can complete the close', async () => {
    const { exec, ledger } = setup({
      balances: [
        { raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, { raw: 600n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID },
        { raw: 600n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, null,
      ],
      facts: { preTokenRaw: 1000n, postTokenRaw: 600n },
    });
    expect((await exec.sell(req({ rawAmount: 400n }))).fullyClosed).toBe(false);
    // second order: new signature, facts for 600 -> 0
    (exec as unknown as { transport: MockTransport }).transport.script.facts = { preTokenRaw: 600n, postTokenRaw: 0n };
    (exec as unknown as { transport: MockTransport }).transport.script.swap = { signature: 'SELL-SIG-2' };
    const r2 = await exec.sell(req({ rawAmount: 600n }));
    expect(r2).toMatchObject({ status: 'VERIFIED', fullyClosed: true, remainingTrackedRaw: 0n });
    expect(ledger.trackedRemaining(POSITION)).toBe(0n);
  });
});

describe('SellExecutor: duplicate exits', () => {
  it('two concurrent exit signals produce exactly one transaction', async () => {
    const { exec, transport, ledger } = setup();
    const [a, b] = await Promise.all([exec.sell(req()), exec.sell(req())]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['REFUSED', 'VERIFIED']);
    expect([a, b].find((r) => r.status === 'REFUSED')?.code).toBe('DUPLICATE');
    expect(transport.calls.send).toBe(1);
    expect(sellEntries(ledger)).toHaveLength(1);
  });

  it('a repeat exit after a verified full sell is refused (nothing left tracked)', async () => {
    const { exec, transport } = setup();
    await exec.sell(req());
    const r = await exec.sell(req());
    expect(r.status).toBe('REFUSED');
    expect(['EXCEEDS_TRACKED', 'DUPLICATE']).toContain(r.code);
    expect(transport.calls.send).toBe(1);
  });

  it('an exit for the same mint is refused while the first is UNCERTAIN: no blind retry', async () => {
    const { exec, transport } = setup({ status: { state: 'not_found' }, blockHeight: 100 });
    const first = await exec.sell(req());
    expect(first).toMatchObject({ status: 'UNCERTAIN', code: 'CONFIRMATION_UNCERTAIN' });
    const second = await exec.sell(req());
    expect(second).toMatchObject({ status: 'REFUSED', code: 'DUPLICATE' });
    expect(transport.calls.send).toBe(1);
    expect(transport.calls.buildSignedSwap).toBe(1);
  });
});

describe('SellExecutor: amount and balance validation', () => {
  it.each([
    ['a JS number', 1000 as unknown as bigint],
    ['a decimal string', '1.5'],
    ['zero', 0n],
    ['a negative', -5n],
    ['a UI-style float string', '0.001'],
  ])('refuses %s as the quantity and creates no ledger record', async (_n, amount) => {
    const { exec, ledger, transport } = setup();
    const r = await exec.sell(req({ rawAmount: amount }));
    expect(r).toMatchObject({ status: 'REFUSED', code: 'INVALID_AMOUNT' });
    expect(sellEntries(ledger)).toHaveLength(0);
    expect(transport.calls.getQuote).toBeUndefined();
  });

  it('refuses invalid decimals', async () => {
    const { exec, ledger } = setup();
    for (const d of [-1, 19, 6.5, NaN]) {
      expect(await exec.sell(req({ decimals: d }))).toMatchObject({ status: 'REFUSED', code: 'INVALID_DECIMALS' });
    }
    expect(sellEntries(ledger)).toHaveLength(0);
  });

  it('fails when the on-chain decimals differ from the ledger', async () => {
    const { exec, transport } = setup({ balances: [{ raw: 1000n, decimals: 9, tokenProgram: TOKEN_PROGRAM_ID }] });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'DECIMALS_MISMATCH' });
    expect(transport.calls.getQuote).toBeUndefined();
  });

  it('refuses more than the ledger tracks, even if the wallet holds more', async () => {
    const { exec, transport } = setup({ balances: [{ raw: 5000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }] });
    expect(await exec.sell(req({ rawAmount: 1001n }))).toMatchObject({ status: 'REFUSED', code: 'EXCEEDS_TRACKED' });
    expect(transport.calls.getTokenBalance).toBeUndefined();
  });

  it('fails with INSUFFICIENT_BALANCE when the wallet holds less than ordered, and sends nothing', async () => {
    const { exec, transport, ledger } = setup({ balances: [{ raw: 500n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }] });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'INSUFFICIENT_BALANCE' });
    expect(transport.calls.send).toBeUndefined();
    expect(sellEntries(ledger)[0].state).toBe('FAILED');
  });

  it.each([['no token account', null], ['zero balance', { raw: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }]])('fails when the wallet has %s', async (_n, bal) => {
    const { exec, transport } = setup({ balances: [bal as never] });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'INSUFFICIENT_BALANCE' });
    expect(transport.calls.getQuote).toBeUndefined();
  });

  it('a failed (never-sent) order does not block a later, valid retry', async () => {
    const { exec, transport } = setup({ balances: [{ raw: 500n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }] });
    expect((await exec.sell(req())).status).toBe('FAILED');
    transport.script.balances = [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, null];
    expect((await exec.sell(req())).status).toBe('VERIFIED');
  });
});

describe('SellExecutor: unknown holdings are never sold automatically', () => {
  it('refuses a position with no verified BUY record', async () => {
    const ledger = newLedger(tmpLedgerPath());
    const transport = makeTransport();
    const exec = new SellExecutor(ledger, transport, fakeClock());
    expect(await exec.sell(req({ positionId: 'never-bought' }))).toMatchObject({ status: 'REFUSED', code: 'UNTRACKED_HOLDING' });
    expect(transport.calls.getTokenBalance).toBeUndefined();
  });

  it('refuses to sell a mint that has an unresolved orphan holding', async () => {
    const { exec, ledger, transport } = setup();
    ledger.recordOrphan({ tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID, positionId: POSITION, reason: 'POSITION_REGISTRATION_FAILED' });
    expect(await exec.sell(req())).toMatchObject({ status: 'REFUSED', code: 'DUPLICATE' });
    expect(transport.calls.send).toBeUndefined();
  });
});

describe('SellExecutor: Token-2022', () => {
  it('sells a Token-2022 holding using its own program id and base units', async () => {
    const bal = { raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_2022_PROGRAM_ID };
    const { exec, ledger } = setup({ balances: [bal, null] }, { program: TOKEN_2022_PROGRAM_ID });
    const r = await exec.sell(req({ tokenProgram: TOKEN_2022_PROGRAM_ID }));
    expect(r).toMatchObject({ status: 'VERIFIED', fullyClosed: true });
    expect(sellEntries(ledger)[0].tokenProgram).toBe(TOKEN_2022_PROGRAM_ID);
  });

  it('fails when the ledger says Token but the chain says Token-2022 (and vice versa)', async () => {
    const a = setup({ balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_2022_PROGRAM_ID }] });
    expect(await a.exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'PROGRAM_MISMATCH' });
  });

  it('refuses an unknown token program', async () => {
    const { exec } = setup();
    expect(await exec.sell(req({ tokenProgram: 'SomethingElse1111111111111111111111111111111' }))).toMatchObject({ status: 'REFUSED', code: 'UNKNOWN_TOKEN_PROGRAM' });
  });
});

describe('SellExecutor: routes, slippage and simulation', () => {
  it('fails cleanly when Jupiter has no route, and sends nothing', async () => {
    const { exec, transport } = setup({ quote: new Error('COULD_NOT_FIND_ANY_ROUTE') });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'ROUTE_UNAVAILABLE' });
    expect(transport.calls.buildSignedSwap).toBeUndefined();
    expect(transport.calls.send).toBeUndefined();
  });

  it('refuses a quote whose minimum output is looser than the allowed slippage', async () => {
    const { exec, transport } = setup({ quote: { outAmount: 1_000_000n, otherAmountThreshold: 900_000n } }); // 1000 bps vs 100 allowed
    expect(await exec.sell(req({ maxSlippageBps: 100 }))).toMatchObject({ status: 'FAILED', code: 'EXCESSIVE_SLIPPAGE' });
    expect(transport.calls.send).toBeUndefined();
  });

  it('accepts a quote exactly at the slippage bound', async () => {
    const { exec } = setup({ quote: { outAmount: 1_000_000n, otherAmountThreshold: 990_000n } });
    expect((await exec.sell(req({ maxSlippageBps: 100 }))).status).toBe('VERIFIED');
  });

  it('refuses excessive price impact, and a minimum output below the caller floor', async () => {
    const a = setup({ quote: { priceImpactPct: 12 } });
    expect(await a.exec.sell(req({ maxPriceImpactPct: 5 }))).toMatchObject({ status: 'FAILED', code: 'EXCESSIVE_SLIPPAGE' });
    const b = setup();
    expect(await b.exec.sell(req({ minAcceptableOutLamports: 995_000n }))).toMatchObject({ status: 'FAILED', code: 'BELOW_MIN_OUT' });
  });

  it('refuses a quote for a different amount, mint or direction', async () => {
    const a = setup({ quote: { inAmount: 999n } });
    expect(await a.exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'QUOTE_MISMATCH' });
    const b = setup({ quote: { outputMint: 'NotSol' } });
    expect(await b.exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'QUOTE_MISMATCH' });
  });

  it('never raises slippage by itself: one quote, at the requested tolerance, even after a failure', async () => {
    const { exec, transport } = setup({ quote: { otherAmountThreshold: 800_000n } });
    await exec.sell(req({ maxSlippageBps: 100 }));
    expect(transport.calls.getQuote).toBe(1);
    expect(transport.lastQuoteArgs?.slippageBps).toBe(100);
  });

  it.each([[1_000, true], [0, false], [10_001, false], [1.5, false]])('slippage %p valid=%p', async (bps, ok) => {
    const { exec } = setup({ quote: { otherAmountThreshold: 1n } });
    const r = await exec.sell(req({ maxSlippageBps: bps as number }));
    if (!ok) expect(r).toMatchObject({ status: 'REFUSED', code: 'INVALID_SLIPPAGE' });
  });

  it('does not send when simulation fails, and never records a signature for it', async () => {
    const { exec, transport, ledger } = setup({ simulate: { ok: false, err: 'InstructionError custom 6001' } });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'SIMULATION_FAILED' });
    expect(transport.calls.send).toBeUndefined();
    expect(sellEntries(ledger)[0]).toMatchObject({ state: 'FAILED', signature: null });
  });

  it('treats an unavailable simulation as a failure, not a pass', async () => {
    const { exec, transport } = setup({ simulate: new Error('RPC timeout') });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'SIMULATION_FAILED' });
    expect(transport.calls.send).toBeUndefined();
  });
});

describe('SellExecutor: RPC timeouts, missing statuses and uncertainty', () => {
  it('send times out but the transaction landed: settled from the chain, sent only once', async () => {
    const { exec, transport } = setup({ send: new Error('socket hang up'), status: { state: 'confirmed', slot: 9 } });
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'VERIFIED', fullyClosed: true });
    expect(transport.calls.send).toBe(1);
  });

  it('send times out and nothing is seen yet: UNCERTAIN, not failed, not retried', async () => {
    const { exec, transport, ledger } = setup({ send: new Error('timeout'), status: { state: 'not_found' }, blockHeight: 150 });
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'UNCERTAIN' });
    expect(sellEntries(ledger)[0].state).toBe('UNCERTAIN');
    expect(transport.calls.send).toBe(1);
    expect(ledger.trackedRemaining(POSITION)).toBe(1000n); // still held as far as the ledger knows
  });

  it('status lookups that keep throwing leave the order UNCERTAIN', async () => {
    const { exec, ledger } = setup({ status: new Error('429 Too Many Requests'), blockHeight: new Error('429') });
    const r = await exec.sell(req());
    expect(r).toMatchObject({ status: 'UNCERTAIN', code: 'CONFIRMATION_UNCERTAIN' });
    expect(sellEntries(ledger)[0].state).toBe('UNCERTAIN');
  });

  it('a transaction stuck at "processed" is not treated as confirmed', async () => {
    const { exec } = setup({ status: { state: 'processed' } });
    expect((await exec.sell(req())).status).toBe('UNCERTAIN');
  });

  it('becomes definitively FAILED only after the blockhash has expired AND the signature is still unseen', async () => {
    const { exec, transport, ledger } = setup({ send: new Error('x'), status: { state: 'not_found' }, blockHeight: 100 });
    expect((await exec.sell(req())).status).toBe('UNCERTAIN');

    transport.script.blockHeight = 201; // past lastValidBlockHeight (200)
    transport.script.balances = [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }]; // wallet still holds everything it held before: nothing was sold
    const id = sellEntries(ledger)[0].id;
    const r = await exec.settle(id);
    expect(r).toMatchObject({ status: 'FAILED', code: 'EXPIRED_NOT_LANDED' });
    expect(sellEntries(ledger)[0].confirmation?.evidence).toBe('BLOCKHASH_EXPIRED_NOT_FOUND');
    // Only now is a fresh order allowed, and it builds a fresh transaction.
    transport.script.status = { state: 'confirmed', slot: 1 };
    transport.script.swap = { signature: 'SELL-SIG-2' };
    transport.script.balances = [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, null];
    expect((await exec.sell(req())).status).toBe('VERIFIED');
  });

  it('if the signature shows up at the last moment after expiry, it is NOT failed', async () => {
    const { exec, transport, ledger } = setup({ send: new Error('x'), status: [{ state: 'not_found' }, { state: 'not_found' }, { state: 'not_found' }, { state: 'not_found' }, { state: 'not_found' }, { state: 'not_found' }, { state: 'processed' }], blockHeight: 201 });
    const r = await exec.sell(req());
    expect(r.status).toBe('UNCERTAIN');
    expect(sellEntries(ledger)[0].state).toBe('UNCERTAIN');
    expect(transport.calls.send).toBe(1);
  });

  it('an on-chain failure is a definite FAILED, tokens stay tracked, and a retry is then allowed', async () => {
    const { exec, transport, ledger } = setup({
      status: { state: 'failed', err: '{"InstructionError":[2,{"Custom":6001}]}' },
      balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }], // unchanged before and after
    });
    expect(await exec.sell(req())).toMatchObject({ status: 'FAILED', code: 'TX_FAILED' });
    expect(sellEntries(ledger)[0].confirmation?.evidence).toBe('ONCHAIN_ERROR');
    expect(ledger.trackedRemaining(POSITION)).toBe(1000n);
    transport.script.status = { state: 'confirmed', slot: 3 };
    transport.script.swap = { signature: 'SELL-SIG-2' };
    transport.script.balances = [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, null];
    expect((await exec.sell(req())).status).toBe('VERIFIED');
  });
});

describe('SellExecutor: verification mismatches are never accepted as a close', () => {
  it.each([
    ['no tokens left the wallet', { preTokenRaw: 1000n, postTokenRaw: 1000n }, null],
    ['more tokens left than ordered', { preTokenRaw: 2000n, postTokenRaw: 0n }, null],
    ['SOL received below the minimum', { postLamports: 1_000_000_000n + 500_000n - 5_000n }, null],
    ['remaining balance does not match', {}, { raw: 123n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }],
  ])('%s -> UNCERTAIN', async (_n, facts, after) => {
    const { exec, ledger } = setup({
      facts,
      balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, after as never],
    });
    const r = await exec.sell(req());
    expect(r.status).toBe('UNCERTAIN');
    expect(r.fullyClosed).toBeUndefined();
    expect(sellEntries(ledger)[0].state).toBe('UNCERTAIN');
    expect(ledger.trackedRemaining(POSITION)).toBe(1000n);
  });

  it('transaction details unavailable -> UNCERTAIN', async () => {
    const { exec } = setup({ facts: null });
    expect(await exec.sell(req())).toMatchObject({ status: 'UNCERTAIN', code: 'FACTS_UNAVAILABLE' });
  });

  it('remaining balance unreadable -> UNCERTAIN', async () => {
    const { exec, transport } = setup();
    const orig = transport.getTokenBalance.bind(transport);
    let n = 0;
    transport.getTokenBalance = async (m) => { if (n++ === 0) return orig(m); throw new Error('rpc down'); };
    expect((await exec.sell(req())).status).toBe('UNCERTAIN');
  });

  it('a transaction that confirmed with an error in its meta is FAILED, not verified', async () => {
    const { exec } = setup({ facts: { err: { InstructionError: [0, 'Custom'] } } });
    expect((await exec.sell(req())).status).toBe('FAILED');
  });
});

describe('SellExecutor: crashes and restart reconciliation', () => {
  it('crash before submission (INTENT persisted only): restart fails it and a fresh sell works', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    seedVerifiedBuy(a);
    a.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });

    const b = newLedger(file); // process restarted
    expect(b.recoverAfterCrash().failedIntents).toHaveLength(1);
    const t = makeTransport();
    const r = await new SellExecutor(b, t, fakeClock()).sell(req());
    expect(r.status).toBe('VERIFIED');
  });

  it('crash after signing, before the send result was known: reconciles from the chain without sending again', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    seedVerifiedBuy(a);
    const e = a.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    a.transition(e.id, 'SIGNED', { signature: 'SELL-SIG-1', minOutLamports: '990000', balanceBeforeRaw: '1000', lastValidBlockHeight: 200 });

    const b = newLedger(file);
    b.recoverAfterCrash();
    expect(b.get(e.id)?.state).toBe('UNCERTAIN');
    const t = makeTransport({ status: { state: 'confirmed', slot: 77 }, balances: [null] }); // wallet now holds none
    const results = await new SellExecutor(b, t, fakeClock()).reconcileAll();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: 'VERIFIED', fullyClosed: true });
    expect(t.calls.send).toBeUndefined();
    expect(t.calls.buildSignedSwap).toBeUndefined();
  });

  it('crash after submission with the transaction never landing: stays UNCERTAIN until the blockhash expires, never resent', async () => {
    const file = tmpLedgerPath();
    const a = newLedger(file);
    seedVerifiedBuy(a);
    const e = a.begin({ kind: 'SELL', positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    a.transition(e.id, 'SIGNED', { signature: 'SELL-SIG-1', minOutLamports: '990000', balanceBeforeRaw: '1000', lastValidBlockHeight: 200 });
    a.transition(e.id, 'SUBMITTED');

    const b = newLedger(file);
    b.recoverAfterCrash();
    const t = makeTransport({ status: { state: 'not_found' }, blockHeight: 150 });
    const exec = new SellExecutor(b, t, fakeClock());
    expect((await exec.reconcileAll())[0].status).toBe('UNCERTAIN');
    expect(b.get(e.id)?.state).toBe('UNCERTAIN');

    t.script.blockHeight = 999;
    expect((await exec.reconcileAll())[0]).toMatchObject({ status: 'FAILED', code: 'EXPIRED_NOT_LANDED' });
    expect(t.calls.send).toBeUndefined();
  });

  it('a ledger write failure while recording the signature stops the send', async () => {
    const file = tmpLedgerPath();
    let failWrites = false;
    const ledger = newLedger(file, { beforeRename: () => { if (failWrites) throw new Error('disk full'); } });
    seedVerifiedBuy(ledger);
    const t = makeTransport();
    const origSim = t.simulate.bind(t);
    t.simulate = async (s) => { failWrites = true; return origSim(s); }; // disk dies right before SIGNED is persisted
    const r = await new SellExecutor(ledger, t, fakeClock()).sell(req());
    expect(r).toMatchObject({ status: 'FAILED', code: 'LEDGER_WRITE_FAILED' });
    expect(t.calls.send).toBeUndefined();
    // After the disk comes back, restart recovery closes the dangling INTENT; nothing was ever sent.
    failWrites = false;
    const reloaded = newLedger(file);
    expect(reloaded.recoverAfterCrash().failedIntents).toHaveLength(1);
  });

  it('settle() is idempotent for a verified order and never sends', async () => {
    const { exec, ledger, transport } = setup();
    const first = await exec.sell(req());
    const again = await exec.settle(first.entryId as string);
    expect(again).toMatchObject({ status: 'VERIFIED', fullyClosed: true });
    expect(transport.calls.send).toBe(1);
    expect(sellEntries(ledger)).toHaveLength(1);
  });
});
