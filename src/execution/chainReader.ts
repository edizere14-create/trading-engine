/**
 * Read-only chain access for reconciliation. Never signs, sends or simulates.
 * Every method THROWS on an RPC problem rather than returning a default, so a
 * missing answer can never be mistaken for evidence.
 */

import type { Connection } from '@solana/web3.js';
import { PublicKey } from '@solana/web3.js';
import { readWalletTokenBalance } from './tokenInfo';
import { parseRawAmount, validateDecimals, validateTokenProgram, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from './tokenUnits';
import { extractSellTxFacts } from './sellVerifier';
import type { SellTransport, SignatureStatus } from './sellExecutor';

export type ChainReader = Pick<SellTransport, 'getTokenBalance' | 'getSignatureStatus' | 'getBlockHeight' | 'getSellFacts'>;

export interface WalletHolding {
  mint: string;
  raw: bigint;
  decimals: number;
  tokenProgram: string;
}

/** Every token the wallet holds, across both token programs. Throws on any RPC or parse problem. */
export interface WalletScanner {
  listTokenBalances(): Promise<WalletHolding[]>;
}

export function createChainReader(
  connection: Pick<Connection, 'getParsedTokenAccountsByOwner' | 'getSignatureStatuses' | 'getBlockHeight' | 'getParsedTransaction'>,
  wallet: string
): ChainReader & WalletScanner {
  return {
    async listTokenBalances() {
      return scanWalletHoldings(connection, wallet);
    },

    async getTokenBalance(mint) {
      return readWalletTokenBalance(connection, wallet, mint);
    },

    async getSignatureStatus(signature): Promise<SignatureStatus> {
      const res = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const v = res.value[0];
      if (!v) return { state: 'not_found' };
      if (v.err) return { state: 'failed', err: JSON.stringify(v.err), slot: v.slot };
      if (v.confirmationStatus === 'finalized') return { state: 'finalized', slot: v.slot };
      if (v.confirmationStatus === 'confirmed') return { state: 'confirmed', slot: v.slot };
      return { state: 'processed', slot: v.slot };
    },

    async getBlockHeight() {
      return connection.getBlockHeight('confirmed');
    },

    async getSellFacts(signature, mint) {
      const parsed = await connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (!parsed) return null;
      return extractSellTxFacts(parsed, wallet, mint);
    },
  };
}

async function scanWalletHoldings(
  connection: Pick<Connection, 'getParsedTokenAccountsByOwner'>,
  wallet: string
): Promise<WalletHolding[]> {
  const owner = new PublicKey(wallet);
  const byMint = new Map<string, WalletHolding>();
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const res = await connection.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(programId) });
    for (const acct of res.value) {
      const info = (acct.account.data as { parsed?: { info?: { mint?: unknown; tokenAmount?: { amount?: unknown; decimals?: unknown } } } }).parsed?.info;
      if (typeof info?.mint !== 'string') throw new Error('token account without a mint');
      const raw = parseRawAmount(info.tokenAmount?.amount, { allowZero: true });
      const decimals = validateDecimals(info.tokenAmount?.decimals);
      const tokenProgram = validateTokenProgram(acct.account.owner.toBase58());
      const existing = byMint.get(info.mint);
      if (existing && (existing.decimals !== decimals || existing.tokenProgram !== tokenProgram)) {
        throw new Error(`inconsistent token accounts for mint ${info.mint}`);
      }
      byMint.set(info.mint, { mint: info.mint, raw: (existing?.raw ?? 0n) + raw, decimals, tokenProgram });
    }
  }
  return [...byMint.values()];
}
