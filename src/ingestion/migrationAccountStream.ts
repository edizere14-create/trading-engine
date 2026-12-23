import { Connection, PublicKey, Logs, Context, VersionedTransactionResponse } from '@solana/web3.js';
import { bus } from '../core/eventBus';
import { PumpSwapGraduationEvent } from '../core/types';
import { logger } from '../core/logger';
import { acquireSlotWatch, isConnectionLive } from './wsLiveness';
import { isWsOpen, enableWsReconnect, disableWsReconnect, getConnectionEndpoint, removeLogsListenerBounded, resetWsReconnectCount, supportsLogsSubscribe } from './wsControl';
import { readMigration, summarizeLogs, MigrationReading } from './pumpMigration';
import { SeenMints } from './seenMints';

export { WRAPPED_SOL } from './pumpMigration';

const MIGRATION_ACCOUNT = new PublicKey('39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg');
const SIG_DEDUP_TTL_MS   = 5_000;
const STATS_INTERVAL_MS  = 60 * 60_000;
// Hours in a row without a graduation before an alert. In the seven days to 2026-12-23 graduations were
// never more than 19 minutes apart.
const NO_GRADUATION_ALERT_HOURS = 2;

// A transaction read that comes back empty is tried once more: the wait before it, and the longest the second
// read may take.
const EMPTY_READ_RETRY_DELAY_MS = 500;
const EMPTY_READ_RETRY_CAP_MS   = 500;

const HEALTH_CHECK_INTERVAL_MS  = 30_000;
const RECONNECT_BASE_DELAY_MS   = 2_000;
const RECONNECT_MAX_DELAY_MS    = 60_000;
const MAX_RECONNECT_ATTEMPTS    = 10;
const RECONNECT_COOLDOWN_MS     = 120_000;
const SILENCE_THRESHOLD_MS      = 30 * 60_000; // 30 min — graduations are infrequent
const LIVENESS_INTERVAL_MS             = 10_000; // transport liveness probe cadence (independent of event flow)
const LIVENESS_TIMEOUT_MS              = 4_000;  // a probe slower than this counts as failed
const LIVENESS_FAILS_BEFORE_FAILOVER   = 3;      // consecutive failed probes (~30s) before swapping RPC
const PRIMARY_PROBES_BEFORE_FAILBACK   = 6;      // consecutive healthy primary probes (~60s) before swapping back
const MIN_BACKUP_DWELL_MS              = 90_000; // stay on backup at least this long before failing back (anti-flap)

/** What happened to the transactions seen in the current hour. */
const newCounts = () => ({
  logs: 0,
  failedTx: 0,
  filtered: 0,               // no migrate line from the pump program
  otherMigrateLine: 0,       // of those: a pump line that only starts like one
  poolWithoutMigrateLine: 0, // of those: PumpSwap logged a new pool
  fetches: 0,
  fetchError: 0,
  fetchNull: 0,              // empty, also on the retry
  emptyRecovered: 0,         // empty, then read on the retry
  noPoolCreation: 0,         // a migrate line but no create_pool: a repeat call
  creatorRefused: 0,         // create_pool by someone other than pump's pool-authority; expected 0
  parseError: 0,             // instructions that could not be read
  otherQuote: 0,
  noVaultBalance: 0,
  alreadySeen: 0,
  storeFailed: 0,
  emitted: 0,
  emitError: 0,              // of those: a listener threw
});

/** Hours in a row without a graduation, and what arrived during them. */
const newQuiet = () => ({ hours: 0, emptyHours: 0, filtered: 0, noPoolCreation: 0, fetchError: 0, fetchNull: 0 });

export interface MigrationStreamOptions {
  /** Where reported mints are kept across restarts. Without it they are kept in memory only. */
  seenMintsFile?: string;
  /** Sends an operator alert. Every alert is also logged at error level. */
  alert?: (message: string) => void;
}

export class MigrationAccountStream {
  private primaryConnection: Connection;
  private backupConnection: Connection | null;
  private activeConnection: Connection;

  private subscriptionId: number | null = null;
  private subscriptionConnection: Connection | null = null;

