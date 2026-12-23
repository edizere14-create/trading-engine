/**
 * What a transaction says about a pump graduation.
 *
 * A graduation is reported only when one successful transaction has all of:
 *   1. a PumpSwap create_pool instruction, top-level or called from inside another program;
 *   2. pump's pool-authority address for that mint as the pool's creator (only pump can sign for it);
 *   3. a "Instruction: Migrate" or "Instruction: MigrateV2" line printed by the pump program;
 *   4. wrapped SOL as the quote token.
 * The values come from the create_pool accounts. Liquidity is the quote vault's balance afterwards, not the
 * deposit argument: part of the deposit can leave the vault again in the same transaction.
 */
import { createHash } from 'crypto';
import bs58 from 'bs58';
import { PublicKey, VersionedTransactionResponse } from '@solana/web3.js';

const PUMP_PROGRAM     = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMPSWAP_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';

const CREATE_POOL = createHash('sha256').update('global:create_pool').digest().subarray(0, 8);
const LINE_PREFIX = 'Program log: Instruction: Migrate';
const MIGRATE_LINES = new Set([LINE_PREFIX, `${LINE_PREFIX}V2`]);
const CREATE_POOL_LINE = 'Program log: Instruction: CreatePool';

export interface LogSummary {
  /** The pump program printed one of the two migrate lines. */
  migrate: boolean;
  /** The pump program printed a line that starts like a migrate line but is neither. */
  otherMigrate: boolean;
  /** PumpSwap printed that it created a pool. */
  createPool: boolean;
}

/** Which program printed what, following the runtime's invoke and return lines. A program cannot write those itself:
 *  its own messages always start with "Program log: " or "Program data: ". */
export function summarizeLogs(logs: readonly string[]): LogSummary {
  const summary: LogSummary = { migrate: false, otherMigrate: false, createPool: false };
  const stack: string[] = [];
  const pump = PUMP_PROGRAM.toBase58();

  for (const line of logs) {
    const invoke = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (invoke) {
      stack.push(invoke[1]);
      continue;
    }
    if (/^Program \w+ (success$|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    const printer = stack[stack.length - 1];
    if (printer === pump && line.startsWith(LINE_PREFIX)) {
      if (MIGRATE_LINES.has(line)) summary.migrate = true;
      else summary.otherMigrate = true;
    }
    if (printer === PUMPSWAP_PROGRAM && line === CREATE_POOL_LINE) summary.createPool = true;
  }
  return summary;
}

export interface MigrationReading {
  migrateLine: boolean;
  /** create_pool instructions found, whoever the creator. */
  createPools: number;
  /** Pools created by pump and quoted in wrapped SOL. */
  pools: Array<{ tokenCA: string; poolAddress: string; liquiditySOL: number }>;
  /** Pools whose creator is not pump's pool-authority for the mint. */
  refused: Array<{ tokenCA: string; creator: string; expected: string }>;
  otherQuote: number;
  noVaultBalance: number;
  /** Instructions that could not be read. Each is skipped: nothing is reported from it. */
  parseError: number;
}

export function readMigration(tx: VersionedTransactionResponse): MigrationReading {
  const reading: MigrationReading = {
    migrateLine: false, createPools: 0, pools: [], refused: [], otherQuote: 0, noVaultBalance: 0, parseError: 0,
  };
  const meta = tx.meta;
  if (!meta || meta.err || !tx.transaction) return reading;
  reading.migrateLine = summarizeLogs(meta.logMessages ?? []).migrate;
  if (!reading.migrateLine) return reading;

  const message = tx.transaction.message;
  const keys = [
    ...message.staticAccountKeys,
    ...(meta.loadedAddresses?.writable ?? []),
    ...(meta.loadedAddresses?.readonly ?? []),
  ].map((key) => key.toBase58());

  const calls = [
    ...message.compiledInstructions.map((ix) => ({
      programIdIndex: ix.programIdIndex, accounts: ix.accountKeyIndexes, data: () => ix.data,
    })),
    ...(meta.innerInstructions ?? []).flatMap((group) => group.instructions).map((ix) => ({
      programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: () => bs58.decode(ix.data),
    })),
  ];

  for (const call of calls) {
    try {
      readCall(reading, call, keys, meta.postTokenBalances ?? []);
    } catch {
      reading.parseError++;
    }
  }
  return reading;
}

interface Call {
  programIdIndex: number;
  accounts: ArrayLike<number>;
  data: () => Uint8Array;
}

/** Add what one instruction says to the reading. Throws if the instruction cannot be read. */
function readCall(
  reading: MigrationReading,
  call: Call,
  keys: string[],
  balances: NonNullable<NonNullable<VersionedTransactionResponse['meta']>['postTokenBalances']>
): void {
  // An index past the end of the list, for instance when the reply lacks its loaded addresses.
  const key = (index: number): string => {
    const found = keys[index];
    if (found === undefined) throw new Error('account index outside the account list');
    return found;
  };

  if (key(call.programIdIndex) !== PUMPSWAP_PROGRAM) return;
  const data = call.data();
  if (!CREATE_POOL.equals(Buffer.from(data.subarray(0, 8))) || call.accounts.length <= 10) return;
  reading.createPools++;

  // create_pool accounts: 0 pool, 2 creator, 3 base mint, 4 quote mint, 10 pool quote vault
  const [poolAddress, creator, tokenCA, quote] = [0, 2, 3, 4].map((i) => key(call.accounts[i]));
  const vaultIndex = call.accounts[10];
  key(vaultIndex);

  const expected = PublicKey.findProgramAddressSync(
    [Buffer.from('pool-authority'), new PublicKey(tokenCA).toBuffer()], PUMP_PROGRAM
  )[0].toBase58();
  if (creator !== expected) {
    reading.refused.push({ tokenCA, creator, expected });
    return;
  }
  if (quote !== WRAPPED_SOL) {
    reading.otherQuote++;
    return;
  }
  const vault = balances.find((b) => b.accountIndex === vaultIndex && b.mint === WRAPPED_SOL);
  if (!vault) {
    reading.noVaultBalance++;
    return;
  }
  reading.pools.push({ tokenCA, poolAddress, liquiditySOL: Number(vault.uiTokenAmount.amount) / 1e9 });
}
