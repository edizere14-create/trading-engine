/**
 * Top-holder concentration that counts wallets, not pools.
 *
 * getTokenLargestAccounts ranks token ACCOUNTS. Right after a PumpSwap graduation the biggest
 * account is normally the pool's own vault (owned by a PDA of the AMM program), and a pump.fun
 * bonding curve holds the unsold supply the same way. Reading that as "the top holder" made the
 * 30% rule reject graduations because of the pool's share, not because of any wallet.
 *
 * Here an account is skipped when its owner is a PDA of a known pool/curve program, or is one of
 * the burn addresses. The largest remaining account is the top holder. The 30% limit itself is
 * unchanged (tokenSafetyChecker.ts).
 */

import { Connection, PublicKey } from '@solana/web3.js';

/** Programs whose accounts hold tokens as pool reserves or unsold curve supply, not as a holder. */
export const POOL_PROGRAM_IDS: ReadonlySet<string> = new Set([
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', // PumpSwap AMM
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', // pump.fun bonding curve
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', // Raydium AMM v4
  'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', // Raydium CPMM
  'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', // Raydium CLMM
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', // Meteora DLMM
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', // Orca Whirlpool
]);

/** Owners that hold tokens nobody can spend, so they are not a dump risk. */
export const BURN_OWNERS: ReadonlySet<string> = new Set([
  '1nc1nerator11111111111111111111111111111111',
  '11111111111111111111111111111111',
]);

/**
 * Accounts per getMultipleAccounts call. QuickNode's free plan rejects more than 5 with a 413
 * ("getMultipleAccounts is limited to a 5 range"), which made every holder lookup fail on the backup
 * endpoint. Paid providers accept far more, so small chunks only cost a few extra calls.
 */
export const ACCOUNT_LOOKUP_CHUNK = 5;

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface HolderAccount {
  /** Raw token amount (base units), as returned by getTokenLargestAccounts. */
  amount: string;
  /** Wallet or PDA that owns the token account. */
  owner: string;
  /** Program that owns the owner account; undefined when the owner account does not exist. */
  ownerProgram?: string;
}

export interface TopHolder {
  /** Largest counted holder as a fraction of supply (0 to 1). */
  pct: number;
  owner: string | null;
  /** Share of supply sitting in skipped pool, curve and burn accounts (0 to 1). */
  excludedPct: number;
  /** The largest accounts as listed by the RPC (up to 5), for diagnosing a rejection. */
  largest?: HolderSummary[];
  /** Slot the RPC read the largest accounts at, when it reports one. */
  slot?: number;
}

/** One listed account, for logs. pct is a fraction of supply. */
export interface HolderSummary {
  owner: string;
  /** Program that owns the owner account; 'no-account' when the owner account was not found. */
  ownerProgram: string;
  pct: number;
  excluded: boolean;
}

/** Pure: describe the first `limit` accounts for a log line. */
export function summariseHolders(accounts: HolderAccount[], totalSupply: bigint, limit = 5): HolderSummary[] {
  if (totalSupply <= 0n) return [];
  return accounts.slice(0, limit).map((a) => ({
    owner: a.owner,
    ownerProgram: a.ownerProgram ?? 'no-account',
    pct: Number((BigInt(a.amount) * 10000n) / totalSupply) / 10000,
    excluded: isExcludedHolder(a),
  }));
}

export function isExcludedHolder(h: Pick<HolderAccount, 'owner' | 'ownerProgram'>): boolean {
  if (BURN_OWNERS.has(h.owner)) return true;
  return h.ownerProgram !== undefined && POOL_PROGRAM_IDS.has(h.ownerProgram);
}

/** Pure: pick the largest non-pool holder. Throws on a zero or invalid supply. */
export function pickTopHolder(accounts: HolderAccount[], totalSupply: bigint): TopHolder {
  if (totalSupply <= 0n) throw new Error('totalSupply must be positive');
  let top = 0n;
  let topOwner: string | null = null;
  let excluded = 0n;
  for (const a of accounts) {
    const amount = BigInt(a.amount);
    if (isExcludedHolder(a)) {
      excluded += amount;
      continue;
    }
    if (amount > top) {
      top = amount;
      topOwner = a.owner;
    }
  }
  return {
    pct: Number((top * 10000n) / totalSupply) / 10000,
    owner: topOwner,
    excludedPct: Number((excluded * 10000n) / totalSupply) / 10000,
  };
}

/**
 * Fetch the largest accounts, resolve who owns each and which program owns that owner, and pick
 * the top counted holder. Any lookup that fails or comes back malformed throws, so the caller
 * reports "unavailable" instead of treating a half-read result as a pass.
 */
export async function getTopWalletHolder(
  connection: Connection,
  mint: PublicKey,
  totalSupply: bigint,
): Promise<TopHolder> {
  const largest = await connection.getTokenLargestAccounts(mint);
  if (largest.value.length === 0) return { pct: 0, owner: null, excludedPct: 0 };

  const parsedChunks = await Promise.all(
    chunked(largest.value.map((l) => l.address), ACCOUNT_LOOKUP_CHUNK).map((c) => connection.getMultipleParsedAccounts(c)),
  );
  const parsedAccounts = parsedChunks.flatMap((r) => r.value);
  if (parsedAccounts.length !== largest.value.length) throw new Error('token account lookup returned wrong length');
  const owners: string[] = parsedAccounts.map((acc, i) => {
    const data = acc?.data;
    const owner = data && typeof data === 'object' && 'parsed' in data ? data.parsed?.info?.owner : undefined;
    if (typeof owner !== 'string') {
      throw new Error(`token account ${largest.value[i].address.toBase58()} owner unreadable`);
    }
    return owner;
  });

  const uniqueOwners = [...new Set(owners)];
  const ownerInfos = (
    await Promise.all(
      chunked(uniqueOwners.map((o) => new PublicKey(o)), ACCOUNT_LOOKUP_CHUNK).map((c) => connection.getMultipleAccountsInfo(c)),
    )
  ).flat();
  if (ownerInfos.length !== uniqueOwners.length) throw new Error('owner lookup returned wrong length');
  const programByOwner = new Map<string, string | undefined>();
  uniqueOwners.forEach((o, i) => programByOwner.set(o, ownerInfos[i]?.owner.toBase58()));

  const accounts: HolderAccount[] = largest.value.map((l, i) => ({
    amount: l.amount,
    owner: owners[i],
    ownerProgram: programByOwner.get(owners[i]),
  }));
  return {
    ...pickTopHolder(accounts, totalSupply),
    largest: summariseHolders(accounts, totalSupply),
    slot: largest.context?.slot,
  };
}