  private signatureSeen = new Map<string, number>(); // sig → expiry timestamp
  private readonly seenMints: SeenMints;
  private readonly alert?: (message: string) => void;
  private counts = newCounts();
  private countsSinceMs = Date.now();
  private alertedThisWindow = new Set<string>();
  private lastRefused: (MigrationReading['refused'][number] & { signature: string }) | null = null;
  private quiet = newQuiet();
  private statsInterval: ReturnType<typeof setInterval> | null = null;

  private healthInterval: ReturnType<typeof setInterval> | null = null;
  private livenessInterval: ReturnType<typeof setInterval> | null = null;
  private livenessFails = 0;
  private primaryProbeOk = 0;
  private isSwitching = false;
  private watchedConn: Connection | null = null;
  private releaseWatch: (() => void) | null = null;
  private lastFailoverAtMs: number | null = null;
  private lastEventTime = Date.now();
  private reconnectAttempts = 0;
  private reconnectTotal    = 0;
  private isReconnecting    = false;
  private isStopped         = false;
  private reconnectCooldownUntil = 0;

  private wsHeartbeatOk   = 0;
  private wsHeartbeatFail = 0;
  private rpcRole: 'primary' | 'backup' = 'primary';
  private failoverCount   = 0;
  private failbackCount   = 0;

  constructor(connection: Connection, backupConnection?: Connection, options: MigrationStreamOptions = {}) {
    this.primaryConnection = connection;
    this.backupConnection  = backupConnection ?? null;
    this.activeConnection  = connection;
    this.seenMints = new SeenMints(options.seenMintsFile ?? null);
    this.alert = options.alert;
  }

  async start(): Promise<void> {
    this.isStopped = false;

    const usable = await this.pickUsableConnection();
    if (usable) this.activeConnection = usable;

    this.rpcRole = this.activeConnection === this.primaryConnection ? 'primary' : 'backup';
    logger.info('MigrationAccountStream using RPC', {
      endpoint: getConnectionEndpoint(this.activeConnection),
      role: this.rpcRole,
      account: MIGRATION_ACCOUNT.toBase58(),
    });

    enableWsReconnect(this.activeConnection, 3);
    const inactive = this.activeConnection === this.primaryConnection
      ? this.backupConnection
      : this.primaryConnection;
    if (inactive) disableWsReconnect(inactive);

    await this.subscribe();
    this.startHealthCheck();
    this.startLivenessWatchdog();
    this.startStatsLog();
  }

