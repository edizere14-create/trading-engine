/**
 * SellExecutor: closes a tracked holding with a real SELL, safely.
 *
 * It is transport-agnostic (all chain / Jupiter I/O goes through SellTransport)
 * so every failure mode can be exercised with mocks. Nothing here is wired to
 * a live wallet yet; the engine does not call it.
 *
 * Safety rules enforced:
 *  - Quantity is an integer of token base units, validated against the
 *    ledger's tracked quantity AND the wallet's on-chain balance.
 *  - Only holdings with a verified BUY record are sellable. Orphans / unknown
 *    holdings are refused.
 *  - Slippage is whatever the caller passed. It is never raised automatically,
 *    and a failed attempt is never retried at a different tolerance.
 *  - The swap is simulated before it is sent, and the quote's minimum output is
 *    checked against the slippage bound before signing.
 *  - The signature is persisted before broadcast. A send error or an unseen
 *    transaction becomes UNCERTAIN, which blocks any new SELL for that mint
 *    until the chain gives a definite answer.
 *  - "Fully closed" requires: confirmed, verified fill, tracked quantity zero
 *    and wallet balance zero.
 */

import { ExecutionLedger, LedgerEntry, LedgerError } from './executionLedger';
import { SellTxFacts, verifySellFill } from './sellVerifier';
import { TokenUnitError, parseRawAmount, validateDecimals, validateTokenProgram } from './tokenUnits';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export interface SellQuote {
  inputMint: string;
  outputMint: string;
  /** Base units the route will take in. Must equal the ordered quantity. */
  inAmount: bigint;
  /** Expected SOL out, lamports. */
  outAmount: bigint;
  /** Worst-case SOL out the swap will accept, lamports (Jupiter otherAmountThreshold). */
  otherAmountThreshold: bigint;
  priceImpactPct: number;
}

export interface SignedSwap {
  signature: string;
  serialized: Uint8Array;
  lastValidBlockHeight: number;
}

export type SignatureState = 'not_found' | 'processed' | 'confirmed' | 'finalized' | 'failed';

export interface SignatureStatus {
  state: SignatureState;
  err?: string;
  slot?: number;
}

export interface SimulatedOutcome {
  /** Wallet-owned token balance change for the sold mint, base units. Negative when tokens leave. */
  tokenDeltaRaw: bigint;
  /** Wallet native SOL balance change, lamports (may already include the fee). */
  lamportDelta: bigint;
}

/**
 * Smallest output a quote may guarantee at a given slippage: floor(out * (10000 - bps) / 10000).
 * Jupiter derives its threshold by rounding down, so rounding the bound up would reject valid quotes.
 * Using the same floor means the bound is never more than one lamport looser than the exact value.
 */
export function minAcceptableOut(outAmount: bigint, slippageBps: number): bigint {
  return (outAmount * BigInt(10_000 - slippageBps)) / 10_000n;
}

export interface SellTransport {
  getTokenBalance(mint: string): Promise<{ raw: bigint; decimals: number; tokenProgram: string } | null>;
  getQuote(p: { mint: string; rawAmount: string; slippageBps: number }): Promise<SellQuote>;
  buildSignedSwap(quote: SellQuote): Promise<SignedSwap>;
  /**
   * Simulate the exact signed transaction. `outcome` is the wallet's simulated net token and SOL
   * change; without it the swap cannot be checked against its quote and is refused.
   */
  simulate(swap: SignedSwap): Promise<{ ok: boolean; err?: string; outcome?: SimulatedOutcome }>;
  /** Broadcast. Must not retry internally with a rebuilt transaction. */
  send(swap: SignedSwap): Promise<string>;
  getSignatureStatus(signature: string): Promise<SignatureStatus>;
  getBlockHeight(): Promise<number>;
  /** Wallet-owned movements of `mint` and SOL in a confirmed transaction; null if the details are unavailable. */
  getSellFacts(signature: string, mint: string): Promise<SellTxFacts | null>;
}

export interface SellRequest {
  positionId: string;
  tokenMint: string;
  /** Integer base units. bigint or digit string; JS numbers are refused. */
  rawAmount: bigint | string;
  decimals: number;
  tokenProgram: string;
  maxSlippageBps: number;
  minAcceptableOutLamports?: bigint;
  maxPriceImpactPct?: number;
}

export type SellStatus = 'VERIFIED' | 'FAILED' | 'UNCERTAIN' | 'REFUSED';

