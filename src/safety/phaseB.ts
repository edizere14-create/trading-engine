/**
 * Phase B: async parallel safety pipeline.
 *
 * Runs three checks concurrently with per-check budget enforcement:
 *   1. tokenSafetyChecker.check() — mintAuthority, freezeAuthority,
 *      holderConcentration, lpLock (4 atomic signals via TokenSafetyResult)
 *   2. checkHoneypotWithDeferredProbe() — Jupiter sell-quote with T+5s re-probe
 *      for 4xx responses (resolves indexing-lag ambiguity)
 *   3. checkDeployerBlacklist() — stub-pass in v2 baseline
 *
 * What the budget bounds: tokenSafetyChecker is wrapped here via withTimeout, so
 * the budget caps it. The honeypot gets the same number only as the budget of each
 * single HTTP request; its deferred re-probe adds a fixed 5 s wait, so a token whose
 * first quote is a 4xx takes about 5 s and the honeypot's worst case is about
 * 2 x budget + 5 s. deployerBlacklist is sync-instant (no wrapping needed).
 *
 * Phase B awaits Promise.all. Full trace fidelity even when individual checks time
 * out, with one exception: once token safety has rejected the token (any of its four
 * checks fails, or it times out), the honeypot is aborted instead of waited for. The
 * verdict ranking puts those four checks ahead of the honeypot, so its result could
 * not change the outcome; its trace entry is marked `skipped`. A passing token is
 * never aborted and always waits for the full honeypot result.
 *
 * failedCheck resolution: declared order. When multiple checks fail
 * simultaneously, the first in this order wins. A tokenSafetyChecker
 * timeout takes precedence over all four of its derived checks (they
 * collapse to false together and are not independently informative) and
 * is reported as 'timeout' rather than 'lpLock':
 *   lpLock → mintAuthority → freezeAuthority → holderConcentration →
 *   honeypot → deployerBlacklist
 *
 * The trace always populates all fields (every check returns a result,
 * even on timeout). Telemetry sees the full picture; failedCheck is just
 * the "primary reject reason" pointer for logs.
 */

import { PumpSwapGraduationEvent, SafetyCheckTrace, TokenSafetyResult } from '../core/types';
import { TokenSafetyChecker } from './tokenSafetyChecker';
import { checkHoneypotWithDeferredProbe, HoneypotResult } from './honeypot';
import { checkDeployerBlacklist, DeployerBlacklistResult } from './deployerBlacklist';
import { AntifragileEngine } from '../antifragile/antifragileEngine';

const HONEYPOT_TEST_AMOUNT_LAMPORTS = 1_000_000n;

export type PhaseBFailedCheck =
  | 'timeout'
  | 'lpLock'
  | 'mintAuthority'
  | 'freezeAuthority'
  | 'holderConcentration'
  | 'honeypot'
  | 'deployerBlacklist';

export type PhaseBTrace = Pick<
  SafetyCheckTrace,
  'lpLock' | 'mintAuthority' | 'freezeAuthority' | 'holderConcentration' | 'honeypot' | 'deployerBlacklist'
>;

export interface PhaseBResult {
  passed: boolean;
  failedCheck?: PhaseBFailedCheck;
  trace: PhaseBTrace;
  durationMs: number;
}

const TIMEOUT_SENTINEL = Symbol('TIMEOUT');
type TimeoutSentinel = typeof TIMEOUT_SENTINEL;

