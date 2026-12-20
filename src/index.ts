import { config } from './core/config';
import { logger } from './core/logger';
import { bus } from './core/eventBus';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import * as nodePath from 'path';
import { randomUUID } from 'crypto';
import { ExecutionLedger } from './execution/executionLedger';
import { readMintInfo } from './execution/tokenInfo';
import { persistOrphanAfterRegistrationFailure } from './execution/buyRecorder';
import { runLiveBuy, registerPosition } from './execution/liveBuy';
import { resolveLiveExecution } from './execution/liveGate';
import { RecoveryGate, runStartupRecovery, openLedger } from './execution/positionRecovery';
import { createChainReader } from './execution/chainReader';
import type { EntryFill } from './position/positionManager';
import axios from 'axios';

import { WalletRegistry } from './registry/walletRegistry';
import { DeployerRegistry } from './registry/deployerRegistry';
import { PaperTradeGate } from './calibration/paperTrader';
import { PerformanceEngine } from './performance/performanceEngine';

import { MarketStateEngine } from './marketState/marketStateEngine';
import { SlippageEngine } from './liquidity/slippageEngine';
import { RiskEngine } from './risk/riskEngine';
import { SurvivalEngine } from './risk/survivalEngine';
import { SignalAggregator } from './signals/signalAggregator';
import { DEFAULT_WEIGHTS } from './signals/signalVector';

import { LPCreationStream } from './ingestion/lpCreationStream';
import { SmartWalletStream } from './ingestion/smartWalletStream';
import { cloneConnection, getWsErrorSuppressionStats, installWsErrorSuppression, rpcHost, supportsLogsSubscribe } from './ingestion/wsControl';

// Suppress @solana/web3.js WS error spam before any Connection objects are created
installWsErrorSuppression();

import { TradeJournal } from './journal/tradeJournal';
import { FactorEngine } from './factors/factorEngine';
import { EquityCurveController } from './equity/equityCurveController';
import { MicrostructureFeatureExtractor } from './microstructure/featureExtractor';
import { ReplaySimulator } from './replay/replaySimulator';
import { JournalEntry } from './journal/journalTypes';
import { TradePosition, TradeRecord, ExitMode, TokenSafetyResult, EdgeName, DeployerTier } from './core/types';
import { DataSync } from './core/dataSync';
import * as fs from 'fs';

// ── Trade infrastructure ──────────────────────────────────
import { PositionManager } from './position/positionManager';
import { usableEntryPrice } from './position/entryPrice';
import { isValidPoolAddress } from './core/poolAddress';
import { belowWalletLiquidityFloor, RECOMMENDED_WALLET_LIQUIDITY_FLOOR_SOL } from './risk/poolLiquidityGate';
import { shouldUseProbeFallback } from './risk/probePolicy';
import { TokenSafetyChecker } from './safety/tokenSafetyChecker';
import { GraduationHandler } from './safety/graduationHandler';
import { passesLiquidityFloor } from './safety/phaseA';
import { estimateDrainExitPrice } from './position/drainExit';
import { resolveExitMode } from './position/exitMode';
import { createTokenMetadataResolver } from './safety/tokenMetadataResolver';

// ── ADVANCED ENGINE IMPORTS ───────────────────────────────
import { OnlineLearner } from './ml/onlineLearner';
import { HiddenMarkovRegimeDetector } from './ml/regimeHMM';
import { PortfolioOptimizer } from './portfolio/portfolioOptimizer';
import { ExecutionEngine } from './execution/executionEngine';
import { DeployerIntelligence } from './intelligence/deployerIntelligence';
import { AntifragileEngine } from './antifragile/antifragileEngine';
import { SocialSignalEngine } from './social/socialSignalEngine';
import { OnChainSimulator } from './simulation/onChainSimulator';
import { TelegramNotifier } from './notifications/telegramNotifier';
import { StatArbEngine } from './execution/statArbEngine';
import { SmartMoneyTracker } from './intelligence/smartMoneyTracker';
import { ToxicFlowBackrunner } from './execution/toxicFlowBackrunner';
import { HybridPowerPlay } from './execution/hybridPowerPlay';
import { PoolPriceStream } from './ingestion/poolPriceStream';
import { PoolVaultStream } from './ingestion/poolVaultStream';
import { PositionPricePoller } from './ingestion/positionPricePoller';
import { MigrationAccountStream } from './ingestion/migrationAccountStream';

let lpStream: LPCreationStream | null = null;
let walletStream: SmartWalletStream | null = null;
let survivalEngine: SurvivalEngine | null = null;
let positionManager: PositionManager | null = null;
let antifragileEngine: AntifragileEngine | null = null;
let onlineLearner: OnlineLearner | null = null;
let regimeDetector: HiddenMarkovRegimeDetector | null = null;
let portfolioOptimizer: PortfolioOptimizer | null = null;
let executionEngine: ExecutionEngine | null = null;
let executionLedger: ExecutionLedger | null = null;
/** Set when a live BUY could not be made durable: no further live BUYs until a restart and a human look. */
let liveBuysHalted = false;
/** Live BUYs stay blocked until startup recovery has reconciled the ledger with the wallet. */
const recoveryGate = new RecoveryGate();
let deployerIntel: DeployerIntelligence | null = null;
let socialEngine: SocialSignalEngine | null = null;
let simulator: OnChainSimulator | null = null;
let statArbEngine: StatArbEngine | null = null;
let smartMoneyTracker: SmartMoneyTracker | null = null;
let toxicFlowBackrunner: ToxicFlowBackrunner | null = null;
let hybridPowerPlay: HybridPowerPlay | null = null;
let poolPriceStream: PoolPriceStream | null = null;
let poolVaultStream: PoolVaultStream | null = null;
let positionPricePoller: PositionPricePoller | null = null;
let migrationStream: MigrationAccountStream | null = null;
let graduationHandler: GraduationHandler | null = null;
let journal: TradeJournal | null = null;
let isShuttingDown = false;

// tokenCA -> poolAddress mapping (populated from pool:created events)
interface TokenPoolEntry {
  poolAddress: string;
  initialLiquiditySOL?: number;
  lastSeenMs: number;
}
const tokenPoolMap: Map<string, TokenPoolEntry> = new Map();
const TOKEN_POOL_TTL_MS = Math.max(Number(process.env.TOKEN_POOL_TTL_MS ?? 6 * 60 * 60 * 1000), 60_000);
const TOKEN_POOL_MAX_ENTRIES = Math.max(Number(process.env.TOKEN_POOL_MAX_ENTRIES ?? 20_000), 1_000);

function rememberTokenPool(tokenCA: string, poolAddress: string, initialLiquiditySOL?: number): void {
  const now = Date.now();
  const prev = tokenPoolMap.get(tokenCA);
  if (prev) {
    // Refresh insertion order for LRU-style eviction.
    tokenPoolMap.delete(tokenCA);
  }
  tokenPoolMap.set(tokenCA, {
    // Only a real (32-byte) pool address counts; liquidity is still recorded either way
    poolAddress: isValidPoolAddress(poolAddress) ? poolAddress : (prev?.poolAddress ?? ''),
    initialLiquiditySOL: initialLiquiditySOL ?? prev?.initialLiquiditySOL,
    lastSeenMs: now,
  });
  pruneTokenPoolMap(now);
}

function getTokenPoolAddress(tokenCA: string): string | undefined {
  const entry = tokenPoolMap.get(tokenCA);
  if (!entry) return undefined;

  const now = Date.now();
  if (now - entry.lastSeenMs > TOKEN_POOL_TTL_MS) {
    tokenPoolMap.delete(tokenCA);
    return undefined;
  }

  entry.lastSeenMs = now;
  return isValidPoolAddress(entry.poolAddress) ? entry.poolAddress : undefined;
}

/** Recorded initial pool liquidity (SOL) for a token, or undefined if unknown/expired. */
function getTokenPoolLiquiditySOL(tokenCA: string): number | undefined {
  const entry = tokenPoolMap.get(tokenCA);
  if (!entry) return undefined;
  if (Date.now() - entry.lastSeenMs > TOKEN_POOL_TTL_MS) return undefined;
  return entry.initialLiquiditySOL;
}

function pruneTokenPoolMap(nowMs = Date.now()): void {
  for (const [tokenCA, entry] of tokenPoolMap) {
    if (nowMs - entry.lastSeenMs > TOKEN_POOL_TTL_MS) {
      tokenPoolMap.delete(tokenCA);
    }
  }

  while (tokenPoolMap.size > TOKEN_POOL_MAX_ENTRIES) {
    const oldestKey = tokenPoolMap.keys().next().value;
    if (!oldestKey) break;
    tokenPoolMap.delete(oldestKey);
  }
}

// tokenCA -> signal context at entry time (for journal/paper trade records)
interface TradeEntryContext {
  signal: { timingEdge: number; deployerQuality: number; organicFlow: number; manipulationRisk: number; coordinationStrength: number; socialVelocity: number; totalScore: number; confidence: number };
  poolAddress: string;
  deployerAddress: string;
  deployerTier: DeployerTier;
  predictedWP: number;
  predictedEV: number;
  entryMarketState: string;
  entryRegime: string;
  executionMode: string;
  source: string;
  safetyResult?: TokenSafetyResult;
  initialLiquiditySOL?: number;
}
const tradeEntryCache: Map<string, TradeEntryContext> = new Map();

type GateMetricKey =
  | 'swapSignalsSeen'
  | 'signalsGenerated'
  | 'signalsBlockedLowScore'
  | 'tradeSignalsReceived'
  | 'tradeBlockedLowScore'
  | 'tradeBlockedNoPool'
  | 'tradeBlockedLowLiquidity'
  | 'walletBelowRecommendedFloor'
  | 'tradeProceedNoPool'
  | 'tradeBlockedSafety'
  | 'tradeBlockedPortfolio'
  | 'tradeProbeFallbackUsed'
  | 'tradeOpened';

type GateBlockReasonKey =
  | 'signalLowScore'
  | 'tradeLowScore'
  | 'tradeNoPool'
  | 'tradeLowLiquidity'
  | 'tradeSafety'
  | 'tradePortfolio'
  | 'systemHealth'
  | 'hybridSuppression'
  | 'survivalHalt'
  | 'alreadyPositioned'
  | 'maxConcurrent'
  | 'maxDaily'
  | 'executionUnavailable'
  | 'jupiterCircuitOpen'
  | 'simulationFailed';

const gateMetrics: Record<GateMetricKey, number> = {
  swapSignalsSeen: 0,
  signalsGenerated: 0,
  signalsBlockedLowScore: 0,
  tradeSignalsReceived: 0,
  tradeBlockedLowScore: 0,
  tradeBlockedNoPool: 0,
  tradeBlockedLowLiquidity: 0,
  walletBelowRecommendedFloor: 0,
  tradeProceedNoPool: 0,
  tradeBlockedSafety: 0,
  tradeBlockedPortfolio: 0,
  tradeProbeFallbackUsed: 0,
  tradeOpened: 0,
};

const gateBlockReasons: Record<GateBlockReasonKey, number> = {
  signalLowScore: 0,
  tradeLowScore: 0,
  tradeNoPool: 0,
  tradeLowLiquidity: 0,
  tradeSafety: 0,
  tradePortfolio: 0,
  systemHealth: 0,
  hybridSuppression: 0,
  survivalHalt: 0,
  alreadyPositioned: 0,
  maxConcurrent: 0,
  maxDaily: 0,
  executionUnavailable: 0,
  jupiterCircuitOpen: 0,
  simulationFailed: 0,
};

let gateMetricsWindowStartMs = Date.now();

function bumpGateMetric(key: GateMetricKey): void {
  gateMetrics[key] += 1;
}

function bumpGateBlockReason(key: GateBlockReasonKey): void {
  gateBlockReasons[key] += 1;
}

function getTopGateBlockReasons(limit = 5): Array<{ reason: string; count: number }> {
  return Object.entries(gateBlockReasons)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([reason, count]) => ({ reason, count }));
}

const PAPER_PROBE_ON_OPT_REJECT = String(process.env.PAPER_PROBE_ON_OPT_REJECT ?? 'true').toLowerCase() === 'true';
const PAPER_PROBE_MIN_SIZE_USD = Math.max(Number(process.env.PAPER_PROBE_MIN_SIZE_USD ?? 1), 1);

// ── SOL Price State ──────────────────────────────────────
let currentSOLPrice: number | null = null;
let lastPriceUpdate = 0;
const SOL_PRICE_STALENESS_MS = Math.max(Number(process.env.SOL_PRICE_STALENESS_MS ?? 120_000), 30_000);
const SOL_PRICE_HALT_MS = Math.max(Number(process.env.SOL_PRICE_HALT_MS ?? 600_000), SOL_PRICE_STALENESS_MS + 30_000);
const IS_PAPER_MODE = String(process.env.PAPER_MODE ?? 'true').toLowerCase() === 'true';
const STABLE_QUOTES = new Set(['USDC', 'USDT']);

function isPlausibleSolPrice(price: number): boolean {
  return Number.isFinite(price) && price >= 10 && price <= 1000;
}

async function fetchSOLPriceFromCoinGecko(): Promise<number> {
  const res = await axios.get(
    'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
    { timeout: 5_000 }
  );
  const price = res.data?.solana?.usd;
  if (typeof price === 'number' && isPlausibleSolPrice(price)) return price;
  throw new Error('CoinGecko returned invalid price');
}

async function fetchSOLPriceFromDexScreener(): Promise<number> {
  const res = await axios.get(
    'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112',
    { timeout: 5_000 }
  );
  const pairs = Array.isArray(res.data?.pairs) ? res.data.pairs : [];
  const pair = pairs
    .filter((entry: any) => entry?.chainId === 'solana')
    .filter((entry: any) => entry?.baseToken?.address === 'So11111111111111111111111111111111111111112')
    .filter((entry: any) => STABLE_QUOTES.has(String(entry?.quoteToken?.symbol ?? '').toUpperCase()))
    .sort((a: any, b: any) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0))[0];

  const price = parseFloat(pair?.priceUsd);
  if (isPlausibleSolPrice(price)) return price;
  throw new Error('DexScreener returned invalid price');
}