export interface SellResult {
  status: SellStatus;
  code: string;
  message: string;
  entryId?: string;
  signature?: string;
  soldRaw?: bigint;
  receivedLamports?: bigint;
  remainingTrackedRaw?: bigint;
  remainingWalletRaw?: bigint | null;
  partial?: boolean;
  /**
   * The ONLY signal that may be used to close a position: this order was verified, sold everything
   * ordered, and the ledger shows no verified quantity left for the position. Other tokens the
   * wallet happens to hold are reported separately and do not block the close.
   */
  fullyClosed?: boolean;
  /** Wallet balance not accounted for by the ledger after this order (dust, airdrops). Informational. */
  untrackedResidualRaw?: bigint;
}

export interface SellExecutorOptions {
  confirmTimeoutMs?: number;
  pollIntervalMs?: number;
  /**
   * How much lower than the quote's minimum the simulated SOL change may be, to allow for the
   * network and priority fee the simulation may or may not include. Default 200_000 lamports.
   */
  simulationFeeAllowanceLamports?: bigint;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class SellExecutor {
  private readonly confirmTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly settling = new Set<string>();
  /** Orders inside sell() between the SIGNED write and the end of the broadcast attempt. */
  private readonly sending = new Set<string>();
  private readonly feeAllowance: bigint;

  constructor(
    private readonly ledger: ExecutionLedger,
    private readonly transport: SellTransport,
    opts: SellExecutorOptions = {}
  ) {
    this.feeAllowance = opts.simulationFeeAllowanceLamports ?? 200_000n;
    this.confirmTimeoutMs = opts.confirmTimeoutMs ?? 60_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => Date.now());
  }

  // ── public: place a SELL ────────────────────────────────

