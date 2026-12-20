/**
 * Position recovery after a restart.
 *
 * Rebuilds open live positions ONLY from VERIFIED ledger records, checks them against what the wallet
 * actually holds, and records anything it cannot explain. It never signs, sends or sells anything.
 *
 *   - A position is restored only if: its BUY is VERIFIED, quantity remains after VERIFIED SELLs, no
 *     order for the mint is unresolved, the ledger holds its entry context, and the wallet holds at least
 *     what the ledger says it should.
 *   - Tokens the wallet holds that the ledger cannot explain become ORPHAN records. An orphan is a human
 *     decision: nothing here (or anywhere) sells it.
 *   - Any RPC failure, unresolved order, duplicate record or wallet shortfall leaves the report BLOCKED,
 *     and live BUYs stay blocked until a later pass is COMPLETE. Missing data is never treated as zero.
 *   - Running it again is safe: positions already present are not restored twice.
 */

import * as fs from 'fs';
import { ExecutionLedger, LedgerEntry, LedgerError, LedgerOptions } from './executionLedger';
import { OrderReconciler, ReconcileReport } from './orderReconciler';
import type { ChainReader, WalletScanner } from './chainReader';
import type { RestorePositionInput } from '../position/positionManager';
import { WSOL_MINT } from './sellExecutor';

export type RecoveryChain = Pick<ChainReader, 'getTokenBalance'> & WalletScanner;

export interface PositionSink {
  hasPosition(tokenCA: string): boolean;
  hasPositionId(positionId: string): boolean;
  restorePosition(input: RestorePositionInput): boolean;
}

export type BlockerCode =
  | 'UNCERTAIN_ORDER'
  | 'UNSETTLED_ORDER'
  | 'DUPLICATE_SIGNATURE'
  | 'DUPLICATE_BUY_RECORD'
  | 'MULTIPLE_POSITIONS_FOR_MINT'
  | 'MISSING_ENTRY_CONTEXT'
  | 'RPC_UNAVAILABLE'
  | 'WALLET_SHORTFALL'
  | 'WALLET_MISMATCH'
  | 'RESTORE_REFUSED'
  | 'LEDGER_WRITE_FAILED'
  | 'RECONCILIATION_FAILED';

export interface RecoveryBlocker {
  code: BlockerCode;
  tokenMint?: string;
  positionId?: string;
  detail: string;
}

export type PositionOutcome = 'RESTORED' | 'ALREADY_PRESENT' | 'CLOSED' | 'ORPHAN_HELD' | 'NOT_RESTORED';

export interface PositionRecovery {
  positionId: string;
  tokenMint: string;
  outcome: PositionOutcome;
  /** Quantity the ledger says is still held for the position (base units). */
  remainingRaw: string;
  walletRaw?: string;
  flags: string[];
  reason?: string;
}

export interface UnknownHolding {
  tokenMint: string;
  /** Wallet balance minus what the ledger explains (base units). */
  unexplainedRaw: string;
  orphanId?: string;
  /** An unresolved orphan already existed for the mint, so nothing new was written. */
  alreadyRecorded: boolean;
}

export interface RecoveryReport {
  status: 'COMPLETE' | 'BLOCKED';
  completedAt: string;
  blockers: RecoveryBlocker[];
  positions: PositionRecovery[];
  unknownHoldings: UnknownHolding[];
}

export interface RecoveryDeps {
  ledger: ExecutionLedger;
  chain: RecoveryChain;
  positions: PositionSink;
  now?: () => Date;
  /** Problems found by earlier startup steps; they keep the result BLOCKED. */
  extraBlockers?: RecoveryBlocker[];
}

const UNSETTLED: ReadonlySet<string> = new Set(['INTENT', 'SIGNED', 'SUBMITTED', 'CONFIRMED']);

