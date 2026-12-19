import { Connection, PublicKey } from '@solana/web3.js';
import { MintLayout } from '@solana/spl-token';
import { TokenSafetyResult } from '../core/types';
import { bus } from '../core/eventBus';
import { logger } from '../core/logger';
import { getTopWalletHolder } from './holderConcentration';

// Cache results to avoid duplicate RPC calls
const CACHE_TTL_MS = 300_000; // 5 minutes
const SAFETY_TIMEOUT_MS = 6_000;
const SAFETY_MAX_ATTEMPTS = 2;

export class TokenSafetyChecker {
  private connections: Connection[];
  private cache: Map<string, { result: TokenSafetyResult; cachedAt: number }> = new Map();
  private paperMode: boolean;

  constructor(connection: Connection, backupConnection?: Connection, paperMode = false) {
    const ordered = backupConnection && backupConnection !== connection
      ? [connection, backupConnection]
      : [connection];
    this.connections = ordered.slice(0, SAFETY_MAX_ATTEMPTS);
    this.paperMode = paperMode;

    // Cleanup stale cache every 5 min
    setInterval(() => this.cleanupCache(), CACHE_TTL_MS);
  }

  /**
   * Perform safety checks on a token before entering.
   * Fast-path: skip if cached and recent.
   */
  async check(tokenCA: string): Promise<TokenSafetyResult> {
    // Check cache first
    const cached = this.cache.get(tokenCA);
    if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cached.result;
    }

    let lastError: unknown;

