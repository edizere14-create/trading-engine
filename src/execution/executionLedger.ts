/**
 * Execution ledger: a durable, atomic record of every real order intent.
 *
 * INVARIANTS enforced here:
 *  - A BUY or SELL gets a durable INTENT record BEFORE anything is signed or
 *    sent. If the record cannot be written, begin() throws and the caller must
 *    not trade.
 *  - A transaction signature is persisted (SIGNED) BEFORE the transaction is
 *    broadcast, so a crash after submission can always be reconciled.
 *  - Only one non-terminal order may exist per (kind, mint) and per
 *    (kind, position). An UNCERTAIN order blocks new orders until resolved, so
 *    an unknown outcome can never trigger a blind retry.
 *  - VERIFIED requires fill evidence; FAILED after a signature exists requires
 *    confirmation evidence.
 *  - Holdings with no durable BUY record are tracked as ORPHAN entries and are
 *    never sold automatically.
 *
 * Persistence: write temp file, fsync, rename over the target. Every mutation
 * is written before it is visible; if the write fails, memory is rolled back.
 * A corrupt ledger file stops startup instead of being silently replaced.
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseRawAmount, validateDecimals, validateTokenProgram } from './tokenUnits';

export type LedgerKind = 'BUY' | 'SELL' | 'ORPHAN';

export type LedgerState =
  | 'INTENT'
  | 'SIGNED'
  | 'SUBMITTED'
  | 'CONFIRMED'
  | 'VERIFIED'
  | 'FAILED'
  | 'UNCERTAIN'
  | 'ORPHAN'
  | 'RESOLVED';

export type ConfirmationEvidence =
  | 'CONFIRMED_ONCHAIN'
  | 'ONCHAIN_ERROR'
  | 'BLOCKHASH_EXPIRED_NOT_FOUND'
  | 'OPERATOR';

export interface Confirmation {
  evidence: ConfirmationEvidence;
  status: string;
  slot?: number;
  err?: string;
  checkedAt: string;
}

export interface FillRecord {
  /** Tokens bought (BUY) or sold (SELL), base units. */
  tokenRaw: string;
  /** Lamports spent (BUY) or received (SELL). */
  lamports: string;
  feeLamports?: string;
  /** Wallet balance of the mint after the transaction, base units. */
  remainingRaw?: string | null;
  partial?: boolean;
}

/**
 * What is needed to rebuild a position (and its cost basis) after a restart. Recorded on the BUY at
 * INTENT time, before anything is signed. costBasisSOL is the PLANNED spend: the engine does not report
 * the measured amount, so it is a sizing figure, not an on-chain measurement.
 */
export interface EntryContext {
  entryPriceSOL: number;
  costBasisSOL: number;
  sizeUSD: number;
  entryTimestamp: string;
  sourceWallets: string[];
  maxHoldMs: number;
  stopLossPct: number;
  poolAddress?: string;
  source?: string;
}

export function validateEntryContext(c: unknown): string | null {
  if (!c || typeof c !== 'object') return 'entry context is not an object';
  const x = c as Record<string, unknown>;
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (!finite(x.entryPriceSOL) || x.entryPriceSOL < 0) return 'entryPriceSOL must be a finite number >= 0';
  if (!finite(x.costBasisSOL) || x.costBasisSOL <= 0) return 'costBasisSOL must be a finite number > 0';
  if (!finite(x.sizeUSD) || x.sizeUSD < 0) return 'sizeUSD must be a finite number >= 0';
  if (typeof x.entryTimestamp !== 'string' || Number.isNaN(Date.parse(x.entryTimestamp))) return 'entryTimestamp must be an ISO date';
  if (!Array.isArray(x.sourceWallets) || x.sourceWallets.some((w) => typeof w !== 'string')) return 'sourceWallets must be strings';
  if (!finite(x.maxHoldMs) || x.maxHoldMs <= 0) return 'maxHoldMs must be a finite number > 0';
  if (!finite(x.stopLossPct) || x.stopLossPct <= 0 || x.stopLossPct >= 1) return 'stopLossPct must be between 0 and 1';
  return null;
}

