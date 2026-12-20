/**
 * Live BUY orchestration, kept out of index.ts so every failure path can be tested.
 *
 *   runLiveBuy()   durable intent -> signature persisted pre-send -> engine -> record the fill,
 *                  and if recording ITSELF fails, preserve the signature and quantity as an
 *                  orphan, or, as a last resort, in an incident file plus an intervention outcome.
 *   registerPosition()  opens the position; paper mode keeps the original exception behaviour.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ExecutionLedger, LedgerError, EntryContext } from './executionLedger';
import { beginBuy, signedHook, completeBuy, ExecutedBuy, BuyFill } from './buyRecorder';
import type { MintInfo } from './tokenInfo';
import type { ExecutionPlan } from './executionEngine';
import type { EntryFill } from '../position/positionManager';
import { parseRawAmount } from './tokenUnits';

export interface LiveBuyDeps<R extends ExecutedBuy = ExecutedBuy> {
  ledger: ExecutionLedger;
  readMint(mint: string): Promise<MintInfo>;
  /** The engine call. Must not throw for ordinary failures, but a throw is tolerated. */
  execute(plan: ExecutionPlan): Promise<R>;
  /** Append-only last-resort record used when the ledger itself cannot be written. */
  incidentFile?: string;
  now?: () => Date;
  /** Consulted before anything is written or sent. Used to hold live BUYs until startup recovery has succeeded. */
  buyGate?: () => { allowed: boolean; reason: string };
}

export type LiveBuyOutcome<R extends ExecutedBuy = ExecutedBuy> =
  | { kind: 'BLOCKED'; code: 'CHUNKED_STRATEGY' | 'LEDGER_UNAVAILABLE' | 'DUPLICATE' | 'RECOVERY_INCOMPLETE'; reason: string }
  | { kind: 'NOT_EXECUTED'; reason: string; result: R }
  | { kind: 'FILLED'; fill: BuyFill; result: R }
  /** Tokens may be held with no position; recorded durably, blocks the mint until reconciled. */
  | { kind: 'NEEDS_RECONCILIATION'; reason: string; entryId: string; orphanId?: string }
  /** The record could not be made durable: signature and quantity are in the alert. Live BUYs must stop. */
  | {
      kind: 'INTERVENTION_REQUIRED';
      reason: string;
      entryId: string;
      tokenMint: string;
      signature?: string;
      rawAmount?: string;
      /** true if a transaction may have been sent. */
      mayHaveExecuted: boolean;
      incidentWritten: boolean;
    };

export async function runLiveBuy<R extends ExecutedBuy>(
  deps: LiveBuyDeps<R>,
  p: { positionId: string; tokenMint: string; plan: ExecutionPlan; entryContext?: EntryContext }
): Promise<LiveBuyOutcome<R>> {
  const { ledger } = deps;

  // No new exposure until the last run has been reconciled with the chain.
  if (deps.buyGate) {
    const gate = deps.buyGate();
    if (!gate.allowed) return { kind: 'BLOCKED', code: 'RECOVERY_INCOMPLETE', reason: gate.reason };
  }

  // One real BUY = one transaction = one ledger record. Chunked strategies need several signatures.
  if (p.plan.strategy !== 'IMMEDIATE') {
    return { kind: 'BLOCKED', code: 'CHUNKED_STRATEGY', reason: `strategy ${p.plan.strategy} is not ledger-safe yet` };
  }

  // Durable INTENT first. If the mint cannot be read or the record cannot be written, do not trade.
  let entryId: string;
  try {
    const mintInfo = await deps.readMint(p.tokenMint);
    entryId = beginBuy(ledger, { positionId: p.positionId, tokenMint: p.tokenMint, mintInfo, entryContext: p.entryContext }).id;
  } catch (err) {
    const code = err instanceof LedgerError && err.code === 'DUPLICATE' ? 'DUPLICATE' : 'LEDGER_UNAVAILABLE';
    return { kind: 'BLOCKED', code, reason: (err as Error).message };
  }

  p.plan.onSigned = signedHook(ledger, entryId);

  let result: R;
  try {
    result = await deps.execute(p.plan);
  } catch (err) {
    result = { success: false, error: (err as Error).message } as R;
  }

  try {
    const out = completeBuy(ledger, entryId, result);
    switch (out.kind) {
      case 'RECORDED': return { kind: 'FILLED', fill: out.fill, result };
      case 'NOT_EXECUTED': return { kind: 'NOT_EXECUTED', reason: out.reason, result };
      case 'ORPHANED': return { kind: 'NEEDS_RECONCILIATION', reason: out.reason, entryId, orphanId: out.entry.id };
      case 'UNCERTAIN': return { kind: 'NEEDS_RECONCILIATION', reason: out.reason, entryId };
    }
  } catch (err) {
    return recoverFromRecordingFailure(deps, entryId, p.tokenMint, result, err as Error);
  }
}