  async sell(req: SellRequest): Promise<SellResult> {
    // 1. Validate inputs before touching the ledger.
    let raw: bigint;
    try {
      raw = parseRawAmount(req.rawAmount);
      validateDecimals(req.decimals);
      validateTokenProgram(req.tokenProgram);
    } catch (err) {
      const code = err instanceof TokenUnitError ? err.code : 'INVALID_AMOUNT';
      return refused(code, (err as Error).message);
    }
    if (!Number.isInteger(req.maxSlippageBps) || req.maxSlippageBps < 1 || req.maxSlippageBps > 10_000) {
      return refused('INVALID_SLIPPAGE', 'maxSlippageBps must be an integer in 1..10000');
    }

    // 2. Only tracked holdings are sellable, and never more than tracked.
    const tracked = this.ledger.trackedRemaining(req.positionId);
    if (tracked === null) {
      return refused('UNTRACKED_HOLDING', 'no verified BUY record for this position; unknown holdings are never sold automatically');
    }
    if (raw > tracked) {
      return refused('EXCEEDS_TRACKED', `ordered ${raw} exceeds tracked remaining ${tracked}`);
    }

    // 3. Durable intent (also the duplicate guard). No awaits between steps 2 and 3.
    let entry: LedgerEntry;
    try {
      entry = this.ledger.begin({
        kind: 'SELL',
        positionId: req.positionId,
        tokenMint: req.tokenMint,
        rawAmount: raw,
        decimals: req.decimals,
        tokenProgram: req.tokenProgram,
        minOutLamports: req.minAcceptableOutLamports ?? null,
      });
    } catch (err) {
      if (err instanceof LedgerError && err.code === 'DUPLICATE') return refused('DUPLICATE', err.message);
      if (err instanceof LedgerError && err.code === 'WRITE_FAILED') return refused('LEDGER_WRITE_FAILED', err.message);
      return refused('INVALID', (err as Error).message);
    }

    // 4. Wallet balance must cover the order, with matching decimals / program.
    let balance: Awaited<ReturnType<SellTransport['getTokenBalance']>>;
    try {
      balance = await this.transport.getTokenBalance(req.tokenMint);
    } catch (err) {
      return this.failBeforeSend(entry, 'BALANCE_UNAVAILABLE', `could not read wallet balance: ${(err as Error).message}`);
    }
    if (!balance || balance.raw === 0n) return this.failBeforeSend(entry, 'INSUFFICIENT_BALANCE', 'wallet holds none of this token');
    if (balance.decimals !== req.decimals) {
      return this.failBeforeSend(entry, 'DECIMALS_MISMATCH', `ledger decimals ${req.decimals} != on-chain ${balance.decimals}`);
    }
    if (balance.tokenProgram !== req.tokenProgram) {
      return this.failBeforeSend(entry, 'PROGRAM_MISMATCH', `ledger token program != on-chain program`);
    }
    if (balance.raw < raw) {
      return this.failBeforeSend(entry, 'INSUFFICIENT_BALANCE', `wallet holds ${balance.raw}, order is ${raw}`);
    }

    // 5. Quote at the caller's slippage, and check what we were actually given.
    let quote: SellQuote;
    try {
      quote = await this.transport.getQuote({ mint: req.tokenMint, rawAmount: raw.toString(), slippageBps: req.maxSlippageBps });
    } catch (err) {
      return this.failBeforeSend(entry, 'ROUTE_UNAVAILABLE', `no usable route: ${(err as Error).message}`);
    }
    const quoteProblem = this.checkQuote(quote, req, raw);
    if (quoteProblem) return this.failBeforeSend(entry, quoteProblem.code, quoteProblem.message);

    // 6. Build, sign, and simulate. Nothing is broadcast yet.
    let swap: SignedSwap;
    try {
      swap = await this.transport.buildSignedSwap(quote);
    } catch (err) {
      return this.failBeforeSend(entry, 'BUILD_FAILED', `could not build the swap: ${(err as Error).message}`);
    }
    if (!swap.signature) return this.failBeforeSend(entry, 'BUILD_FAILED', 'signed swap has no signature');
    let sim: Awaited<ReturnType<SellTransport['simulate']>>;
    try {
      sim = await this.transport.simulate(swap);
    } catch (err) {
      return this.failBeforeSend(entry, 'SIMULATION_FAILED', `simulation unavailable: ${(err as Error).message}`);
    }
    if (!sim.ok) return this.failBeforeSend(entry, 'SIMULATION_FAILED', `simulation failed: ${sim.err ?? 'unknown'}`);
    const swapProblem = this.checkSimulatedOutcome(sim.outcome, raw, quote.otherAmountThreshold);
    if (swapProblem) return this.failBeforeSend(entry, swapProblem.code, swapProblem.message);

    // 7. Persist the signature BEFORE broadcasting.
    this.sending.add(entry.id);
    try {
      entry = this.ledger.transition(entry.id, 'SIGNED', {
        signature: swap.signature,
        minOutLamports: quote.otherAmountThreshold.toString(),
        balanceBeforeRaw: balance.raw.toString(),
        lastValidBlockHeight: swap.lastValidBlockHeight,
      });
    } catch (err) {
      this.sending.delete(entry.id);
      return this.failBeforeSend(entry, 'LEDGER_WRITE_FAILED', `could not persist the signature, not sending: ${(err as Error).message}`);
    }

    // 8. Broadcast. Any error from here on means the outcome is unknown.
    try {
      const sent = await this.transport.send(swap);
      if (sent !== swap.signature) {
        this.sending.delete(entry.id);
        this.markUncertain(entry.id, `send returned ${sent}, expected ${swap.signature}`);
        return this.settle(entry.id);
      }
      this.ledger.transition(entry.id, 'SUBMITTED');
    } catch (err) {
      this.markUncertain(entry.id, `send did not return cleanly: ${(err as Error).message}`);
    }
    this.sending.delete(entry.id);
    return this.settle(entry.id);
  }

  // ── public: settle / reconcile an existing order ─────────