export interface LedgerEntry {
  id: string;
  kind: LedgerKind;
  positionId: string | null;
  tokenMint: string;
  /** SELL: the quantity ordered. BUY: expected quantity ("0" if unknown). ORPHAN: known quantity ("0" if unknown). */
  rawAmount: string;
  decimals: number;
  tokenProgram: string;
  signature: string | null;
  state: LedgerState;
  confirmation: Confirmation | null;
  fill: FillRecord | null;
  minOutLamports: string | null;
  balanceBeforeRaw: string | null;
  lastValidBlockHeight: number | null;
  /** BUY only: what is needed to rebuild the position after a restart. Absent on entries written before this field existed. */
  entryContext?: EntryContext | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  history: Array<{ state: LedgerState; at: string; note?: string }>;
}

export class LedgerError extends Error {
  constructor(
    public readonly code:
      | 'DUPLICATE'
      | 'ILLEGAL_TRANSITION'
      | 'MISSING_EVIDENCE'
      | 'NOT_FOUND'
      | 'WRITE_FAILED'
      | 'CORRUPT'
      | 'INVALID',
    message: string
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}

const TERMINAL: ReadonlySet<LedgerState> = new Set<LedgerState>(['VERIFIED', 'FAILED', 'RESOLVED']);

const TRANSITIONS: Record<LedgerState, readonly LedgerState[]> = {
  INTENT: ['SIGNED', 'FAILED'],
  SIGNED: ['SUBMITTED', 'UNCERTAIN'],
  SUBMITTED: ['CONFIRMED', 'UNCERTAIN', 'FAILED'],
  CONFIRMED: ['VERIFIED', 'UNCERTAIN', 'FAILED'],
  UNCERTAIN: ['CONFIRMED', 'VERIFIED', 'FAILED'],
  ORPHAN: ['RESOLVED'],
  VERIFIED: [],
  FAILED: [],
  RESOLVED: [],
};

export interface BeginParams {
  kind: 'BUY' | 'SELL';
  positionId: string | null;
  tokenMint: string;
  rawAmount: bigint | string;
  decimals: number;
  tokenProgram: string;
  minOutLamports?: bigint | string | null;
  /** BUY only. Validated; an invalid context refuses the order rather than being stored. */
  entryContext?: EntryContext;
  note?: string;
}

export interface OrphanParams {
  tokenMint: string;
  rawAmount: bigint | string;
  decimals: number;
  tokenProgram: string;
  positionId?: string | null;
  signature?: string | null;
  reason: string;
}

export interface TransitionPatch {
  signature?: string;
  confirmation?: Confirmation;
  fill?: FillRecord;
  minOutLamports?: string;
  balanceBeforeRaw?: string;
  lastValidBlockHeight?: number;
  note?: string;
}

export interface LedgerOptions {
  now?: () => Date;
  /** Test seam: runs after the temp file is written and before the rename. */
  beforeRename?: () => void;
  /** Test seam: replaces the atomic publish step (default fs.renameSync). */
  rename?: (from: string, to: string) => void;
  /**
   * Called when a durability safeguard (directory sync, previous-generation copy) fails but the write
   * itself succeeded. Fired on the first occurrence of each distinct message, so a persistent fault
   * alerts once instead of on every write.
   */
  onDurabilityWarning?: (kind: 'DIRECTORY_SYNC' | 'BACKUP_COPY', message: string) => void;
  /** Test seam: fsync of the containing directory (default: real fsync, skipped where the OS cannot open a directory). */
  dirSync?: (dir: string) => void;
  idFactory?: () => string;
}

interface LedgerFile {
  version: 1;
  entries: Record<string, LedgerEntry>;
}

const LEDGER_STATES: ReadonlySet<string> = new Set(['INTENT','SIGNED','SUBMITTED','CONFIRMED','VERIFIED','FAILED','UNCERTAIN','ORPHAN','RESOLVED']);

function validateEntryShape(id: string, e: unknown): string | null {
  if (!e || typeof e !== 'object') return 'not an object';
  const x = e as Record<string, unknown>;
  if (x.id !== id) return 'id does not match its key';
  if (x.kind !== 'BUY' && x.kind !== 'SELL' && x.kind !== 'ORPHAN') return 'unknown kind';
  if (typeof x.state !== 'string' || !LEDGER_STATES.has(x.state)) return 'unknown state';
  if (typeof x.tokenMint !== 'string' || !x.tokenMint) return 'missing token mint';
  if (typeof x.rawAmount !== 'string' || !/^[0-9]+$/.test(x.rawAmount)) return 'rawAmount is not a base-unit digit string';
  if (typeof x.decimals !== 'number' || !Number.isInteger(x.decimals)) return 'decimals is not an integer';
  if (typeof x.tokenProgram !== 'string') return 'missing token program';
  if (!Array.isArray(x.history)) return 'missing history';
  if (x.entryContext !== null && x.entryContext !== undefined) {
    const problem = validateEntryContext(x.entryContext);
    if (problem) return problem;
  }
  if (x.fill !== null && x.fill !== undefined) {
    const f = x.fill as Record<string, unknown>;
    if (typeof f.tokenRaw !== 'string' || !/^[0-9]+$/.test(f.tokenRaw)) return 'fill.tokenRaw is not a base-unit digit string';
  }
  return null;
}

export class ExecutionLedger {
  private entries = new Map<string, LedgerEntry>();
  private readonly now: () => Date;
  private readonly beforeRename?: () => void;
  private readonly dirSync: (dir: string) => void;
  private readonly onDurabilityWarning?: LedgerOptions['onDurabilityWarning'];
  private lastDirSyncError: string | null = null;
  private lastBackupError: string | null = null;
  private readonly rename: (from: string, to: string) => void;
  private readonly idFactory: () => string;
  private seq = 0;

