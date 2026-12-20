/**
 * Hard gate for real-money execution.
 *
 * The engine can place a BUY but has no live SELL transport yet, so a live
 * position could never be exited. Until that exists this flag stays false and
 * PAPER_MODE=false + LIVE_TRADING_ARMED=true still does NOT enable execution:
 * the wallet key is not loaded and every live order is blocked.
 *
 * Flip it only in the change that adds a reviewed live SELL transport.
 */
export const LIVE_EXECUTION_SUPPORTED = false;

export interface LiveExecutionState {
  enabled: boolean;
  reason?: string;
}

export function resolveLiveExecution(isPaperMode: boolean, supported: boolean = LIVE_EXECUTION_SUPPORTED): LiveExecutionState {
  if (isPaperMode) return { enabled: false, reason: 'paper mode' };
  if (!supported) {
    return {
      enabled: false,
      reason: 'live SELL transport is not implemented; a live position could not be exited, so live execution is disabled',
    };
  }
  return { enabled: true };
}