  /**
   * Resolve an order that has a signature: poll its status, verify it, and
   * record the outcome. Read-only against the chain; never builds or sends a
   * transaction. Safe to call repeatedly and after a restart.
   */
  async settle(entryId: string): Promise<SellResult> {
    const initial = this.ledger.get(entryId);
    if (!initial || initial.kind !== 'SELL') return refused('NOT_FOUND', `no SELL entry ${entryId}`);
    if (initial.state === 'VERIFIED') return this.resultFromVerified(initial);
    if (initial.state === 'FAILED') return failed('ALREADY_FAILED', initial.note ?? 'order failed', initial);
    if (initial.state === 'INTENT') return failed('NO_SIGNATURE', 'no transaction was ever signed', initial);
    if (!initial.signature) return refused('NO_SIGNATURE', 'entry has no signature to check');
    // The order is between "signed" and "broadcast" inside sell(); that is not a crash, so do not touch it.
    if (this.sending.has(entryId)) return uncertain('IN_PROGRESS', 'order is being broadcast right now', initial);
    if (this.settling.has(entryId)) return uncertain('IN_PROGRESS', 'another settle is already running for this order', initial);

    this.settling.add(entryId);
    try {
      if (initial.state === 'SIGNED') this.markUncertain(entryId, 'signed but never confirmed as broadcast');

      // Poll for a definite status.
      const deadline = this.now() + this.confirmTimeoutMs;
      let status: SignatureStatus = { state: 'not_found' };
      for (;;) {
        try {
          status = await this.transport.getSignatureStatus(initial.signature);
        } catch {
          status = { state: 'not_found' };
        }
        if (status.state === 'failed' || status.state === 'confirmed' || status.state === 'finalized') break;
        if (this.now() >= deadline) break;
        await this.sleep(this.pollIntervalMs);
      }

      if (status.state === 'failed') {
        const unexplained = await this.balanceEvidenceProblem(entryId);
        if (unexplained) return this.holdUncertain(entryId, 'FAILED_NEEDS_BALANCE_EVIDENCE', `chain reports a failure but ${unexplained}`);
        const e = this.ledger.transition(entryId, 'FAILED', {
          confirmation: { evidence: 'ONCHAIN_ERROR', status: 'failed', err: status.err, slot: status.slot, checkedAt: new Date(this.now()).toISOString() },
          note: `transaction failed on chain: ${status.err ?? 'unknown'}`,
        });
        return failed('TX_FAILED', e.note ?? 'transaction failed on chain', e);
      }

      if (status.state !== 'confirmed' && status.state !== 'finalized') {
        return this.resolveUnseen(entryId, initial.signature);
      }

      return await this.verifyConfirmed(entryId, status);
    } catch (err) {
      // Never leave an order half-resolved because of an RPC or ledger error.
      this.markUncertain(entryId, `settle error: ${(err as Error).message}`);
      return uncertain('SETTLE_ERROR', (err as Error).message, this.ledger.get(entryId));
    } finally {
      this.settling.delete(entryId);
    }
  }

  /** Startup helper: settle every SELL that was left unresolved. Read-only against the chain. */
  async reconcileAll(): Promise<SellResult[]> {
    const out: SellResult[] = [];
    for (const e of this.ledger.pending()) {
      if (e.kind === 'SELL' && e.signature) out.push(await this.settle(e.id));
    }
    return out;
  }

  // ── internals ───────────────────────────────────────────

  private checkQuote(q: SellQuote, req: SellRequest, raw: bigint): { code: string; message: string } | null {
    if (q.inputMint !== req.tokenMint || q.outputMint !== WSOL_MINT) {
      return { code: 'QUOTE_MISMATCH', message: 'quote is not a token -> SOL swap of the ordered mint' };
    }
    if (q.inAmount !== raw) {
      return { code: 'QUOTE_MISMATCH', message: `quote input ${q.inAmount} != ordered ${raw} base units` };
    }
    if (q.outAmount <= 0n || q.otherAmountThreshold <= 0n) {
      return { code: 'ROUTE_UNAVAILABLE', message: 'quote returned no output' };
    }
    // Worst acceptable output at the allowed slippage, rounded up so the check is never looser than asked.
    const floor = minAcceptableOut(q.outAmount, req.maxSlippageBps);
    if (q.otherAmountThreshold < floor) {
      return {
        code: 'EXCESSIVE_SLIPPAGE',
        message: `minimum output ${q.otherAmountThreshold} is below ${floor} allowed by ${req.maxSlippageBps} bps`,
      };
    }
    if (req.maxPriceImpactPct !== undefined && q.priceImpactPct > req.maxPriceImpactPct) {
      return { code: 'EXCESSIVE_SLIPPAGE', message: `price impact ${q.priceImpactPct}% exceeds ${req.maxPriceImpactPct}%` };
    }
    if (req.minAcceptableOutLamports !== undefined && q.otherAmountThreshold < req.minAcceptableOutLamports) {
      return { code: 'BELOW_MIN_OUT', message: `minimum output ${q.otherAmountThreshold} is below the required ${req.minAcceptableOutLamports}` };
    }
    return null;
  }

