/**
 * When the migration stream reports a graduation: only if the same transaction creates the pool, with
 * pump's pool-authority address as creator. Recorded mainnet transactions, plus edited copies of them for
 * cases the chain has not shown. The fake RPC applies the server's version rule. No network.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import bs58 from 'bs58';
import { createHash } from 'crypto';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { bus } from '../src/core/eventBus';
import { logger } from '../src/core/logger';
import { MigrationAccountStream } from '../src/ingestion/migrationAccountStream';

jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const WSOL = 'So11111111111111111111111111111111111111112';
const OTHER_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const STRANGER = Keypair.fromSeed(new Uint8Array(32).fill(11)).publicKey.toBase58();
const CREATE_POOL = createHash('sha256').update('global:create_pool').digest().subarray(0, 8);
const V2 = 'Program log: Instruction: MigrateV2';

const SOL_CREATIONS = ['pool-migrate-v0', 'pool-migrate-v1-inner', 'pool-migratev2-legacy', 'pool-migratev2-v0',
  'pool-migratev2-v1', 'pool-migratev2-v0-under-3sol'];
const OTHER_QUOTE = ['pool-migratev2-usdc-quote', 'pool-migratev2-token-quote'];
const REPEATS = ['repeat-migrate-v0', 'repeat-migratev2-v0', 'repeat-migratev2-v1', 'repeat-migratev2-with-buy-v0',
  'repeat-migratev2-v1-short'];

const load = (file: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'chain', file), 'utf8'));
const recording = (name: string) => load(`${name}.json`);
const allKeys = (r: any): string[] => [...r.transaction.message.accountKeys,
  ...(r.meta.loadedAddresses?.writable ?? []), ...(r.meta.loadedAddresses?.readonly ?? [])];
const createPoolOf = (r: any) => r.meta.innerInstructions.flatMap((g: any) => g.instructions).find((ix: any) =>
  allKeys(r)[ix.programIdIndex] === AMM && Buffer.from(bs58.decode(ix.data)).subarray(0, 8).equals(CREATE_POOL));

/** Expected values, read from the jsonParsed reply: the pool accounts, and the net token transfers into the SOL vault. */
function expected(name: string) {
  const r = load(`${name}.parsed.json`).result;
  const all = [...r.transaction.message.instructions, ...r.meta.innerInstructions.flatMap((g: any) => g.instructions)];
  const create = all.find((ix: any) => ix.programId === AMM && Buffer.from(bs58.decode(ix.data)).subarray(0, 8).equals(CREATE_POOL));
  const vault = create.accounts[10];
  let net = 0n;
  for (const ix of all) {
    if (!/^transfer(Checked)?$/.test(ix.parsed?.type ?? '') || !/^spl-token/.test(ix.program)) continue;
    const amount = BigInt(ix.parsed.info.amount ?? ix.parsed.info.tokenAmount.amount);
    if (ix.parsed.info.destination === vault) net += amount;
    if (ix.parsed.info.source === vault) net -= amount;
  }
  return { pool: create.accounts[0] as string, mint: create.accounts[3] as string, sol: Number(net) / 1e9 };
}

/** A real Connection whose RPC answers with `reply`, refusing it under the server's version rule. */
function rpc(reply: any, requests: unknown[] = []) {
  return new Connection('http://127.0.0.1:1', {
    fetch: (async (_url: unknown, init: { body: string }) => {
      const request = JSON.parse(init.body);
      requests.push(request.method);
      const allowed = request.params[1]?.maxSupportedTransactionVersion;
      const version = reply.result?.version;
      const body = typeof version === 'number' && !(version <= allowed)
        ? { jsonrpc: '2.0', id: request.id, error: { code: -32015, message: 'Transaction version is not supported' } }
        : { ...reply, jsonrpc: '2.0', id: request.id };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never,
  });
}

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'graduation-')), 'mints.txt');
let events: any[] = [];
const listen = (e: unknown) => events.push(e);
beforeEach(() => { events = []; jest.clearAllMocks(); bus.on('pool:graduated', listen); });
afterEach(() => { bus.off('pool:graduated', listen); });