  constructor(private readonly filePath: string, opts: LedgerOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.beforeRename = opts.beforeRename;
    this.rename = opts.rename ?? ((from, to) => fs.renameSync(from, to));
    this.dirSync = opts.dirSync ?? defaultDirSync;
    this.onDurabilityWarning = opts.onDurabilityWarning;
    this.idFactory = opts.idFactory ?? (() => `${Date.now().toString(36)}-${(this.seq++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
    this.load();
  }

  // ── persistence ─────────────────────────────────────────

  private load(): void {
    const tmp = `${this.filePath}.tmp`;
    // A leftover temp file is an interrupted write; the main file is still the last good state.
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }

    if (!fs.existsSync(this.filePath)) return;
    let parsed: LedgerFile;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as LedgerFile;
    } catch (err) {
      throw new LedgerError('CORRUPT', `execution ledger is unreadable: ${(err as Error).message}`);
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null) {
      throw new LedgerError('CORRUPT', 'execution ledger has an unexpected format');
    }
    for (const [id, entry] of Object.entries(parsed.entries)) {
      const problem = validateEntryShape(id, entry);
      if (problem) throw new LedgerError('CORRUPT', `execution ledger entry ${id} is invalid: ${problem}`);
      this.entries.set(id, entry);
    }
  }

  private persist(): void {
    const data: LedgerFile = { version: 1, entries: Object.fromEntries(this.entries) };
    const tmp = `${this.filePath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeSync(fd, JSON.stringify(data, null, 2));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.beforeRename?.();
      const staged = this.stagePreviousGeneration();
      this.rename(tmp, this.filePath);
      if (staged) this.publishPreviousGeneration();
      this.syncDirectory();
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(`${this.filePath}.bak.tmp`, { force: true }); } catch { /* ignore */ }
      throw new LedgerError('WRITE_FAILED', `execution ledger write failed: ${(err as Error).message}`);
    }
  }

  /**
   * Best-effort. The last good file is copied aside BEFORE it is replaced, but only becomes <ledger>.bak
   * after the new file is in place, so a failed write never overwrites the older generation. Never throws.
   */
  private stagePreviousGeneration(): boolean {
    try {
      if (!fs.existsSync(this.filePath)) return false;
      fs.copyFileSync(this.filePath, `${this.filePath}.bak.tmp`);
      return true;
    } catch (err) {
      this.warn('BACKUP_COPY', (err as Error).message);
      return false;
    }
  }

  private publishPreviousGeneration(): void {
    try {
      fs.renameSync(`${this.filePath}.bak.tmp`, `${this.filePath}.bak`);
    } catch (err) {
      this.warn('BACKUP_COPY', (err as Error).message);
    }
  }

  /** Make the rename itself durable. Best-effort: by now the new file is in place, so a failure must not roll memory back. */
  private syncDirectory(): void {
    try {
      this.dirSync(path.dirname(this.filePath));
    } catch (err) {
      this.warn('DIRECTORY_SYNC', (err as Error).message);
    }
  }

  private warn(kind: 'DIRECTORY_SYNC' | 'BACKUP_COPY', message: string): void {
    const previous = kind === 'DIRECTORY_SYNC' ? this.lastDirSyncError : this.lastBackupError;
    if (kind === 'DIRECTORY_SYNC') this.lastDirSyncError = message; else this.lastBackupError = message;
    if (previous === message) return;
    try { this.onDurabilityWarning?.(kind, message); } catch { /* an alert hook must never fail a ledger write */ }
  }