/** completeBuy() threw: a ledger write failed after the order may already have reached the chain. */
function recoverFromRecordingFailure<R extends ExecutedBuy>(
  deps: LiveBuyDeps<R>,
  entryId: string,
  tokenMint: string,
  result: R,
  cause: Error
): LiveBuyOutcome<R> {
  const { ledger } = deps;
  const entry = ledger.get(entryId);
  const signature = entry?.signature ?? result.txSignature ?? undefined;
  const mayHaveExecuted = !!signature || result.success;
  const raw = safeRaw(result.fillAmountRaw);

  const incidentWritten = appendIncident(deps, {
    at: (deps.now?.() ?? new Date()).toISOString(),
    tokenMint,
    entryId,
    ledgerState: entry?.state,
    signature,
    fillAmountRaw: raw,
    engineSuccess: result.success,
    engineError: result.error,
    ledgerError: cause.message,
  });

  if (!mayHaveExecuted) {
    // Nothing was signed, so nothing can be held. The ledger is unwritable though: stop trading.
    return {
      kind: 'INTERVENTION_REQUIRED', entryId, tokenMint, mayHaveExecuted: false, incidentWritten,
      reason: `BUY did not execute, but the ledger could not record that: ${cause.message}`,
    };
  }

  // Try to keep the holding on record in a second, independent write.
  if (entry) {
    try {
      const orphan = ledger.recordOrphan({
        tokenMint,
        rawAmount: raw ?? '0',
        decimals: entry.decimals,
        tokenProgram: entry.tokenProgram,
        positionId: entry.positionId,
        signature: signature ?? null,
        reason: `LEDGER_WRITE_FAILED_DURING_BUY_COMPLETION: ${cause.message}`,
      });
      return {
        kind: 'NEEDS_RECONCILIATION', entryId, orphanId: orphan.id,
        reason: `a ledger write failed while recording the BUY; the holding is stored as an orphan (${cause.message})`,
      };
    } catch { /* fall through to manual intervention */ }
  }

  return {
    kind: 'INTERVENTION_REQUIRED', entryId, tokenMint, signature, rawAmount: raw, mayHaveExecuted: true, incidentWritten,
    reason: `the BUY may be on chain and the ledger cannot record it: ${cause.message}`,
  };
}

function safeRaw(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  try { return parseRawAmount(v, { allowZero: true }).toString(); } catch { return undefined; }
}

function appendIncident(deps: LiveBuyDeps<ExecutedBuy>, record: Record<string, unknown>): boolean {
  if (!deps.incidentFile) return false;
  try {
    fs.mkdirSync(path.dirname(deps.incidentFile), { recursive: true });
    fs.appendFileSync(deps.incidentFile, JSON.stringify(record) + '\n');
    return true;
  } catch {
    return false;
  }
}

// ── position registration ───────────────────────────────

/**
 * Open the position. In PAPER mode an exception propagates exactly as it did before this
 * change (the caller's "handler crashed" log). In live mode it is captured so the caller can
 * persist the holding as an orphan instead of losing it.
 */
export function registerPosition<S, V>(
  pm: { openTrade(signal: S, survival: V, fill?: EntryFill): boolean },
  signal: S,
  survival: V,
  fill: EntryFill | undefined,
  isPaperMode: boolean
): { opened: boolean; error?: string } {
  if (isPaperMode) {
    return { opened: pm.openTrade(signal, survival, fill) };
  }
  try {
    return { opened: pm.openTrade(signal, survival, fill) };
  } catch (err) {
    return { opened: false, error: err instanceof Error ? err.message : String(err) };
  }
}