/** Deliver one recorded transaction to a stream, as the log subscription would. */
function harness(options: { seenMintsFile?: string; alert?: (m: string) => void } = {}) {
  let current: any;
  const requests: unknown[] = [];
  const connection = { getTransaction: (...args: [string, any]) => rpc(current, requests).getTransaction(...args) };
  const stream = new (MigrationAccountStream as any)(connection, undefined, options);
  let n = 0;
  return {
    stream,
    requests,
    counts: () => stream.getTelemetry().graduations,
    async deliver(reply: any, delivery: { logs?: string[]; signature?: string; err?: unknown } = {}) {
      current = reply;
      await stream.handleLogs({
        signature: delivery.signature ?? `sig-${++n}`,
        err: delivery.err !== undefined ? delivery.err : reply.result.meta.err,
        logs: delivery.logs ?? reply.result?.meta.logMessages,
      }, { slot: reply.result?.slot ?? 1 });
    },
  };
}

/** A copy of a creation whose create_pool creator is not pump's pool-authority. */
function withOtherCreator(name: string) {
  const reply = recording(name);
  const index = createPoolOf(reply.result).accounts[2];
  const keys = reply.result.transaction.message.accountKeys;
  expect(index).toBeLessThan(keys.length);
  keys[index] = STRANGER;
  return reply;
}

describe('recorded pool creations', () => {
  it.each(SOL_CREATIONS)('%s: one graduation, with the pool accounts and the vault balance', async (name) => {
    const h = harness();
    const reply = recording(name);
    await h.deliver(reply);
    const want = expected(name);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tokenCA: want.mint, poolAddress: want.pool, deployer: reply.result.transaction.message.accountKeys[0],
      signature: 'sig-1', slot: reply.result.slot,
    });
    expect(events[0].initialLiquiditySOL).toBeCloseTo(want.sol, 9);
    expect(h.counts()).toMatchObject({ logs: 1, emitted: 1, fetches: 1, creatorRefused: 0 });
    expect(h.stream.getTelemetry().tokenDedupSize).toBe(1);
  });

  it('the version 1 recording has truncated logs and calls migrate from inside another program', () => {
    const r = recording('pool-migrate-v1-inner').result;
    expect(r.meta.logMessages).toContain('Log truncated');
    expect(r.meta.logMessages).not.toContain(`Program ${PUMP} invoke [1]`);
    expect(r.meta.logMessages).toContain(`Program ${PUMP} invoke [2]`);
  });

  it('a create_pool that is a top-level instruction counts too', async () => {
    const reply = recording('pool-migratev2-v0');
    const create = createPoolOf(reply.result);
    for (const group of reply.result.meta.innerInstructions) group.instructions = group.instructions.filter((i: any) => i !== create);
    delete create.stackHeight;
    reply.result.transaction.message.instructions.push(create);
    const h = harness();
    await h.deliver(reply);
    expect(events).toHaveLength(1);
    expect(events[0].tokenCA).toBe(expected('pool-migratev2-v0').mint);
  });

  it('both log lines in one transaction: still one graduation', async () => {
    const reply = recording('pool-migratev2-v0');
    const logs: string[] = reply.result.meta.logMessages;
    logs.splice(logs.indexOf(V2) + 1, 0, 'Program log: Instruction: Migrate');
    const h = harness();
    await h.deliver(reply);
    expect(events).toHaveLength(1);
  });
});