  /** Durability problems that did not stop a write. Surfaced so an operator can see them. */
  durabilityWarnings(): { directorySync: string | null; backupCopy: string | null } {
    return { directorySync: this.lastDirSyncError, backupCopy: this.lastBackupError };
  }

  /** Apply a mutation; if persisting fails, restore memory so it never runs ahead of disk. */
  private commit(id: string, next: LedgerEntry): LedgerEntry {
    const previous = this.entries.get(id);
    this.entries.set(id, next);
    try {
      this.persist();
    } catch (err) {
      if (previous) this.entries.set(id, previous);
      else this.entries.delete(id);
      throw err;
    }
    return next;
  }

  // ── queries ─────────────────────────────────────────────

  get(id: string): LedgerEntry | undefined {
    const e = this.entries.get(id);
    return e ? structuredClone(e) : undefined;
  }

  all(): LedgerEntry[] {
    return [...this.entries.values()].map((e) => structuredClone(e));
  }

  /** Entries that still need attention: not terminal and not an already-handled orphan. */
  pending(): LedgerEntry[] {
    return this.all().filter((e) => !TERMINAL.has(e.state));
  }

  uncertain(): LedgerEntry[] {
    return this.all().filter((e) => e.state === 'UNCERTAIN');
  }

  unresolvedOrphans(): LedgerEntry[] {
    return this.all().filter((e) => e.kind === 'ORPHAN' && e.state === 'ORPHAN');
  }

  findByPosition(positionId: string): LedgerEntry[] {
    return this.all().filter((e) => e.positionId === positionId);
  }

  /**
   * Tokens still held for a position according to the ledger: verified BUY fill
   * minus verified SELL fills. null means there is no verified BUY, i.e. the
   * holding is unknown and must not be sold automatically.
   */
  trackedRemaining(positionId: string): bigint | null {
    let bought: bigint | null = null;
    let sold = 0n;
    for (const e of this.entries.values()) {
      if (e.positionId !== positionId || e.state !== 'VERIFIED' || !e.fill) continue;
      if (e.kind === 'BUY') bought = (bought ?? 0n) + BigInt(e.fill.tokenRaw);
      if (e.kind === 'SELL') sold += BigInt(e.fill.tokenRaw);
    }
    if (bought === null) return null;
    return bought > sold ? bought - sold : 0n;
  }

  /**
   * Tokens of a mint that the ledger accounts for: verified BUY fills minus verified SELL fills.
   * Used as evidence when deciding whether the wallet holds anything the ledger cannot explain.
   */
  heldByMint(tokenMint: string): bigint {
    let held = 0n;
    for (const e of this.entries.values()) {
      if (e.tokenMint !== tokenMint || e.state !== 'VERIFIED' || !e.fill) continue;
      if (e.kind === 'BUY') held += BigInt(e.fill.tokenRaw);
      if (e.kind === 'SELL') held -= BigInt(e.fill.tokenRaw);
    }
    return held > 0n ? held : 0n;
  }

  // ── mutations ───────────────────────────────────────────