async function fetchSOLPriceFromJupiter(): Promise<number> {
  const mint = 'So11111111111111111111111111111111111111112';

  try {
    const res = await axios.get('https://lite-api.jup.ag/price/v3', {
      params: { ids: mint },
      timeout: 5_000,
    });
    const v3PriceUnknown = (res.data as Record<string, { usdPrice?: number }>)?.[mint]?.usdPrice;
    const v3Price = typeof v3PriceUnknown === 'number' ? v3PriceUnknown : Number(v3PriceUnknown);
    if (isPlausibleSolPrice(v3Price)) return v3Price;
  } catch {
    // Fall through to legacy endpoint.
  }

  const legacyRes = await axios.get(
    `https://price.jup.ag/v4/price?ids=${mint}`,
    { timeout: 5_000 }
  );

  const legacyPriceUnknown = (legacyRes.data as { data?: Record<string, { price?: number }> })
    ?.data?.[mint]?.price;
  const price = typeof legacyPriceUnknown === 'number' ? legacyPriceUnknown : Number(legacyPriceUnknown);

  if (isPlausibleSolPrice(price)) return price;
  throw new Error('Jupiter returned invalid price');
}

async function fetchSOLPrice(): Promise<number> {
  try {
    return await fetchSOLPriceFromDexScreener();
  } catch {
    try {
      return await fetchSOLPriceFromJupiter();
    } catch {
      return fetchSOLPriceFromCoinGecko();
    }
  }
}

async function fetchSOLPriceWithRetry(attempts = 5): Promise<number> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchSOLPrice();
    } catch (err) {
      logger.warn('[Price] SOL price fetch failed', {
        attempt: i + 1,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (i < attempts - 1) await new Promise(r => setTimeout(r, 1_000 * (i + 1)));
  }
  throw new Error('Cannot fetch SOL price after 5 attempts — refusing to start');
}

function getSolPrice(): number {
  if (currentSOLPrice === null) throw new Error('SOL price not initialized');

  const ageMs = Date.now() - lastPriceUpdate;

  if (ageMs > SOL_PRICE_HALT_MS) {
    if (IS_PAPER_MODE) {
      logger.warn('[Price] SOL price stale in paper mode — reusing last good quote', {
        ageSeconds: Math.round(ageMs / 1000),
      });
      return currentSOLPrice;
    }

    bus.emit('system:halt', { reason: `SOL price stale ${Math.round(ageMs / 1000)}s`, resumeAt: undefined });
    throw new Error(`SOL price stale ${Math.round(ageMs / 1000)}s — halting`);
  }

  if (ageMs > SOL_PRICE_STALENESS_MS) {
    throw new Error(`SOL price stale ${Math.round(ageMs / 1000)}s — blocking sizing`);
  }

  return currentSOLPrice;
}

// Estimate payoff multiple from signal quality instead of hardcoding 2.0
// Maps score [0–10] → expected payoff [1.2x–3.5x]
// Score 5 → 2.35x (close to old 2.0 baseline), Score 10 → 3.5x, Score 3 → 1.89x
function estimatePayoffMultiple(score: number): number {
  const clamped = Math.min(Math.max(score, 0), 10);
  return 1.2 + (clamped / 10) * 2.3;
}

function startPriceRefreshLoop(): void {
  let lastSourceIndex = 0;
  const interval = setInterval(async () => {
    // Rotate through sources to reduce rate-limit pressure on any single one
    const sources = [
      async () => {
        const price = await fetchSOLPrice();
        if (price > 0) return price;
        throw new Error('Price source returned invalid price');
      },
      async () => fetchSOLPriceFromCoinGecko(),
      async () => fetchSOLPriceFromDexScreener(),
      async () => fetchSOLPriceFromJupiter(),
    ];

    // Try from last successful source first, then cycle through others
    for (let i = 0; i < sources.length; i++) {
      const idx = (lastSourceIndex + i) % sources.length;
      try {
        const price = await sources[idx]();
        currentSOLPrice = price;
        lastPriceUpdate = Date.now();
        lastSourceIndex = idx;
        return; // success — done
      } catch { /* try next source */ }
    }
    logger.error('[Price] All sources failed — staleness guard will block trades');
  }, 15_000);
  interval.unref();
}

function getSmartWalletSignalScore(walletTier: 'S' | 'A' | 'B', amountSOL: number): number {
  let score = walletTier === 'S' ? 7.0 : walletTier === 'A' ? 5.0 : 3.0;

  if (amountSOL >= 1.0) score += 1.0;
  else if (amountSOL >= 0.25) score += 0.5;

  return Math.max(0, Math.min(10, score));
}

function loadExecutionWallet(secret?: string): Keypair | null {
  const trimmed = (secret ?? '').trim();
  if (!trimmed) return null;

  let decoded: Uint8Array;

  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as number[];
    decoded = Uint8Array.from(parsed);
  } else if (trimmed.includes(',')) {
    decoded = Uint8Array.from(
      trimmed
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
        .map((v) => Number(v))
    );
  } else {
    decoded = bs58.decode(trimmed);
  }

  if (decoded.length !== 64) {
    throw new Error(`WALLET_PRIVATE_KEY decoded to ${decoded.length} bytes (expected 64)`);
  }

  return Keypair.fromSecretKey(decoded);
}

const dataSync = new DataSync();

async function probeRpc(label: 'primary' | 'backup' | 'safety', getSlot: () => Promise<number>): Promise<{ ok: boolean; slot?: number; error?: string }> {
  try {
    const slot = await getSlot();
    logger.info('[Startup] RPC reachable', { label, slot });
    return { ok: true, slot };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.warn('[Startup] RPC unreachable', { label, error });
    return { ok: false, error };
  }
}

