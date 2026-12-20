/**
 * Pure verification of a confirmed SELL transaction. No I/O.
 *
 * A SELL is only VERIFIED when the chain shows that:
 *  - the transaction did not error,
 *  - tokens actually left the wallet, and no more than were ordered,
 *  - the SOL received is at least the minimum acceptable output,
 *  - the wallet's remaining balance equals (balance before - tokens sold).
 * Anything else is a MISMATCH and must be treated as UNCERTAIN by the caller;
 * it is never silently accepted and never retried blindly.
 */

import type { ParsedTransactionWithMeta } from '@solana/web3.js';

export interface SellTxFacts {
  err: unknown | null;
  feeLamports: bigint;
  preLamports: bigint;
  postLamports: bigint;
  /** Lamports refunded because the sold token account was closed in this transaction. Not sale proceeds. */
  rentRefundLamports?: bigint;
  preTokenRaw: bigint;
  postTokenRaw: bigint;
  slot?: number;
}

export type SellVerificationOutcome = 'VERIFIED' | 'FAILED_ONCHAIN' | 'MISMATCH';

export interface SellVerification {
  outcome: SellVerificationOutcome;
  /** Everything ordered was sold. */
  soldAll: boolean;
  soldRaw: bigint;
  receivedLamports: bigint;
  remainingRaw: bigint | null;
  reasons: string[];
}

export interface VerifySellInput {
  facts: SellTxFacts;
  requestedRaw: bigint;
  minOutLamports: bigint;
  balanceBeforeRaw: bigint;
  /** Wallet balance of the mint read after confirmation. null = could not be read. */
  remainingRaw: bigint | null;
}

export function verifySellFill(input: VerifySellInput): SellVerification {
  const { facts, requestedRaw, minOutLamports, balanceBeforeRaw, remainingRaw } = input;
  const base = { soldAll: false, soldRaw: 0n, receivedLamports: 0n, remainingRaw };

  if (facts.err !== null && facts.err !== undefined) {
    return { ...base, outcome: 'FAILED_ONCHAIN', reasons: [`transaction error: ${safeJson(facts.err)}`] };
  }

  const reasons: string[] = [];
  if (minOutLamports <= 0n) reasons.push('minimum output is missing or zero; proceeds cannot be verified');
  const soldRaw = facts.preTokenRaw - facts.postTokenRaw;
  // Lamports credited to the wallet, with the fee the wallet paid added back.
  // Rent refunded by closing the emptied token account is not sale proceeds, so it is removed.
  const receivedLamports = facts.postLamports - facts.preLamports + facts.feeLamports - (facts.rentRefundLamports ?? 0n);

  if (soldRaw <= 0n) reasons.push('no tokens left the wallet');
  if (soldRaw > requestedRaw) reasons.push(`sold ${soldRaw} exceeds ordered ${requestedRaw}`);
  if (receivedLamports < minOutLamports) {
    reasons.push(`received ${receivedLamports} lamports is below the minimum ${minOutLamports}`);
  }
  if (remainingRaw === null) {
    reasons.push('remaining wallet balance could not be read');
  } else if (remainingRaw !== balanceBeforeRaw - soldRaw) {
    reasons.push(`remaining balance ${remainingRaw} != before ${balanceBeforeRaw} - sold ${soldRaw}`);
  }

  if (reasons.length > 0) {
    return { outcome: 'MISMATCH', soldAll: false, soldRaw, receivedLamports, remainingRaw, reasons };
  }
  return { outcome: 'VERIFIED', soldAll: soldRaw === requestedRaw, soldRaw, receivedLamports, remainingRaw, reasons: [] };
}

/** Extract the facts the verifier needs from a parsed transaction. Works for Token and Token-2022 mints. */
export function extractSellTxFacts(
  parsed: ParsedTransactionWithMeta,
  wallet: string,
  mint: string
): SellTxFacts | null {
  const meta = parsed.meta;
  if (!meta) return null;
  const keys = parsed.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
  const idx = keys.indexOf(wallet);
  if (idx < 0) return null;

  const sum = (balances: typeof meta.preTokenBalances): bigint =>
    (balances ?? []).reduce((acc, b) => {
      if (b.mint !== mint || b.owner !== wallet) return acc;
      try { return acc + BigInt(b.uiTokenAmount.amount); } catch { return acc; }
    }, 0n);

  // A token account of this mint that existed before and has zero lamports after was closed; its rent came back to the wallet.
  const closedRent = (meta.preTokenBalances ?? []).reduce((acc, b) => {
    if (b.mint !== mint || b.owner !== wallet) return acc;
    const post = meta.postBalances[b.accountIndex];
    if (post !== 0) return acc;
    return acc + BigInt(meta.preBalances[b.accountIndex] ?? 0);
  }, 0n);

  return {
    rentRefundLamports: closedRent,
    err: meta.err ?? null,
    feeLamports: BigInt(meta.fee ?? 0),
    preLamports: BigInt(meta.preBalances[idx] ?? 0),
    postLamports: BigInt(meta.postBalances[idx] ?? 0),
    preTokenRaw: sum(meta.preTokenBalances),
    postTokenRaw: sum(meta.postTokenBalances),
    slot: parsed.slot,
  };
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v); } catch { return String(v); }
}