  /** The signed transaction itself must do what the checked quote promised. Missing data is a refusal. */
  private checkSimulatedOutcome(
    outcome: SimulatedOutcome | undefined,
    raw: bigint,
    minOut: bigint
  ): { code: string; message: string } | null {
    if (!outcome) {
      return { code: 'SIMULATION_UNVERIFIABLE', message: 'simulation returned no balance changes, so the swap cannot be checked against its quote' };
    }
    if (outcome.tokenDeltaRaw !== -raw) {
      return { code: 'SWAP_QUOTE_MISMATCH', message: `swap would move ${outcome.tokenDeltaRaw} token units, the order is -${raw}` };
    }
    if (outcome.lamportDelta + this.feeAllowance < minOut) {
      return {
        code: 'SWAP_QUOTE_MISMATCH',
        message: `swap would receive ${outcome.lamportDelta} lamports, below the quote minimum ${minOut} (fee allowance ${this.feeAllowance})`,
      };
    }
    return null;
  }

  private failBeforeSend(entry: LedgerEntry, code: string, message: string): SellResult {
    try {
      const e = this.ledger.transition(entry.id, 'FAILED', { note: `${code}: ${message}` });
      return failed(code, message, e);
    } catch {
      // Could not even record the failure; startup recovery will fail the INTENT. Nothing was sent.
      return failed(code, message, entry);
    }
  }

  private markUncertain(id: string, note: string): void {
    // Must never throw: a disk error here must not turn an unknown outcome into an exception
    // that a caller might treat as "nothing happened". Memory keeps the pre-send state and the
    // startup recovery marks it UNCERTAIN.
    try {
      const cur = this.ledger.get(id);
      if (!cur) return;
      if (cur.state === 'UNCERTAIN') this.ledger.annotate(id, note);
      else if (cur.state === 'SUBMITTED' || cur.state === 'CONFIRMED' || cur.state === 'SIGNED') this.ledger.transition(id, 'UNCERTAIN', { note });
    } catch { /* see above */ }
  }

  /**
   * A SELL may only be declared failed if the wallet still holds exactly what it held before the
   * order. Returns a description of the problem, or null when the balance supports "nothing sold".
   */
  private async balanceEvidenceProblem(entryId: string): Promise<string | null> {
    const entry = this.ledger.get(entryId) as LedgerEntry;
    if (entry.balanceBeforeRaw === null) return 'the balance before the order was never recorded';
    let held: bigint;
    try {
      const b = await this.transport.getTokenBalance(entry.tokenMint);
      held = b ? b.raw : 0n;
    } catch (err) {
      return `the wallet balance could not be read (${(err as Error).message})`;
    }
    if (held !== BigInt(entry.balanceBeforeRaw)) {
      return `the wallet now holds ${held} units but held ${entry.balanceBeforeRaw} before the order`;
    }
    return null;
  }

  private holdUncertain(entryId: string, code: string, message: string): SellResult {
    this.markUncertain(entryId, message);
    return uncertain(code, message, this.ledger.get(entryId));
  }

  private async resolveUnseen(entryId: string, signature: string): Promise<SellResult> {
    const entry = this.ledger.get(entryId) as LedgerEntry;
    let expired = false;
    try {
      const height = await this.transport.getBlockHeight();
      expired = entry.lastValidBlockHeight !== null && height > entry.lastValidBlockHeight;
    } catch { /* cannot prove expiry */ }

    if (expired) {
      // The blockhash can no longer land. One last status look, then it is definitively not executed.
      let last: SignatureStatus = { state: 'not_found' };
      try { last = await this.transport.getSignatureStatus(signature); } catch { /* keep not_found */ }
      if (last.state === 'not_found') {
        const unexplained = await this.balanceEvidenceProblem(entryId);
        if (unexplained) return this.holdUncertain(entryId, 'FAILED_NEEDS_BALANCE_EVIDENCE', `blockhash expired and the signature is unseen, but ${unexplained}`);
        const e = this.ledger.transition(entryId, 'FAILED', {
          confirmation: { evidence: 'BLOCKHASH_EXPIRED_NOT_FOUND', status: 'not_found', checkedAt: new Date(this.now()).toISOString() },
          note: 'blockhash expired and the transaction was never seen; it can no longer land',
        });
        return failed('EXPIRED_NOT_LANDED', e.note ?? '', e);
      }
    }
    this.markUncertain(entryId, 'transaction status not confirmed; do not retry until resolved');
    return uncertain('CONFIRMATION_UNCERTAIN', 'transaction status could not be confirmed and the blockhash has not provably expired', this.ledger.get(entryId));
  }