describe('transactions that are not a graduation', () => {
  it.each(REPEATS)('%s: a repeat call creates no pool', async (name) => {
    const h = harness();
    await h.deliver(recording(name));
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ fetches: 1, noPoolCreation: 1, emitted: 0, creatorRefused: 0 });
  });

  it.each(OTHER_QUOTE)('%s: a pool quoted in another token is counted, not reported', async (name) => {
    const h = harness();
    await h.deliver(recording(name));
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ fetches: 1, otherQuote: 1, emitted: 0, creatorRefused: 0 });
  });

  it('a failed transaction is not read', async () => {
    const h = harness();
    await h.deliver(recording('failed-transaction'));
    expect(events).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(h.counts()).toMatchObject({ failedTx: 1 });
  });

  it('a transaction the RPC says failed is not reported, whatever the subscription said', async () => {
    const reply = recording('pool-migratev2-v0');
    reply.result.meta.err = { InstructionError: [0, { Custom: 1 }] };
    const h = harness();
    await h.deliver(reply, { err: null });
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ fetches: 1, emitted: 0 });
  });

  it('the same instruction bytes sent to another program create no pool', async () => {
    const reply = recording('pool-migratev2-v0');
    const create = createPoolOf(reply.result);
    const elsewhere = reply.result.transaction.message.accountKeys.indexOf(PUMP);
    expect(elsewhere).toBeGreaterThan(0);
    create.programIdIndex = elsewhere;
    const h = harness();
    await h.deliver(reply);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ noPoolCreation: 1, creatorRefused: 0 });
  });

  it('a read that fails, or finds nothing, is counted', async () => {
    const h = harness();
    const logs = recording('pool-migratev2-v0').result.meta.logMessages;
    await h.deliver({ error: { code: -32603, message: 'down' }, result: { slot: 1 } }, { logs, err: null });
    await h.deliver({ result: null } as any, { logs, err: null }).catch(() => undefined);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ fetches: 2, fetchError: 1, fetchNull: 1 });
  });

  const lineFrom = (program: string) => [`Program ${program} invoke [1]`, V2, `Program ${program} success`];
  it.each([
    ['another program', lineFrom(OTHER_PROGRAM)],
    ['a program that pump calls', [`Program ${PUMP} invoke [1]`, `Program ${OTHER_PROGRAM} invoke [2]`, V2,
      `Program ${OTHER_PROGRAM} success`, `Program ${PUMP} success`]],
    ['another program after pump has returned', [`Program ${PUMP} invoke [1]`, `Program ${PUMP} success`, ...lineFrom(OTHER_PROGRAM)]],
    ['a program that called pump, after pump returned', [`Program ${OTHER_PROGRAM} invoke [1]`, `Program ${PUMP} invoke [2]`,
      `Program ${PUMP} success`, V2, `Program ${OTHER_PROGRAM} success`]],
    ['another program whose message contains pump\'s invoke line', [`Program ${OTHER_PROGRAM} invoke [1]`,
      `Program log: Program ${PUMP} invoke [2]`, V2, `Program ${OTHER_PROGRAM} success`]],
  ])('the line printed by %s is not read', async (_label, logs) => {
    const h = harness();
    await h.deliver(recording('pool-migratev2-v0'), { logs });
    expect(events).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(h.counts()).toMatchObject({ filtered: 1 });
  });

  it('the line is read when pump prints it after a program it called has returned', async () => {
    const h = harness();
    await h.deliver(recording('pool-migratev2-v0'), { logs: [`Program ${PUMP} invoke [1]`, `Program ${OTHER_PROGRAM} invoke [2]`,
      `Program ${OTHER_PROGRAM} success`, V2, `Program ${PUMP} success`] });
    expect(events).toHaveLength(1);
  });

  it('a CreatePool line from another program is not counted as a pool', async () => {
    const h = harness();
    await h.deliver(recording('pool-migratev2-v0'), { logs: [`Program ${OTHER_PROGRAM} invoke [1]`,
      'Program log: Instruction: CreatePool', `Program ${OTHER_PROGRAM} success`] });
    expect(h.counts()).toMatchObject({ filtered: 1, poolWithoutMigrateLine: 0 });
  });

  it.each(['MigrateV3', 'Migrate ', 'MigrateV2 done', 'MigrateBondingCurveCreator'])(
    'the line "Instruction: %s" is not read, and is counted', async (suffix) => {
      const reply = recording('pool-migratev2-v0');
      const logs = reply.result.meta.logMessages.map((l: string) => (l === V2 ? `Program log: Instruction: ${suffix}` : l));
      const h = harness();
      await h.deliver(reply, { logs });
      expect(events).toEqual([]);
      expect(h.requests).toEqual([]);
      expect(h.counts()).toMatchObject({ filtered: 1, otherMigrateLine: 1 });
    });

  it('a pool creation without the line is counted', async () => {
    const reply = recording('pool-migratev2-v0');
    const h = harness();
    await h.deliver(reply, { logs: reply.result.meta.logMessages.filter((l: string) => l !== V2) });
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ filtered: 1, poolWithoutMigrateLine: 1 });
  });

  it('the transaction that was read must hold the line too', async () => {
    const reply = recording('pool-migratev2-v0');
    const delivered = reply.result.meta.logMessages;
    reply.result.meta.logMessages = delivered.filter((l: string) => l !== V2);
    const h = harness();
    await h.deliver(reply, { logs: delivered });
    expect(events).toEqual([]);
    expect(h.requests).toHaveLength(1);
    expect(h.counts()).toMatchObject({ fetches: 1, filtered: 1, noPoolCreation: 0, emitted: 0 });
  });
});

