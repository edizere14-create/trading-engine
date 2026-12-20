/**
 * Read-only on-chain lookups for token mints and wallet balances.
 * Used to record decimals / token program for every BUY and to read the exact
 * base-unit balance a SELL is checked against. Never signs or sends anything.
 */

import { Connection, PublicKey } from '@solana/web3.js';
import { parseRawAmount, validateDecimals, validateTokenProgram } from './tokenUnits';

export interface MintInfo {
  decimals: number;
  tokenProgram: string;
}

export interface WalletTokenBalance {
  raw: bigint;
  decimals: number;
  tokenProgram: string;
}

export async function readMintInfo(connection: Pick<Connection, 'getParsedAccountInfo'>, mint: string): Promise<MintInfo> {
  const res = await connection.getParsedAccountInfo(new PublicKey(mint));
  const value = res.value;
  if (!value) throw new Error(`mint account ${mint} not found`);
  const data = value.data as { parsed?: { info?: { decimals?: unknown } } } | Buffer;
  const decimals = !Buffer.isBuffer(data) ? data.parsed?.info?.decimals : undefined;
  return {
    decimals: validateDecimals(decimals),
    tokenProgram: validateTokenProgram(value.owner.toBase58()),
  };
}

/**
 * Sum of the wallet's balance of `mint` across all of its token accounts, in
 * base units. Returns null when the wallet holds no account for the mint.
 */
export async function readWalletTokenBalance(
  connection: Pick<Connection, 'getParsedTokenAccountsByOwner'>,
  owner: string,
  mint: string
): Promise<WalletTokenBalance | null> {
  const res = await connection.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) });
  if (res.value.length === 0) return null;

  let raw = 0n;
  let decimals: number | null = null;
  let program: string | null = null;
  for (const acct of res.value) {
    const info = (acct.account.data as { parsed?: { info?: { tokenAmount?: { amount?: unknown; decimals?: unknown } } } }).parsed?.info;
    const amount = parseRawAmount(info?.tokenAmount?.amount, { allowZero: true });
    const d = validateDecimals(info?.tokenAmount?.decimals);
    const p = validateTokenProgram(acct.account.owner.toBase58());
    if ((decimals !== null && decimals !== d) || (program !== null && program !== p)) {
      throw new Error(`inconsistent token accounts for mint ${mint}`);
    }
    decimals = d;
    program = p;
    raw += amount;
  }
  return { raw, decimals: decimals as number, tokenProgram: program as string };
}