export async function recoverPositions(deps: RecoveryDeps): Promise<RecoveryReport> {
  const { ledger, chain, positions } = deps;
  const now = deps.now ?? (() => new Date());
  const blockers: RecoveryBlocker[] = [...(deps.extraBlockers ?? [])];
  const outcomes: PositionRecovery[] = [];
  const unknown: UnknownHolding[] = [];
  const entries = ledger.all();
  const blockedMints = new Set<string>();

  // 1. Orders whose outcome is not known keep their token blocked; nothing is restored on top of them.
  for (const e of entries) {
    if (e.kind === 'ORPHAN') continue;
    if (e.state === 'UNCERTAIN') {
      blockers.push({ code: 'UNCERTAIN_ORDER', tokenMint: e.tokenMint, positionId: e.positionId ?? undefined, detail: `${e.kind} ${e.id} is UNCERTAIN` });
      blockedMints.add(e.tokenMint);
    } else if (UNSETTLED.has(e.state)) {
      blockers.push({ code: 'UNSETTLED_ORDER', tokenMint: e.tokenMint, positionId: e.positionId ?? undefined, detail: `${e.kind} ${e.id} is ${e.state}` });
      blockedMints.add(e.tokenMint);
    }
  }

  // 2. One transaction can be only one order.
  const bySignature = new Map<string, LedgerEntry[]>();
  for (const e of entries) {
    if (e.kind === 'ORPHAN' || !e.signature) continue;
    bySignature.set(e.signature, [...(bySignature.get(e.signature) ?? []), e]);
  }
  for (const [sig, list] of bySignature) {
    if (list.length < 2) continue;
    blockers.push({ code: 'DUPLICATE_SIGNATURE', tokenMint: list[0].tokenMint, detail: `signature ${sig} appears in ${list.length} orders: ${list.map((l) => l.id).join(', ')}` });
    for (const l of list) blockedMints.add(l.tokenMint);
  }

  // 3. Candidate positions: verified BUYs, grouped by position.
  const byPosition = new Map<string, LedgerEntry[]>();
  for (const e of entries) {
    if (e.kind !== 'BUY' || e.state !== 'VERIFIED' || !e.fill || !e.positionId) continue;
    byPosition.set(e.positionId, [...(byPosition.get(e.positionId) ?? []), e]);
  }
  const candidates: Array<{ buy: LedgerEntry; remaining: bigint }> = [];
  for (const [positionId, buys] of byPosition) {
    const buy = buys[0];
    if (buys.length > 1) {
      blockers.push({ code: 'DUPLICATE_BUY_RECORD', tokenMint: buy.tokenMint, positionId, detail: `position ${positionId} has ${buys.length} verified BUY records` });
      blockedMints.add(buy.tokenMint);
      outcomes.push({ positionId, tokenMint: buy.tokenMint, outcome: 'NOT_RESTORED', remainingRaw: '0', flags: [], reason: 'duplicate BUY records' });
      continue;
    }
    const remaining = ledger.trackedRemaining(positionId) ?? 0n;
    if (remaining === 0n) {
      outcomes.push({ positionId, tokenMint: buy.tokenMint, outcome: 'CLOSED', remainingRaw: '0', flags: [] });
      continue;
    }
    if (blockedMints.has(buy.tokenMint)) {
      outcomes.push({ positionId, tokenMint: buy.tokenMint, outcome: 'NOT_RESTORED', remainingRaw: remaining.toString(), flags: [], reason: 'an unresolved order or duplicate record exists for this token' });
      continue;
    }
    candidates.push({ buy, remaining });
  }

  const perMint = new Map<string, Array<{ buy: LedgerEntry; remaining: bigint }>>();
  for (const c of candidates) perMint.set(c.buy.tokenMint, [...(perMint.get(c.buy.tokenMint) ?? []), c]);
  const handledMints = new Set<string>(perMint.keys());

  const unresolvedOrphanFor = (mint: string): LedgerEntry | undefined => ledger.unresolvedOrphans().find((o) => o.tokenMint === mint);

  const recordUnknown = (mint: string, unexplained: bigint, decimals: number, program: string, why: string): UnknownHolding => {
    const existing = unresolvedOrphanFor(mint);
    if (existing) return { tokenMint: mint, unexplainedRaw: unexplained.toString(), orphanId: existing.id, alreadyRecorded: true };
    try {
      const o = ledger.recordOrphan({ tokenMint: mint, rawAmount: unexplained, decimals, tokenProgram: program, reason: `UNKNOWN_HOLDING found during startup recovery: ${why}` });
      return { tokenMint: mint, unexplainedRaw: unexplained.toString(), orphanId: o.id, alreadyRecorded: false };
    } catch (err) {
      blockers.push({ code: 'LEDGER_WRITE_FAILED', tokenMint: mint, detail: `could not record an unknown holding: ${(err as Error).message}` });
      return { tokenMint: mint, unexplainedRaw: unexplained.toString(), alreadyRecorded: false };
    }
  };

  // 4. Compare each candidate with the wallet.
  for (const [mint, list] of perMint) {
    if (list.length > 1) {
      blockers.push({ code: 'MULTIPLE_POSITIONS_FOR_MINT', tokenMint: mint, detail: `${list.length} positions with tokens remaining share one mint; one position per token is supported` });
      for (const c of list) {
        outcomes.push({ positionId: c.buy.positionId as string, tokenMint: mint, outcome: 'NOT_RESTORED', remainingRaw: c.remaining.toString(), flags: [], reason: 'several open positions for one token' });
      }
      continue;
    }
    const { buy, remaining } = list[0];
    const positionId = buy.positionId as string;
    const base = { positionId, tokenMint: mint, remainingRaw: remaining.toString() };

    // A BUY that the reconciler had to verify from the chain is held as an orphan for a human to adopt.
    const held = ledger.unresolvedOrphans().find((o) => o.signature === buy.signature || o.positionId === positionId);
    if (held) {
      outcomes.push({ ...base, outcome: 'ORPHAN_HELD', flags: [], reason: `held as orphan ${held.id}: an operator must decide` });
      continue;
    }

    if (!buy.entryContext) {
      blockers.push({ code: 'MISSING_ENTRY_CONTEXT', tokenMint: mint, positionId, detail: 'the BUY has no recorded entry context, so the position and its cost basis cannot be rebuilt' });
      outcomes.push({ ...base, outcome: 'NOT_RESTORED', flags: [], reason: 'no entry context' });
      continue;
    }

    let wallet;
    try {
      wallet = await chain.getTokenBalance(mint);
    } catch (err) {
      blockers.push({ code: 'RPC_UNAVAILABLE', tokenMint: mint, positionId, detail: `wallet balance unreadable: ${(err as Error).message}` });
      outcomes.push({ ...base, outcome: 'NOT_RESTORED', flags: [], reason: 'wallet balance could not be read' });
      continue;
    }
    const walletRaw = wallet?.raw ?? 0n;
    if (wallet && (wallet.decimals !== buy.decimals || wallet.tokenProgram !== buy.tokenProgram)) {
      blockers.push({ code: 'WALLET_MISMATCH', tokenMint: mint, positionId, detail: `ledger decimals/program (${buy.decimals}, ${buy.tokenProgram}) differ from the wallet's (${wallet.decimals}, ${wallet.tokenProgram})` });
      outcomes.push({ ...base, walletRaw: walletRaw.toString(), outcome: 'NOT_RESTORED', flags: [], reason: 'decimals or token program mismatch' });
      continue;
    }

    const explained = ledger.heldByMint(mint);
    if (walletRaw < explained) {
      blockers.push({ code: 'WALLET_SHORTFALL', tokenMint: mint, positionId, detail: `ledger says ${explained} is held, wallet holds ${walletRaw}` });
      outcomes.push({ ...base, walletRaw: walletRaw.toString(), outcome: 'NOT_RESTORED', flags: [], reason: 'wallet holds less than the ledger says' });
      continue;
    }

    const flags: string[] = [];
    if (walletRaw > explained) {
      flags.push('UNKNOWN_EXCESS');
      unknown.push(recordUnknown(mint, walletRaw - explained, buy.decimals, buy.tokenProgram, `wallet holds ${walletRaw}, ledger explains ${explained}`));
    }

    if (positions.hasPosition(mint) || positions.hasPositionId(positionId)) {
      outcomes.push({ ...base, walletRaw: walletRaw.toString(), outcome: 'ALREADY_PRESENT', flags });
      continue;
    }

    const ctx = buy.entryContext;
    const restored = positions.restorePosition({
      positionId,
      tokenCA: mint,
      ledgerEntryId: buy.id,
      signature: buy.signature as string,
      decimals: buy.decimals,
      tokenProgram: buy.tokenProgram,
      originalTokenRaw: (buy.fill as { tokenRaw: string }).tokenRaw,
      remainingTokenRaw: remaining.toString(),
      entryPriceSOL: ctx.entryPriceSOL,
      costBasisSOL: ctx.costBasisSOL,
      sizeUSD: ctx.sizeUSD,
      entryTimestamp: new Date(ctx.entryTimestamp),
      sourceWallets: ctx.sourceWallets,
      maxHoldMs: ctx.maxHoldMs,
      stopLossPct: ctx.stopLossPct,
      recoveredAt: now(),
    });
    if (!restored) {
      blockers.push({ code: 'RESTORE_REFUSED', tokenMint: mint, positionId, detail: 'the position manager refused the restoration' });
      outcomes.push({ ...base, walletRaw: walletRaw.toString(), outcome: 'NOT_RESTORED', flags, reason: 'position manager refused' });
      continue;
    }
    outcomes.push({ ...base, walletRaw: walletRaw.toString(), outcome: 'RESTORED', flags });
  }

  // 5. Anything else the wallet holds that the ledger does not explain.
  try {
    const holdings = await chain.listTokenBalances();
    for (const h of holdings) {
      if (h.raw <= 0n || h.mint === WSOL_MINT || handledMints.has(h.mint)) continue;
      const explained = ledger.heldByMint(h.mint);
      if (h.raw <= explained) continue;
      unknown.push(recordUnknown(h.mint, h.raw - explained, h.decimals, h.tokenProgram, `wallet holds ${h.raw}, ledger explains ${explained}`));
    }
  } catch (err) {
    blockers.push({ code: 'RPC_UNAVAILABLE', detail: `wallet scan failed: ${(err as Error).message}` });
  }

  return {
    status: blockers.length === 0 ? 'COMPLETE' : 'BLOCKED',
    completedAt: now().toISOString(),
    blockers,
    positions: outcomes,
    unknownHoldings: unknown,
  };
}