describe('the creator check', () => {
  it('refuses another creator, counts it and alerts with the details', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(withOtherCreator('pool-migratev2-v0'));
    const { mint } = expected('pool-migratev2-v0');
    const authority = PublicKey.findProgramAddressSync(
      [Buffer.from('pool-authority'), new PublicKey(mint).toBuffer()], new PublicKey(PUMP))[0].toBase58();
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ creatorRefused: 1, emitted: 0, noPoolCreation: 0 });
    expect(alert).toHaveBeenCalledTimes(1);
    for (const part of ['sig-1', mint, STRANGER, authority]) expect(alert.mock.calls[0][0]).toContain(part);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('without the pump line nothing is read, so nothing is counted against the creator', async () => {
    const reply = withOtherCreator('pool-migratev2-v0');
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(reply, { logs: reply.result.meta.logMessages.filter((l: string) => l !== V2) });
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ creatorRefused: 0, poolWithoutMigrateLine: 1 });
    expect(alert).not.toHaveBeenCalled();
  });

  it('a repeat call together with a create_pool by another creator is refused', async () => {
    // pump's line and messages from a repeat call, followed by a create_pool with another creator
    const combined = withOtherCreator('pool-migratev2-v0');
    combined.result.meta.logMessages = [...recording('repeat-migratev2-v0').result.meta.logMessages,
      `Program ${AMM} invoke [1]`, 'Program log: Instruction: CreatePool', `Program ${AMM} success`];
    const h = harness();
    await h.deliver(combined);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ creatorRefused: 1 });
  });

  it('alerts once per hour however many are refused, and again in the next hour', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(withOtherCreator('pool-migratev2-v0'));
    await h.deliver(withOtherCreator('pool-migratev2-v1'));
    expect(h.counts().creatorRefused).toBe(2);
    expect(alert).toHaveBeenCalledTimes(1);

    (logger.error as jest.Mock).mockClear();
    h.stream.logWindowStats();
    expect(logger.error).toHaveBeenCalledWith('[MigrationStream] Hourly graduation stats', expect.objectContaining({ creatorRefused: 2 }));
    expect(h.counts().creatorRefused).toBe(0);

    await h.deliver(withOtherCreator('pool-migratev2-legacy'));
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('a quiet hour logs the counters at info level, each hour on its own', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const h = harness();
      await h.deliver(recording('pool-migratev2-v0'));
      jest.setSystemTime(Date.now() + 60 * 60_000);
      h.stream.logWindowStats();
      expect(logger.info).toHaveBeenLastCalledWith('[MigrationStream] Hourly graduation stats',
        expect.objectContaining({ emitted: 1, creatorRefused: 0, windowMinutes: 60 }));
      jest.setSystemTime(Date.now() + 5 * 60_000);
      h.stream.logWindowStats();
      expect(logger.info).toHaveBeenLastCalledWith('[MigrationStream] Hourly graduation stats',
        expect.objectContaining({ emitted: 0, windowMinutes: 5 }));
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('the hourly line is written while the stream runs, and no longer after stop', async () => {
    jest.useFakeTimers();
    try {
      const connection: any = { onLogs: jest.fn(() => 1), removeOnLogsListener: jest.fn(async () => undefined),
        getSlot: jest.fn(async () => 1) };
      const stream = new MigrationAccountStream(connection);
      await stream.start();
      const lines = () => (logger.info as jest.Mock).mock.calls.filter((c) => c[0] === '[MigrationStream] Hourly graduation stats').length;
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(lines()).toBe(1);
      await stream.stop();
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(lines()).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('liquidity', () => {
  const vaultBalance = (reply: any) => {
    const index = createPoolOf(reply.result).accounts[10];
    return reply.result.meta.postTokenBalances.find((b: any) => b.accountIndex === index);
  };

  it('is the quote vault\'s balance, whatever larger wrapped SOL balances the transaction shows', async () => {
    const reply = recording('pool-migratev2-v0');
    const vault = vaultBalance(reply);
    vault.uiTokenAmount = { amount: '5000000000', decimals: 9, uiAmount: 5, uiAmountString: '5' };
    reply.result.meta.postTokenBalances.push({ accountIndex: 0, mint: WSOL, owner: expected('pool-migratev2-v0').pool,
      uiTokenAmount: { amount: '900000000000', decimals: 9, uiAmount: 900, uiAmountString: '900' } });
    const h = harness();
    await h.deliver(reply);
    expect(events[0].initialLiquiditySOL).toBe(5);
  });

  it('a balance on the vault account in another token is not the vault balance', async () => {
    const reply = recording('pool-migratev2-v0');
    vaultBalance(reply).mint = expected('pool-migratev2-v0').mint;
    const h = harness();
    await h.deliver(reply);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ noVaultBalance: 1 });
  });

  it('a missing vault balance is not read as zero: nothing is reported', async () => {
    const reply = recording('pool-migratev2-v0');
    const vault = vaultBalance(reply);
    reply.result.meta.postTokenBalances = reply.result.meta.postTokenBalances.filter((b: any) => b.accountIndex !== vault.accountIndex);
    const h = harness();
    await h.deliver(reply);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ noVaultBalance: 1, emitted: 0 });
  });
});

describe('one graduation per mint, across restarts', () => {
  it('a second delivery of the same mint is dropped, however much later', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const h = harness();
      await h.deliver(recording('pool-migratev2-v0'));
      jest.setSystemTime(Date.now() + 24 * 3_600_000);
      await h.deliver(recording('pool-migratev2-v0'));
      expect(events).toHaveLength(1);
      expect(h.counts()).toMatchObject({ emitted: 1, alreadySeen: 1 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('a new stream on the same file does not report it again', async () => {
    const seenMintsFile = tmp();
    await harness({ seenMintsFile }).deliver(recording('pool-migratev2-v0'));
    expect(fs.readFileSync(seenMintsFile, 'utf8')).toBe(`${expected('pool-migratev2-v0').mint}\n`);
    const restarted = harness({ seenMintsFile });
    await restarted.deliver(recording('pool-migratev2-v0'));
    await restarted.deliver(recording('pool-migratev2-legacy'));
    expect(events.map((e) => e.tokenCA)).toEqual([expected('pool-migratev2-v0').mint, expected('pool-migratev2-legacy').mint]);
  });

  it('a half-written last line does not swallow the next mint', async () => {
    const seenMintsFile = tmp();
    fs.writeFileSync(seenMintsFile, '7RkgCabc');
    await harness({ seenMintsFile }).deliver(recording('pool-migratev2-v0'));
    await harness({ seenMintsFile }).deliver(recording('pool-migratev2-v0'));
    expect(events).toHaveLength(1);
  });

  it.each([
    ['cannot be read', (file: string) => fs.mkdirSync(file)],
    ['cannot be written', (file: string) => fs.rmSync(path.dirname(file), { recursive: true })],
  ])('if the file %s, nothing is reported and it is alerted', async (_label, breakIt) => {
    const seenMintsFile = tmp();
    breakIt(seenMintsFile);
    const alert = jest.fn();
    const h = harness({ seenMintsFile, alert });
    await h.deliver(recording('pool-migratev2-v0'));
    await h.deliver(recording('pool-migratev2-legacy'));
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ storeFailed: 2, emitted: 0 });
    expect(alert).toHaveBeenCalledTimes(1);
    (logger.error as jest.Mock).mockClear();
    h.stream.logWindowStats();
    expect(logger.error).toHaveBeenCalledWith('[MigrationStream] Hourly graduation stats', expect.objectContaining({ storeFailed: 2 }));
  });

  it('the signature filter is unchanged', async () => {
    const h = harness();
    await h.deliver(recording('pool-migratev2-v0'), { signature: 'same' });
    await h.deliver(recording('pool-migratev2-v0'), { signature: 'same' });
    expect(h.requests).toHaveLength(1);
  });
});
