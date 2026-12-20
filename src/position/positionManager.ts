import { randomUUID } from 'crypto';
import {
  TradePosition,
  TradeSignal,
  TakeProfitTier,
  SystemMode,
  SurvivalSnapshot,
} from '../core/types';
import { bus } from '../core/eventBus';
import { logger } from '../core/logger';
import { isValidPoolAddress } from '../core/poolAddress';

interface PositionConfig {
  mode: SystemMode;
  capitalUSD: number;
  sizePct: number;           // fraction of capital per trade
  maxConcurrent: number;
  maxTradesPerDay: number;
  stopLossPct: number;       // e.g. 0.60 for 60% stop loss
  maxHoldMs: number;
  solPriceUSD: number;       // current SOL price (updated externally)
  tightStopWindowMs: number; // early-hold window where tightStopPct applies
  tightStopPct: number;      // tighter stop used within tightStopWindowMs of entry
  allowNoPoolTrades?: boolean; // ALLOW_NO_POOL_TRADES: let SINGLE_WALLET trades open without a real pool
  onChainPriceFreshMs?: number; // poller prices are ignored while an on-chain tick is this fresh; 0 (default) = never ignore
  pollerGuardPct?: number;      // a poller price this many percent from the on-chain price is never applied; 0 (default) = off
  /**
   * Live trading: a position may only be closed after a verified, complete SELL has been registered
   * with registerVerifiedExit(). Default false (paper mode closes on the price signal alone).
   */
  requireVerifiedExit?: boolean;
}

/** Proof that a SELL fully closed a position on chain. Produced by SellExecutor, never by a price tick. */
export interface VerifiedExitProof {
  ledgerEntryId: string;
  signature: string;
  fullyClosed: boolean;
  soldRaw: string;
}

/** Real-BUY fill details recorded on the position. Token quantities are base units (digit strings). */
export interface EntryFill {
  positionId: string;
  ledgerEntryId: string;
  signature: string;
  tokenRaw: string;
  decimals: number;
  tokenProgram: string;
}

/** Everything needed to rebuild one open live position from verified ledger records. */
export interface RestorePositionInput {
  positionId: string;
  tokenCA: string;
  ledgerEntryId: string;
  signature: string;
  decimals: number;
  tokenProgram: string;
  /** Verified BUY quantity and what is still held after verified SELLs (base units, digit strings). */
  originalTokenRaw: string;
  remainingTokenRaw: string;
  entryPriceSOL: number;
  costBasisSOL: number;
  sizeUSD: number;
  entryTimestamp: Date;
  sourceWallets: string[];
  maxHoldMs: number;
  stopLossPct: number;
  recoveredAt: Date;
}

/** The first ticks of each position are logged, so an early stop can be explained afterwards. */
const TICK_LOG_LIMIT = 3;

/** Prices from these sources are read from the chain: pool reserves, or the price of a swap. */
const ONCHAIN_SOURCES = new Set(['pool', 'swap']);

/**
 * Default for onChainPriceFreshMs: off. Poller prices (DexScreener / Jupiter) can disagree wildly
 * with the pool a position was opened on, but the pool stream was itself serving cached reserves for
 * up to 2s after a swap, and the poller turned out to be right in at least one of those cases.
 * With the stream fixed the rule can be switched on once the disagreement logs show which side is
 * right; until then a disagreement is only logged.
 */
export const DEFAULT_ONCHAIN_PRICE_FRESH_MS = 0;

/** A poller price this far from the on-chain price gets one log line per position. */
const POLLER_DISAGREEMENT_LOG_PCT = 0.25;

/** With the rule off, disagreements are still logged against an on-chain tick this fresh. */
const DISAGREEMENT_LOG_WINDOW_MS = 15_000;

/**
 * Default for pollerGuardPct: off here, so a PositionManager built without it behaves as before; the
 * engine passes POLLER_GUARD_PCT (default 25) from the config.
 *
 * The guard exists because the age of the last pool tick says nothing about whether a pool is
 * stale: a pool with no swaps is quiet, its price cannot have moved, and a poller price far from it
 * (two real exits were closed at -88% and -90% against a pool that had been quiet for 2.2 s) is the
 * poller being wrong. Such a price is not applied; the pool is asked to re-read instead, and what it
 * says is applied.
 */
export const DEFAULT_POLLER_GUARD_PCT = 0;