/** Holds live BUYs until a recovery pass has completed with no blockers. Starts closed. */
export class RecoveryGate {
  private report: RecoveryReport | null = null;
  private failure: string | null = null;

  record(report: RecoveryReport): void {
    this.report = report;
    this.failure = null;
  }

  recordFailure(message: string): void {
    this.report = null;
    this.failure = message;
  }

  get complete(): boolean {
    return this.report?.status === 'COMPLETE';
  }

  get lastReport(): RecoveryReport | null {
    return this.report;
  }

  buyGate = (): { allowed: boolean; reason: string } => {
    if (this.complete) return { allowed: true, reason: 'recovery complete' };
    if (this.report) {
      const first = this.report.blockers.slice(0, 3).map((b) => `${b.code}${b.tokenMint ? ` ${b.tokenMint}` : ''}`).join('; ');
      return { allowed: false, reason: `startup recovery is BLOCKED (${this.report.blockers.length}): ${first}` };
    }
    return { allowed: false, reason: this.failure ? `startup recovery failed: ${this.failure}` : 'startup recovery has not completed' };
  };
}

export interface StartupRecoveryResult {
  crash?: ReturnType<ExecutionLedger['recoverAfterCrash']>;
  reconciliation: ReconcileReport[];
  report: RecoveryReport | null;
}