  /** Create a durable INTENT. Throws DUPLICATE if an equivalent order is already in flight or unresolved. */
  begin(params: BeginParams): LedgerEntry {
    const raw = parseRawAmount(params.rawAmount, { allowZero: params.kind === 'BUY' });
    const decimals = validateDecimals(params.decimals);
    const program = validateTokenProgram(params.tokenProgram);
    if (!params.tokenMint) throw new LedgerError('INVALID', 'token mint is required');
    if (params.kind === 'SELL' && !params.positionId) {
      throw new LedgerError('INVALID', 'a SELL must reference a position');
    }
    if (params.entryContext !== undefined) {
      if (params.kind !== 'BUY') throw new LedgerError('INVALID', 'only a BUY carries an entry context');
      const problem = validateEntryContext(params.entryContext);
      if (problem) throw new LedgerError('INVALID', `invalid entry context: ${problem}`);
    }

    for (const e of this.entries.values()) {
      if (e.tokenMint !== params.tokenMint) continue;
      if (e.kind === params.kind && !TERMINAL.has(e.state)) {
        throw new LedgerError(
          'DUPLICATE',
          `${params.kind} for ${params.tokenMint} already ${e.state} (entry ${e.id})`
        );
      }
      if (e.kind === 'ORPHAN' && e.state === 'ORPHAN') {
        throw new LedgerError(
          'DUPLICATE',
          `unresolved orphan holding for ${params.tokenMint} (entry ${e.id}) must be reconciled first`
        );
      }
    }

    const at = this.now().toISOString();
    const entry: LedgerEntry = {
      id: this.idFactory(),
      kind: params.kind,
      positionId: params.positionId,
      tokenMint: params.tokenMint,
      rawAmount: raw.toString(),
      decimals,
      tokenProgram: program,
      signature: null,
      state: 'INTENT',
      confirmation: null,
      fill: null,
      minOutLamports: params.minOutLamports == null ? null : parseRawAmount(params.minOutLamports, { allowZero: true }).toString(),
      balanceBeforeRaw: null,
      lastValidBlockHeight: null,
      entryContext: params.entryContext ? structuredClone(params.entryContext) : null,
      note: params.note ?? null,
      createdAt: at,
      updatedAt: at,
      history: [{ state: 'INTENT', at }],
    };
    return structuredClone(this.commit(entry.id, entry));
  }

  transition(id: string, to: LedgerState, patch: TransitionPatch = {}): LedgerEntry {
    const current = this.entries.get(id);
    if (!current) throw new LedgerError('NOT_FOUND', `ledger entry ${id} not found`);
    if (!TRANSITIONS[current.state].includes(to)) {
      throw new LedgerError('ILLEGAL_TRANSITION', `${current.state} -> ${to} is not allowed (entry ${id})`);
    }

    const signature = patch.signature ?? current.signature;
    if (to === 'SIGNED' && !signature) {
      throw new LedgerError('MISSING_EVIDENCE', 'SIGNED requires the transaction signature');
    }
    if (to === 'SIGNED' && current.kind === 'SELL') {
      // Never let a SELL be broadcast without the data needed to verify it afterwards.
      const minOut = patch.minOutLamports ?? current.minOutLamports;
      const before = patch.balanceBeforeRaw ?? current.balanceBeforeRaw;
      if (!minOut || !/^[0-9]+$/.test(minOut) || BigInt(minOut) <= 0n) {
        throw new LedgerError('MISSING_EVIDENCE', 'a SELL requires a positive minimum-output (lamports) before signing');
      }
      if (before === null || before === undefined || !/^[0-9]+$/.test(before)) {
        throw new LedgerError('MISSING_EVIDENCE', 'a SELL requires the wallet balance before the order');
      }
    }
    if (to === 'VERIFIED' && (!patch.fill || !(patch.confirmation ?? current.confirmation))) {
      throw new LedgerError('MISSING_EVIDENCE', 'VERIFIED requires both a fill record and confirmation info');
    }
    if (to === 'FAILED' && current.state !== 'INTENT' && !patch.confirmation) {
      throw new LedgerError('MISSING_EVIDENCE', 'FAILED after signing requires confirmation evidence');
    }
    if (current.signature && patch.signature && patch.signature !== current.signature) {
      throw new LedgerError('ILLEGAL_TRANSITION', 'a ledger entry cannot change its signature');
    }

    const at = this.now().toISOString();
    const next: LedgerEntry = {
      ...current,
      state: to,
      signature: signature ?? null,
      confirmation: patch.confirmation ?? current.confirmation,
      fill: patch.fill ?? current.fill,
      minOutLamports: patch.minOutLamports ?? current.minOutLamports,
      balanceBeforeRaw: patch.balanceBeforeRaw ?? current.balanceBeforeRaw,
      lastValidBlockHeight: patch.lastValidBlockHeight ?? current.lastValidBlockHeight,
      note: patch.note ?? current.note,
      updatedAt: at,
      history: [...current.history, { state: to, at, note: patch.note }],
    };
    return structuredClone(this.commit(id, next));
  }

  /** Attach a note without changing state (used when an UNCERTAIN order is re-checked and stays uncertain). */
  annotate(id: string, note: string): void {
    const current = this.entries.get(id);
    if (!current) throw new LedgerError('NOT_FOUND', `ledger entry ${id} not found`);
    this.commit(id, { ...current, note, updatedAt: this.now().toISOString() });
  }