  private async verifyConfirmed(entryId: string, status: SignatureStatus): Promise<SellResult> {
    let entry = this.ledger.get(entryId) as LedgerEntry;
    if (entry.state !== 'CONFIRMED') entry = this.ledger.transition(entryId, 'CONFIRMED', {
      confirmation: { evidence: 'CONFIRMED_ONCHAIN', status: status.state, slot: status.slot, checkedAt: new Date(this.now()).toISOString() },
    });

    if (!entry.minOutLamports || !/^[0-9]+$/.test(entry.minOutLamports) || BigInt(entry.minOutLamports) <= 0n) {
      return this.holdUncertain(entryId, 'MISSING_MIN_OUT', 'no recorded minimum output, so proceeds cannot be verified; refusing to treat it as zero');
    }
    if (entry.balanceBeforeRaw === null) {
      return this.holdUncertain(entryId, 'MISSING_BALANCE_BEFORE', 'no recorded pre-order wallet balance, so the sale cannot be verified');
    }

    const facts = await this.transport.getSellFacts(entry.signature as string, entry.tokenMint);
    if (!facts) {
      this.markUncertain(entryId, 'confirmed but transaction details are unavailable');
      return uncertain('FACTS_UNAVAILABLE', 'transaction confirmed but its token / SOL movements could not be read', this.ledger.get(entryId));
    }

    let remaining: bigint | null = null;
    try {
      const b = await this.transport.getTokenBalance(entry.tokenMint);
      remaining = b ? b.raw : 0n;
    } catch { /* stays null -> mismatch */ }

    const v = verifySellFill({
      facts,
      requestedRaw: BigInt(entry.rawAmount),
      minOutLamports: BigInt(entry.minOutLamports),
      balanceBeforeRaw: BigInt(entry.balanceBeforeRaw),
      remainingRaw: remaining,
    });

    if (v.outcome === 'FAILED_ONCHAIN') {
      const e = this.ledger.transition(entryId, 'FAILED', {
        confirmation: { evidence: 'ONCHAIN_ERROR', status: 'failed', err: v.reasons.join('; '), checkedAt: new Date(this.now()).toISOString() },
        note: v.reasons.join('; '),
      });
      return failed('TX_FAILED', v.reasons.join('; '), e);
    }
    if (v.outcome === 'MISMATCH') {
      this.markUncertain(entryId, `verification mismatch: ${v.reasons.join('; ')}`);
      return uncertain('VERIFY_MISMATCH', v.reasons.join('; '), this.ledger.get(entryId));
    }

    const done = this.ledger.transition(entryId, 'VERIFIED', {
      confirmation: entry.confirmation ?? { evidence: 'CONFIRMED_ONCHAIN', status: status.state, checkedAt: new Date(this.now()).toISOString() },
      fill: {
        tokenRaw: v.soldRaw.toString(),
        lamports: v.receivedLamports.toString(),
        feeLamports: facts.feeLamports.toString(),
        remainingRaw: remaining === null ? null : remaining.toString(),
        partial: !v.soldAll,
      },
    });
    return this.resultFromVerified(done);
  }

  private resultFromVerified(e: LedgerEntry): SellResult {
    const sold = BigInt(e.fill?.tokenRaw ?? '0');
    const remainingWallet = e.fill?.remainingRaw == null ? null : BigInt(e.fill.remainingRaw);
    const trackedAfter = e.positionId ? this.ledger.trackedRemaining(e.positionId) : null;
    const partial = !!e.fill?.partial;
    return {
      status: 'VERIFIED',
      code: partial ? 'PARTIAL_FILL' : 'VERIFIED',
      message: partial ? 'sold less than ordered; the remainder is still held' : 'sell verified on chain',
      entryId: e.id,
      signature: e.signature ?? undefined,
      soldRaw: sold,
      receivedLamports: BigInt(e.fill?.lamports ?? '0'),
      remainingTrackedRaw: trackedAfter ?? undefined,
      remainingWalletRaw: remainingWallet,
      partial,
      fullyClosed: !partial && trackedAfter === 0n,
      untrackedResidualRaw: remainingWallet === null ? undefined : remainingWallet > this.ledger.heldByMint(e.tokenMint)
        ? remainingWallet - this.ledger.heldByMint(e.tokenMint)
        : 0n,
    };
  }
}

function refused(code: string, message: string): SellResult {
  return { status: 'REFUSED', code, message };
}
function failed(code: string, message: string, e?: LedgerEntry): SellResult {
  return { status: 'FAILED', code, message, entryId: e?.id, signature: e?.signature ?? undefined };
}
function uncertain(code: string, message: string, e?: LedgerEntry): SellResult {
  return { status: 'UNCERTAIN', code, message, entryId: e?.id, signature: e?.signature ?? undefined };
}