    for (let attempt = 0; attempt < Math.min(this.connections.length, SAFETY_MAX_ATTEMPTS); attempt++) {
      const connection = this.connections[attempt];
      try {
        const result = await this.withTimeout(
          this.performChecks(connection, tokenCA, this.connections.filter((c) => c !== connection)),
          SAFETY_TIMEOUT_MS,
          `Safety check timed out after ${SAFETY_TIMEOUT_MS}ms`
        );
        this.cache.set(tokenCA, { result, cachedAt: Date.now() });
        bus.emit('safety:checked', result);

        if (!result.isSafe) {
          bus.emit('safety:blocked', { tokenCA, reasons: result.reasons });
          logger.warn('Token BLOCKED by safety check', {
            tokenCA,
            rugScore: result.rugScore,
            reasons: result.reasons,
          });
        } else {
          logger.info('Token passed safety check', {
            tokenCA,
            rugScore: result.rugScore,
            mintAuthRevoked: result.mintAuthRevoked,
            freezeAuthRevoked: result.freezeAuthRevoked,
            topHolderPct: (result.topHolderPct * 100).toFixed(1) + '%',
          });
        }

        return result;
      } catch (err) {
        lastError = err;
        if (attempt < this.connections.length - 1) {
          const delay = 300 * (attempt + 1);
          logger.warn('[Safety] Check attempt failed — retrying', {
            tokenCA,
            attempt: attempt + 1,
            delayMs: delay,
            error: err instanceof Error ? err.message : String(err),
          });
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }

    // All retries exhausted — fail OPEN in paper mode (no real capital), fail CLOSED in live
    if (this.paperMode) {
      logger.warn('[Safety] All attempts failed — failing OPEN (paper mode, no real capital)', {
        tokenCA,
        error: lastError instanceof Error ? lastError.message : String(lastError),
      });

      const passResult: TokenSafetyResult = {
        tokenCA,
        isSafe: true,
        reasons: [],
        rugScore: 5,
        topHolderPct: 0,
        holderConcentrationOk: true,
        lpLocked: undefined,
        mintAuthRevoked: false,
        freezeAuthRevoked: false,
        isHoneypot: false,
        safetyUnavailable: true,
        topHolderCheckUnavailable: true,
        checkedAt: new Date(),
      };

      this.cache.set(tokenCA, { result: passResult, cachedAt: Date.now() - CACHE_TTL_MS + 30_000 });
      bus.emit('safety:checked', passResult);
      return passResult;
    }

    logger.error('[Safety] All attempts failed — failing closed (blocking token)', {
      tokenCA,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });

    const failedResult: TokenSafetyResult = {
      tokenCA,
      isSafe: false,
      reasons: ['SAFETY_CHECK_FAILED — RPC error, all retries exhausted'],
      rugScore: 10,
      topHolderPct: 0,
      holderConcentrationOk: false,
      lpLocked: false,
      mintAuthRevoked: false,
      freezeAuthRevoked: false,
      isHoneypot: false,
      checkedAt: new Date(),
    };

    // Cache the failure briefly (30s) so we don't hammer a dead RPC
    this.cache.set(tokenCA, { result: failedResult, cachedAt: Date.now() - CACHE_TTL_MS + 30_000 });
    bus.emit('safety:checked', failedResult);
    bus.emit('safety:blocked', { tokenCA, reasons: failedResult.reasons });

    return failedResult;
  }

  private async performChecks(
    connection: Connection,
    tokenCA: string,
    alternates: Connection[] = [],
  ): Promise<TokenSafetyResult> {
    const reasons: string[] = [];
    let rugScore = 0;
    let topHolderPct = 0;
    let topHolderCheckUnavailable = false;
    let topHolderCheckError: string | undefined;
    // PumpSwap migrations create pools where LP is held by the program account
    // itself, not transferable by users. For v2 (PumpSwap-only scope), all
    // graduated pools are locked-by-construction. Revisit if the engine ever
    // subscribes to additional DEX programs (Raydium, Meteora, Orca CPMM)
    // where LP locking varies per-pool.
    const lpLocked = true;
    let mintAuthRevoked = false;
    let freezeAuthRevoked = false;
    const isHoneypot = false;

    // 1. Check mint authority — revoked is safe
    const mintInfo = await this.getMintInfo(connection, tokenCA);
    mintAuthRevoked = mintInfo.mintAuthRevoked;
    freezeAuthRevoked = mintInfo.freezeAuthRevoked;

    if (!mintAuthRevoked) {
      reasons.push('MINT_AUTHORITY_ACTIVE — deployer can inflate supply');
      rugScore += 3;
    }
    if (!freezeAuthRevoked) {
      reasons.push('FREEZE_AUTHORITY_ACTIVE — deployer can freeze accounts');
      rugScore += 4;
    }

    // 2. Check top holder concentration. The mint read above already worked on this connection, but
    // providers differ on plan limits (a free plan can refuse the holder calls), so a failed lookup is
    // retried on every other connection before the check is declared unavailable.
    const holderConnections = [connection, ...alternates];
    let holderMeasured = false;
    for (let i = 0; i < holderConnections.length; i++) {
      try {
        topHolderPct = await this.getTopHolderConcentration(holderConnections[i], tokenCA, mintInfo.totalSupply);
        holderMeasured = true;
        topHolderCheckError = undefined;
        break;
      } catch (err) {
        topHolderCheckError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        logger.warn('[Safety] Top-holder lookup failed on a connection', {
          tokenCA,
          connection: i + 1,
          of: holderConnections.length,
          error: topHolderCheckError,
        });
      }
    }
    if (holderMeasured) {
      if (topHolderPct > 0.50) {
        reasons.push(`TOP_HOLDER_CONCENTRATION ${(topHolderPct * 100).toFixed(0)}% — extreme`);
        rugScore += 3;
      } else if (topHolderPct > 0.30) {
        reasons.push(`TOP_HOLDER_CONCENTRATION ${(topHolderPct * 100).toFixed(0)}% — high`);
        rugScore += 2;
      } else if (topHolderPct > 0.20) {
        rugScore += 1;
      }
    } else {
      topHolderCheckUnavailable = true;
      logger.warn('[Safety] Top-holder concentration unavailable — continuing with partial safety check', {
        tokenCA,
        error: topHolderCheckError,
      });
    }

    const holderConcentrationOk = !topHolderCheckUnavailable && topHolderPct <= 0.30;
    const isSafe = rugScore <= 5 && !isHoneypot && !topHolderCheckUnavailable && holderConcentrationOk;

    if (topHolderCheckUnavailable) {
      reasons.push(`TOP_HOLDER_CHECK_UNAVAILABLE — ${topHolderCheckError ?? 'holder lookup failed'}`);
    }

    return {
      tokenCA,
      isSafe,
      reasons,
      rugScore: Math.min(10, rugScore),
      topHolderPct,
      holderConcentrationOk,
      lpLocked,
      mintAuthRevoked,
      freezeAuthRevoked,
      isHoneypot,
      topHolderCheckUnavailable,
      topHolderCheckError,
      checkedAt: new Date(),
    };
  }

  /**
   * Quick check — returns cached result if available, null otherwise.
   */
  getCached(tokenCA: string): TokenSafetyResult | null {
    const cached = this.cache.get(tokenCA);
    if (!cached) return null;
    if (Date.now() - cached.cachedAt > CACHE_TTL_MS) return null;
    return cached.result;
  }

  private async getMintInfo(connection: Connection, tokenCA: string): Promise<{
    mintAuthRevoked: boolean;
    freezeAuthRevoked: boolean;
    totalSupply: bigint;
  }> {
    const mintPubkey = new PublicKey(tokenCA);
    const accountInfo = await connection.getAccountInfo(mintPubkey);

    if (!accountInfo) {
      return { mintAuthRevoked: true, freezeAuthRevoked: true, totalSupply: 0n };
    }

    const data = accountInfo.data;
    if (!Buffer.isBuffer(data) || data.length < MintLayout.span) {
      return { mintAuthRevoked: true, freezeAuthRevoked: true, totalSupply: 0n };
    }

    const mintData = MintLayout.decode(data);

    return {
      mintAuthRevoked: mintData.mintAuthorityOption === 0,
      freezeAuthRevoked: mintData.freezeAuthorityOption === 0,
      totalSupply: BigInt(mintData.supply.toString()),
    };
  }

  /**
   * Largest wallet holder as a fraction of supply. Pool vaults, bonding curves and burn
   * addresses are not counted (see holderConcentration.ts); a failed lookup throws.
   */
  private async getTopHolderConcentration(connection: Connection, tokenCA: string, totalSupply: bigint): Promise<number> {
    if (totalSupply === 0n) return 0;
    const top = await getTopWalletHolder(connection, new PublicKey(tokenCA), totalSupply);
    const detail = {
      tokenCA,
      topPct: top.pct,
      topOwner: top.owner,
      excludedPoolPct: top.excludedPct,
      slot: top.slot,
      largest: top.largest,
    };
    // A rejection is the case worth explaining: which accounts counted, and what owned them.
    if (top.pct > 0.30) logger.info('[Safety] Top holder over limit', detail);
    else logger.debug('[Safety] Top wallet holder', detail);
    return top.pct;
  }

  private cleanupCache(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (now - entry.cachedAt > CACHE_TTL_MS) {
        this.cache.delete(key);
      }
    }
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }
}