  /** Persist a holding we cannot attribute to a tracked position. Never sold automatically. */
  recordOrphan(params: OrphanParams): LedgerEntry {
    const raw = parseRawAmount(params.rawAmount, { allowZero: true });
    const decimals = validateDecimals(params.decimals);
    const program = validateTokenProgram(params.tokenProgram);
    const at = this.now().toISOString();
    const entry: LedgerEntry = {
      id: this.idFactory(),
      kind: 'ORPHAN',
      positionId: params.positionId ?? null,
      tokenMint: params.tokenMint,
      rawAmount: raw.toString(),
      decimals,
      tokenProgram: program,
      signature: params.signature ?? null,
      state: 'ORPHAN',
      confirmation: null,
      fill: null,
      minOutLamports: null,
      balanceBeforeRaw: null,
      lastValidBlockHeight: null,
      note: params.reason,
      createdAt: at,
      updatedAt: at,
      history: [{ state: 'ORPHAN', at, note: params.reason }],
    };
    return structuredClone(this.commit(entry.id, entry));
  }

  /** Operator-only: mark an orphan as dealt with. Requires a written note. */
  resolveOrphan(id: string, operatorNote: string): LedgerEntry {
    const current = this.entries.get(id);
    if (!current || current.kind !== 'ORPHAN') throw new LedgerError('NOT_FOUND', `orphan ${id} not found`);
    if (!operatorNote.trim()) throw new LedgerError('MISSING_EVIDENCE', 'resolving an orphan requires a note');
    return this.transition(id, 'RESOLVED', {
      note: operatorNote,
      confirmation: { evidence: 'OPERATOR', status: 'resolved', checkedAt: this.now().toISOString() },
    });
  }

  /**
   * Explicit human decision on an UNCERTAIN order. This is the only way to resolve one without
   * automated chain evidence, so it requires a written note and is recorded as OPERATOR evidence.
   */
  operatorResolveUncertain(
    id: string,
    decision: { outcome: 'FAILED'; note: string } | { outcome: 'VERIFIED'; note: string; fill: FillRecord }
  ): LedgerEntry {
    const current = this.entries.get(id);
    if (!current || (current.kind !== 'BUY' && current.kind !== 'SELL')) throw new LedgerError('NOT_FOUND', `order ${id} not found`);
    if (current.state !== 'UNCERTAIN') throw new LedgerError('ILLEGAL_TRANSITION', `order ${id} is ${current.state}, not UNCERTAIN`);
    if (!decision.note.trim()) throw new LedgerError('MISSING_EVIDENCE', 'an operator resolution requires a note');
    const confirmation: Confirmation = { evidence: 'OPERATOR', status: 'operator', checkedAt: this.now().toISOString() };
    if (decision.outcome === 'FAILED') return this.transition(id, 'FAILED', { confirmation, note: `OPERATOR: ${decision.note}` });
    return this.transition(id, 'VERIFIED', { confirmation, fill: decision.fill, note: `OPERATOR: ${decision.note}` });
  }

  /**
   * Run once at startup. Never sends or sells anything.
   *  - INTENT: nothing was signed, so nothing can have landed -> FAILED.
   *  - SIGNED / SUBMITTED: a transaction may be on chain -> UNCERTAIN (needs a status check).
   *  - CONFIRMED: confirmed but not yet verified -> UNCERTAIN.
   */
  recoverAfterCrash(): { failedIntents: string[]; nowUncertain: string[]; alreadyUncertain: string[]; orphans: string[] } {
    const out = { failedIntents: [] as string[], nowUncertain: [] as string[], alreadyUncertain: [] as string[], orphans: [] as string[] };
    for (const e of this.all()) {
      if (e.state === 'INTENT') {
        this.transition(e.id, 'FAILED', { note: 'crash before submission: no signature was persisted' });
        out.failedIntents.push(e.id);
      } else if (e.state === 'SIGNED' || e.state === 'SUBMITTED' || e.state === 'CONFIRMED') {
        this.transition(e.id, 'UNCERTAIN', { note: `restart while ${e.state}: outcome unknown, reconcile before any retry` });
        out.nowUncertain.push(e.id);
      } else if (e.state === 'UNCERTAIN') {
        out.alreadyUncertain.push(e.id);
      } else if (e.state === 'ORPHAN') {
        out.orphans.push(e.id);
      }
    }
    return out;
  }
}

/** fsync a directory so a rename survives power loss. Windows cannot open directories; there the call is a no-op. */
function defaultDirSync(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
