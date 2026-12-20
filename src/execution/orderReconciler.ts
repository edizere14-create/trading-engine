/**
 * Reconciliation of UNCERTAIN orders.
 *
 * An order is only resolved on POSITIVE evidence from BOTH the transaction
 * status and the wallet's token balance. A missing, errored or unreadable
 * answer never unlocks anything: the order stays UNCERTAIN and keeps blocking
 * new orders for its mint.
 *
 *   BUY  confirmed + tokens received + balance covers ledger+fill  -> VERIFIED and an ORPHAN
 *        (it has no position; a human adopts it, it is never sold automatically)
 *   BUY  failed on chain, or unseen past the age bound, AND the wallet holds
 *        nothing the ledger cannot explain                          -> FAILED
 *   anything else                                                   -> STILL_UNCERTAIN
 *   SELL is delegated to SellExecutor.settle(), which applies the same rules.
 */

import { ExecutionLedger, LedgerEntry } from './executionLedger';
import type { ChainReader } from './chainReader';
import type { SellResult } from './sellExecutor';

export type ReconcileOutcome = 'VERIFIED' | 'FAILED' | 'STILL_UNCERTAIN';

export interface ReconcileReport {
  entryId: string;
  kind: 'BUY' | 'SELL';
  tokenMint: string;
  outcome: ReconcileOutcome;
  reason: string;
  /** Still unresolved after the intervention age: a human has to decide. */
  needsIntervention: boolean;
}

export interface OrderReconcilerOptions {
  now?: () => number;
  /** A BUY with no on-chain trace is only called failed after this long (blockhashes live ~1-2 minutes). */
  minUnseenAgeMs?: number;
  /** UNCERTAIN longer than this is flagged for a human. */
  interventionAgeMs?: number;
  /** SELL settlement, normally SellExecutor.settle bound to its instance. */
  settleSell?: (entryId: string) => Promise<SellResult>;
}

export class OrderReconciler {
  private readonly now: () => number;
  private readonly minUnseenAgeMs: number;
  private readonly interventionAgeMs: number;

  constructor(
    private readonly ledger: ExecutionLedger,
    private readonly chain: ChainReader,
    private readonly opts: OrderReconcilerOptions = {}
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.minUnseenAgeMs = opts.minUnseenAgeMs ?? 15 * 60_000;
    this.interventionAgeMs = opts.interventionAgeMs ?? 60 * 60_000;
  }

  async reconcileAll(): Promise<ReconcileReport[]> {
    const out: ReconcileReport[] = [];
    for (const e of this.ledger.uncertain()) {
      if (e.kind === 'BUY') out.push(await this.reconcileBuy(e.id));
      else if (e.kind === 'SELL') out.push(await this.reconcileSell(e.id));
    }
    return out;
  }

  async reconcileSell(entryId: string): Promise<ReconcileReport> {
    const e = this.ledger.get(entryId) as LedgerEntry;
    if (!this.opts.settleSell) return this.report(e, 'STILL_UNCERTAIN', 'no SELL settlement transport is available');
    try {
      const r = await this.opts.settleSell(entryId);
      if (r.status === 'VERIFIED') return this.report(this.ledger.get(entryId) as LedgerEntry, 'VERIFIED', r.message);
      if (r.status === 'FAILED') return this.report(this.ledger.get(entryId) as LedgerEntry, 'FAILED', r.message);
      return this.report(this.ledger.get(entryId) as LedgerEntry, 'STILL_UNCERTAIN', r.message);
    } catch (err) {
      return this.report(e, 'STILL_UNCERTAIN', `settlement error: ${(err as Error).message}`);
    }
  }

  async reconcileBuy(entryId: string): Promise<ReconcileReport> {
    const e = this.ledger.get(entryId);
    if (!e || e.kind !== 'BUY') throw new Error(`no BUY order ${entryId}`);
    try {
      return await this.reconcileBuyUnchecked(e);
    } catch (err) {
      // e.g. a ledger write failed after the evidence was good. Nothing is unlocked; try again later.
      return this.report(this.ledger.get(entryId) ?? e, 'STILL_UNCERTAIN', `reconciliation could not be recorded: ${(err as Error).message}`);
    }
  }

