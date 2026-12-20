/**
 * Read-only chain access for reconciliation. Never signs, sends or simulates.
 * Every method THROWS on an RPC problem rather than returning a default, so a
 * missing answer can never be mistaken for evidence.
 */

import type { Connection } from '@solana/web3.js';
import { readWalletTokenBalance } from './tokenInfo';
import { extractSellTxFacts } from './sellVerifier';
import type { SellTransport, SignatureStatus } from './sellExecutor';

export type ChainReader = Pick<SellTransport, 'getTokenBalance' | 'getSignatureStatus' | 'getBlockHeight' | 'getSellFacts'>;

export function createChainReader(
  connection: Pick<Connection, 'getParsedTokenAccountsByOwner' | 'getSignatureStatuses' | 'getBlockHeight' | 'getParsedTransaction'>,
  wallet: string
): ChainReader {
  return {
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
