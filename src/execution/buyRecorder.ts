/**
 * BUY recording: every real BUY gets a durable ledger record, and a successful
 * BUY can never end up as an untracked position.
 *
 *   beginBuy()          -> durable INTENT before anything is signed
 *   signedHook()        -> persists the signature before broadcast
 *   completeBuy()       -> records the verified fill (exact base units + signature)
 *   persistOrphan()     -> if the position cannot be registered, the holding is
 *                          stored as an ORPHAN needing reconciliation
 *
 * An orphan is never sold by code; a human reconciles it.
 */

import { ExecutionLedger, LedgerEntry, EntryContext } from './executionLedger';
import { MintInfo } from './tokenInfo';
import { parseRawAmount } from './tokenUnits';

export interface ExecutedBuy {
  success: boolean;
  txSignature?: string;
  fillAmountRaw?: string;
  fillVerified?: boolean;
  fillRatio?: number;
  feeSOL?: number;
  error?: string;
}

export interface BuyFill {
  positionId: string;
  ledgerEntryId: string;
  signature: string;
  tokenRaw: string;
  decimals: number;
  tokenProgram: string;
}

export type CompleteBuyOutcome =
  | { kind: 'RECORDED'; fill: BuyFill }
  /** A confirmed BUY whose quantity could not be established exactly: stored as an orphan. */
  | { kind: 'ORPHANED'; entry: LedgerEntry; reason: string }
  /** The order never reached the chain. */
  | { kind: 'NOT_EXECUTED'; reason: string }
  /** The order may have reached the chain; blocked until reconciled. */
  | { kind: 'UNCERTAIN'; entryId: string; reason: string };

export function beginBuy(
  ledger: ExecutionLedger,
  p: { positionId: string; tokenMint: string; mintInfo: MintInfo; expectedRaw?: bigint; entryContext?: EntryContext }
): LedgerEntry {
  return ledger.begin({
    kind: 'BUY',
    positionId: p.positionId,
    tokenMint: p.tokenMint,
    rawAmount: p.expectedRaw ?? 0n,
    decimals: p.mintInfo.decimals,
    tokenProgram: p.mintInfo.tokenProgram,
    entryContext: p.entryContext,
  });
}

/** Pass as ExecutionPlan.onSigned. Throwing here stops the broadcast. */
export function signedHook(ledger: ExecutionLedger, entryId: string): (signature: string) => void {
  return (signature) => {
    ledger.transition(entryId, 'SIGNED', { signature });
  };
}

/** The planned spend in lamports (cost basis), or '0' when no entry context was recorded. Not a measured amount. */
function plannedLamports(entry: LedgerEntry): string {
  const sol = entry.entryContext?.costBasisSOL;
  return sol !== undefined && Number.isFinite(sol) && sol > 0 ? Math.round(sol * 1e9).toString() : '0';
}

export function completeBuy(ledger: ExecutionLedger, entryId: string, result: ExecutedBuy, at: Date = new Date()): CompleteBuyOutcome {
  const entry = ledger.get(entryId);
  if (!entry) throw new Error(`ledger entry ${entryId} not found`);

  if (!result.success) {
    if (entry.state === 'INTENT') {
      ledger.transition(entryId, 'FAILED', { note: `BUY failed before signing: ${result.error ?? 'unknown'}` });
      return { kind: 'NOT_EXECUTED', reason: result.error ?? 'BUY failed before signing' };
    }
    // Signed: the transaction may have landed even though the engine reported failure
    // (for example when fill verification failed after confirmation).
    const reason = `BUY reported failure after signing: ${result.error ?? 'unknown'}; tokens may be held`;
    if (entry.state === 'SIGNED') ledger.transition(entryId, 'UNCERTAIN', { note: reason });
    else if (entry.state !== 'UNCERTAIN') ledger.annotate(entryId, reason);
    return { kind: 'UNCERTAIN', entryId, reason };
  }

  // Engine reported success. The signature must match what was persisted pre-send.
  const signature = result.txSignature ?? entry.signature ?? '';
  let raw: bigint | null = null;
  try {
    raw = result.fillAmountRaw !== undefined ? parseRawAmount(result.fillAmountRaw) : null;
  } catch { raw = null; }

  if (entry.state === 'INTENT' || !entry.signature || raw === null || !result.fillVerified) {
    const reason = raw === null
      ? 'BUY succeeded but the exact token quantity is unknown'
      : !result.fillVerified
        ? 'BUY succeeded but the fill was not verified'
        : 'BUY succeeded but no signature was persisted before sending';
    if (entry.state === 'SIGNED') ledger.transition(entryId, 'UNCERTAIN', { note: reason });
    else if (entry.state === 'INTENT') ledger.transition(entryId, 'FAILED', { note: `superseded by orphan record: ${reason}` });
    const orphan = ledger.recordOrphan({
      tokenMint: entry.tokenMint,
      rawAmount: raw ?? 0n,
      decimals: entry.decimals,
      tokenProgram: entry.tokenProgram,
      positionId: entry.positionId,
      signature: signature || null,
      reason,
    });
    return { kind: 'ORPHANED', entry: orphan, reason };
  }

  const iso = at.toISOString();
  ledger.transition(entryId, 'SUBMITTED');
  ledger.transition(entryId, 'CONFIRMED', {
    confirmation: { evidence: 'CONFIRMED_ONCHAIN', status: 'confirmed', checkedAt: iso },
  });
  ledger.transition(entryId, 'VERIFIED', {
    fill: { tokenRaw: raw.toString(), lamports: plannedLamports(entry), feeLamports: result.feeSOL !== undefined ? Math.round(result.feeSOL * 1e9).toString() : undefined },
    note: `BUY verified, fillRatio ${(result.fillRatio ?? 0).toFixed(3)}`,
  });
  return {
    kind: 'RECORDED',
    fill: {
      positionId: entry.positionId as string,
      ledgerEntryId: entryId,
      signature: entry.signature,
      tokenRaw: raw.toString(),
      decimals: entry.decimals,
      tokenProgram: entry.tokenProgram,
    },
  };
}

/**
 * The BUY is on chain and recorded, but the position could not be registered
 * (openTrade refused or threw). Persist the holding as an orphan. Never throws
 * for a ledger problem: the caller still needs to alert, so the failure is returned.
 */
export function persistOrphanAfterRegistrationFailure(
  ledger: ExecutionLedger,
  fill: BuyFill,
  tokenMint: string,
  reason: string
): { ok: true; entry: LedgerEntry } | { ok: false; error: string } {
  try {
    // The BUY entry already holds a VERIFIED fill. Detach it from the position so the quantity is
    // not treated as sellable, by recording an orphan that the executor refuses to touch.
    const entry = ledger.recordOrphan({
      tokenMint,
      rawAmount: fill.tokenRaw,
      decimals: fill.decimals,
      tokenProgram: fill.tokenProgram,
      positionId: fill.positionId,
      signature: fill.signature,
      reason: `POSITION_REGISTRATION_FAILED: ${reason}`,
    });
    return { ok: true, entry };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