  private async reconcileBuyUnchecked(e: LedgerEntry): Promise<ReconcileReport> {
    if (e.state !== 'UNCERTAIN') return this.report(e, e.state === 'VERIFIED' ? 'VERIFIED' : 'FAILED', `already ${e.state}`);
    if (!e.signature) return this.report(e, 'STILL_UNCERTAIN', 'no signature recorded; only an operator can resolve this');

    // 1. Transaction status. Any error or missing answer keeps the order uncertain.
    let status;
    try {
      status = await this.chain.getSignatureStatus(e.signature);
    } catch (err) {
      return this.report(e, 'STILL_UNCERTAIN', `signature status unavailable: ${(err as Error).message}`);
    }

    // 2. Wallet balance. null = the wallet has no token account, which is a real answer (zero).
    let held: bigint;
    try {
      const b = await this.chain.getTokenBalance(e.tokenMint);
      if (b && (b.decimals !== e.decimals || b.tokenProgram !== e.tokenProgram)) {
        return this.report(e, 'STILL_UNCERTAIN', 'wallet token account decimals or program differ from the ledger');
      }
      held = b ? b.raw : 0n;
    } catch (err) {
      return this.report(e, 'STILL_UNCERTAIN', `wallet balance unavailable: ${(err as Error).message}`);
    }
    const explained = this.ledger.heldByMint(e.tokenMint);

    if (status.state === 'confirmed' || status.state === 'finalized') {
      let facts;
      try {
        facts = await this.chain.getSellFacts(e.signature, e.tokenMint);
      } catch (err) {
        return this.report(e, 'STILL_UNCERTAIN', `transaction details unavailable: ${(err as Error).message}`);
      }
      if (!facts) return this.report(e, 'STILL_UNCERTAIN', 'transaction confirmed but its details are unavailable');
      if (facts.err !== null && facts.err !== undefined) return this.resolveFailed(e, held, explained, 'ONCHAIN_ERROR', 'transaction confirmed with an error');

      const received = facts.postTokenRaw - facts.preTokenRaw;
      if (received <= 0n) return this.report(e, 'STILL_UNCERTAIN', 'transaction confirmed without error but no tokens were received');
      if (held < explained + received) {
        return this.report(e, 'STILL_UNCERTAIN', `wallet holds ${held}, less than the ledger's ${explained} plus the ${received} this BUY received`);
      }
      return this.resolveHeld(e, received, held, facts.preLamports - facts.postLamports);
    }

    if (status.state === 'failed') return this.resolveFailed(e, held, explained, 'ONCHAIN_ERROR', `transaction failed on chain: ${status.err ?? 'unknown'}`);

    // not_found or processed
    if (status.state === 'processed') return this.report(e, 'STILL_UNCERTAIN', 'transaction is only processed; wait for confirmation');
    const age = this.now() - Date.parse(e.createdAt);
    if (age < this.minUnseenAgeMs) return this.report(e, 'STILL_UNCERTAIN', `no trace on chain yet, but only ${Math.round(age / 1000)}s old`);
    return this.resolveFailed(e, held, explained, 'BLOCKHASH_EXPIRED_NOT_FOUND', `no trace on chain after ${Math.round(age / 60_000)} min, far past blockhash validity`);
  }

  private resolveFailed(
    e: LedgerEntry,
    held: bigint,
    explained: bigint,
    evidence: 'ONCHAIN_ERROR' | 'BLOCKHASH_EXPIRED_NOT_FOUND',
    why: string
  ): ReconcileReport {
    if (held > explained) {
      return this.report(e, 'STILL_UNCERTAIN', `${why}, but the wallet holds ${held} units and the ledger explains only ${explained}`);
    }
    const done = this.ledger.transition(e.id, 'FAILED', {
      confirmation: { evidence, status: evidence === 'ONCHAIN_ERROR' ? 'failed' : 'not_found', checkedAt: new Date(this.now()).toISOString() },
      note: `reconciled: ${why}; wallet balance ${held} <= ledger ${explained}`,
    });
    return this.report(done, 'FAILED', why);
  }

  private resolveHeld(e: LedgerEntry, received: bigint, held: bigint, spentLamports: bigint): ReconcileReport {
    // Protect the holding first: an orphan blocks any automatic sale of this mint.
    const already = this.ledger.unresolvedOrphans().some((o) => o.signature === e.signature);
    if (!already) {
      this.ledger.recordOrphan({
        tokenMint: e.tokenMint,
        rawAmount: received,
        decimals: e.decimals,
        tokenProgram: e.tokenProgram,
        positionId: e.positionId,
        signature: e.signature,
        reason: 'RECONCILED_BUY_WITHOUT_POSITION: confirmed on chain after an uncertain outcome; adopt or sell manually',
      });
    }
    const done = this.ledger.transition(e.id, 'VERIFIED', {
      confirmation: { evidence: 'CONFIRMED_ONCHAIN', status: 'confirmed', checkedAt: new Date(this.now()).toISOString() },
      fill: { tokenRaw: received.toString(), lamports: (spentLamports > 0n ? spentLamports : 0n).toString(), remainingRaw: held.toString() },
      note: 'reconciled from chain: tokens received and wallet balance consistent',
    });
    return this.report(done, 'VERIFIED', `received ${received} units; recorded as an orphan holding awaiting a human`);
  }

  private report(e: LedgerEntry, outcome: ReconcileOutcome, reason: string): ReconcileReport {
    const age = this.now() - Date.parse(e.createdAt);
    return {
      entryId: e.id,
      kind: e.kind as 'BUY' | 'SELL',
      tokenMint: e.tokenMint,
      outcome,
      reason,
      needsIntervention: outcome === 'STILL_UNCERTAIN' && age >= this.interventionAgeMs,
    };
  }
}
