import 'dotenv/config';
import { Connection } from '@solana/web3.js';
import { z } from 'zod';
import path from 'path';
import fs from 'fs';
import { registerSecret, registerUrlSecrets } from './redact';

const envSchema = z.object({
  // Required
  HELIUS_API_KEY:          z.string().min(1, 'HELIUS_API_KEY is required'),
  PRIMARY_RPC:             z.string().url('PRIMARY_RPC must be a valid URL'),
  BACKUP_RPC:              z.string().url('BACKUP_RPC must be a valid URL'),
  PAPER_MODE:              z.enum(['true', 'false']).default('true'),
  LIVE_TRADING_ARMED:      z.enum(['true', 'false']).default('false'),
  AUTONOMOUS_ONLY:         z.enum(['true', 'false']).default('true'),
  INITIAL_CAPITAL_USD:     z.coerce.number().positive('INITIAL_CAPITAL_USD must be > 0'),
  MAX_TRADES_PER_DAY:      z.coerce.number().int().min(1).default(2),
  MAX_CONCURRENT_POSITIONS: z.coerce.number().int().min(1).default(3),
  MAX_DAILY_LOSS_PCT:      z.coerce.number().min(1).max(100).default(20),
  MAX_WEEKLY_LOSS_PCT:     z.coerce.number().min(1).max(100).default(40),

  // Optional
  BIRDEYE_API_KEY:         z.string().optional(),
  DUNE_API_KEY:            z.string().optional(),
  RUGCHECK_API_KEY:        z.string().optional(),
  SAFETY_RPC_URL:          z.string().url('SAFETY_RPC_URL must be a valid URL').optional(),
  TWITTER_BEARER_TOKEN:    z.string().optional(),
  NITTER_INSTANCE:         z.string().optional(),
  TELEGRAM_API_ID:         z.string().optional(),
  TELEGRAM_API_HASH:       z.string().optional(),
  TELEGRAM_SESSION:        z.string().optional(),
  TELEGRAM_BOT_TOKEN:      z.string().optional(),
  TELEGRAM_CHAT_ID:        z.string().optional(),
  JITO_BLOCK_ENGINE_URL:   z.string().optional(),
  JITO_TIP_LAMPORTS:       z.coerce.number().int().min(10000).default(100_000), // 0.0001 SOL default tip
  HELIUS_WEBHOOK_URL:      z.string().optional(),

  // Private key for execution engine (base58 encoded)
  WALLET_PRIVATE_KEY:      z.string().optional(),

  // ML configuration
  ML_LEARNING_RATE:        z.coerce.number().min(0.0001).max(0.1).default(0.01),
  ML_MODEL_FILE:           z.string().default('./data/ml_model.json'),
  ML_HMM_FILE:             z.string().default('./data/hmm_regime.json'),

  // Execution configuration
  EXECUTION_MAX_RETRIES:   z.coerce.number().int().min(1).max(10).default(3),
  EXECUTION_TIMEOUT_MS:    z.coerce.number().int().min(5000).default(30_000),
  MEV_PROTECTION_ENABLED:  z.enum(['true', 'false']).default('true'),
  STRICT_FILL_VERIFICATION: z.enum(['true', 'false']).default('true'),
  EXECUTION_MIN_FILL_RATIO: z.coerce.number().min(0.1).max(1).default(0.70),

  // Deployer intelligence
  DEPLOYER_INTEL_FILE:     z.string().default('./data/deployer_intelligence.json'),
  DEPLOYER_MIN_REPUTATION: z.coerce.number().min(0).max(100).default(20),

  // Social signals
  SOCIAL_HYPE_THRESHOLD:   z.coerce.number().min(0).max(10).default(6),

  // Portfolio optimizer
  KELLY_FRACTION:          z.coerce.number().min(0.1).max(1.0).default(0.25),
  MAX_PORTFOLIO_HEAT:      z.coerce.number().min(0.1).max(1.0).default(0.80),
  MAX_NARRATIVE_EXPOSURE:  z.coerce.number().min(0.1).max(1.0).default(0.40),

  // File paths
  DATA_DIR:                z.string().default('./data'),
  LOG_DIR:                 z.string().default('./logs'),
  WEIGHTS_FILE:            z.string().default('./data/weights.json'),
  PAPER_TRADES_FILE:       z.string().default('./data/paperTrades.json'),
  DEPLOYERS_FILE:          z.string().default('./data/deployers.json'),
  WALLETS_FILE:            z.string().default('./data/wallets.json'),
  WALLET_PERF_FILE:        z.string().default('./data/walletPerformance.json'),
  EDGE_STATS_FILE:         z.string().default('./data/edgeStats.json'),
  JOURNAL_FILE:            z.string().default('./data/journal.db'),
  GRADUATION_FILE:         z.string().default('./data/graduation.json'),

  // Liquidity
  MIN_LIQUIDITY_SOL:       z.coerce.number().min(0).default(50),
  MIN_POOL_DEPTH_USD:      z.coerce.number().min(0).default(5000), // $5k USD minimum pool depth

  // Signal quality
  MIN_SIGNAL_SCORE:        z.coerce.number().min(0).max(10).default(4),      // minimum score to pass signal/trade gates
  MIN_CONSENSUS:           z.coerce.number().min(0).max(1).default(0.65), // minimum signal confidence to trade
  ALLOW_NO_POOL_TRADES:    z.enum(['true','false']).default('false'),
  ENABLE_LP_STREAM:       z.enum(['true','false']).default('true'), // false = skip the program-wide Raydium/Meteora/Orca log subscriptions (the heaviest WebSocket data volume)
  MIN_WALLET_POOL_LIQUIDITY_SOL: z.coerce.number().min(0).default(0), // 0 = off; floor (SOL) on known initial pool liquidity for SINGLE_WALLET trades

  // Position parameters
  TRADE_SIZE_PCT:          z.coerce.number().min(0.01).max(1).default(0.10), // % of capital per trade
  TRADE_MAX_HOLD_MS:       z.coerce.number().int().min(10000).default(180_000), // 3 min (MAX_HOLD spec)
  TRADE_STOP_LOSS_PCT:     z.coerce.number().min(0.05).max(0.90).default(0.60), // -60% (HARD_STOP spec)
  TIGHT_STOP_WINDOW_MS:    z.coerce.number().int().min(0).default(10_000),
  TIGHT_STOP_PCT:          z.coerce.number().min(0.05).max(0.9).default(0.25),
  // When > 0: while an on-chain price (pool stream or swap print) is this fresh, DexScreener/Jupiter poller
  // prices are ignored for that position. 0 (default) = off: poller prices always count; disagreements with
  // the on-chain price are still logged.
  ONCHAIN_PRICE_FRESH_MS:  z.coerce.number().int().min(0).default(0),
  // A poller price this many percent away from the position's on-chain price is never applied; the pool is
  // asked to re-read and its answer is used. 0 turns the guard off.
  POLLER_GUARD_PCT:        z.coerce.number().min(0).max(100).default(25),
  TOKEN_MAX_AGE_MS:        z.coerce.number().int().min(0).default(3_600_000), // skip tokens >1hr old

  // Calibration
  MIN_PAPER_TRADES:        z.coerce.number().int().min(1).default(50),
  WP_CALIBRATION_AUC_MIN:  z.coerce.number().min(0).max(1).default(0.65),

  // Logging
  LOG_LEVEL:               z.enum(['error', 'warn', 'info', 'debug']).default('info'),
}).superRefine((env, ctx) => {
  const host = (u: string): string | null => {
    try { return new URL(u).hostname.toLowerCase(); } catch { return null; }
  };
  const primary = host(env.PRIMARY_RPC);
  const backup  = host(env.BACKUP_RPC);
  const safety  = env.SAFETY_RPC_URL ? host(env.SAFETY_RPC_URL) : null;

  if (primary && backup && primary === backup) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['BACKUP_RPC'],
      message: `must be a different provider than PRIMARY_RPC (both ${primary}) — shared quota means no redundancy`,
    });
  }
  if (primary && safety && primary === safety) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SAFETY_RPC_URL'],
      message: `must be a different provider than PRIMARY_RPC (both ${primary})`,
    });
  }
});