/**
 * Crash recovery (once) -> chain reconciliation of uncertain orders -> position recovery.
 * `firstRun: false` is for retries: it must not re-run crash recovery, which would mistake an order
 * that is genuinely in flight for one interrupted by a crash.
 */
export async function runStartupRecovery(
  deps: RecoveryDeps & { chain: RecoveryChain & ChainReader; gate: RecoveryGate; firstRun?: boolean }
): Promise<StartupRecoveryResult> {
  const { ledger, chain, gate } = deps;
  const out: StartupRecoveryResult = { reconciliation: [], report: null };
  try {
    if (deps.firstRun !== false) out.crash = ledger.recoverAfterCrash();
    const extraBlockers: RecoveryBlocker[] = [];
    try {
      out.reconciliation = await new OrderReconciler(ledger, chain, deps.now ? { now: () => deps.now!().getTime() } : {}).reconcileAll();
    } catch (err) {
      extraBlockers.push({ code: 'RECONCILIATION_FAILED', detail: (err as Error).message });
    }
    out.report = await recoverPositions({ ...deps, extraBlockers });
    gate.record(out.report);
  } catch (err) {
    gate.recordFailure((err as Error).message);
    out.report = null;
  }
  return out;
}

/** Open the ledger without throwing, so a corrupt file becomes a clear, structured refusal. */
export function openLedger(
  file: string,
  opts?: LedgerOptions
): { ok: true; ledger: ExecutionLedger } | { ok: false; code: 'CORRUPT' | 'UNREADABLE'; message: string } {
  try {
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) return { ok: false, code: 'UNREADABLE', message: `${file} is a directory` };
    return { ok: true, ledger: new ExecutionLedger(file, opts) };
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'CORRUPT') return { ok: false, code: 'CORRUPT', message: err.message };
    return { ok: false, code: 'UNREADABLE', message: (err as Error).message };
  }
}