/** The guard only protects against an on-chain price younger than this; older means the stream is likely dead. */
const POLLER_GUARD_MAX_AGE_MS = 60_000;

/** At most one fresh-read request per position per this long, however many poller prices arrive. */
const PRICE_CHECK_MIN_INTERVAL_MS = 1_000;

interface Tick {
  price: number;
  at: number;
  source: string;
}

interface TickTrace {
  count: number;
  last?: Tick;
  prev?: Tick;
}

/**
 * Per position: every poller price that arrived while a recent on-chain price existed, compared with
 * that on-chain price. A summary goes in the Trade CLOSED log, so the typical gap (not just the
 * outliers that get their own line) can be read off a day's closes.
 */
interface PollerStats {
  ignored: number;   // poller prices dropped by the price rule (always 0 while the rule is off)
  deferred: number;  // poller prices dropped by the guard because they were far from the on-chain price
  logged: boolean;   // the one-per-position disagreement line has been written
  compared: number;  // poller prices compared with a recent on-chain price
  devSum: number;    // sum of (poller / on-chain - 1), for the mean
  devExtreme: number; // the signed deviation with the largest magnitude
  lastCheckAt: number; // when a fresh pool read was last requested for this position
}

export class PositionManager {
  private readonly MAX_CLOSED_POSITIONS = 500;
  private positions: Map<string, TradePosition> = new Map(); // tokenCA → position
  private tickTraces: Map<string, TickTrace> = new Map();   // tokenCA → recent ticks (diagnostics only)
  private onChainTicks: Map<string, Tick> = new Map();      // tokenCA → latest pool/swap price (drives the poller rule)
  private pollerStats: Map<string, PollerStats> = new Map();  // tokenCA → how the poller compared with the chain
  private openTokenCAs: Set<string> = new Set();
  private closedPositions: TradePosition[] = [];
  private tradesToday: number = 0;
  private verifiedExits: Map<string, VerifiedExitProof> = new Map();   // tokenCA → proof of a complete verified SELL
  private exitBlockedLogAt: Map<string, number> = new Map();           // tokenCA → last time a blocked close was logged
  private config: PositionConfig;
  private monitorInterval: ReturnType<typeof setInterval> | null = null;
  private dailyResetTimeout: ReturnType<typeof setTimeout> | null = null;
  private dailyResetInterval: ReturnType<typeof setInterval> | null = null;

  constructor(config: PositionConfig) {
    this.config = config;
  }

  start(): void {
    // Monitor open positions every 10 seconds for time exits & stop losses
    this.monitorInterval = setInterval(() => this.monitorPositions(), 10_000);

    // Reset daily trade count at midnight UTC
    const now = new Date();
    const msUntilMidnight =
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).getTime() - now.getTime();
    this.dailyResetTimeout = setTimeout(() => {
      this.tradesToday = 0;
      this.dailyResetInterval = setInterval(() => { this.tradesToday = 0; }, 86_400_000);
    }, msUntilMidnight);

