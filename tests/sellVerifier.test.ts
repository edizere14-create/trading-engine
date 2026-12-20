import { PublicKey } from '@solana/web3.js';
import type { ParsedTransactionWithMeta } from '@solana/web3.js';
import { verifySellFill, extractSellTxFacts, SellTxFacts } from '../src/execution/sellVerifier';

const facts = (o: Partial<SellTxFacts> = {}): SellTxFacts => ({
  err: null, feeLamports: 5_000n, preLamports: 1_000_000_000n, postLamports: 1_000_995_000n,
  preTokenRaw: 1000n, postTokenRaw: 0n, ...o,
});
const base = { requestedRaw: 1000n, minOutLamports: 990_000n, balanceBeforeRaw: 1000n, remainingRaw: 0n as bigint | null };

describe('verifySellFill', () => {
  it('verifies a clean sale: tokens left, SOL (net of fee) arrived, balance matches', () => {
    const v = verifySellFill({ ...base, facts: facts() });
    expect(v).toMatchObject({ outcome: 'VERIFIED', soldAll: true, soldRaw: 1000n, receivedLamports: 1_000_000n, remainingRaw: 0n });
  });

  it('reports a partial fill as verified but not soldAll', () => {
    const v = verifySellFill({ ...base, facts: facts({ postTokenRaw: 400n }), remainingRaw: 400n });
    expect(v).toMatchObject({ outcome: 'VERIFIED', soldAll: false, soldRaw: 600n });
  });

  it('adds the fee back so a fee does not look like a shortfall', () => {
    const v = verifySellFill({ ...base, minOutLamports: 1_000_000n, facts: facts() });
    expect(v.outcome).toBe('VERIFIED');
  });

  it.each([
    ['nothing sold', { postTokenRaw: 1000n }, 1000n],
    ['oversold', { preTokenRaw: 1500n, postTokenRaw: 0n }, 0n],
    ['below minimum output', { postLamports: 1_000_400_000n }, 0n],
    ['balance does not reconcile', {}, 7n],
  ])('MISMATCH: %s', (_n, over, remaining) => {
    expect(verifySellFill({ ...base, facts: facts(over), remainingRaw: remaining }).outcome).toBe('MISMATCH');
  });

  it('oversold is rejected on its own, even when the balance arithmetic is consistent', () => {
    // wallet held 1500, 1500 left, 0 remain: only the "more than ordered" rule can catch this
    const v = verifySellFill({ ...base, balanceBeforeRaw: 1500n, facts: facts({ preTokenRaw: 1500n, postTokenRaw: 0n }), remainingRaw: 0n });
    expect(v.outcome).toBe('MISMATCH');
    expect(v.reasons).toEqual([expect.stringMatching(/exceeds ordered/)]);
  });

  it('MISMATCH when the remaining balance could not be read', () => {
    expect(verifySellFill({ ...base, facts: facts(), remainingRaw: null }).outcome).toBe('MISMATCH');
  });

  it('FAILED_ONCHAIN when the transaction errored, whatever else the meta says', () => {
    const v = verifySellFill({ ...base, facts: facts({ err: { InstructionError: [1, 'Custom'] } }) });
    expect(v.outcome).toBe('FAILED_ONCHAIN');
    expect(v.soldRaw).toBe(0n);
  });
});

describe('extractSellTxFacts (Token and Token-2022 balances look the same)', () => {
  const wallet = new PublicKey('11111111111111111111111111111112');
  const other = new PublicKey('SysvarRent111111111111111111111111111111111');
  const MINT = 'MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const tb = (owner: string, amount: string, mint = MINT) => ({ accountIndex: 1, mint, owner, uiTokenAmount: { amount, decimals: 6, uiAmount: 0, uiAmountString: '0' } });

  const parsed = (over: object = {}) => ({
    slot: 42,
    transaction: { message: { accountKeys: [{ pubkey: other }, { pubkey: wallet }] } },
    meta: {
      err: null, fee: 5000, preBalances: [10, 1_000], postBalances: [10, 2_000],
      preTokenBalances: [tb(wallet.toBase58(), '1000'), tb(other.toBase58(), '5000'), tb(wallet.toBase58(), '9', 'OtherMint')],
      postTokenBalances: [tb(wallet.toBase58(), '250')],
      ...over,
    },
  }) as unknown as ParsedTransactionWithMeta;

  it('reads only the wallet-owned balances of the sold mint', () => {
    expect(extractSellTxFacts(parsed(), wallet.toBase58(), MINT)).toMatchObject({
      err: null, feeLamports: 5000n, preLamports: 1_000n, postLamports: 2_000n, preTokenRaw: 1000n, postTokenRaw: 250n, slot: 42,
    });
  });

  it('keeps precision above 2^53', () => {
    const f = extractSellTxFacts(parsed({ preTokenBalances: [tb(wallet.toBase58(), '9007199254740993')] }), wallet.toBase58(), MINT);
    expect(f?.preTokenRaw).toBe(9_007_199_254_740_993n);
  });

  it('returns null when the transaction has no meta or does not involve the wallet', () => {
    expect(extractSellTxFacts({ ...parsed(), meta: null } as unknown as ParsedTransactionWithMeta, wallet.toBase58(), MINT)).toBeNull();
    expect(extractSellTxFacts(parsed(), 'NotInTheTransaction', MINT)).toBeNull();
  });
});