async function withTimeout<T>(
  promise: Promise<T>,
  budgetMs: number,
): Promise<T | TimeoutSentinel> {
  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<TimeoutSentinel>((resolve) => {
    timeoutHandle = setTimeout(() => resolve(TIMEOUT_SENTINEL), budgetMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

function isTimeout(value: unknown): value is TimeoutSentinel {
  return value === TIMEOUT_SENTINEL;
}

/**
 * The four atomic trace fields that come from tokenSafetyChecker. Single source for both the
 * trace and the early-abort decision below, so the two cannot disagree. On timeout all four fail.
 */
function tokenSafetyTrace(
  ts: TokenSafetyResult | null,
  timedOut: boolean,
): Pick<PhaseBTrace, 'lpLock' | 'mintAuthority' | 'freezeAuthority' | 'holderConcentration'> {
  return {
    lpLock: {
      passed: ts?.lpLocked ?? false,
      locked: ts?.lpLocked ?? false,
      unavailable: timedOut,
    },
    mintAuthority: {
      passed: ts?.mintAuthRevoked ?? false,
      revoked: ts?.mintAuthRevoked ?? false,
    },
    freezeAuthority: {
      passed: ts?.freezeAuthRevoked ?? false,
      revoked: ts?.freezeAuthRevoked ?? false,
    },
    holderConcentration: {
      passed: ts?.holderConcentrationOk ?? false,
      topPct: (ts?.topHolderPct ?? 0) * 100,
      unavailable: ts?.topHolderCheckUnavailable ?? false,
      error: ts?.topHolderCheckError,
    },
  };
}

/**
 * True when token safety alone already rejects the token (any of its four checks fails, or it
 * timed out). failedCheck resolution ranks these ahead of the honeypot, so once this is true the
 * honeypot result cannot change the verdict or its attribution.
 */
function tokenSafetyRejected(value: TokenSafetyResult | TimeoutSentinel): boolean {
  const timedOut = isTimeout(value);
  const t = tokenSafetyTrace(timedOut ? null : value, timedOut);
  return !(
    t.lpLock.passed &&
    t.mintAuthority.passed &&
    t.freezeAuthority.passed &&
    t.holderConcentration.passed
  );
}

export async function runPhaseB(
  event: PumpSwapGraduationEvent,
  tokenSafetyChecker: TokenSafetyChecker,
  budgetMs: number,
  antifragile?: AntifragileEngine,
): Promise<PhaseBResult> {
  const start = performance.now();

  // Aborted only to stop waiting for the honeypot once token safety has rejected the token. It is
  // never aborted on a pass: a passing token still needs the full honeypot result.
  const honeypotAbort = new AbortController();

  // Kick off all three checks in parallel.
  const tokenSafetyP = withTimeout(
    tokenSafetyChecker.check(event.tokenCA),
    budgetMs,
  ).then(
    (value) => {
      if (tokenSafetyRejected(value)) honeypotAbort.abort();
      return value;
    },
    (err) => {
      honeypotAbort.abort();
      throw err;
    },
  );
  const honeypotP = checkHoneypotWithDeferredProbe(
    event.tokenCA,
    HONEYPOT_TEST_AMOUNT_LAMPORTS,
    budgetMs,
    antifragile,
    undefined,
    honeypotAbort.signal,
  );
  const deployerP = checkDeployerBlacklist(event.deployer);

  const [tokenSafetyResult, honeypotResult, deployerResult]: [
    TokenSafetyResult | TimeoutSentinel,
    HoneypotResult,
    DeployerBlacklistResult,
  ] = await Promise.all([tokenSafetyP, honeypotP, deployerP]);

  // Map tokenSafety to four atomic trace fields. On timeout, all four fail.
  const tokenSafetyTimedOut = isTimeout(tokenSafetyResult);
  const ts: TokenSafetyResult | null = tokenSafetyTimedOut ? null : tokenSafetyResult;

  const trace: PhaseBTrace = {
    ...tokenSafetyTrace(ts, tokenSafetyTimedOut),
    honeypot: {
      passed: honeypotResult.passed,
      classification: honeypotResult.classification,
      sellQuoteSlippagePct: honeypotResult.sellQuoteSlippagePct,
      ...(honeypotResult.skipped ? { skipped: true } : {}),
    },
    deployerBlacklist: {
      passed: deployerResult.passed,
    },
  };

  // failedCheck resolution: declared order. A tokenSafetyChecker timeout
  // masks all four of its derived checks simultaneously — attribute it to
  // 'timeout', not whichever check happens to be first in the order.
  let failedCheck: PhaseBFailedCheck | undefined;
  if (tokenSafetyTimedOut)                     failedCheck = 'timeout';
  else if (!trace.lpLock.passed)              failedCheck = 'lpLock';
  else if (!trace.mintAuthority.passed)        failedCheck = 'mintAuthority';
  else if (!trace.freezeAuthority.passed)      failedCheck = 'freezeAuthority';
  else if (!trace.holderConcentration.passed)  failedCheck = 'holderConcentration';
  else if (!trace.honeypot.passed)             failedCheck = 'honeypot';
  else if (!trace.deployerBlacklist.passed)    failedCheck = 'deployerBlacklist';

  return {
    passed: failedCheck === undefined,
    failedCheck,
    trace,
    durationMs: performance.now() - start,
  };
}