    logger.info('PositionManager started', {
      mode: this.config.mode,
      maxConcurrent: this.config.maxConcurrent,
      maxTradesPerDay: this.config.maxTradesPerDay,
      stopLossPct: this.config.stopLossPct,
      maxHoldMs: this.config.maxHoldMs,
    });
  }

  stop(): void {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }
    if (this.dailyResetTimeout) {
      clearTimeout(this.dailyResetTimeout);
      this.dailyResetTimeout = null;
    }
    if (this.dailyResetInterval) {
      clearInterval(this.dailyResetInterval);
      this.dailyResetInterval = null;
    }
  }

  updateSOLPrice(priceUSD: number): void {
    this.config.solPriceUSD = priceUSD;
  }

  /**
   * Attempt to open a trade from a signal. Returns true if trade was opened.
   */
  openTrade(signal: TradeSignal, survival: SurvivalSnapshot, fill?: EntryFill): boolean {
    // Gate: copy-trades need a real pool (backstop for the trade:signal gate)
    if (signal.source === 'SINGLE_WALLET' && !this.config.allowNoPoolTrades && !isValidPoolAddress(signal.poolAddress)) {
      logger.warn('Trade refused: SINGLE_WALLET signal without a real pool address', { tokenCA: signal.tokenCA });
      return false;
    }

    // Gate: survival halt
    if (survival.state === 'HALT') {
      logger.warn('Trade blocked: SURVIVAL_HALT', { tokenCA: signal.tokenCA });
      return false;
    }

    // Gate: max concurrent
    if (this.positions.size >= this.config.maxConcurrent) {
      logger.info('Trade blocked: MAX_CONCURRENT', {
        tokenCA: signal.tokenCA,
        openPositions: this.positions.size,
      });
      return false;
    }

    // Gate: max trades per day
    if (this.tradesToday >= this.config.maxTradesPerDay) {
      logger.info('Trade blocked: MAX_DAILY_TRADES', {
        tokenCA: signal.tokenCA,
        tradesToday: this.tradesToday,
      });
      return false;
    }

    // Gate: already have position in this token — reject duplicate
    if (this.openTokenCAs.has(signal.tokenCA)) {
      logger.warn('DUPLICATE REJECTED', {
        tokenCA: signal.tokenCA,
        existingPositionId: this.positions.get(signal.tokenCA)?.id,
      });
      return false;
    }

    // Size calculation
    let sizeSOL = this.calculateSize(signal, survival);
    if (typeof signal.overrideSizeUSD === 'number' && signal.overrideSizeUSD > 0) {
      sizeSOL = signal.overrideSizeUSD / this.config.solPriceUSD;
    }
    let sizeUSD = sizeSOL * this.config.solPriceUSD;

    // Safety floor: never risk more than 5% of capital on one trade
    const maxSizeUSD = this.config.capitalUSD * 0.05;
    if (sizeUSD > maxSizeUSD) {
      sizeSOL = maxSizeUSD / this.config.solPriceUSD;
      sizeUSD = sizeSOL * this.config.solPriceUSD;
    }

    // Build exit tiers — aggressive for memecoins
    const tiers = this.buildExitTiers();

    const maxHoldMs = signal.overrideMaxHoldMs ?? this.config.maxHoldMs;

    const position: TradePosition = {
      id: fill?.positionId ?? randomUUID(),
      tokenCA: signal.tokenCA,
      mode: this.config.mode,
      entryPriceSOL: signal.entryPriceSOL,
      entryTimestamp: new Date(),
      sizeSOL,
      sizeUSD,
      sourceWallets: [signal.triggerWallet, ...signal.clusterWallets.filter(w => w !== signal.triggerWallet)],
      reBuyCount: 0,
      maxHoldMs,
      stopLossPct: this.config.stopLossPct,
      takeProfitTiers: tiers,
      peakPriceSOL: signal.entryPriceSOL,
      lastPriceSOL: signal.entryPriceSOL,
      lastCheckedAt: new Date(),
      status: 'OPEN',
      isProbe: signal.isProbe,
      priceBasisInvalid: signal.entryPriceSOL === 0,
      entryPriceBasis: signal.entryPriceSOL > 0 ? 'OPEN_PRICE' : undefined,
      ...(fill
        ? {
            entryTokenRaw: fill.tokenRaw,
            entryDecimals: fill.decimals,
            entryTokenProgram: fill.tokenProgram,
            entrySignature: fill.signature,
            entryLedgerId: fill.ledgerEntryId,
          }
        : {}),
    };

    this.positions.set(signal.tokenCA, position);
    this.openTokenCAs.add(signal.tokenCA);
    this.tradesToday++;

    bus.emit('position:opened', position);

    logger.info('Trade OPENED', {
      id: position.id,
      tokenCA: signal.tokenCA,
      mode: this.config.mode,
      sizeSOL: sizeSOL.toFixed(4),
      sizeUSD: sizeUSD.toFixed(2),
      source: signal.source,
      triggerWallet: signal.triggerWallet,
      score: signal.score.toFixed(1),
      walletTier: signal.walletTier,
      clusterSize: signal.clusterSize,
      maxHoldMs,
      stopLossPct: this.config.stopLossPct,
    });

    return true;
  }

  /**
   * Rebuild an open position that a previous run bought and verified. Never used for new trades:
   * it applies none of openTrade's entry gates, does not count toward today's trades, and refuses to
   * overwrite an existing position, so running recovery twice cannot duplicate anything.
   */
  restorePosition(input: RestorePositionInput): boolean {
    if (this.positions.has(input.tokenCA) || this.openTokenCAs.has(input.tokenCA)) return false;
    for (const p of this.positions.values()) if (p.id === input.positionId) return false;

    const original = BigInt(input.originalTokenRaw);
    const remaining = BigInt(input.remainingTokenRaw);
    if (original <= 0n || remaining <= 0n || remaining > original) return false;

    // The share still held keeps its share of the cost; take-profit tiers already used are not offered again.
    const heldFraction = Number((remaining * 1_000_000n) / original) / 1_000_000;
    const soldFraction = 1 - heldFraction;
    let cumulative = 0;
    const tiers = this.buildExitTiers().map((t) => {
      cumulative += t.pct;
      return cumulative <= soldFraction + 1e-9 ? { ...t, triggered: true, triggeredAt: input.recoveredAt } : t;
    });

    const position: TradePosition = {
      id: input.positionId,
      tokenCA: input.tokenCA,
      mode: this.config.mode,
      entryPriceSOL: input.entryPriceSOL,
      entryTimestamp: input.entryTimestamp,
      sizeSOL: input.costBasisSOL * heldFraction,
      sizeUSD: input.sizeUSD * heldFraction,
      sourceWallets: input.sourceWallets,
      reBuyCount: 0,
      maxHoldMs: input.maxHoldMs,
      stopLossPct: input.stopLossPct,
      takeProfitTiers: tiers,
      peakPriceSOL: input.entryPriceSOL,
      lastPriceSOL: input.entryPriceSOL,
      lastCheckedAt: input.recoveredAt,
      status: 'OPEN',
      priceBasisInvalid: input.entryPriceSOL === 0,
      entryPriceBasis: input.entryPriceSOL > 0 ? 'OPEN_PRICE' : undefined,
      entryTokenRaw: input.originalTokenRaw,
      entryDecimals: input.decimals,
      entryTokenProgram: input.tokenProgram,
      entrySignature: input.signature,
      entryLedgerId: input.ledgerEntryId,
      restoredFromLedger: {
        originalTokenRaw: input.originalTokenRaw,
        remainingTokenRaw: input.remainingTokenRaw,
        recoveredAt: input.recoveredAt.toISOString(),
      },
    };
    this.positions.set(input.tokenCA, position);
    this.openTokenCAs.add(input.tokenCA);
    bus.emit('position:restored', position);
    logger.warn('Position RESTORED from the execution ledger', {
      id: position.id, tokenCA: input.tokenCA, remainingTokenRaw: input.remainingTokenRaw, originalTokenRaw: input.originalTokenRaw,
    });
    return true;
  }

  hasPositionId(positionId: string): boolean {
    for (const p of this.positions.values()) if (p.id === positionId) return true;
    return false;
  }

  /** `observedAt` is when the price was actually read from the chain, if the source knows (else now). */
  private noteOnChainTick(tokenCA: string, price: number, source: string, observedAt?: number): void {
    if (ONCHAIN_SOURCES.has(source) && Number.isFinite(price) && price > 0) {
      const now = Date.now();
      const at = observedAt !== undefined && Number.isFinite(observedAt) ? Math.min(observedAt, now) : now;
      this.onChainTicks.set(tokenCA, { price, at, source });
    }
  }

  /**
   * What to do with a poller price (DexScreener/Jupiter): true means drop it.
   *
   * 1. The guard (pollerGuardPct > 0). While the position has an on-chain price (pool stream or
   *    swap print) younger than POLLER_GUARD_MAX_AGE_MS, a poller price that many percent away from
   *    it is never applied. A fresh read of the pool is requested instead (position:priceCheck, at
   *    most once a second), and the price the pool then reports is applied. The age of the last pool
   *    tick is deliberately not the test: a pool with no swaps is quiet, not stale.
   * 2. The price rule. With onChainPriceFreshMs > 0, a poller price is ignored while the position
   *    has an on-chain price read within that window; after it, or when there never was one, poller
   *    prices count. With it 0 (the default) nothing is ignored, but a poller price that disagrees
   *    with a recent on-chain price is still logged once per position.
   *
   * Either way, every poller price compared with a recent on-chain price is tallied (PollerStats).
   */
  private shouldIgnorePollerTick(position: TradePosition, price: number, source: string): boolean {
    if (source.startsWith('poller:') === false) return false;
    const freshMs = this.config.onChainPriceFreshMs ?? DEFAULT_ONCHAIN_PRICE_FRESH_MS;
    const ruleOn = freshMs > 0;
    const guardPct = this.config.pollerGuardPct ?? DEFAULT_POLLER_GUARD_PCT;

    const onChain = this.onChainTicks.get(position.tokenCA);
    if (onChain === undefined) return false;
    const now = Date.now();
    const ageMs = now - onChain.at;
    const ruleWindowMs = ruleOn ? freshMs : DISAGREEMENT_LOG_WINDOW_MS;
    if (ageMs > Math.max(guardPct > 0 ? POLLER_GUARD_MAX_AGE_MS : 0, ruleWindowMs)) return false;

    const state: PollerStats = this.pollerStats.get(position.tokenCA) ?? {
      ignored: 0,
      deferred: 0,
      logged: false,
      compared: 0,
      devSum: 0,
      devExtreme: 0,
      lastCheckAt: 0,
    };
    this.pollerStats.set(position.tokenCA, state);

    const deviation = price / onChain.price - 1;
    if (Number.isFinite(deviation)) {
      state.compared++;
      state.devSum += deviation;
      if (Math.abs(deviation) > Math.abs(state.devExtreme)) state.devExtreme = deviation;
    }
    const logFields = {
      tokenCA: position.tokenCA,
      pollerSource: source,
      pollerPriceSOL: price,
      onChainSource: onChain.source,
      onChainPriceSOL: onChain.price,
      onChainAgeMs: ageMs,
      deviationPct: (deviation * 100).toFixed(1),
    };

    // 1. The guard
    if (guardPct > 0 && Number.isFinite(deviation) && Math.abs(deviation) >= guardPct / 100) {
      state.deferred++;
      if (state.logged === false) {
        state.logged = true;
        logger.info('Poller price deferred: far from the on-chain price, asking the pool to re-read', {
          ...logFields,
          guardPct,
        });
      }
      if (now - state.lastCheckAt >= PRICE_CHECK_MIN_INTERVAL_MS) {
        state.lastCheckAt = now;
        bus.emit('position:priceCheck', { tokenCA: position.tokenCA });
      }
      return true;
    }

    // 2. The price rule
    if (ageMs > ruleWindowMs) return false;
    if (ruleOn) state.ignored++;
    if (state.logged === false && Math.abs(deviation) >= POLLER_DISAGREEMENT_LOG_PCT) {
      state.logged = true;
      logger.info(
        ruleOn
          ? 'Poller price ignored: disagrees with the on-chain price'
          : 'Poller price disagrees with the on-chain price (applied: rule off)',
        logFields
      );
    }
    return ruleOn;
  }

  /** Keeps the last two ticks per position and logs the first few, with the price source of each. */
  private recordTick(position: TradePosition, price: number, source: string): void {
    const trace = this.tickTraces.get(position.tokenCA) ?? { count: 0 };
    trace.prev = trace.last;
    trace.last = { price, at: Date.now(), source };
    trace.count++;
    this.tickTraces.set(position.tokenCA, trace);

    if (trace.count <= TICK_LOG_LIMIT) {
      logger.info('Position tick', {
        tokenCA: position.tokenCA,
        n: trace.count,
        source,
        priceSOL: price,
        anchoring: position.entryPriceSOL === 0,
        multiple: position.entryPriceSOL > 0 ? (price / position.entryPriceSOL).toFixed(3) : undefined,
        sinceOpenMs: trace.last.at - position.entryTimestamp.getTime(),
      });
    }
  }

  /** Summary of the last two ticks for the close log: was it a gap between ticks, and from which source. */
  private tickSummary(position: TradePosition): Record<string, unknown> {
    const trace = this.tickTraces.get(position.tokenCA);
    const entry = position.entryPriceSOL;
    const multipleOf = (t?: Tick) => (t !== undefined && entry > 0 ? (t.price / entry).toFixed(3) : undefined);
    const poller = this.pollerStats.get(position.tokenCA);
    const compared = poller?.compared ?? 0;
    return {
      entryPriceBasis: position.entryPriceBasis,
      peakMultiple: entry > 0 ? (position.peakPriceSOL / entry).toFixed(3) : undefined,
      ticksSeen: trace?.count ?? 0,
      pollerTicksIgnored: poller?.ignored ?? 0,
      pollerDeferred: poller?.deferred ?? 0,
      pollerCompared: compared,
      // poller price vs the on-chain price it was compared with, in percent: the mean, and the
      // single largest gap (signed); undefined when no poller price met a recent on-chain price
      pollerDevMeanPct: poller && compared > 0 ? ((poller.devSum / compared) * 100).toFixed(1) : undefined,
      pollerDevExtremePct: poller && compared > 0 ? (poller.devExtreme * 100).toFixed(1) : undefined,
      lastTickSource: trace?.last?.source,
      lastTickMultiple: multipleOf(trace?.last),
      prevTickSource: trace?.prev?.source,
      prevTickMultiple: multipleOf(trace?.prev),
      msBetweenLastTicks: trace?.last && trace.prev ? trace.last.at - trace.prev.at : undefined,
      msSinceLastTick: trace?.last ? Date.now() - trace.last.at : undefined,
    };
  }

  private effectiveStopPct(position: TradePosition): number {
    const ageMs = Date.now() - position.entryTimestamp.getTime();
    if (ageMs < this.config.tightStopWindowMs) return this.config.tightStopPct;
    return position.stopLossPct;
  }

  /**
   * Update price for a token and check exit conditions.
   */
  updatePrice(tokenCA: string, currentPriceSOL: number, source: string = 'unknown', observedAt?: number): void {
    const position = this.positions.get(tokenCA);
    if (!position) return;

    this.noteOnChainTick(tokenCA, currentPriceSOL, source, observedAt);
    if (this.shouldIgnorePollerTick(position, currentPriceSOL, source)) return;
    this.recordTick(position, currentPriceSOL, source);

    // Anchor entry price on first valid tick — do not evaluate exits on the anchoring tick.
    if (position.entryPriceSOL === 0 && currentPriceSOL > 0) {
      position.entryPriceSOL = currentPriceSOL;
      position.peakPriceSOL  = currentPriceSOL;
      position.lastPriceSOL  = currentPriceSOL;
      position.entryPriceBasis  = 'FIRST_TICK';
      position.priceBasisInvalid = false;
      position.lastCheckedAt = new Date();
      return;
    }

    // Never evaluate exits while entry is unanchored.
    if (position.priceBasisInvalid || position.entryPriceSOL === 0) return;

    position.lastCheckedAt = new Date();
    position.lastPriceSOL = currentPriceSOL;

    // Track peak
    if (currentPriceSOL > position.peakPriceSOL) {
      position.peakPriceSOL = currentPriceSOL;
    }

    const multiple = currentPriceSOL / position.entryPriceSOL;
    const holdMs = Date.now() - position.entryTimestamp.getTime();

    logger.debug('Price update received', {
      tokenCA,
      currentPriceSOL: currentPriceSOL.toFixed(12),
      entryPriceSOL: position.entryPriceSOL.toFixed(12),
      multiple: multiple.toFixed(3),
      peakMultiple: (position.peakPriceSOL / position.entryPriceSOL).toFixed(3),
      holdMs,
    });

    // Hard stop
    const effectiveStopPct = this.effectiveStopPct(position);
    if (multiple <= (1 - effectiveStopPct)) {
      const pct = (1 - multiple) * 100;
      if (effectiveStopPct === this.config.tightStopPct && holdMs < this.config.tightStopWindowMs) {
        this.closePosition(tokenCA, `EARLY_STOP (${pct.toFixed(1)}% loss, ${holdMs}ms)`, currentPriceSOL);
      } else {
        this.closePosition(tokenCA, `HARD_STOP (${pct.toFixed(1)}% loss)`, currentPriceSOL);
      }
      return;
    }

    // Check take-profit tiers
    for (const [i, tier] of position.takeProfitTiers.entries()) {
      if (tier.triggered) continue;
      if (multiple >= tier.multiple) {
        tier.triggered = true;
        tier.triggeredAt = new Date();
        const tierNum = i + 1;
        bus.emit('position:tierClosed', {
          positionId: position.id,
          tier: tierNum,
          pctClosed: tier.pct,
          exitPriceSOL: currentPriceSOL,
          exitTimestamp: new Date(),
          exitMode: `TP_TIER_${tierNum}`,
        });
        logger.info('Take-profit tier hit', {
          tokenCA,
          multiple: tier.multiple,
          currentMultiple: multiple.toFixed(2),
          exitPct: (tier.pct * 100).toFixed(0) + '%',
        });
      }
    }

    // If all tiers triggered, tier 4 retired the residual — terminal close
    const allTriggered = position.takeProfitTiers.every(t => t.triggered);
    if (allTriggered) {
      this.closePosition(tokenCA, 'TP_TIER_4', currentPriceSOL);
      return;
    }

    // Trailing stop: activate at 1.15x peak, trail at -25% from peak
    const peakMultiple = position.peakPriceSOL / position.entryPriceSOL;
    if (peakMultiple >= 1.15 && multiple <= peakMultiple * 0.75) {
      const trailFloor = peakMultiple * 0.75;
      this.closePosition(tokenCA, `TRAILING_STOP (peak ${peakMultiple.toFixed(2)}x, trail floor ${trailFloor.toFixed(2)}x, now ${multiple.toFixed(2)}x)`, currentPriceSOL);
      return;
    }
  }

  /**
   * Close all positions in emergency.
   */
  emergencyCloseAll(reason: string): void {
    for (const [tokenCA] of this.positions) {
      this.closePosition(tokenCA, `EMERGENCY: ${reason}`);
    }
  }

  /**
   * Force close a position from an external strategy (e.g. CURVE_SAFETY_EXIT).
   */
  forceClose(tokenCA: string, reason: string, exitPriceSOL?: number): void {
    this.closePosition(tokenCA, reason, exitPriceSOL);
  }

  hasPosition(tokenCA: string): boolean {
    return this.positions.has(tokenCA);
  }

  getOpenPositions(): TradePosition[] {
    return Array.from(this.positions.values());
  }

  getClosedPositions(): TradePosition[] {
    return this.closedPositions;
  }

  getStats() {
    const closed = this.closedPositions;
    const wins = closed.filter(p => p.outcome === 'WIN').length;
    const losses = closed.filter(p => p.outcome === 'LOSS').length;
    const totalPnL = closed.reduce((s, p) => s + (p.realizedPnLSOL ?? 0), 0);
    return {
      openCount: this.positions.size,
      closedCount: closed.length,
      wins,
      losses,
      winRate: closed.length > 0 ? wins / closed.length : 0,
      totalPnLSOL: totalPnL,
      tradesToday: this.tradesToday,
    };
  }

  /**
   * Record that a complete SELL was verified on chain for this position. Only a proof with
   * fullyClosed === true unlocks closing; a partial exit proof is rejected.
   */
  registerVerifiedExit(tokenCA: string, proof: VerifiedExitProof): boolean {
    if (!this.positions.has(tokenCA)) return false;
    if (!proof.fullyClosed || !proof.signature || !proof.ledgerEntryId) {
      logger.warn('Verified exit rejected: proof is not a complete, signed, ledgered SELL', { tokenCA });
      return false;
    }
    this.verifiedExits.set(tokenCA, proof);
    return true;
  }

  private closePosition(tokenCA: string, reason: string, exitPriceSOL?: number): void {
    const position = this.positions.get(tokenCA);
    if (!position) return;

    // INVARIANT (live): no position is marked closed without a verified, complete SELL.
    if (this.config.requireVerifiedExit && !this.verifiedExits.has(tokenCA)) {
      const last = this.exitBlockedLogAt.get(tokenCA) ?? 0;
      if (Date.now() - last > 60_000) {
        this.exitBlockedLogAt.set(tokenCA, Date.now());
        logger.error('CLOSE BLOCKED: position stays open until a SELL is verified on chain', { tokenCA, reason });
      }
      return;
    }
    this.verifiedExits.delete(tokenCA);
    this.exitBlockedLogAt.delete(tokenCA);

    position.status = 'CLOSED';
    position.exitReason = reason;

    // Use provided exit price, fall back to lastPriceSOL (initialized to entryPriceSOL).
    // The 0.7x fallback only fires if effectiveExitPrice is somehow 0 (should never happen).
    const effectiveExitPrice = exitPriceSOL ?? position.lastPriceSOL;
    if (effectiveExitPrice > 0) {
      const terminalMultiple = effectiveExitPrice / position.entryPriceSOL;
      // Weighted realized multiple: each triggered tier sold its pct at its
      // target multiple; the residual sold at the terminal exit multiple.
      // When no tiers triggered, residualPct = 1 and this reduces to the
      // plain terminal multiple (backward-compatible with non-tier exits).
      let tierContribution = 0;
      let triggeredPct = 0;
      for (const tier of position.takeProfitTiers) {
        if (tier.triggered) {
          tierContribution += tier.pct * tier.multiple;
          triggeredPct += tier.pct;
        }
      }
      const residualPct = 1 - triggeredPct;
      const multiple = tierContribution + residualPct * terminalMultiple;
      position.realizedMultiple = multiple;
      position.realizedPnLSOL = (multiple - 1) * position.sizeSOL;
      position.outcome = multiple >= 1.02 ? 'WIN' : multiple <= 0.98 ? 'LOSS' : 'BREAKEVEN';
    } else {
      // Defensive fallback — should never trigger since lastPriceSOL = entryPriceSOL on open
      position.realizedMultiple = 0.7;
      position.realizedPnLSOL = -0.3 * position.sizeSOL;
      position.outcome = 'LOSS';
    }

    this.positions.delete(tokenCA);
    this.openTokenCAs.delete(tokenCA);
    this.closedPositions.push(position);

    // Cap in-memory buffer — full history lives in SQLite journal
    if (this.closedPositions.length > this.MAX_CLOSED_POSITIONS) {
      this.closedPositions.splice(0, this.closedPositions.length - this.MAX_CLOSED_POSITIONS);
    }

    bus.emit('position:closed', position);

    logger.info('Trade CLOSED', {
      id: position.id,
      tokenCA,
      reason,
      mode: position.mode,
      multiple: position.realizedMultiple?.toFixed(3),
      pnlSOL: position.realizedPnLSOL?.toFixed(4),
      outcome: position.outcome,
      holdMs: Date.now() - position.entryTimestamp.getTime(),
      reBuyCount: position.reBuyCount,
      ...this.tickSummary(position),
    });
    this.tickTraces.delete(tokenCA);
    this.onChainTicks.delete(tokenCA);
    this.pollerStats.delete(tokenCA);
  }

  private monitorPositions(): void {
    const now = Date.now();
    // Snapshot keys — iterate the snapshot, not the live map
    const positions = [...this.positions.entries()];
    logger.debug(`[PositionMonitor] Evaluating ${positions.length} positions`);

    for (const [tokenCA, position] of positions) {
      try {
        // Guard: already closed by a concurrent path (swap:detected, forceClose, etc.)
        if (!this.positions.has(tokenCA)) continue;

        const holdMs = now - position.entryTimestamp.getTime();

        // Max hold: edge expired — pass last known price so we don't fallback to 0.7x
        if (holdMs > position.maxHoldMs) {
          this.closePosition(tokenCA, `MAX_HOLD (held ${Math.round(holdMs / 1000)}s)`, position.lastPriceSOL);
          continue;
        }

        // Safety pull: if price feed is dead for 60s, exit at last known price
        // Waiting blind is riskier than exiting with stale data
        const staleSince = now - position.lastCheckedAt.getTime();
        if (staleSince > 60_000) {
          this.closePosition(tokenCA, `STALE_EXIT (no price data for ${Math.round(staleSince / 1000)}s)`, position.lastPriceSOL);
          continue;
        }
        if (staleSince > 30_000) {
          logger.warn('Position price stale', {
            tokenCA,
            staleSinceMs: staleSince,
          });
        }
      } catch (err) {
        logger.error('[PositionMonitor] Error evaluating position', {
          tokenCA,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private calculateSize(signal: TradeSignal, survival: SurvivalSnapshot): number {
    const baseSizeUSD = this.config.capitalUSD * this.config.sizePct;
    let sizeUSD = baseSizeUSD;

    // Score multiplier: higher score = larger position
    if (signal.score >= 7) sizeUSD *= 1.5;
    else if (signal.score >= 5) sizeUSD *= 1.0;
    else sizeUSD *= 0.5;

    // Survival multiplier
    sizeUSD *= survival.sizeMultiplier;

    return sizeUSD / this.config.solPriceUSD;
  }

  private buildExitTiers(): TakeProfitTier[] {
    return [
      { multiple: 1.5, pct: 0.30, triggered: false },  // Take 30% at 1.5x
      { multiple: 2.0, pct: 0.30, triggered: false },  // Take 30% at 2.0x
      { multiple: 3.0, pct: 0.20, triggered: false },  // Take 20% at 3.0x
      { multiple: 5.0, pct: 0.20, triggered: false },  // Take 20% at 5.0x
    ];
  }
}
