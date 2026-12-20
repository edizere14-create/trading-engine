import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ExecutionLedger, LedgerOptions } from '../../src/execution/executionLedger';
import { SellTransport, SellQuote, SignedSwap, SignatureStatus, SimulatedOutcome, WSOL_MINT } from '../../src/execution/sellExecutor';
import { SellTxFacts } from '../../src/execution/sellVerifier';
import { TOKEN_PROGRAM_ID } from '../../src/execution/tokenUnits';

export const MINT = 'MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const POSITION = 'pos-1';
export const DECIMALS = 6;

export function tmpLedgerPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'));
  return path.join(dir, 'executionLedger.json');
}

export function newLedger(file: string, opts: LedgerOptions = {}): ExecutionLedger {
  return new ExecutionLedger(file, opts);
}

/** Put a verified BUY of `raw` base units in the ledger, as a real BUY would leave it. */
export function seedVerifiedBuy(
  ledger: ExecutionLedger,
  opts: { positionId?: string; mint?: string; raw?: bigint; program?: string; decimals?: number } = {}
): string {
  const e = ledger.begin({
    kind: 'BUY',
    positionId: opts.positionId ?? POSITION,
    tokenMint: opts.mint ?? MINT,
    rawAmount: 0n,
    decimals: opts.decimals ?? DECIMALS,
    tokenProgram: opts.program ?? TOKEN_PROGRAM_ID,
  });
  ledger.transition(e.id, 'SIGNED', { signature: `buy-sig-${e.id}` });
  ledger.transition(e.id, 'SUBMITTED');
  ledger.transition(e.id, 'CONFIRMED', {
    confirmation: { evidence: 'CONFIRMED_ONCHAIN', status: 'confirmed', checkedAt: new Date().toISOString() },
  });
  ledger.transition(e.id, 'VERIFIED', { fill: { tokenRaw: (opts.raw ?? 1000n).toString(), lamports: '0' } });
  return e.id;
}

export interface TransportScript {
  balances?: Array<{ raw: bigint; decimals: number; tokenProgram: string } | null>; // consumed in order; last repeats
  quote?: Partial<SellQuote> | Error;
  swap?: Partial<SignedSwap>;
  simulate?: { ok: boolean; err?: string; outcome?: SimulatedOutcome } | Error;
  /** Overrides the simulated wallet changes; null = the simulation returns none. */
  simulateOutcome?: Partial<SimulatedOutcome> | null;
  send?: 'ok' | Error;
  status?: SignatureStatus | Error | Array<SignatureStatus | Error>; // array = consumed in order, last repeats
  blockHeight?: number | Error;
  facts?: Partial<SellTxFacts> | null;
}

export interface MockTransport extends SellTransport {
  calls: Record<string, number>;
  lastQuoteArgs?: { mint: string; rawAmount: string; slippageBps: number };
  script: TransportScript;
}

/**
 * A scriptable transport. Defaults describe a clean full sell of whatever raw
 * amount is ordered: wallet holds 1000, route pays 1_000_000 lamports with a
 * 100 bps floor of 990_000, and the chain shows all tokens leaving the wallet.
 */
export function makeTransport(script: TransportScript = {}): MockTransport {
  const calls: Record<string, number> = {};
  const hit = (n: string) => { calls[n] = (calls[n] ?? 0) + 1; };
  let balanceIdx = 0;
  let balanceList: unknown = undefined;
  let statusIdx = 0;

  const t: MockTransport = {
    calls,
    script,
    async getTokenBalance() {
      hit('getTokenBalance');
      if (balanceList !== script.balances) { balanceList = script.balances; balanceIdx = 0; } // new script = fresh cursor
      const list = script.balances ?? [
        { raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID },
        null,
      ];
      const v = list[Math.min(balanceIdx, list.length - 1)];
      balanceIdx++;
      return v;
    },
    async getQuote(p) {
      hit('getQuote');
      t.lastQuoteArgs = p;
      if (script.quote instanceof Error) throw script.quote;
      return {
        inputMint: p.mint,
        outputMint: WSOL_MINT,
        inAmount: BigInt(p.rawAmount),
        outAmount: 1_000_000n,
        otherAmountThreshold: 990_000n,
        priceImpactPct: 0.5,
        ...(script.quote ?? {}),
      };
    },
    async buildSignedSwap() {
      hit('buildSignedSwap');
      return { signature: 'SELL-SIG-1', serialized: new Uint8Array([1, 2, 3]), lastValidBlockHeight: 200, ...(script.swap ?? {}) };
    },
    async simulate() {
      hit('simulate');
      if (script.simulate instanceof Error) throw script.simulate;
      if (script.simulate) return script.simulate;
      if (script.simulateOutcome === null) return { ok: true };
      return {
        ok: true,
        outcome: {
          tokenDeltaRaw: -BigInt(t.lastQuoteArgs?.rawAmount ?? '0'),
          lamportDelta: 1_000_000n,
          ...(script.simulateOutcome ?? {}),
        },
      };
    },
    async send(swap) {
      hit('send');
      if (script.send instanceof Error) throw script.send;
      return swap.signature;
    },
    async getSignatureStatus() {
      hit('getSignatureStatus');
      const s = script.status ?? { state: 'confirmed' as const, slot: 55 };
      const pick = Array.isArray(s) ? s[Math.min(statusIdx++, s.length - 1)] : s;
      if (pick instanceof Error) throw pick;
      return pick;
    },
    async getBlockHeight() {
      hit('getBlockHeight');
      if (script.blockHeight instanceof Error) throw script.blockHeight;
      return script.blockHeight ?? 100;
    },
    async getSellFacts() {
      hit('getSellFacts');
      if (script.facts === null) return null;
      return {
        err: null,
        feeLamports: 5_000n,
        preLamports: 1_000_000_000n,
        postLamports: 1_000_000_000n + 1_000_000n - 5_000n, // +1_000_000 received, fee paid
        preTokenRaw: 1000n,
        postTokenRaw: 0n,
        slot: 55,
        ...(script.facts ?? {}),
      };
    },
  };
  return t;
}

/** A clock that only moves when the executor sleeps, so timeouts are instant and deterministic. */
export function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms; },
  };
}

/** Move a SELL intent to SIGNED with the evidence the ledger now demands. */
export function signSell(ledger: ExecutionLedger, id: string, signature = 'SELL-SIG-1') {
  return ledger.transition(id, 'SIGNED', { signature, minOutLamports: '990000', balanceBeforeRaw: '1000', lastValidBlockHeight: 200 });
}