async function boot(): Promise<void> {
  logger.info('═══════════════════════════════════════════');
  logger.info('  TRADING ENGINE v4.1 — BOOTING');
  logger.info('═══════════════════════════════════════════');

  // 0. Restore persisted data from cloud before anything reads from disk
  await dataSync.restore();

  // 1. Config validation — fail fast
  const cfg = config.load();
  const telegram = new TelegramNotifier(cfg.TELEGRAM_BOT_TOKEN, cfg.TELEGRAM_CHAT_ID);
  let executionWallet: Keypair | null = null;

  const liveGate = resolveLiveExecution(cfg.isPaperMode);
  if (!cfg.isPaperMode && !liveGate.enabled) {
    // The wallet key is deliberately NOT loaded: every live order is blocked.
    logger.error('LIVE EXECUTION DISABLED', { reason: liveGate.reason });
    void telegram.send(`LIVE EXECUTION DISABLED\n${liveGate.reason}`);
  }

  if (!cfg.isPaperMode && liveGate.enabled) {
    executionWallet = loadExecutionWallet(cfg.WALLET_PRIVATE_KEY);
    if (!executionWallet) {
      logger.warn('LIVE mode active but WALLET_PRIVATE_KEY is missing; autonomous live executions are disabled');
    } else {
      logger.info('Execution wallet loaded', {
        publicKey: executionWallet.publicKey.toBase58(),
      });

      // Durable execution ledger. A corrupt ledger stops startup: live trading must never run
      // without a trustworthy record of what was bought and what is still unresolved.
      const opened = openLedger(nodePath.join(cfg.DATA_DIR, 'executionLedger.json'), {
        onDurabilityWarning: (kind, message) => {
          logger.error('EXECUTION LEDGER DURABILITY WARNING', { kind, message });
          void telegram.send(`EXECUTION LEDGER DURABILITY WARNING\n${kind}: ${message}\nWrites are still succeeding, but crash-safety is reduced. Check the data disk.`);
        },
      });
      if (!opened.ok) {
        logger.error('EXECUTION LEDGER UNUSABLE: startup stopped', { code: opened.code, message: opened.message });
        void telegram.send(`EXECUTION LEDGER UNUSABLE (${opened.code})\nStartup stopped. Nothing was traded.\n${opened.message}`);
        throw new Error(`execution ledger unusable (${opened.code}): ${opened.message}`);
      }
      executionLedger = opened.ledger;
      // Crash recovery, order reconciliation and position recovery run once the position manager and
      // streams exist (see runPositionRecovery below). Until then recoveryGate holds every live BUY.
    }
  }

  if (cfg.isPaperMode) {
    logger.warn('══════════════════════════════════════');
    logger.warn('  ⚠  PAPER MODE ACTIVE — NO REAL CAPITAL');
    logger.warn('══════════════════════════════════════');
  } else {
    logger.warn('══════════════════════════════════════');
    logger.warn('  🔴 LIVE MODE ACTIVE');
    logger.warn('══════════════════════════════════════');
  }

  // 2. Load registries
  const walletRegistry = await WalletRegistry.load(cfg.WALLETS_FILE);
  const deployerRegistry = await DeployerRegistry.load(cfg.DEPLOYERS_FILE);
  logger.info('Registries loaded', {
    deployers: deployerRegistry.count(),
    wallets: walletRegistry.count(),
  });

  if (walletRegistry.count() === 0) {
    throw new Error('STARTUP ASSERTION FAILED: wallet registry is empty. Populate wallets before boot.');
  }

  const [primaryProbe, backupProbe, safetyProbe] = await Promise.all([
    probeRpc('primary', () => cfg.connection.getSlot()),
    probeRpc('backup', () => cfg.backupConnection.getSlot()),
    probeRpc('safety', () => cfg.safetyConnection.getSlot()),
  ]);

  if (!primaryProbe.ok) {
    const _rpcDetail = `primary RPC unreachable (${primaryProbe.error ?? 'unknown'})`;
    if (cfg.isPaperMode) {
      logger.error('RPC UNREACHABLE — engine disabled, dashboard remains up', { detail: _rpcDetail });
      (process as any).__engineDisabledReason = _rpcDetail;
      return;
    }
    throw new Error(`STARTUP ASSERTION FAILED: ${_rpcDetail}`);
  }

  // RPC failover readiness: log it at boot so a disabled failover is visible
  // now, not discovered mid-outage.
  if (supportsLogsSubscribe(cfg.backupConnection)) {
    logger.info('[Startup] RPC failover enabled', {
      primaryHost: rpcHost(cfg.connection),
      backupHost: rpcHost(cfg.backupConnection),
    });
  } else {
    logger.error('[Startup] RPC FAILOVER DISABLED — backup RPC does not support logsSubscribe', {
      primaryHost: rpcHost(cfg.connection),
      backupHost: rpcHost(cfg.backupConnection),
    });
  }

  // 3. Load calibration + performance
  const paperGate = await PaperTradeGate.load(cfg.PAPER_TRADES_FILE, { minAuc: cfg.WP_CALIBRATION_AUC_MIN });
  const perfEngine = await PerformanceEngine.load(cfg.EDGE_STATS_FILE);
  const gateStatus = paperGate.getStatus();

  // 4. Paper gate check — throws if live mode attempted before validation
  if (!cfg.isPaperMode) {
    // Also check Python-side auto-graduation proof
    const gradPath = cfg.GRADUATION_FILE;
    let pyGraduated = false;
    try {
      if (fs.existsSync(gradPath)) {
        const grad = JSON.parse(fs.readFileSync(gradPath, 'utf-8'));
        pyGraduated = grad.verdict === 'ACTIVE';
      }
    } catch { /* graduation.json missing or malformed — not graduated */ }

    if (!pyGraduated) {
      throw new Error('LIVE_CAPITAL_LOCKED: Python auto-graduation not earned yet. Run in PAPER mode until graduation.json is written.');
    }
    paperGate.assertLiveCapitalAllowed();
  }

  // Check graduation status for logging
  try {
    const gradPath = cfg.GRADUATION_FILE;
    if (fs.existsSync(gradPath)) {
      const grad = JSON.parse(fs.readFileSync(gradPath, 'utf-8'));
      if (grad.verdict === 'ACTIVE') {
        logger.info('Auto-graduation EARNED', {
          profitFactor: grad.profit_factor,
          winRate: grad.win_rate,
          maxDrawdown: grad.max_drawdown_pct,
          trades: grad.total_trades,
          graduatedAt: new Date(grad.graduated_at * 1000).toISOString(),
        });
      }
    }
  } catch { /* non-fatal */ }
  logger.info('Paper gate status', {
    trades: `${gateStatus.completedTrades}/${gateStatus.requiredTrades}`,
    wpCalibrationError: gateStatus.wpCalibrationError === null ? 'n/a' : gateStatus.wpCalibrationError.toFixed(3),
    wpAuc: gateStatus.wpAuc === null ? 'n/a' : gateStatus.wpAuc.toFixed(3),
    wpAucStdErr: gateStatus.wpAucStdErr === null ? 'n/a' : gateStatus.wpAucStdErr.toFixed(3),
    wpAucLower95: gateStatus.wpAucLower95 === null ? 'n/a' : gateStatus.wpAucLower95.toFixed(3),
    wpLegacyMAE: gateStatus.wpCalibrationAccuracy.toFixed(3),
    actualEV: gateStatus.actualEV.toFixed(3),
    winRate: (gateStatus.actualWinRate * 100).toFixed(1) + '%',
    gateUnlocked: gateStatus.gateUnlocked,
    blockedReasons: gateStatus.blockedReasons,
  });

  logger.info('Startup assertions', {
    paperMode: cfg.isPaperMode,
    liveTradingArmed: cfg.LIVE_TRADING_ARMED,
    autonomousOnly: cfg.isAutonomousOnly,
    allowNoPoolTrades: cfg.ALLOW_NO_POOL_TRADES === 'true',
    lpStreamEnabled: cfg.ENABLE_LP_STREAM === 'true',
    minWalletPoolLiquiditySOL: cfg.MIN_WALLET_POOL_LIQUIDITY_SOL,
    gateUnlocked: gateStatus.gateUnlocked,
    gateBlockedReasons: gateStatus.blockedReasons,
    rpcReachability: {
      primary: primaryProbe.ok,
      backup: backupProbe.ok,
      safety: safetyProbe.ok,
    },
  });

  if (cfg.ALLOW_NO_POOL_TRADES === 'true') {
    logger.warn('[Startup] ALLOW_NO_POOL_TRADES=true — trades may open on tokens with no known pool (no pool address, no liquidity data)');
  }

  // 5. Instantiate engines
  const marketEngine = new MarketStateEngine();
  const slippageEngine = new SlippageEngine();
  const riskEngine = new RiskEngine();
  const survivalThresholds = cfg.isPaperMode
    ? {
      haltDailyLossPct: 35,
      haltWeeklyLossPct: 70,
      haltConsecutiveLosses: 7,
      defensiveDailyLossPct: 25,
      defensiveConsecutiveLosses: 5,
      cautionDailyLossPct: 15,
      cautionConsecutiveLosses: 3,
    }
    : undefined;
  survivalEngine = new SurvivalEngine(cfg.INITIAL_CAPITAL_USD, survivalThresholds);
  survivalEngine.start();
  const signalAggregator = new SignalAggregator(deployerRegistry, walletRegistry, DEFAULT_WEIGHTS, cfg.MIN_CONSENSUS);

  // 5b. Intelligence infrastructure
  journal = new TradeJournal(cfg.JOURNAL_FILE);
  await journal.waitReady();
  const factorEngine = new FactorEngine(journal);
  const equityCtrl = new EquityCurveController(cfg.INITIAL_CAPITAL_USD, journal);
  const microExtractor = new MicrostructureFeatureExtractor();
  const replayEngine = new ReplaySimulator(journal, riskEngine);

  // 5c. Trade infrastructure
  const tokenSafety = new TokenSafetyChecker(cfg.safetyConnection, cfg.connection, cfg.isPaperMode);

  // SOL price — fetch real price before any sizing decisions
  currentSOLPrice = await fetchSOLPriceWithRetry();
  lastPriceUpdate = Date.now();
  logger.info('[Engine] SOL price initialized', { price: currentSOLPrice });
  startPriceRefreshLoop();

  const smartWalletSignalDedupe = new Map<string, number>();
  const SMART_WALLET_MIN_SWAP_SOL = 0.05;
  const SMART_WALLET_SIGNAL_TTL_MS = 120_000;

  positionManager = new PositionManager(
    {
      mode: cfg.isPaperMode ? 'PAPER' : 'LIVE',
      capitalUSD: cfg.INITIAL_CAPITAL_USD,
      sizePct: cfg.TRADE_SIZE_PCT,
      maxConcurrent: cfg.MAX_CONCURRENT_POSITIONS,
      maxTradesPerDay: cfg.MAX_TRADES_PER_DAY,
      stopLossPct: cfg.TRADE_STOP_LOSS_PCT,
      maxHoldMs: cfg.TRADE_MAX_HOLD_MS,
      solPriceUSD: currentSOLPrice!,
      tightStopWindowMs: cfg.TIGHT_STOP_WINDOW_MS,
      tightStopPct: cfg.TIGHT_STOP_PCT,
      allowNoPoolTrades: cfg.ALLOW_NO_POOL_TRADES === 'true',
      onChainPriceFreshMs: cfg.ONCHAIN_PRICE_FRESH_MS,
      pollerGuardPct: cfg.POLLER_GUARD_PCT,
      // Live: a position may only close after a verified, complete SELL (paper is unchanged).
      requireVerifiedExit: !cfg.isPaperMode,
    }
  );
  positionManager.start();

  logger.info('Trade infrastructure initialized', {
    sizePct: cfg.TRADE_SIZE_PCT,
    stopLossPct: cfg.TRADE_STOP_LOSS_PCT,
    maxHoldMs: cfg.TRADE_MAX_HOLD_MS,
    tightStopWindowMs: cfg.TIGHT_STOP_WINDOW_MS,
    tightStopPct: cfg.TIGHT_STOP_PCT,
    onChainPriceFreshMs: cfg.ONCHAIN_PRICE_FRESH_MS,
    pollerGuardPct: cfg.POLLER_GUARD_PCT,
  });

  // ═══════════════════════════════════════════════════════════
  //  ADVANCED ENGINE INITIALIZATION
  // ═══════════════════════════════════════════════════════════

  // 5d. Online ML Pipeline — self-calibrating win probability model
  onlineLearner = new OnlineLearner(cfg.ML_MODEL_FILE);
  await onlineLearner.load();
  logger.info('Online ML learner loaded', {
    modelFile: cfg.ML_MODEL_FILE,
    learningRate: cfg.ML_LEARNING_RATE,
  });

  // 5e. HMM Regime Detector — 4-state hidden Markov model
  regimeDetector = new HiddenMarkovRegimeDetector(cfg.ML_HMM_FILE);
  await regimeDetector.load();
  logger.info('HMM regime detector loaded');

  // 5f. Portfolio Optimizer — Kelly criterion + correlation-aware sizing
  portfolioOptimizer = new PortfolioOptimizer();
  logger.info('Portfolio optimizer initialized');

  // 5g. Execution Engine — unified TypeScript execution (replaces Python)
  executionEngine = new ExecutionEngine(
    cfg.connection,
    cfg.backupConnection,
    cfg.JITO_BLOCK_ENGINE_URL,
    {
      strictFillVerification: cfg.STRICT_FILL_VERIFICATION === 'true',
      minFillRatio: cfg.EXECUTION_MIN_FILL_RATIO,
      txFetchTimeoutMs: cfg.EXECUTION_TIMEOUT_MS,
    }
  );
  logger.info('Execution engine initialized', {
    mevProtection: cfg.MEV_PROTECTION_ENABLED,
    maxRetries: cfg.EXECUTION_MAX_RETRIES,
    strictFillVerification: cfg.STRICT_FILL_VERIFICATION,
    minFillRatio: cfg.EXECUTION_MIN_FILL_RATIO,
  });

  // 5h. Deployer Intelligence — on-chain analysis replaces static JSON
  deployerIntel = new DeployerIntelligence(cfg.connection, cfg.DEPLOYER_INTEL_FILE);
  await deployerIntel.load();
  logger.info('Deployer intelligence loaded', {
    profiles: deployerIntel ? 'ACTIVE' : 'N/A',
    minReputation: cfg.DEPLOYER_MIN_REPUTATION,
  });

  // 5i. Antifragile Engine — circuit breakers + black swan detection
  antifragileEngine = new AntifragileEngine(
    cfg.isPaperMode
      ? {
        correlatedDrawdownThreshold: 6,
        correlatedDrawdownFatalThreshold: 8,
        correlatedDrawdownWindowMs: 300_000,
        massRugThreshold: 6,
        massRugWindowMs: 600_000,
      }
      : undefined
  );
  antifragileEngine.start();
  logger.info('Antifragile engine started', {
    health: antifragileEngine.getSystemHealth().overallStatus,
  });

  // 5j. Social Signal Engine — Twitter/Telegram NLP pipeline
  socialEngine = new SocialSignalEngine();
  logger.info('Social signal engine initialized');

  // 5k. On-Chain Simulator — pre-trade pool analysis
  simulator = new OnChainSimulator(cfg.connection, cfg.backupConnection);
  logger.info('On-chain simulator initialized');

  // 5k2. Pool Price Stream — reserve-based position price tracking
  // Position-bound streams each get their OWN primary/backup sockets so one
  // stream's failover can't kill another's subscriptions (clones open lazily).
  poolPriceStream = new PoolPriceStream(cloneConnection(cfg.connection), simulator, cloneConnection(cfg.backupConnection));
  poolVaultStream = new PoolVaultStream(cloneConnection(cfg.connection), cloneConnection(cfg.backupConnection));
  logger.info('Pool price stream initialized');

  // 5k3. Position Price Poller — Jupiter API fallback for tokens without AMM pools
  positionPricePoller = new PositionPricePoller(positionManager!);
  positionPricePoller.start();
  logger.info('Position price poller started');

  // 5l. Statistical Arbitrage Engine — DISABLED: never logged an opportunity
  // across all local runs, burns Jupiter quote calls, and its signals are
  // stamped AUTONOMOUS (indistinguishable from the pool evaluator's).
  // statArbEngine = new StatArbEngine(cfg.connection);
  // statArbEngine.start();
  // logger.info('StatArb engine started');

  // 5m. Smart Money Tracker — behavioral wallet clustering (10s window)
  smartMoneyTracker = new SmartMoneyTracker(walletRegistry, cfg.WALLET_PERF_FILE);
  smartMoneyTracker.start();
  logger.info('Smart money tracker started', { trackedWallets: walletRegistry.count() });

  // 5n. Toxic Flow Backrunner — post-sandwich dip capture
  toxicFlowBackrunner = new ToxicFlowBackrunner(cfg.connection);
  toxicFlowBackrunner.start();
  logger.info('Toxic flow backrunner started');

  // 5o. Hybrid Power Play — three-stage PumpFun lifecycle strategy
  hybridPowerPlay = new HybridPowerPlay(cloneConnection(cfg.connection), positionManager!, cloneConnection(cfg.backupConnection));
  await hybridPowerPlay.start();
  logger.info('Hybrid Power Play started');

  // 5p. Graduation handler — bridges pool:graduated -> trade:signal via safety pipeline
  const metadataResolver = createTokenMetadataResolver(cfg.HELIUS_API_KEY);
  graduationHandler = new GraduationHandler(
    tokenSafety,
    antifragileEngine ?? undefined,
    metadataResolver,
  );
  logger.info('Graduation handler initialized');

  // 6. Wire event bus listeners

  bus.on('pool:created', async (event) => {
   try {
    antifragileEngine?.heartbeat();

    // Always store tokenCA -> poolAddress for reserve-based price tracking,
    // even if the pool is filtered out for trading. Positions opened via
    // smart wallet signals still need price feeds from the pool.
    rememberTokenPool(event.tokenCA, event.poolAddress, event.initialLiquiditySOL);

    // Filter out micro-liquidity pools
    if (event.initialLiquiditySOL < cfg.MIN_LIQUIDITY_SOL) return;

    // Filter out pools below minimum USD depth
    const poolDepthUSD = event.initialLiquiditySOL * getSolPrice();
    if (poolDepthUSD < cfg.MIN_POOL_DEPTH_USD) {
      logger.info('Pool skipped — below min pool depth', {
        tokenCA: event.tokenCA,
        poolDepthUSD: poolDepthUSD.toFixed(0),
        minPoolDepthUSD: cfg.MIN_POOL_DEPTH_USD,
      });
      return;
    }

    // Check circuit breakers before proceeding
    if (antifragileEngine && antifragileEngine.getSystemHealth().overallStatus === 'DEAD') {
      logger.warn('Pool skipped — system DEAD', { tokenCA: event.tokenCA });
      return;
    }

    logger.info('Pool detected', {
      tokenCA: event.tokenCA,
      deployer: event.deployer,
      liqSOL: event.initialLiquiditySOL,
      source: event.source,
    });

    // ── Deployer Intelligence (replaces static registry) ──
    let deployerProfile;
    if (deployerIntel) {
      deployerProfile = await deployerIntel.analyzeDeployer(event.deployer);
      bus.emit('deployer:analyzed', deployerProfile);

      if (deployerProfile.tier === 'BLACKLIST') {
        logger.warn('Pool BLOCKED — deployer blacklisted', {
          deployer: event.deployer,
          reputationScore: deployerProfile.reputationScore,
        });
        bus.emit('deployer:blacklisted', {
          address: event.deployer,
          reason: `Reputation ${deployerProfile.reputationScore}/100`,
        });
        return;
      }

      // Gate: UNKNOWN deployers with low confidence are high-risk
      if (deployerProfile.tier === 'UNKNOWN' && deployerProfile.confidence < 0.3) {
        logger.warn('Pool BLOCKED — unknown deployer with low confidence', {
          deployer: event.deployer,
          confidence: deployerProfile.confidence.toFixed(2),
          walletAgeDays: deployerProfile.walletAgeDays.toFixed(1),
        });
        return;
      }
    }

    // No real pool address (LP-stream events carry none): nothing to simulate or price against
    if (!isValidPoolAddress(event.poolAddress)) return;

    // ── On-Chain Simulation ──
    let simulatedEntryPriceSOL = 0; // 0 = no usable price; the trade is blocked below, never opened on a made-up number
    let reserveSOLForRisk = event.initialLiquiditySOL;
    if (simulator) {
      const simResult = await simulator.simulatePool(event.poolAddress, event.tokenCA);
      if (simResult.reserveSOL > 0 && simResult.reserveToken > 0) {
        reserveSOLForRisk = simResult.reserveSOL;
        simulatedEntryPriceSOL = simResult.reserveSOL / simResult.reserveToken;
      }
      const sandwichRisk = simulator.estimateSandwichRisk(
        simResult.reserveSOL,
        cfg.INITIAL_CAPITAL_USD / getSolPrice() * (cfg.TRADE_SIZE_PCT),
        simResult.buyImpact[1]?.impactPct ?? 5
      );

      bus.emit('simulation:complete', {
        poolAddress: event.poolAddress,
        tokenCA: event.tokenCA,
        exitLiquiditySOL: simResult.exitLiquiditySOL,
        liquidityScore: simResult.liquidityScore,
        sandwichRisk: sandwichRisk.vulnerability,
        holderDistribution: simResult.holderDistribution,
        lpConcentrationRisk: simResult.lpConcentrationRisk,
        recommendation: sandwichRisk.recommendation === 'ABORT' ? 'ABORT'
          : sandwichRisk.recommendation === 'USE_JITO' ? 'USE_JITO'
          : sandwichRisk.recommendation === 'REDUCE_SIZE' ? 'REDUCE_SIZE' : 'GO',
      });

      if (sandwichRisk.recommendation === 'ABORT') {
        logger.warn('Pool BLOCKED — high sandwich risk', {
          tokenCA: event.tokenCA,
          vulnerability: sandwichRisk.vulnerability,
        });
        return;
      }
    }

    // Run signal aggregation
    const signal = signalAggregator.aggregate(event, null, [
      { name: 'RPC_LOGS', available: true, lastUpdateMs: Date.now() },
      { name: 'DEPLOYER_REGISTRY', available: true, lastUpdateMs: Date.now() },
    ]);

    if (!signal) return; // data:blind was emitted

    if (signal.totalScore < cfg.MIN_SIGNAL_SCORE) {
      logger.info('Pool BLOCKED — low autonomous score', {
        tokenCA: event.tokenCA,
        totalScore: signal.totalScore.toFixed(2),
        minScore: cfg.MIN_SIGNAL_SCORE,
      });
      return;
    }

    // Get survival snapshot for risk decision
    const survival = survivalEngine!.getSnapshot();
    const marketSnapshot = marketEngine.getSnapshot();

    if (!marketSnapshot) {
      logger.warn('No market state snapshot yet — skipping risk decision', {
        tokenCA: event.tokenCA,
      });
      return;
    }

    // ── ML Prediction ──
    let mlWinProb = signal.totalScore / 10;
    if (onlineLearner) {
      const features = onlineLearner.extractFeatures(
        signal,
        null,  // microstructure features
        marketSnapshot.score ?? 0,
        marketSnapshot.state === 'HOT' ? 1 : marketSnapshot.state === 'NORMAL' ? 0.5 : 0,
        survival.sizeMultiplier
      );
      const prediction = onlineLearner.getPrediction(features);
      if (prediction === null) {
        logger.warn('[ML] Prediction unavailable — using score-based fallback', {
          tokenCA: event.tokenCA,
          fallbackWP: mlWinProb.toFixed(3),
        });
      } else {
        mlWinProb = prediction.winProbability;
        bus.emit('ml:prediction', { tokenCA: event.tokenCA, prediction });
      }
    }

    // ── HMM Regime multiplier ──
    let regimeMultiplier = 1.0;
    if (regimeDetector) {
      const snap = regimeDetector.getLatestSnapshot();
      regimeMultiplier = snap.riskMultiplier;
    }

    // Risk decision
    const risk = riskEngine.decide(
      cfg.INITIAL_CAPITAL_USD,
      signal,
      marketSnapshot,
      survival,
      mlWinProb,
      estimatePayoffMultiple(signal.totalScore),
      reserveSOLForRisk,
      getSolPrice()
    );

    // ── Portfolio-level sizing ──
    if (portfolioOptimizer && risk.tradeAllowed) {
      const narrative = portfolioOptimizer.classifyNarrative(event.tokenCA, '');
      const regime = regimeDetector?.getLatestSnapshot().currentRegime ?? 'NEUTRAL';
      const sizing = portfolioOptimizer.calculateOptimalSize(
        cfg.INITIAL_CAPITAL_USD,
        mlWinProb,
        estimatePayoffMultiple(signal.totalScore),
        event.tokenCA,
        narrative,
        [],  // current positions — would need access to positionManager internal state
        regime,
        signal.confidence
      );
      bus.emit('portfolio:sizing', { tokenCA: event.tokenCA, recommendation: sizing });

      // Apply portfolio-level adjustment
      risk.sizeUSD = Math.min(risk.sizeUSD, sizing.recommendedSizeUSD);
    }

    logger.info('Trade decision', {
      tokenCA: event.tokenCA,
      allowed: risk.tradeAllowed,
      sizeUSD: risk.sizeUSD.toFixed(2),
      executionMode: risk.executionMode,
      maxHoldMs: risk.maxHoldMs,
      reason: risk.reason,
      mlWinProb: mlWinProb.toFixed(3),
      regimeMultiplier: regimeMultiplier.toFixed(2),
    });

    if (!risk.tradeAllowed) {
      return;
    }

    if (risk.sizeUSD < 1) {
      logger.info('Autonomous trade blocked: size below minimum', {
        tokenCA: event.tokenCA,
        sizeUSD: risk.sizeUSD.toFixed(2),
      });
      return;
    }

    if (positionManager!.hasPosition(event.tokenCA)) {
      return;
    }

    const autonomousEntryPrice = usableEntryPrice(simulatedEntryPriceSOL);
    if (autonomousEntryPrice === 0) {
      logger.info('Autonomous trade blocked: no usable entry price', {
        tokenCA: event.tokenCA,
        poolAddress: event.poolAddress,
      });
      return;
    }

    const autonomousSignal = {
      tokenCA: event.tokenCA,
      source: 'AUTONOMOUS' as const,
      triggerWallet: 'AUTONOMOUS_ENGINE',
      walletTier: 'S' as const,
      walletPnL30d: 0,
      convictionSOL: risk.sizeUSD / Math.max(getSolPrice(), 1),
      clusterWallets: [] as string[],
      clusterSize: 0,
      totalClusterSOL: 0,
      entryPriceSOL: autonomousEntryPrice,
      timestamp: new Date(),
      slot: event.slot,
      score: Math.max(0, Math.min(10, signal.totalScore)),
      confidence: signal.confidence,
      overrideSizeUSD: risk.sizeUSD,
      overrideMaxHoldMs: risk.maxHoldMs,
    };

    logger.info('Autonomous signal emitted', {
      tokenCA: event.tokenCA,
      sizeUSD: risk.sizeUSD.toFixed(2),
      executionMode: risk.executionMode,
      maxHoldMs: risk.maxHoldMs,
    });
    bus.emit('trade:signal', autonomousSignal);
   } catch (err) {
    logger.error('pool:created handler crashed', {
      tokenCA: event.tokenCA,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
   }
  });

  // Graduation tokens never emit pool:created, so rememberTokenPool is never
  // called for them. Register the pool address here — synchronously, before
  // GraduationHandler's async safety pipeline finishes and emits trade:signal —
  // so the trade gate's getTokenPoolAddress() lookup succeeds.
  bus.on('pool:graduated', (event) => {
    rememberTokenPool(event.tokenCA, event.poolAddress, event.initialLiquiditySOL);
  });

  // Ingestion watchdog: record every ingestion event so the antifragile engine
  // can distinguish "quiet market" (timer heartbeat still beating) from
  // "streams dead" (no swaps or graduations arriving at all).
  bus.on('swap:detected', () => antifragileEngine?.recordIngestion());
  bus.on('pool:graduated', () => antifragileEngine?.recordIngestion());

  bus.on('swap:detected', (event) => {
    antifragileEngine?.heartbeat();

    logger.debug('Swap detected', {
      wallet: event.wallet,
      tokenCA: event.tokenCA,
      action: event.action,
      amountSOL: event.amountSOL,
      isSmartWallet: event.isSmartWallet,
    });

    // Feed into microstructure extractor (always — full data)
    microExtractor.addSwap(event);

    // Mark-to-market from swap prints — always feed prices for open positions.
    // Pool price stream provides reserve-based pricing; swap prints supplement
    // with trade-execution prices. Both sources prevent STALE_EXIT.
    if (positionManager!.hasPosition(event.tokenCA)) {
      positionManager!.updatePrice(event.tokenCA, event.priceSOL, 'swap');
    }

    // If position is open but pool price stream not yet tracking, try to subscribe
    if (poolPriceStream && positionManager!.hasPosition(event.tokenCA) && !poolPriceStream.isTracking(event.tokenCA)) {
      const poolAddr = getTokenPoolAddress(event.tokenCA);
      if (poolAddr) {
        poolPriceStream.subscribe(poolAddr, event.tokenCA);
      }
    }
    if (poolVaultStream && positionManager!.hasPosition(event.tokenCA) && !poolVaultStream.isTracking(event.tokenCA)) {
      const vaultPoolAddr = getTokenPoolAddress(event.tokenCA);
      if (vaultPoolAddr) {
        poolVaultStream.subscribe(vaultPoolAddr, event.tokenCA);
      }
    }

    if (!event.isSmartWallet || event.action !== 'BUY' || event.amountSOL < SMART_WALLET_MIN_SWAP_SOL) {
      return;
    }

    bumpGateMetric('swapSignalsSeen');

    const walletStats = walletRegistry.getWalletStats(event.wallet);
    if (!walletStats) {
      return;
    }

    const now = event.timestamp.getTime();
    for (const [key, seenAt] of smartWalletSignalDedupe) {
      if (now - seenAt > SMART_WALLET_SIGNAL_TTL_MS) {
        smartWalletSignalDedupe.delete(key);
      }
    }

    const dedupeKey = `${event.wallet}:${event.tokenCA}:${event.slot}`;
    if (smartWalletSignalDedupe.has(dedupeKey)) {
      return;
    }
    smartWalletSignalDedupe.set(dedupeKey, now);

    const walletEntryPrice = usableEntryPrice(event.priceSOL);
    if (walletEntryPrice === 0) {
      logger.info('Signal BLOCKED — no usable entry price', {
        tokenCA: event.tokenCA,
        source: 'SINGLE_WALLET',
        priceSOL: event.priceSOL,
      });
      return;
    }

    const signal = {
      tokenCA: event.tokenCA,
      source: 'SINGLE_WALLET' as const,
      triggerWallet: event.wallet,
      walletTier: walletStats.tier,
      walletPnL30d: walletStats.pnl30d,
      convictionSOL: event.amountSOL,
      clusterWallets: [],
      clusterSize: 1,
      totalClusterSOL: event.amountSOL,
      entryPriceSOL: walletEntryPrice,
      timestamp: event.timestamp,
      slot: event.slot,
      score: getSmartWalletSignalScore(walletStats.tier, event.amountSOL),
      confidence: 0.6,
    };

    if (signal.score < cfg.MIN_SIGNAL_SCORE) {
      bumpGateMetric('signalsBlockedLowScore');
      bumpGateBlockReason('signalLowScore');
      logger.info('Signal BLOCKED — low single-wallet score', {
        tokenCA: signal.tokenCA,
        wallet: signal.triggerWallet,
        tier: signal.walletTier,
        score: signal.score.toFixed(2),
        minScore: cfg.MIN_SIGNAL_SCORE,
      });
      return;
    }

    logger.info('Smart wallet trade signal generated', {
      tokenCA: signal.tokenCA,
      wallet: signal.triggerWallet,
      tier: signal.walletTier,
      amountSOL: signal.convictionSOL,
      score: signal.score.toFixed(2),
      source: signal.source,
      clusterSize: signal.clusterSize,
      confidence: signal.confidence.toFixed(2),
    });

    bumpGateMetric('signalsGenerated');

    bus.emit('trade:signal', signal);
  });

  // ── POOL PRICE STREAM → POSITION PRICE UPDATE ──
  bus.on('pool:price', (event: { tokenCA: string; poolAddress: string; priceSOL: number; reserveSOL: number; observedAt?: number }) => {
    if (positionManager!.hasPosition(event.tokenCA)) {
      positionManager!.updatePrice(event.tokenCA, event.priceSOL, 'pool', event.observedAt);
    }
  });

  // ── SIGNAL → SAFETY CHECK → SIMULATION → OPEN TRADE ──
  bus.on('trade:signal', async (signal) => {
   try {
    // Block new signals during shutdown
    if (isShuttingDown) return;

    // Check antifragile health
    if (antifragileEngine) {
      const health = antifragileEngine.getSystemHealth();
      if (health.overallStatus === 'CRITICAL' || health.overallStatus === 'DEAD') {
        bumpGateBlockReason('systemHealth');
        logger.warn('Signal BLOCKED — system health', { state: health.overallStatus });
        return;
      }
    }

    // HybridPowerPlay: suppress signals during migration cooldown
    if (hybridPowerPlay?.shouldSuppressSignal(signal.tokenCA)) {
      bumpGateBlockReason('hybridSuppression');
      logger.info('Signal BLOCKED — HybridPowerPlay migration suppression', {
        tokenCA: signal.tokenCA,
      });
      return;
    }

    logger.info('Trade signal received', {
      tokenCA: signal.tokenCA,
      source: signal.source,
      score: signal.score.toFixed(1),
      convictionSOL: signal.convictionSOL,
    });

    bumpGateMetric('tradeSignalsReceived');

    if (signal.source === 'SINGLE_WALLET' && signal.score < cfg.MIN_SIGNAL_SCORE) {
      bumpGateMetric('tradeBlockedLowScore');
      bumpGateBlockReason('tradeLowScore');
      logger.info('Trade BLOCKED — low single-wallet score', {
        tokenCA: signal.tokenCA,
        score: signal.score.toFixed(2),
        minScore: cfg.MIN_SIGNAL_SCORE,
      });
      return;
    }

    const poolAddress = [signal.poolAddress, getTokenPoolAddress(signal.tokenCA)].find(isValidPoolAddress) ?? '';
    if (!poolAddress && cfg.ALLOW_NO_POOL_TRADES !== 'true') {
      bumpGateMetric('tradeBlockedNoPool');
      bumpGateBlockReason('tradeNoPool');
      logger.info('Trade BLOCKED — no pool context', {
        tokenCA: signal.tokenCA,
        source: signal.source,
      });
      return;
    }

    // Copy-trade liquidity floor: off by default (0). While off, count how many wallet
    // signals WOULD be blocked at the recommended floor, so the cost can be measured first.
    const poolLiquiditySOL = getTokenPoolLiquiditySOL(signal.tokenCA);
    if (belowWalletLiquidityFloor(signal.source, cfg.MIN_WALLET_POOL_LIQUIDITY_SOL, poolLiquiditySOL)) {
      bumpGateMetric('tradeBlockedLowLiquidity');
      bumpGateBlockReason('tradeLowLiquidity');
      logger.info('Trade BLOCKED — pool liquidity below floor', {
        tokenCA: signal.tokenCA,
        source: signal.source,
        poolLiquiditySOL,
        floorSOL: cfg.MIN_WALLET_POOL_LIQUIDITY_SOL,
      });
      return;
    }
    if (
      cfg.MIN_WALLET_POOL_LIQUIDITY_SOL === 0 &&
      belowWalletLiquidityFloor(signal.source, RECOMMENDED_WALLET_LIQUIDITY_FLOOR_SOL, poolLiquiditySOL)
    ) {
      bumpGateMetric('walletBelowRecommendedFloor');
      logger.info('[Measure] Wallet signal on pool below recommended liquidity floor (not enforced)', {
        tokenCA: signal.tokenCA,
        poolLiquiditySOL,
        recommendedFloorSOL: RECOMMENDED_WALLET_LIQUIDITY_FLOOR_SOL,
      });
    }

    // Carry the resolved real pool so PositionManager's own check sees it
    signal.poolAddress = poolAddress;

    // Token safety check (async — uses RPC)
    const safety = await tokenSafety.check(signal.tokenCA);
    if (!safety.isSafe) {
      bumpGateMetric('tradeBlockedSafety');
      bumpGateBlockReason('tradeSafety');
      logger.warn('Trade BLOCKED by safety', {
        tokenCA: signal.tokenCA,
        rugScore: safety.rugScore,
        reasons: safety.reasons,
      });
      return;
    }

    // Get survival state
    const survival = survivalEngine!.getSnapshot();

    // ── Portfolio optimization sizing ──
    if (portfolioOptimizer) {
      const regime = regimeDetector?.getLatestSnapshot().currentRegime ?? 'NEUTRAL';
      const narrative = portfolioOptimizer.classifyNarrative(signal.tokenCA, '');

      // Cold-start: only apply a small optimism floor to high-quality setups.
      const mlSamples = onlineLearner?.getModelStats().trainingSamples ?? 0;
      const scoreWinProb = signal.score / 10;
      const coldStartWinProb = mlSamples < 20 && signal.score >= 6
        ? Math.max(scoreWinProb, 0.5)
        : scoreWinProb;

      const sizing = portfolioOptimizer.calculateOptimalSize(
        cfg.INITIAL_CAPITAL_USD,
        coldStartWinProb,
        estimatePayoffMultiple(signal.score),
        signal.tokenCA,
        narrative,
        [],
        regime,
        signal.confidence
      );

      if (sizing.recommendedSizeUSD < 1) {
        if (shouldUseProbeFallback(cfg.isPaperMode, PAPER_PROBE_ON_OPT_REJECT, signal.source)) {
          signal.overrideSizeUSD = PAPER_PROBE_MIN_SIZE_USD;
          signal.isProbe = true;
          bumpGateMetric('tradeProbeFallbackUsed');
          logger.warn('Trade PROBE — portfolio optimizer rejected, using paper fallback size', {
            tokenCA: signal.tokenCA,
            source: signal.source,
            reason: sizing.reason,
            probeSizeUSD: PAPER_PROBE_MIN_SIZE_USD,
            coldStart: mlSamples < 20,
          });
        } else {
          bumpGateMetric('tradeBlockedPortfolio');
          bumpGateBlockReason('tradePortfolio');
          logger.warn('Trade BLOCKED — portfolio optimizer rejected', {
            tokenCA: signal.tokenCA,
            source: signal.source,
            reason: sizing.reason,
            coldStart: mlSamples < 20,
          });
          return;
        }
      }
    }

    let entryFill: EntryFill | undefined;

    if (!cfg.isPaperMode) {
      if (!executionEngine || !executionWallet || !executionLedger) {
        bumpGateBlockReason('executionUnavailable');
        logger.error('Autonomous execution blocked: execution engine or wallet unavailable', {
          tokenCA: signal.tokenCA,
        });
        void telegram.send(
          `AUTONOMOUS EXECUTION BLOCKED\nToken: ${signal.tokenCA}\nReason: wallet/execution engine unavailable`
        );
        return;
      }

      if (antifragileEngine && !antifragileEngine.canUseJupiter()) {
        bumpGateBlockReason('jupiterCircuitOpen');
        logger.warn('Autonomous execution blocked: Jupiter circuit is open', {
          tokenCA: signal.tokenCA,
        });
        return;
      }

      const stats = positionManager!.getStats();
      if (survival.state === 'HALT') {
        bumpGateBlockReason('survivalHalt');
        logger.warn('Autonomous execution blocked by survival HALT', { tokenCA: signal.tokenCA });
        return;
      }
      if (positionManager!.hasPosition(signal.tokenCA)) {
        bumpGateBlockReason('alreadyPositioned');
        logger.debug('Autonomous execution skipped: already positioned', { tokenCA: signal.tokenCA });
        return;
      }
      if (stats.openCount >= cfg.MAX_CONCURRENT_POSITIONS) {
        bumpGateBlockReason('maxConcurrent');
        logger.info('Autonomous execution blocked: max concurrent positions reached', {
          tokenCA: signal.tokenCA,
          openCount: stats.openCount,
        });
        return;
      }
      if (stats.tradesToday >= cfg.MAX_TRADES_PER_DAY) {
        bumpGateBlockReason('maxDaily');
        logger.info('Autonomous execution blocked: max daily trades reached', {
          tokenCA: signal.tokenCA,
          tradesToday: stats.tradesToday,
        });
        return;
      }

      const amountSOL = Math.max(
        signal.overrideSizeUSD && signal.overrideSizeUSD > 0
          ? signal.overrideSizeUSD / Math.max(getSolPrice(), 1)
          : signal.convictionSOL,
        0.01
      );

      const urgency = signal.score >= 7 ? 'HIGH' : signal.score >= 5 ? 'MEDIUM' : 'LOW';
      const simulation = await executionEngine.simulate(signal.tokenCA, 'BUY', amountSOL);
      if (!simulation.passed) {
        bumpGateBlockReason('simulationFailed');
        antifragileEngine?.recordJupiterFailure();
        logger.warn('Autonomous execution blocked by pre-flight simulation', {
          tokenCA: signal.tokenCA,
          failReason: simulation.failReason,
          amountSOL: amountSOL.toFixed(4),
        });
        void telegram.send(
          `AUTONOMOUS EXECUTION BLOCKED\nToken: ${signal.tokenCA}\nReason: ${simulation.failReason ?? 'simulation failed'}`
        );
        return;
      }

      // Backrun signals (ToxicFlowBackrunner, HybridPowerPlay Stage 3) use
      // forced Jito bundles with dynamic tips sized to expected profit.
      const isBackrunSignal = signal.triggerWallet === 'TOXIC_FLOW_BACKRUNNER'
        || signal.triggerWallet === 'HYBRID_POWER_PLAY_BACKRUN';

      const plan = isBackrunSignal
        ? executionEngine.createBackrunPlan(
            signal.tokenCA,
            'BUY',
            amountSOL,
            amountSOL * (signal.score / 10) * 0.1, // estimated profit from score
            simulation
          )
        : executionEngine.createExecutionPlan(
            signal.tokenCA,
            'BUY',
            amountSOL,
            simulation,
            urgency
          );
      if (liveBuysHalted) {
        bumpGateBlockReason('executionUnavailable');
        logger.error('Autonomous execution blocked: live BUYs are halted until the execution ledger is checked', {
          tokenCA: signal.tokenCA,
        });
        return;
      }

      const outcome = await runLiveBuy(
        {
          ledger: executionLedger,
          readMint: (mint) => readMintInfo(cfg.connection, mint),
          execute: (livePlan) => executionEngine!.execute(livePlan, executionWallet!),
          incidentFile: nodePath.join(cfg.DATA_DIR, 'executionIncidents.log'),
          buyGate: recoveryGate.buyGate,
        },
        {
          positionId: randomUUID(),
          tokenMint: signal.tokenCA,
          plan,
          // What a restart needs to rebuild this position and its cost basis. costBasisSOL is the planned spend.
          entryContext: {
            entryPriceSOL: signal.entryPriceSOL,
            costBasisSOL: amountSOL,
            sizeUSD: amountSOL * getSolPrice(),
            entryTimestamp: new Date().toISOString(),
            sourceWallets: [signal.triggerWallet, ...signal.clusterWallets.filter((w) => w !== signal.triggerWallet)],
            maxHoldMs: signal.overrideMaxHoldMs ?? cfg.TRADE_MAX_HOLD_MS,
            stopLossPct: cfg.TRADE_STOP_LOSS_PCT,
            poolAddress: signal.poolAddress,
            source: signal.source,
          },
        }
      );

      if (outcome.kind === 'BLOCKED') {
        bumpGateBlockReason('executionUnavailable');
        logger.warn('Autonomous execution blocked before sending', {
          tokenCA: signal.tokenCA,
          code: outcome.code,
          reason: outcome.reason,
        });
        if (outcome.code === 'LEDGER_UNAVAILABLE') {
          void telegram.send(
            `AUTONOMOUS EXECUTION BLOCKED\nToken: ${signal.tokenCA}\nReason: execution ledger / mint lookup failed`
          );
        }
        return;
      }
      if (outcome.kind === 'NEEDS_RECONCILIATION') {
        logger.error('LIVE BUY needs reconciliation: holding may exist without a tracked position', {
          tokenCA: signal.tokenCA,
          reason: outcome.reason,
          orphanId: outcome.orphanId,
        });
        void telegram.send(
          `LIVE BUY NEEDS RECONCILIATION\nToken: ${signal.tokenCA}\nReason: ${outcome.reason}\nNo automatic sell will be attempted.`
        );
        return;
      }
      if (outcome.kind === 'INTERVENTION_REQUIRED') {
        liveBuysHalted = true;
        logger.error('LIVE BUY NEEDS MANUAL INTERVENTION: the ledger could not record it; live BUYs halted', {
          tokenCA: signal.tokenCA,
          signature: outcome.signature,
          rawAmount: outcome.rawAmount,
          mayHaveExecuted: outcome.mayHaveExecuted,
          incidentWritten: outcome.incidentWritten,
          reason: outcome.reason,
        });
        void telegram.send(
          `LIVE BUY NEEDS MANUAL INTERVENTION\nToken: ${signal.tokenCA}\n` +
          `Tx: ${outcome.signature ?? 'none'}\nTokens (base units): ${outcome.rawAmount ?? 'unknown'}\n` +
          `Ledger could not record this. Live BUYs are halted until restart.\nReason: ${outcome.reason}`
        );
        return;
      }

      const result = outcome.result;
      if (outcome.kind === 'FILLED') entryFill = outcome.fill;
      if (!result.success) {
        antifragileEngine?.recordJupiterFailure();
        logger.warn('Autonomous execution failed', {
          tokenCA: signal.tokenCA,
          error: result.error,
          fillRatio: result.fillRatio,
          verified: result.fillVerified,
        });
        void telegram.send(
          `AUTONOMOUS EXECUTION FAILED\nToken: ${signal.tokenCA}\nError: ${result.error ?? 'unknown'}`
        );
        return;
      }

      antifragileEngine?.recordJupiterSuccess();
      antifragileEngine?.recordRPCSuccess(true);

      logger.info('Autonomous execution confirmed', {
        tokenCA: signal.tokenCA,
        txSignature: result.txSignature,
        fillRatio: result.fillRatio?.toFixed(3),
        verified: result.fillVerified,
        strategy: result.strategy,
        amountSOL: amountSOL.toFixed(4),
      });
      void telegram.send(
        `[LIVE] AUTONOMOUS EXECUTED\n` +
        `Token: ${signal.tokenCA}\n` +
        `Size: ${amountSOL.toFixed(4)} SOL\n` +
        `Fill Ratio: ${(result.fillRatio ?? 0).toFixed(3)}\n` +
        `Tx: ${result.txSignature ?? 'n/a'}`
      );
    }

    // Open the trade
    // Paper mode: an openTrade exception propagates exactly as before. Live: captured so the
    // holding can be persisted as an orphan.
    const registration = registerPosition(positionManager!, signal, survival, entryFill, cfg.isPaperMode);
    const opened = registration.opened;
    const registrationError = registration.error;
    if (opened) {
      bumpGateMetric('tradeOpened');
      if (signal.poolAddress) {
        rememberTokenPool(signal.tokenCA, signal.poolAddress);
      }
      // Cache signal context for journal/paper trade records on close
      const marketSnapshot = marketEngine.getSnapshot();
      const regimeSnap = regimeDetector?.getLatestSnapshot();

      // ── ML prediction for predictedWP (mirrors the pool path at ~872) ──
      let mlWP = signal.score ? signal.score / 10 : 0;
      let mlEV = 0;
      if (onlineLearner && marketSnapshot) {
        const mlSurvival = survivalEngine!.getSnapshot();
        const features = onlineLearner.extractFeatures(
          {
            timingEdge: signal.score ?? 0,
            deployerQuality: 0, organicFlow: 0, manipulationRisk: 0,
            coordinationStrength: 0, socialVelocity: 0,
            totalScore: signal.score ?? 0,
            confidence: signal.confidence ?? 0,
          },
          null,
          marketSnapshot.score ?? 0,
          marketSnapshot.state === 'HOT' ? 1 : marketSnapshot.state === 'NORMAL' ? 0.5 : 0,
          mlSurvival.sizeMultiplier
        );
        const prediction = onlineLearner.getPrediction(features);
        if (prediction) {
          mlWP = prediction.winProbability;
          mlEV = prediction.expectedValue;
        }
      }

      tradeEntryCache.set(signal.tokenCA, {
        signal: {
          timingEdge: signal.score ?? 0,
          deployerQuality: 0,
          organicFlow: 0,
          manipulationRisk: 0,
          coordinationStrength: 0,
          socialVelocity: 0,
          totalScore: signal.score ?? 0,
          confidence: signal.confidence ?? 0,
        },
        poolAddress,
        deployerAddress: '',
        deployerTier: (signal.walletTier ?? 'B') as DeployerTier,
        predictedWP: mlWP,
        predictedEV: mlEV,
        entryMarketState: marketSnapshot?.state ?? 'NORMAL',
        entryRegime: regimeSnap?.currentRegime ?? 'NORMAL',
        executionMode: 'SAFE',
        source: signal.source ?? 'UNKNOWN',
        safetyResult: safety,
        initialLiquiditySOL: tokenPoolMap.get(signal.tokenCA)?.initialLiquiditySOL,
      });

      // Record heartbeat for antifragile dead-man's switch
      if (antifragileEngine) {
        antifragileEngine.heartbeat();
      }
    } else if (!cfg.isPaperMode) {
      // A real BUY landed but no position was registered: persist the holding as an orphan.
      let orphanNote = 'orphan persisted; reconcile manually, it will not be sold automatically';
      if (entryFill && executionLedger) {
        const stored = persistOrphanAfterRegistrationFailure(
          executionLedger,
          entryFill,
          signal.tokenCA,
          registrationError ?? 'openTrade refused the position'
        );
        if (!stored.ok) orphanNote = `ORPHAN COULD NOT BE PERSISTED (${stored.error}); tokens: ${entryFill.tokenRaw} base units, tx ${entryFill.signature}`;
      }
      logger.error('Autonomous signal failed to open a local position after execution checks', {
        tokenCA: signal.tokenCA,
        error: registrationError,
        orphan: orphanNote,
      });
      void telegram.send(
        `AUTONOMOUS WARNING\nToken: ${signal.tokenCA}\nReason: local position tracking failed\n${orphanNote}`
      );
    }
   } catch (err) {
    logger.error('trade:signal handler crashed', {
      tokenCA: signal.tokenCA,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
   }
  });

  bus.on('cluster:alert', (alert) => {
    logger.info('Cluster alert', {
      tokenCA: alert.tokenCA,
      walletCount: alert.wallets.length,
      wallets: alert.wallets,
      totalWeightedPnL: alert.totalWeightedPnL,
      windowSeconds: alert.windowSeconds,
    });
  });

  bus.on('signal:ready', (event) => {
    logger.info('Signal ready', {
      tokenCA: event.tokenCA,
      timing: event.signal.timingEdge,
      deployer: event.signal.deployerQuality,
      organic: event.signal.organicFlow,
      manipulation: event.signal.manipulationRisk,
      coordination: event.signal.coordinationStrength,
      social: event.signal.socialVelocity,
      total: event.signal.totalScore,
      confidence: event.signal.confidence,
    });
  });

  bus.on('trade:opened', (trade) => {
    logger.info('Trade opened', {
      id: trade.id,
      tokenCA: trade.tokenCA,
      mode: trade.mode,
      sizeUSD: trade.sizeUSD,
      executionMode: trade.executionMode,
    });
  });


  bus.on('edge:disabled', (edge) => {
    logger.warn('Edge auto-disabled', {
      edge: edge.edge,
      winRate: (edge.winRate * 100).toFixed(1) + '%',
      rollingROI: edge.rollingROI.toFixed(3),
      totalFired: edge.totalFired,
      reason: edge.disabledReason,
    });
  });

  bus.on('survival:stateChanged', (snapshot) => {
    logger.warn('Survival state changed', {
      state: snapshot.state,
      dailyPnL: snapshot.dailyPnLPct.toFixed(1) + '%',
      weeklyPnL: snapshot.weeklyPnLPct.toFixed(1) + '%',
      consecutiveLosses: snapshot.consecutiveLosses,
      sizeMultiplier: snapshot.sizeMultiplier,
      message: snapshot.message,
    });
  });

  let haltInProgress = false;
  let lastHaltReason = '';
  let lastHaltAt = 0;
  const HALT_RECOVERY_DELAY_MS = 30_000; // 30s cooldown before restarting streams
  bus.on('system:halt', (event) => {
    const now = Date.now();
    if (haltInProgress) {
      logger.warn('Duplicate SYSTEM HALT suppressed (halt already in progress)', {
        reason: event.reason,
      });
      return;
    }
    if (lastHaltReason === event.reason && now - lastHaltAt < 30_000) {
      logger.warn('Duplicate SYSTEM HALT suppressed (same reason within 30s)', {
        reason: event.reason,
      });
      return;
    }
    haltInProgress = true;
    lastHaltReason = event.reason;
    lastHaltAt = now;

    logger.error('SYSTEM HALT', {
      reason: event.reason,
      resumeAt: event.resumeAt?.toISOString(),
    });
    void telegram.send(
      `SYSTEM HALT\nReason: ${event.reason}\nResume: auto-recovery in ${HALT_RECOVERY_DELAY_MS / 1000}s`
    );

    // Close all positions in emergency
    positionManager?.emergencyCloseAll(event.reason);
    void stopAllStreams().then(() => {
      // In-process stream rebuild is unreliable and was observed to hang forever:
      // lpStream.start() awaits a connection against the same infrastructure that
      // just failed, has no timeout, and never settles — so neither the success
      // path nor the catch is reached. haltInProgress stays true, which then
      // suppresses every future halt, and the process becomes an unrecoverable
      // corpse (alive, streams dead, nothing detects it). Observed twice: the
      // engine sat halted-but-running for ~2.5 days.
      //
      // A clean exit lets the supervisor (Render) restart the process, which
      // reliably re-establishes streams, reloads positions from disk, and reopens
      // the journal. Positions were already emergency-closed above and the journal
      // flushed by stopAllStreams(), so exiting here is safe.
      logger.error('Halt complete — exiting for supervisor restart', {
        reason: event.reason,
      });
      void telegram.send(`SYSTEM HALT — EXITING\nReason: ${event.reason}\nSupervisor will restart the process.`);
      setTimeout(() => process.exit(1), 2_000); // brief delay so logs and telegram flush
    }).catch((err) => {
      logger.error('Failed to stop streams during halt', {
        error: err instanceof Error ? err.message : String(err),
      });
      haltInProgress = false;
    });
  });

  bus.on('data:blind', (event) => {
    logger.error('DATA BLINDNESS — NO TRADES', {
      source: event.source,
      message: event.message,
    });
  });

  // ── TRADE EVENT HANDLERS ─────────────────────────────────

  const attachPositionStreams = (position: TradePosition): void => {
    // HybridPowerPlay: track this token through bonding curve lifecycle
    if (hybridPowerPlay) {
      hybridPowerPlay.trackToken(position.tokenCA, position.sourceWallets);
    }
    // Subscribe to pool swap events for reserve-based price tracking
    if (poolPriceStream) {
      const poolAddr = getTokenPoolAddress(position.tokenCA);
      if (poolAddr) {
        poolPriceStream.subscribe(poolAddr, position.tokenCA);
      } else {
        logger.warn('[PoolPriceStream] No pool address for token — using swap-print pricing', {
          tokenCA: position.tokenCA,
        });
      }
    }
    if (poolVaultStream) {
      const vaultPoolAddr = getTokenPoolAddress(position.tokenCA);
      if (vaultPoolAddr) {
        poolVaultStream.subscribe(vaultPoolAddr, position.tokenCA);
      }
    }
  };

  // A position rebuilt from the ledger after a restart: price tracking resumes, no "opened" journal entry.
  bus.on('position:restored', (position) => {
    logger.warn('═══ POSITION RESTORED FROM LEDGER ═══', {
      id: position.id,
      tokenCA: position.tokenCA,
      remainingTokenRaw: position.restoredFromLedger?.remainingTokenRaw,
    });
    attachPositionStreams(position);
  });

  bus.on('position:opened', (position) => {
    logger.info('═══ TRADE OPENED ═══', {
      id: position.id,
      tokenCA: position.tokenCA,
      mode: position.mode,
      sizeSOL: position.sizeSOL.toFixed(4),
      sizeUSD: position.sizeUSD.toFixed(2),
      maxHoldMs: position.maxHoldMs,
      stopLossPct: position.stopLossPct,
    });
    void telegram.send(
      `[${position.mode}] TRADE OPEN\n` +
      `Token: ${position.tokenCA}\n` +
      `Size: ${position.sizeSOL.toFixed(4)} SOL ($${position.sizeUSD.toFixed(2)})\n` +
      `Max Hold: ${Math.round(position.maxHoldMs / 1000)}s\n` +
      `Stop: -${(position.stopLossPct * 100).toFixed(1)}%`
    );

    const stats = positionManager!.getStats();
    logger.info('Trade stats', {
      openCount: stats.openCount,
      closedCount: stats.closedCount,
      tradesToday: stats.tradesToday,
      winRate: (stats.winRate * 100).toFixed(1) + '%',
    });

    attachPositionStreams(position);
  });

  bus.on('position:tierClosed', (pc) => {
    // A tier hit is only a real exit in paper mode. Live partial exits are journaled after a
    // verified SELL; recording one here would claim a sale that never happened.
    if (cfg.isPaperMode) journal?.recordPartialClose(pc);
  });

  // A poller price far from the on-chain price was not applied: ask the pool for its own reading,
  // which arrives as a normal pool:price tick and is what the position is priced on.
  bus.on('position:priceCheck', (e) => {
    poolPriceStream?.refresh(e.tokenCA);
  });

  bus.on('vault:drained', (e) => {
    // The vault stream has no price, and closing at the last price books a drained pool as
    // breakeven. Estimate the post-drain price from the size of the drain instead.
    let exitPriceSOL = e.exitPriceSOL;
    if (exitPriceSOL === undefined) {
      const open = positionManager!.getOpenPositions().find((p) => p.tokenCA === e.tokenCA);
      exitPriceSOL = open ? estimateDrainExitPrice(open.lastPriceSOL, e.dropPct) : undefined;
      if (open && exitPriceSOL !== undefined) {
        logger.warn('Vault drain: exit priced from the drain size', {
          tokenCA: e.tokenCA,
          dropPct: e.dropPct.toFixed(1),
          lastPriceSOL: open.lastPriceSOL,
          exitPriceSOL,
          estimatedMultiple: open.entryPriceSOL > 0 ? (exitPriceSOL / open.entryPriceSOL).toFixed(3) : undefined,
        });
      }
    }
    positionManager!.forceClose(
      e.tokenCA,
      `RUG_TRIGGER: vault drain ${e.dropPct.toFixed(1)}%`,
      exitPriceSOL,
    );
  });

  bus.on('position:closed', (position) => {
    // Unsubscribe from pool price stream
    if (poolPriceStream) {
      poolPriceStream.unsubscribe(position.tokenCA);
    }
    if (poolVaultStream) {
      poolVaultStream.unsubscribe(position.tokenCA);
    }

    // Record PnL in survival engine. $1 paper probes carry no real capital risk, so they stay
    // out of the risk counters (loss streak, daily/weekly P&L, black-swan clusters) that scale
    // and halt real-sized trades.
    const pnlUSD = (position.realizedPnLSOL ?? 0) * (currentSOLPrice ?? 0);
    if (!position.isProbe) {
      survivalEngine!.recordTrade(pnlUSD, cfg.INITIAL_CAPITAL_USD);
    }

    if (antifragileEngine) {
      antifragileEngine.heartbeat();
      if (position.outcome === 'LOSS' && !position.isProbe) {
        const pnlPct = position.sizeUSD > 0
          ? ((position.realizedPnLSOL ?? 0) * (currentSOLPrice ?? 0) / position.sizeUSD) * 100
          : 0;
        antifragileEngine.recordTradeOutcome(position.tokenCA, pnlPct);
      }
    }

    // Update smart money wallet performance tracking
    if (smartMoneyTracker && position.sourceWallets.length > 0) {
      const won = position.outcome === 'WIN';
      const multiple = position.realizedMultiple ?? 1;
      for (const wallet of position.sourceWallets) {
        smartMoneyTracker.updateWalletPerformance(wallet, won, multiple);
      }
    }

    logger.info('═══ TRADE CLOSED ═══', {
      id: position.id,
      tokenCA: position.tokenCA,
      outcome: position.outcome,
      multiple: position.realizedMultiple?.toFixed(3),
      pnlSOL: position.realizedPnLSOL?.toFixed(4),
      pnlUSD: pnlUSD.toFixed(2),
      exitReason: position.exitReason,
      holdMs: Date.now() - position.entryTimestamp.getTime(),
    });
    void telegram.send(
      `[${position.mode}] TRADE CLOSED\n` +
      `Token: ${position.tokenCA}\n` +
      `Outcome: ${position.outcome ?? 'UNKNOWN'}\n` +
      `Multiple: ${(position.realizedMultiple ?? 0).toFixed(3)}x\n` +
      `PnL: ${(position.realizedPnLSOL ?? 0).toFixed(4)} SOL ($${pnlUSD.toFixed(2)})\n` +
      `Reason: ${position.exitReason ?? 'UNKNOWN'}`
    );

    // ── Persist to journal.db so dashboard can display ──
    const holdMs = Date.now() - position.entryTimestamp.getTime();
    const ctx = tradeEntryCache.get(position.tokenCA);
    const poolAddr = getTokenPoolAddress(position.tokenCA) ?? ctx?.poolAddress ?? '';
    const exitPriceSOL = position.lastPriceSOL > 0
      ? position.lastPriceSOL
      : position.entryPriceSOL * (position.realizedMultiple ?? 1);

    // Map positionManager exitReason → ExitMode (see src/position/exitMode.ts)
    const exitReason = position.exitReason ?? 'UNKNOWN';
    const resolvedExitMode: ExitMode = resolveExitMode(position.exitReason);
    if (resolvedExitMode === 'UNKNOWN') {
      // UNKNOWN is excluded from the validation metrics: say so, so a new close path can't go unnoticed
      logger.warn('Position closed with an exit reason that maps to no exit mode', {
        tokenCA: position.tokenCA,
        exitReason,
      });
    }

    const journalEntry: JournalEntry = {
      id: position.id,
      mode: position.mode,
      tokenCA: position.tokenCA,
      ticker: position.tokenCA.slice(0, 6) + '...',
      chain: 'SOLANA',
      poolAddress: poolAddr,
      entryTimestamp: position.entryTimestamp,
      entryPriceSOL: position.entryPriceSOL,
      entryPriceUSD: position.entryPriceSOL * (currentSOLPrice ?? 0),
      entryLiquiditySOL: 0,
      entryVolumeSOL: 0,
      entryHolderCount: 0,
      entrySmartWalletCount: position.sourceWallets.length,
      entryBuyPressure: 0,
      entrySlippage1K: 0,
      entryMarketState: ctx?.entryMarketState ?? 'NORMAL',
      entryRegime: ctx?.entryRegime ?? 'NORMAL',
      entryEMALayer: '',
      signalTimingEdge: ctx?.signal.timingEdge ?? 0,
      signalDeployerQuality: ctx?.signal.deployerQuality ?? 0,
      signalOrganicFlow: ctx?.signal.organicFlow ?? 0,
      signalManipulationRisk: ctx?.signal.manipulationRisk ?? 0,
      signalCoordinationStrength: ctx?.signal.coordinationStrength ?? 0,
      signalSocialVelocity: ctx?.signal.socialVelocity ?? 0,
      signalTotalScore: ctx?.signal.totalScore ?? 0,
      signalConfidence: ctx?.signal.confidence ?? 0,
      predictedWP: ctx?.predictedWP ?? 0,
      predictedEV: ctx?.predictedEV ?? 0,
      predictedMultiple: 0,
      sizeR: position.sizeUSD / cfg.INITIAL_CAPITAL_USD,
      sizeUSD: position.sizeUSD,
      stopPriceSOL: position.entryPriceSOL * (1 - position.stopLossPct),
      maxHoldMs: position.maxHoldMs,
      executionMode: ctx?.executionMode ?? 'SAFE',
      deployerAddress: ctx?.deployerAddress ?? '',
      deployerTier: ctx?.deployerTier ?? 'B',
      rugScore: 0,
      sniperBlock0Pct: 0,
      topHolderPct: 0,
      lpLockDuration: 0,
      exitTimestamp: new Date(),
      exitPriceSOL,
      exitMode: resolvedExitMode,
      exitReason,
      holdDurationMs: holdMs,
      realizedMultiple: position.realizedMultiple,
      realizedPnLUSD: pnlUSD,
      realizedPnLR: position.sizeUSD > 0 ? pnlUSD / position.sizeUSD : 0,
      outcome: position.outcome,
      peakMultiple: position.peakPriceSOL && position.entryPriceSOL > 0
        ? position.peakPriceSOL / position.entryPriceSOL : undefined,
      edgesFired: [ctx?.source ?? 'AUTONOMOUS'],
      primaryEdge: ctx?.source ?? 'AUTONOMOUS',
    };
    journal?.insert(journalEntry);

    // Record in paper gate for gate progression
    if (position.mode === 'PAPER') {
      const tradeRecord: TradeRecord = {
        id: position.id,
        mode: 'PAPER',
        tokenCA: position.tokenCA,
        ticker: position.tokenCA.slice(0, 6) + '...',
        poolAddress: poolAddr,
        entryPriceLamports: BigInt(Math.round(position.entryPriceSOL * 1e9)),
        entryTimestamp: position.entryTimestamp,
        exitTimestamp: new Date(),
        exitPriceLamports: BigInt(Math.round(exitPriceSOL * 1e9)),
        exitMode: resolvedExitMode,
        outcome: position.outcome ?? 'LOSS',
        realizedMultiple: position.realizedMultiple ?? 0,
        realizedPnLUSD: pnlUSD,
        predictedWP: ctx?.predictedWP ?? 0,
        predictedEV: ctx?.predictedEV ?? 0,
        isProbe: position.isProbe,
        sizeR: position.sizeUSD / cfg.INITIAL_CAPITAL_USD,
        sizeUSD: position.sizeUSD,
        stopPriceLamports: BigInt(Math.round(position.entryPriceSOL * (1 - position.stopLossPct) * 1e9)),
        signal: ctx?.signal ?? {
          timingEdge: 0,
          deployerQuality: 0,
          organicFlow: 0,
          manipulationRisk: 0,
          coordinationStrength: 0,
          socialVelocity: 0,
          totalScore: 0,
          confidence: 0,
        },
        rugRisk: ctx?.safetyResult
          ? (ctx.safetyResult.rugScore >= 7 ? 'HIGH' : ctx.safetyResult.rugScore >= 4 ? 'MEDIUM' : 'LOW')
          : 'LOW',
        edgesFired: [(ctx?.source ?? 'AUTONOMOUS') as EdgeName],
        marketState: (ctx?.entryMarketState as any) ?? 'NORMAL',
        regime: (ctx?.entryRegime as any) ?? 'NORMAL',
        deployerTier: ctx?.deployerTier ?? 'UNKNOWN',
        maxHoldMs: position.maxHoldMs,
        executionMode: (ctx?.executionMode as any) ?? 'SAFE',
        safetyChecks: ctx?.safetyResult && !ctx.safetyResult.safetyUnavailable ? {
          liquidity: {
            passed: passesLiquidityFloor(ctx.initialLiquiditySOL), // the safety pipeline's floor; MIN_LIQUIDITY_SOL does not gate graduations
            valueSOL: ctx.initialLiquiditySOL ?? 0,
            unavailable: ctx.initialLiquiditySOL === undefined,
          },
          mintAuthority:       { passed: ctx.safetyResult.mintAuthRevoked, revoked: ctx.safetyResult.mintAuthRevoked },
          freezeAuthority:     { passed: ctx.safetyResult.freezeAuthRevoked, revoked: ctx.safetyResult.freezeAuthRevoked },
          lpLock: {
            passed: ctx.safetyResult.lpLocked === true,
            locked: ctx.safetyResult.lpLocked === true,
            unavailable: ctx.safetyResult.lpLocked === undefined,
          },
          holderConcentration: {
            passed: ctx.safetyResult.holderConcentrationOk,
            topPct: ctx.safetyResult.topHolderPct * 100,
            unavailable: ctx.safetyResult.topHolderCheckUnavailable ?? false,
          },
          scammyName:          { passed: true },
          deployerBlacklist:   { passed: true },
          honeypot:            { passed: !ctx.safetyResult.isHoneypot, classification: ctx.safetyResult.isHoneypot ? 'NOT_ROUTABLE' : 'CLEAN' },
        } : undefined,
      };
      paperGate.addTrade(tradeRecord);

      // ── ML FEEDBACK LOOP: update model with trade outcome ──
      if (onlineLearner && !position.isProbe) {
        const mlMarketSnapshot = marketEngine.getSnapshot();
        const mlSurvival = survivalEngine!.getSnapshot();
        if (mlMarketSnapshot) {
          const mlOutcome = position.outcome === 'WIN' ? 1 : 0;
          const mlFeatures = onlineLearner.extractFeatures(
            tradeRecord.signal,
            null,
            mlMarketSnapshot.score ?? 0,
            mlMarketSnapshot.state === 'HOT' ? 1 : mlMarketSnapshot.state === 'NORMAL' ? 0.5 : 0,
            mlSurvival.sizeMultiplier
          );
          onlineLearner.update(mlFeatures, mlOutcome, position.realizedMultiple ?? 1);
        }
      }

      if (!position.isProbe) {
        perfEngine.recordTrade(tradeRecord);
      }

      // Log updated paper gate status
      const gateStatus = paperGate.getStatus();
      logger.info(`PAPER TRADES: ${gateStatus.completedTrades}/${gateStatus.requiredTrades}`, {
        winRate: (gateStatus.actualWinRate * 100).toFixed(1) + '%',
        ev: gateStatus.actualEV.toFixed(3),
      });
    }

    // Log equity state
    const aggression = equityCtrl.getAggressionLevel();
    const sizeMulti = equityCtrl.getSizeMultiplier();
    logger.info('Equity state', { aggression, sizeMulti });

    // Clean up entry context cache
    tradeEntryCache.delete(position.tokenCA);

    // Log running stats
    const stats = positionManager!.getStats();
    logger.info('Running trade stats', {
      totalClosed: stats.closedCount,
      wins: stats.wins,
      losses: stats.losses,
      winRate: (stats.winRate * 100).toFixed(1) + '%',
      totalPnLSOL: stats.totalPnLSOL.toFixed(4),
    });
  });

  bus.on('safety:blocked', (event) => {
    logger.warn('Token blocked by safety checker', {
      tokenCA: event.tokenCA,
      reasons: event.reasons,
    });
  });

  // ═══════════════════════════════════════════════════════════
  //  ADVANCED ENGINE EVENT HANDLERS
  // ═══════════════════════════════════════════════════════════

  bus.on('ml:prediction', ({ tokenCA, prediction }) => {
    logger.debug('ML prediction', {
      tokenCA,
      wp: prediction.winProbability.toFixed(3),
      ev: prediction.expectedValue.toFixed(3),
      confidence: prediction.confidence.toFixed(3),
      regime: prediction.regime,
    });
  });

  bus.on('regime:changed', (snapshot) => {
    logger.info('═══ REGIME CHANGE ═══', {
      regime: snapshot.currentRegime,
      riskMultiplier: snapshot.riskMultiplier.toFixed(2),
      confidence: snapshot.confidence.toFixed(3),
    });
  });

  bus.on('blackswan:detected', (event) => {
    logger.error('═══ BLACK SWAN DETECTED ═══', {
      type: event.type,
      severity: event.severity,
      affectedPositions: event.affectedPositions.length,
      action: event.recommendedAction,
    });

    // Emergency response
    if (event.severity === 'FATAL') {
      positionManager?.emergencyCloseAll(`Black swan: ${event.type}`);
    }
  });

  let lastHealthStatus = antifragileEngine?.getSystemHealth().overallStatus ?? 'HEALTHY';
  bus.on('health:changed', (health) => {
    logger.info('System health changed', {
      status: health.overallStatus,
      uptimeMs: health.uptimeMs,
    });

    if (health.overallStatus !== lastHealthStatus) {
      if (health.overallStatus === 'HEALTHY' && lastHealthStatus !== 'HEALTHY') {
        void telegram.send(`SYSTEM RECOVERED\nPrevious: ${lastHealthStatus}\nCurrent: HEALTHY`);
      } else if (health.overallStatus !== 'HEALTHY') {
        void telegram.send(
          `SYSTEM HEALTH ALERT\nStatus: ${health.overallStatus}\nUptime: ${Math.round(health.uptimeMs / 1000)}s`
        );
      }
      lastHealthStatus = health.overallStatus;
    }

    // Auto-halt on DEAD
    if (health.overallStatus === 'DEAD') {
      bus.emit('system:halt', { reason: 'System health DEAD - all circuit breakers open' });
    }
  });

  bus.on('social:signal', (signal) => {
    logger.info('Social signal', {
      tokenCA: signal.tokenCA,
      source: signal.source,
      sentiment: signal.sentiment.toFixed(2),
      kolMentions: signal.kolMentions,
      hypeCycle: signal.hypeCycle,
      socialScore: signal.socialScore,
    });
  });

  bus.on('deployer:analyzed', (profile) => {
    logger.debug('Deployer analyzed', {
      address: profile.address.slice(0, 8) + '...',
      tier: profile.tier,
      reputation: profile.reputationScore,
      totalLaunches: profile.totalLaunches,
    });
  });

  bus.on('simulation:complete', (result) => {
    logger.debug('Pool simulation', {
      tokenCA: result.tokenCA,
      exitLiquiditySOL: result.exitLiquiditySOL.toFixed(2),
      sandwichRisk: result.sandwichRisk.toFixed(1),
      holderDist: result.holderDistribution,
      recommendation: result.recommendation,
    });
  });

  // 6b. Live only: rebuild positions from verified ledger records and compare them with the wallet.
  // Read-only: nothing is sold or sent. Live BUYs stay blocked until a pass completes with no blockers.
  if (!cfg.isPaperMode && liveGate.enabled && executionLedger && executionWallet) {
    const ledger = executionLedger;
    const chain = createChainReader(cfg.connection, executionWallet.publicKey.toBase58());
    let firstRun = true;
    let lastAlert = '';
    const runPositionRecovery = async (): Promise<void> => {
      const res = await runStartupRecovery({ ledger, chain, positions: positionManager!, gate: recoveryGate, firstRun });
      firstRun = false;
      const report = res.report;
      const summary = report
        ? `${report.status}: restored ${report.positions.filter((x) => x.outcome === 'RESTORED').length}, unknown holdings ${report.unknownHoldings.length}, blockers ${report.blockers.length}`
        : 'FAILED';
      logger.warn('Startup position recovery', { summary, blockers: report?.blockers.slice(0, 10), crash: res.crash });
      if (summary !== lastAlert) {
        lastAlert = summary;
        void telegram.send(
          `POSITION RECOVERY ${summary}\n` +
          (report?.blockers.slice(0, 8).map((b) => `${b.code} ${b.tokenMint ?? ''} ${b.detail}`).join('\n') ?? 'see logs') +
          (recoveryGate.complete ? '' : '\nLive BUYs are blocked until recovery completes.')
        );
      }
    };
    await runPositionRecovery();
    if (!recoveryGate.complete) {
      const retry = setInterval(() => {
        if (recoveryGate.complete) { clearInterval(retry); return; }
        void runPositionRecovery().catch((err) => logger.error('Position recovery retry failed', { error: err instanceof Error ? err.message : String(err) }));
      }, 120_000);
      retry.unref?.();
    }
  }

  // 7. Start ingestion streams (with backup connection for failover)
  // Stagger startup to avoid simultaneous WS connections triggering 429s
  if (cfg.ENABLE_LP_STREAM === 'true') {
    lpStream = new LPCreationStream(cfg.connection, cfg.backupConnection);
    await lpStream.start();
    await new Promise((r) => setTimeout(r, 2_000)); // 2s gap before wallet stream
  } else {
    logger.warn('[Startup] LP stream DISABLED (ENABLE_LP_STREAM=false) — no program-wide DEX log subscriptions');
  }
  walletStream = new SmartWalletStream(cfg.connection, walletRegistry, cfg.backupConnection);
  await walletStream.start();
  await new Promise((r) => setTimeout(r, 2_000)); // 2s gap before migration stream
  migrationStream = new MigrationAccountStream(cfg.connection, cfg.backupConnection);
  await migrationStream.start();
  graduationHandler!.start();   // ← add

  // 8. Final status banner
  logger.info('════════════════════════════════════════════');
  logger.info('  TRADING ENGINE v6.0 — FULLY AUTONOMOUS');
  logger.info('════════════════════════════════════════════');
  logger.info(`  STATUS: ACTIVE`);
  logger.info(`  MODE: ${cfg.isPaperMode ? 'PAPER' : 'LIVE'}`);
  logger.info(`  STRATEGY: AUTONOMOUS_ONLY`);
  logger.info(`  TELEGRAM: ${telegram.isEnabled() ? 'ENABLED' : 'DISABLED'}`);
  logger.info(`  WALLETS: ${walletRegistry.count()}`);
  logger.info(`  DEPLOYERS: ${deployerRegistry.count()}`);
  logger.info(`  DEPLOYER INTEL: ${deployerIntel ? 'ACTIVE' : 'N/A'}`);
  logger.info(`  PAPER TRADES: ${gateStatus.completedTrades}/${gateStatus.requiredTrades}`);
  logger.info(`  GATE: ${gateStatus.gateUnlocked ? 'UNLOCKED' : 'LOCKED'}`);
  const edgeReport = perfEngine.getReport();
  logger.info(`  EDGES ENABLED: ${edgeReport.filter((e) => e.isEnabled).length}/${edgeReport.length}`);
  logger.info(`  AGGRESSION: ${equityCtrl.getAggressionLevel()}`);
  logger.info(`  EQUITY DD: ${equityCtrl.getMetrics().drawdownPct.toFixed(1)}%`);
  logger.info(`  JOURNAL: ${journal.count()} trades`);
  logger.info('  ── ADVANCED ENGINES ──');
  logger.info(`  ML MODEL: ${onlineLearner ? 'ACTIVE' : 'DISABLED'}`);
  logger.info(`  HMM REGIME: ${regimeDetector?.getLatestSnapshot().currentRegime ?? 'N/A'}`);
  logger.info(`  PORTFOLIO OPT: ${portfolioOptimizer ? 'ACTIVE' : 'DISABLED'}`);
  logger.info(`  EXECUTION: ${executionEngine ? 'ACTIVE' : 'DISABLED'}`);
  logger.info(`  EXEC WALLET: ${executionWallet ? executionWallet.publicKey.toBase58() : 'UNSET'}`);
  logger.info(`  ANTIFRAGILE: ${antifragileEngine?.getSystemHealth().overallStatus ?? 'N/A'}`);
  logger.info(`  SOCIAL: ${socialEngine ? 'ACTIVE' : 'DISABLED'}`);
  logger.info(`  SIMULATOR: ${simulator ? 'ACTIVE' : 'DISABLED'}`);
  logger.info('  ── TRADE CONFIG ──');
  logger.info(`  POSITION SIZE: ${(cfg.TRADE_SIZE_PCT * 100).toFixed(0)}% of capital`);
  logger.info(`  HARD STOP: -${(cfg.TRADE_STOP_LOSS_PCT * 100).toFixed(0)}%`);
  logger.info(`  MAX HOLD: ${Math.round(cfg.TRADE_MAX_HOLD_MS / 1000)}s`);
  logger.info(`  MAX CONCURRENT: ${cfg.MAX_CONCURRENT_POSITIONS}`);
  logger.info(`  MAX DAILY: ${cfg.MAX_TRADES_PER_DAY}`);
  logger.info(`  KELLY FRACTION: ${cfg.KELLY_FRACTION}`);
  logger.info(`  MEV PROTECTION: ${cfg.MEV_PROTECTION_ENABLED}`);
  logger.info('════════════════════════════════════════════');

  // ── Periodic heartbeat: prevents dead man switch from killing engine during quiet periods ──
  const heartbeatInterval = setInterval(() => {
    if (antifragileEngine) {
      antifragileEngine.heartbeat();
    }
  }, 60_000); // every 60s — well within the 120s timeout
  heartbeatInterval.unref(); // don't prevent process exit
  logger.info('Heartbeat interval started (60s)');

  const opsInterval = setInterval(() => {
    if (executionEngine) {
      const quality = executionEngine.getExecutionQuality();
      logger.info('Execution quality snapshot', {
        avgSlippageBps: quality.avgSlippageBps.toFixed(1),
        avgImpactBps: quality.avgImpactBps.toFixed(1),
        totalExecutions: quality.totalExecutions,
        avgGrade: quality.avgGrade,
      });
    }
    if (antifragileEngine) {
      const health = antifragileEngine.getSystemHealth();
      logger.info('Health snapshot', {
        status: health.overallStatus,
        rpcPrimary: health.rpcPrimary.status,
        rpcBackup: health.rpcBackup.status,
        jupiter: health.jupiterAPI.status,
        helius: health.heliusWebsocket.status,
      });
    }
  }, 300_000);
  opsInterval.unref();
  logger.info('Operations snapshot interval started (300s)');

  const gateInterval = setInterval(() => {
    const windowMinutes = Math.max(1, Math.round((Date.now() - gateMetricsWindowStartMs) / 60000));
    const topBlockReasons = getTopGateBlockReasons(5);

    logger.info('Gate funnel snapshot', {
      windowMinutes,
      ...gateMetrics,
      gateBlockReasons,
      topBlockReasons,
    });

    if (gateMetrics.tradeSignalsReceived >= 5 && gateMetrics.tradeOpened === 0) {
      logger.warn('Gate saturation warning', {
        windowMinutes,
        tradeSignalsReceived: gateMetrics.tradeSignalsReceived,
        tradeOpened: gateMetrics.tradeOpened,
        dominantBlockers: {
          tradeBlockedPortfolio: gateMetrics.tradeBlockedPortfolio,
          tradeBlockedLowScore: gateMetrics.tradeBlockedLowScore,
          tradeBlockedNoPool: gateMetrics.tradeBlockedNoPool,
        },
      });
    }

    for (const key of Object.keys(gateMetrics) as GateMetricKey[]) {
      gateMetrics[key] = 0;
    }
    for (const key of Object.keys(gateBlockReasons) as GateBlockReasonKey[]) {
      gateBlockReasons[key] = 0;
    }
    gateMetricsWindowStartMs = Date.now();
  }, 600_000);
  gateInterval.unref();
  logger.info('Gate funnel interval started (600s)', {
    paperProbeOnOptReject: PAPER_PROBE_ON_OPT_REJECT,
    paperProbeMinSizeUSD: PAPER_PROBE_MIN_SIZE_USD,
  });

  const memoryInterval = setInterval(() => {
    pruneTokenPoolMap();
    const mem = process.memoryUsage();
    const tradingMetrics = paperGate.getRuntimeMetrics();
    const gateTopBlockers = getTopGateBlockReasons(5);
    logger.info('Runtime memory snapshot', {
      rssMB: Number((mem.rss / 1024 / 1024).toFixed(1)),
      heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      heapTotalMB: Number((mem.heapTotal / 1024 / 1024).toFixed(1)),
      externalMB: Number((mem.external / 1024 / 1024).toFixed(1)),
      arrayBuffersMB: Number((((mem.arrayBuffers ?? 0) as number) / 1024 / 1024).toFixed(1)),
      tokenPoolMapSize: tokenPoolMap.size,
      tradeEntryCacheSize: tradeEntryCache.size,
      lpStream: lpStream?.getTelemetry() ?? null,
      walletStream: walletStream?.getTelemetry() ?? null,
      migrationStream: migrationStream?.getTelemetry() ?? null,
      wsErrorSuppression: getWsErrorSuppressionStats(),
      gateHealth: {
        blockedSignals: gateMetrics.signalsBlockedLowScore + gateMetrics.tradeBlockedLowScore + gateMetrics.tradeBlockedNoPool + gateMetrics.tradeBlockedLowLiquidity + gateMetrics.tradeBlockedSafety + gateMetrics.tradeBlockedPortfolio,
        lowScoreRejects: gateMetrics.signalsBlockedLowScore + gateMetrics.tradeBlockedLowScore,
        executionUnavailableRejects: gateBlockReasons.executionUnavailable,
        blockReasonsWindow: gateBlockReasons,
        topBlockers: gateTopBlockers,
      },
      tradingHealth: {
        tradeCount: tradingMetrics.totalTrades,
        wins: tradingMetrics.wins,
        losses: tradingMetrics.losses,
        breakeven: tradingMetrics.breakeven,
        realizedMultipleAvg: Number(tradingMetrics.realizedMultipleAvg.toFixed(4)),
        averageScoreAtEntry: Number(tradingMetrics.averageScoreAtEntry.toFixed(2)),
      },
    });
  }, 300_000);
  memoryInterval.unref();
  logger.info('Memory snapshot interval started (300s)', {
    tokenPoolTtlMinutes: Math.round(TOKEN_POOL_TTL_MS / 60_000),
    tokenPoolMaxEntries: TOKEN_POOL_MAX_ENTRIES,
  });

  // ── Start cloud data sync ──────────────────────────────
  dataSync.start();
}

const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Wait for in-flight executions to settle (up to maxMs).
 */
function waitForInflightExecutions(maxMs: number): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + maxMs;
    const check = () => {
      if (!executionEngine || executionEngine.inflightCount === 0 || Date.now() >= deadline) {
        return resolve();
      }
      setTimeout(check, 100);
    };
    check();
  });
}

async function stopAllStreams(): Promise<void> {
  logger.info('Stopping all streams and engines...');

  // ── Phase 1: Stop accepting new signals ──────────────
  isShuttingDown = true;

  // ── Phase 2: Wait for in-flight executions (3s grace) ─
  if (executionEngine && executionEngine.inflightCount > 0) {
    logger.info(`Waiting for ${executionEngine.inflightCount} in-flight execution(s)...`);
    await waitForInflightExecutions(3_000);
  }

  // ── Phase 3: Persist critical state first ─────────────
  if (journal) {
    try { journal.close(); logger.info('Journal flushed & closed'); }
    catch (e) {
      const msg = e instanceof Error ? e.message : JSON.stringify(e);
      logger.error('Journal close failed', { error: msg });
    }
  }
  if (onlineLearner) {
    try { onlineLearner.save(); } catch { /* ignore */ }
  }
  if (regimeDetector) {
    try { regimeDetector.save(); } catch { /* ignore */ }
  }
  if (deployerIntel) {
    try { deployerIntel.save(); } catch { /* ignore */ }
  }

  // ── Phase 4: Stop subsystems (allSettled — one hung service won't block others) ─
  await Promise.allSettled([
    survivalEngine ? Promise.resolve(survivalEngine.stop()) : Promise.resolve(),
    positionManager ? Promise.resolve(positionManager.stop()) : Promise.resolve(),
    antifragileEngine ? Promise.resolve(antifragileEngine.stop()) : Promise.resolve(),
    statArbEngine ? Promise.resolve(statArbEngine.stop()) : Promise.resolve(),
    smartMoneyTracker ? Promise.resolve(smartMoneyTracker.stop()) : Promise.resolve(),
    toxicFlowBackrunner ? Promise.resolve(toxicFlowBackrunner.stop()) : Promise.resolve(),
    hybridPowerPlay ? Promise.resolve(hybridPowerPlay.stop()) : Promise.resolve(),
    graduationHandler ? Promise.resolve(graduationHandler.stop()) : Promise.resolve(),   // ← add
  ]);

  // ── Phase 5: Close connections last ───────────────────
  await Promise.allSettled([
    lpStream ? lpStream.stop() : Promise.resolve(),
    walletStream ? walletStream.stop() : Promise.resolve(),
    poolPriceStream ? poolPriceStream.stop() : Promise.resolve(),
    poolVaultStream ? poolVaultStream.stop() : Promise.resolve(),
    migrationStream ? migrationStream.stop() : Promise.resolve(),
  ]);

  if (positionPricePoller) positionPricePoller.stop();

  // ── Phase 6: Sync data to cloud ───────────────────────
  await dataSync.shutdown();

  logger.info('All streams and engines stopped');
}

async function shutdown(): Promise<void> {
  if (isShuttingDown) return; // prevent double-shutdown
  logger.info('Graceful shutdown initiated');

  const timeout = new Promise<void>((_, reject) =>
    setTimeout(() => reject(new Error(`Shutdown timeout after ${SHUTDOWN_TIMEOUT_MS / 1000}s`)), SHUTDOWN_TIMEOUT_MS)
  );

  try {
    await Promise.race([stopAllStreams(), timeout]);
    logger.info('Clean shutdown complete');
  } catch (err) {
    logger.error('Forced shutdown', { error: err instanceof Error ? err.message : String(err) });
    // Last-ditch journal flush even on timeout
    if (journal) {
      try { journal.close(); } catch (e) { logger.error('Last-ditch journal flush failed', { error: String(e) }); }
    }
  }

  process.exit(0);
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(sig, () => {
    logger.info(`Received ${sig}`);
    void shutdown();
  });
}

process.on('uncaughtException', async (err) => {
  logger.error('UNCAUGHT EXCEPTION', {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  console.error('UNCAUGHT EXCEPTION:', err);
  // Last-ditch journal flush before crash
  if (journal) {
    try { journal.close(); } catch { /* best effort */ }
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  // logsUnsubscribe on dead sockets is benign — don't crash/shutdown for it
  if (msg.includes('logsSubscribe') || msg.includes('logsUnsubscribe') || msg.includes('readyState')) {
    logger.warn('Suppressed benign unhandled rejection', { error: msg });
    return;
  }
  logger.error('UNHANDLED REJECTION', {
    error: msg,
    stack: reason instanceof Error ? reason.stack : undefined,
  });
  console.error('UNHANDLED REJECTION:', reason);
  // Trigger graceful shutdown — continuing after unhandled rejection risks zombie state
  void shutdown();
});

boot().catch((err) => {
  logger.error('BOOT FAILED', { error: err instanceof Error ? err.message : String(err) });
  console.error('BOOT FAILED:', err);
  process.exit(1);
});