  async stop(): Promise<void> {
    this.isStopped = true;
    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
    if (this.livenessInterval) {
      clearInterval(this.livenessInterval);
      this.livenessInterval = null;
    }
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }
    this.releaseWatch?.();
    this.releaseWatch = null;
    this.watchedConn = null;
    await this.clearSubscription();
  }

  // ── DEDUP ──────────────────────────────────────────────────────────────────

  private isDuplicateSignature(sig: string): boolean {
    const now = Date.now();
    // Lazy evict expired entries
    for (const [k, exp] of this.signatureSeen) {
      if (now > exp) this.signatureSeen.delete(k);
    }
    if (this.signatureSeen.has(sig)) return true;
    this.signatureSeen.set(sig, now + SIG_DEDUP_TTL_MS);
    return false;
  }

  // ── SUBSCRIPTION ───────────────────────────────────────────────────────────

  private async subscribe(): Promise<void> {
    await this.clearSubscription();

    try {
      const subId = this.activeConnection.onLogs(
        MIGRATION_ACCOUNT,
        (logs: Logs, ctx: Context) => {
          this.lastEventTime    = Date.now();
          this.reconnectAttempts = 0;
          this.handleLogs(logs, ctx).catch((err) => {
            logger.warn('MigrationAccountStream handleLogs error', {
              sig: logs.signature,
              err: err instanceof Error ? err.message : String(err),
            });
          });
        },
        'confirmed'
      );
      this.subscriptionId         = subId;
      this.subscriptionConnection = this.activeConnection;
      logger.info('MigrationAccountStream subscribed', {
        account: MIGRATION_ACCOUNT.toBase58(),
        subId,
      });
    } catch (err) {
      logger.error('MigrationAccountStream subscription failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async clearSubscription(): Promise<void> {
    if (this.subscriptionId === null) return;
    const conn  = this.subscriptionConnection ?? this.activeConnection;
    const subId = this.subscriptionId;
    this.subscriptionId         = null;
    this.subscriptionConnection = null;
    // Always detach (bounded): a closed socket must not keep stale listeners
    await removeLogsListenerBounded(conn, subId);
  }

  // ── LOG HANDLER ────────────────────────────────────────────────────────────

  private async handleLogs(logs: Logs, ctx: Context): Promise<void> {
    this.counts.logs++;
    if (this.isDuplicateSignature(logs.signature)) return;
    if (logs.err) {
      this.counts.failedTx++;
      return;
    }

    // Cheap pre-filter on the log text, so that only likely migrations are read
    const summary = summarizeLogs(logs.logs);
    if (!summary.migrate) {
      this.counts.filtered++;
      if (summary.otherMigrate) this.counts.otherMigrateLine++;
      if (summary.createPool) this.counts.poolWithoutMigrateLine++;
      return;
    }

    let tx: VersionedTransactionResponse | null = null;
    this.counts.fetches++;
    try {
      tx = await this.readTransaction(logs.signature);
      if (!tx) tx = await this.readAgain(logs.signature);
    } catch (err) {
      this.counts.fetchError++;
      logger.warn('MigrationAccountStream getTransaction failed', {
        sig: logs.signature,
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (!tx) return;

    const reading = readMigration(tx);
    this.countReading(reading, logs.signature);

    for (const event of graduationEvents(tx, reading, logs.signature, ctx.slot)) {
      const claim = this.seenMints.claim(event.tokenCA);
      if (claim === 'seen') {
        this.counts.alreadySeen++;
        continue;
      }
      if (claim === 'failed') {
        this.counts.storeFailed++;
        this.raise('store',
          'MigrationAccountStream: cannot record a reported mint, so the graduation was not reported\n' +
          `Signature: ${logs.signature}\nMint: ${event.tokenCA}`);
        continue;
      }

      this.counts.emitted++;
      try {
        bus.emit('pool:graduated', event);
      } catch (err) {
        // The mint is already recorded, so it is not reported again. Carry on with the other pools.
        this.counts.emitError++;
        logger.error('MigrationAccountStream: a listener failed on a graduation', {
          sig: logs.signature,
          tokenCA: event.tokenCA,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      logger.info('PumpSwap graduation detected', {
        tokenCA:            event.tokenCA,
        poolAddress:        event.poolAddress,
        deployer:           event.deployer,
        initialLiquiditySOL: event.initialLiquiditySOL,
        slot:               event.slot,
      });
    }
  }

  private readTransaction(signature: string): Promise<VersionedTransactionResponse | null> {
    return this.activeConnection.getTransaction(signature, {
      maxSupportedTransactionVersion: 1,
      commitment: 'confirmed',
    });
  }

  /**
   * An empty read loses the graduation, if there was one. Wait briefly and read once more, on whichever RPC
   * is active by then. Null if that is empty too, takes too long, or the stream has stopped.
   */
  private async readAgain(signature: string): Promise<VersionedTransactionResponse | null> {
    await new Promise((resolve) => setTimeout(resolve, EMPTY_READ_RETRY_DELAY_MS));
    if (this.isStopped) return null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), EMPTY_READ_RETRY_CAP_MS); });
    let answer: VersionedTransactionResponse | null | 'late';
    try {
      answer = await Promise.race([this.readTransaction(signature), cap]);
    } finally {
      clearTimeout(timer);
    }
    if (this.isStopped) return null;

    if (answer && answer !== 'late') {
      this.counts.emptyRecovered++;
      logger.info('MigrationAccountStream transaction read on retry', { sig: signature });
      return answer;
    }
    this.counts.fetchNull++;
    logger.warn('MigrationAccountStream getTransaction returned nothing, also on retry',
      { sig: signature, secondRead: answer === 'late' ? 'no answer in time' : 'empty' });
    return null;
  }

  private countReading(reading: MigrationReading, signature: string): void {
    if (!reading.migrateLine) {
      this.counts.filtered++;
      return;
    }
    if (reading.parseError > 0) {
      this.counts.parseError += reading.parseError;
      logger.warn('MigrationAccountStream could not read an instruction', { sig: signature, count: reading.parseError });
    } else if (reading.createPools === 0) {
      this.counts.noPoolCreation++;
    }
    this.counts.otherQuote += reading.otherQuote;
    this.counts.noVaultBalance += reading.noVaultBalance;

    if (reading.refused.length === 0) return;
    this.counts.creatorRefused++;
    this.lastRefused = { signature, ...reading.refused[0] };
  }

  /** One alert of each kind per hour; the counters hold the totals. */
  private raise(kind: string, message: string): void {
    if (this.alertedThisWindow.has(kind)) return;
    this.alertedThisWindow.add(kind);
    logger.error(message);
    this.alert?.(message);
  }

  private startStatsLog(): void {
    if (this.statsInterval) clearInterval(this.statsInterval);
    this.statsInterval = setInterval(() => this.logWindowStats(), STATS_INTERVAL_MS);
    this.statsInterval.unref?.();
  }

  /** Log the current hour's counters, raise what the hour as a whole shows, then start a new hour. */
  private logWindowStats(): void {
    const line = '[MigrationStream] Hourly graduation stats';
    const data = { windowMinutes: Math.round((Date.now() - this.countsSinceMs) / 60_000), ...this.counts };
    const c = this.counts;
    const lostAll = c.emitted === 0 &&
      (c.poolWithoutMigrateLine + c.otherQuote + c.noVaultBalance + c.fetchError + c.fetchNull) > 0;
    if (c.creatorRefused > 0 || c.storeFailed > 0 || c.emitError > 0) logger.error(line, data);
    else if (c.parseError > 0 || lostAll) logger.warn(line, data);
    else logger.info(line, data);

    this.alertOnRefusals();
    this.alertOnNoGraduations();

    this.counts = newCounts();
    this.countsSinceMs = Date.now();
    this.alertedThisWindow.clear();
  }

  /**
   * Refusals alone are not an alert: anyone can send a transaction that gets refused. Refusals in an hour
   * that reported nothing can mean that pump has changed its pool-authority address.
   */
  private alertOnRefusals(): void {
    const { creatorRefused, emitted } = this.counts;
    if (creatorRefused === 0 || emitted > 0 || !this.lastRefused) return;
    const { signature, tokenCA, creator, expected } = this.lastRefused;
    this.raise('creator',
      `MigrationAccountStream: no graduation in the last hour, and ${creatorRefused} migrate transaction(s) created a pool ` +
      'whose creator is not pump\'s pool-authority. Pump may have changed the address.\n' +
      `Last one:\nSignature: ${signature}\nMint: ${tokenCA}\nCreator: ${creator}\nExpected: ${expected}`);
  }

  /**
   * A dead subscription, a change in pump's programs or failing reads would all look like a market with no
   * graduations. After a few such hours, raise it and say which it resembles.
   */
  private alertOnNoGraduations(): void {
    const { emitted, logs, filtered, noPoolCreation, fetchError, fetchNull } = this.counts;
    if (emitted > 0) {
      this.quiet = newQuiet();
      return;
    }
    const quiet = this.quiet;
    quiet.hours++;
    quiet.emptyHours = logs === 0 ? quiet.emptyHours + 1 : 0;
    quiet.filtered += filtered;
    quiet.noPoolCreation += noPoolCreation;
    quiet.fetchError += fetchError;
    quiet.fetchNull += fetchNull;

    if (quiet.emptyHours >= NO_GRADUATION_ALERT_HOURS) {
      this.raise('dead',
        `MigrationAccountStream: nothing received from the migration account for ${quiet.emptyHours} hours. ` +
        'The subscription may be dead.');
    } else if (quiet.hours >= NO_GRADUATION_ALERT_HOURS) {
      this.raise('silence',
        `MigrationAccountStream: no graduation for ${quiet.hours} hours, although transactions have arrived ` +
        `(without a migrate line: ${quiet.filtered}, without a pool creation: ${quiet.noPoolCreation}, ` +
        `failed reads: ${quiet.fetchError}, empty reads: ${quiet.fetchNull}). ` +
        'Pump may have changed its programs, or the RPC is not serving the reads.');
    }
  }

  // ── HEALTH CHECK & RECONNECT ───────────────────────────────────────────────

  private startHealthCheck(): void {
    if (this.healthInterval) clearInterval(this.healthInterval);
    this.healthInterval = setInterval(async () => {
      if (this.isStopped || this.isReconnecting) return;
      if (Date.now() < this.reconnectCooldownUntil) return;

      const silentMs = Date.now() - this.lastEventTime;
      if (silentMs > SILENCE_THRESHOLD_MS) {
        this.wsHeartbeatFail++;
        logger.warn('MigrationAccountStream silent — reconnecting', {
          silentMinutes: Math.round(silentMs / 60_000),
          attempt: this.reconnectAttempts + 1,
          rpcRole: this.rpcRole,
        });
        await this.reconnect();
      } else {
        this.wsHeartbeatOk++;
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  /** Keep exactly one slot-watch reference, on whichever connection is active. */
  private syncSlotWatch(): void {
    if (this.watchedConn === this.activeConnection) return;
    this.releaseWatch?.();
    this.watchedConn = this.activeConnection;
    this.releaseWatch = acquireSlotWatch(this.activeConnection);
  }

  /** getSlot() with a hard timeout. True only if the RPC answered in time. */
  private async probe(conn: Connection): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), LIVENESS_TIMEOUT_MS);
    });
    try {
      return await Promise.race([conn.getSlot().then(() => true, () => false), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Transport-level watchdog. Graduations are infrequent, so the 30-min silence
   * check is far too slow to notice a dead socket. This probes the active line
   * every 10s: the socket must be OPEN and getSlot() must answer. Three
   * consecutive failures swap to the other RPC. While on the backup, the primary
   * is probed in the background and restored once it has been healthy for
   * several consecutive probes.
   */
  private startLivenessWatchdog(): void {
    if (this.livenessInterval) clearInterval(this.livenessInterval);
    this.livenessInterval = setInterval(() => {
      this.checkLiveness().catch((err) => {
        logger.warn('MigrationAccountStream liveness check error', {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }, LIVENESS_INTERVAL_MS);
  }

  private async checkLiveness(): Promise<void> {
    if (this.isStopped || this.isReconnecting || this.isSwitching) return;

    const active = this.activeConnection;
    this.syncSlotWatch();
    const alive = isWsOpen(active) && (await isConnectionLive(active, (c) => this.probe(c)));

    // State may have changed while the probe was in flight
    if (active !== this.activeConnection || this.isStopped || this.isReconnecting || this.isSwitching) return;

    if (alive) {
      this.wsHeartbeatOk++;
      this.livenessFails = 0;
    } else {
      this.wsHeartbeatFail++;
      this.livenessFails++;
      logger.warn('MigrationAccountStream liveness probe failed', {
        consecutive: this.livenessFails,
        threshold: LIVENESS_FAILS_BEFORE_FAILOVER,
        rpcRole: this.rpcRole,
        endpoint: getConnectionEndpoint(active),
      });
      if (this.livenessFails >= LIVENESS_FAILS_BEFORE_FAILOVER) {
        const other = this.rpcRole === 'primary' ? this.backupConnection : this.primaryConnection;
        if (other) {
          await this.switchTo(other, 'liveness');
        } else {
          logger.warn('MigrationAccountStream liveness failing but no alternate RPC configured');
        }
        return;
      }
    }

    // Background failback: only while on backup, after a minimum dwell time
    if (
      this.rpcRole === 'backup' &&
      supportsLogsSubscribe(this.primaryConnection) &&
      Date.now() - (this.lastFailoverAtMs ?? 0) >= MIN_BACKUP_DWELL_MS
    ) {
      if (await this.probe(this.primaryConnection)) {
        this.primaryProbeOk++;
        if (this.primaryProbeOk >= PRIMARY_PROBES_BEFORE_FAILBACK) {
          await this.switchTo(this.primaryConnection, 'failback');
        }
      } else {
        this.primaryProbeOk = 0;
      }
    }
  }

  /** Hot-swap the migration subscription to `target`. Verifies the target answers first. */
  private async switchTo(target: Connection, reason: 'liveness' | 'failback'): Promise<void> {
    if (this.isStopped || this.isReconnecting || this.isSwitching || target === this.activeConnection) return;
    if (!supportsLogsSubscribe(target)) {
      logger.warn('MigrationAccountStream switch skipped — logsSubscribe unsupported', {
        reason,
        endpoint: getConnectionEndpoint(target),
      });
      return;
    }

    this.isSwitching = true;
    try {
      // Don't abandon the current line for one that is also down
      if (!(await this.probe(target))) {
        logger.warn('MigrationAccountStream switch aborted — target RPC not responding', {
          reason,
          endpoint: getConnectionEndpoint(target),
        });
        this.primaryProbeOk = 0;
        return;
      }

      const prevRole = this.rpcRole;
      const toPrimary = target === this.primaryConnection;
      // Don't close the old connection: other streams share it, and an explicit
      // close would leave their subscriptions silently dead.
      this.activeConnection = target;
      this.rpcRole = toPrimary ? 'primary' : 'backup';
      if (toPrimary) {
        this.failbackCount++;
      } else {
        this.failoverCount++;
        this.lastFailoverAtMs = Date.now();
      }
      enableWsReconnect(target, 3);
      await this.subscribe();

      this.lastEventTime = Date.now();
      this.livenessFails = 0;
      this.primaryProbeOk = 0;
      this.reconnectCooldownUntil = Date.now() + RECONNECT_COOLDOWN_MS;
      resetWsReconnectCount(target);
      logger.info('MigrationAccountStream RPC role changed', {
        from: prevRole,
        to: this.rpcRole,
        reason,
        endpoint: getConnectionEndpoint(target),
      });
    } finally {
      this.isSwitching = false;
    }
  }

  private async reconnect(): Promise<void> {
    if (this.isStopped || this.isReconnecting || this.isSwitching) return;
    this.isReconnecting = true;

    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      logger.error('MigrationAccountStream max reconnect attempts reached — triggering HALT', {
        reconnectAttempts: this.reconnectAttempts,
      });
      bus.emit('system:halt', { reason: 'Migration stream WebSocket unrecoverable', resumeAt: undefined });
      this.isReconnecting = false;
      return;
    }

    this.reconnectAttempts++;
    this.reconnectTotal++;
    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts - 1),
      RECONNECT_MAX_DELAY_MS
    );

    logger.info('MigrationAccountStream reconnecting', {
      attempt: this.reconnectAttempts,
      delayMs: delay,
      budget: `${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`,
      rpcRole: this.rpcRole,
    });
    await new Promise((r) => setTimeout(r, delay));

    // Alternate primary/backup on each attempt
    if (this.backupConnection && this.reconnectAttempts % 2 === 1) {
      if (supportsLogsSubscribe(this.backupConnection)) {
        this.activeConnection = this.backupConnection;
        this.rpcRole = 'backup';
        this.failoverCount++;
        this.lastFailoverAtMs = Date.now();
        enableWsReconnect(this.activeConnection, 3);
        logger.info('MigrationAccountStream failed over to backup RPC');
      }
    } else if (this.reconnectAttempts > 1) {
      this.activeConnection = this.primaryConnection;
      this.rpcRole = 'primary';
      enableWsReconnect(this.activeConnection, 3);
      logger.info('MigrationAccountStream failed back to primary RPC');
    }

    try {
      await this.subscribe();

      const reachable = await Promise.race([
        this.activeConnection.getSlot().then(() => true, () => false),
        new Promise<false>((r) => setTimeout(() => r(false), 5_000)),
      ]);
      if (!reachable) {
        logger.warn('MigrationAccountStream reconnected but RPC still unreachable — will retry next cycle');
        this.reconnectCooldownUntil = Date.now() + RECONNECT_COOLDOWN_MS;
        return;
      }

      this.lastEventTime = Date.now();
      this.reconnectCooldownUntil = Date.now() + RECONNECT_COOLDOWN_MS;
      resetWsReconnectCount(this.activeConnection);
      logger.info('MigrationAccountStream reconnected successfully', {
        attempt: this.reconnectAttempts,
        rpcRole: this.rpcRole,
      });
    } catch (err) {
      logger.error('MigrationAccountStream reconnect failed', {
        attempt: this.reconnectAttempts,
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.isReconnecting = false;
    }
  }

  // ── TELEMETRY ──────────────────────────────────────────────────────────────

  public getTelemetry(): {
    reconnectAttempts: number;
    reconnectTotal: number;
    rpcRole: 'primary' | 'backup';
    failoverCount: number;
    failbackCount: number;
    wsHeartbeatOk: number;
    wsHeartbeatFail: number;
    sigDedupSize: number;
    tokenDedupSize: number;
    graduations: ReturnType<typeof newCounts>;
  } {
    return {
      reconnectAttempts: this.reconnectAttempts,
      reconnectTotal:    this.reconnectTotal,
      rpcRole:           this.rpcRole,
      failoverCount:     this.failoverCount,
      failbackCount:     this.failbackCount,
      wsHeartbeatOk:     this.wsHeartbeatOk,
      wsHeartbeatFail:   this.wsHeartbeatFail,
      sigDedupSize:      this.signatureSeen.size,
      tokenDedupSize:    this.seenMints.size,
      graduations:       { ...this.counts },
    };
  }

  // ── USABLE CONNECTION PICKER ───────────────────────────────────────────────

  private async pickUsableConnection(): Promise<Connection | null> {
    const candidates = [this.primaryConnection, this.backupConnection].filter(Boolean) as Connection[];
    for (const conn of candidates) {
      if (!supportsLogsSubscribe(conn)) {
        logger.warn('MigrationAccountStream RPC skipped — logsSubscribe unsupported', {
          endpoint: getConnectionEndpoint(conn),
        });
        disableWsReconnect(conn);
        continue;
      }
      try {
        await conn.getSlot();
        return conn;
      } catch {
        logger.warn('MigrationAccountStream RPC unreachable at startup — trying next', {
          endpoint: getConnectionEndpoint(conn),
        });
        disableWsReconnect(conn);
      }
    }
    logger.warn('MigrationAccountStream all RPCs unreachable at startup — using primary as fallback');
    return null;
  }
}

// ── PARSE HELPER ────────────────────────────────────────────────────────────

/**
 * The events for the pools a transaction shows pump creating (see pumpMigration.ts for the rule).
 *
 * deployer: accountKeys[0], the fee payer. NOT the token's creator. Field kept as `deployer` to match
 * PumpSwapGraduationEvent.
 */
function graduationEvents(
  tx: VersionedTransactionResponse,
  reading: MigrationReading,
  signature: string,
  slot: number
): PumpSwapGraduationEvent[] {
  const feePayer = reading.pools.length > 0 ? tx.transaction.message.staticAccountKeys[0]?.toBase58() : undefined;
  return reading.pools.map((pool) => ({
    signature,
    slot,
    tokenCA: pool.tokenCA,
    poolAddress: pool.poolAddress,
    deployer: feePayer ?? 'unknown',
    initialLiquiditySOL: pool.liquiditySOL,
    detectedAt: Date.now(),
  }));
}

/** The first graduation in a transaction, or null. */
export function parsePoolCreation(
  tx: VersionedTransactionResponse,
  signature: string,
  slot: number
): PumpSwapGraduationEvent | null {
  return graduationEvents(tx, readMigration(tx), signature, slot)[0] ?? null;
}