export type EnvConfig = z.infer<typeof envSchema>;

export interface AppConfig extends EnvConfig {
  PAPER_MODE: 'true' | 'false';
  LIVE_TRADING_ARMED: 'true' | 'false';
  AUTONOMOUS_ONLY: 'true' | 'false';
  connection: Connection;
  backupConnection: Connection;
  safetyConnection: Connection;
  isPaperMode: boolean;
  isAutonomousOnly: boolean;
}

function createConnection(rpcUrl: string): Connection {
  return new Connection(rpcUrl, {
    commitment: 'confirmed',
    confirmTransactionInitialTimeout: 30_000,
  });
}

export const config = {
  load(): AppConfig {
    const rawEnv = { ...process.env } as NodeJS.ProcessEnv;
    const legacyMode = rawEnv.MODE;

    if (legacyMode && !rawEnv.PAPER_MODE) {
      const normalized = legacyMode.toLowerCase() === 'paper' ? 'true' : 'false';
      rawEnv.PAPER_MODE = normalized;
    }

    if (legacyMode && rawEnv.PAPER_MODE) {
      const legacyAsPaperMode = legacyMode.toLowerCase() === 'paper' ? 'true' : 'false';
      if (legacyAsPaperMode !== rawEnv.PAPER_MODE) {
        throw new Error('CONFIG VALIDATION FAILED:\n  PAPER_MODE conflicts with legacy MODE. Use PAPER_MODE only.');
      }
    }

    const parsed = envSchema.safeParse(rawEnv);

    if (!parsed.success) {
      const errors = parsed.error.issues
        .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
        .join('\n');
      throw new Error(`CONFIG VALIDATION FAILED:\n${errors}`);
    }

    const env = parsed.data;

    // Mask the keys inside these URLs wherever they show up in logs (redact.ts).
    registerUrlSecrets(env.PRIMARY_RPC);
    registerUrlSecrets(env.BACKUP_RPC);
    registerUrlSecrets(env.SAFETY_RPC_URL);
    registerSecret(env.HELIUS_API_KEY);

    if (env.PAPER_MODE === 'false' && env.LIVE_TRADING_ARMED !== 'true') {
      throw new Error('CONFIG VALIDATION FAILED:\n  PAPER_MODE=false requires LIVE_TRADING_ARMED=true.');
    }

    const rootDir = process.cwd();
    const resolvePath = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));
    const dataDir = resolvePath(env.DATA_DIR);
    const logDir = resolvePath(env.LOG_DIR);

    const withDataDefault = (value: string, fallbackFile: string): string => {
      if (value.startsWith('./data/') || value.startsWith('data/')) {
        return path.resolve(dataDir, fallbackFile);
      }
      return resolvePath(value);
    };

    const resolvedWeights = withDataDefault(env.WEIGHTS_FILE, 'weights.json');
    const resolvedPaperTrades = withDataDefault(env.PAPER_TRADES_FILE, 'paperTrades.json');
    const resolvedDeployers = withDataDefault(env.DEPLOYERS_FILE, 'deployers.json');
    const resolvedWallets = withDataDefault(env.WALLETS_FILE, 'wallets.json');
    const resolvedMlModel = withDataDefault(env.ML_MODEL_FILE, 'ml_model.json');
    const resolvedHmm = withDataDefault(env.ML_HMM_FILE, 'hmm_regime.json');
    const resolvedDeployerIntel = withDataDefault(env.DEPLOYER_INTEL_FILE, 'deployer_intelligence.json');

    const edgeStatsFile = withDataDefault(env.EDGE_STATS_FILE, 'edgeStats.json');
    const journalFile = withDataDefault(env.JOURNAL_FILE, 'journal.db');
    const graduationFile = withDataDefault(env.GRADUATION_FILE, 'graduation.json');

    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    const connection = createConnection(env.PRIMARY_RPC);
    const backupConnection = createConnection(env.BACKUP_RPC);
    const safetyConnection = createConnection(env.SAFETY_RPC_URL ?? env.BACKUP_RPC);

    return {
      ...env,
      DATA_DIR: dataDir,
      LOG_DIR: logDir,
      WEIGHTS_FILE: resolvedWeights,
      PAPER_TRADES_FILE: resolvedPaperTrades,
      DEPLOYERS_FILE: resolvedDeployers,
      WALLETS_FILE: resolvedWallets,
      ML_MODEL_FILE: resolvedMlModel,
      ML_HMM_FILE: resolvedHmm,
      DEPLOYER_INTEL_FILE: resolvedDeployerIntel,
      EDGE_STATS_FILE: edgeStatsFile,
      JOURNAL_FILE: journalFile,
      GRADUATION_FILE: graduationFile,
      connection,
      backupConnection,
      safetyConnection,
      isPaperMode: env.PAPER_MODE === 'true',
      isAutonomousOnly: env.AUTONOMOUS_ONLY === 'true',
    };
  },
};
