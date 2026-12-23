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
    expect(h.counts()).toMatchObject({ logs: 1, emitted: 1, fetches: 1, creatorRefused: 0, parseError: 0 });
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
  it('refuses another creator, counts it, and alerts with the details when an hour ends with no graduation', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(withOtherCreator('pool-migratev2-v0'));
    const { mint } = expected('pool-migratev2-v0');
    const authority = PublicKey.findProgramAddressSync(
      [Buffer.from('pool-authority'), new PublicKey(mint).toBuffer()], new PublicKey(PUMP))[0].toBase58();
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ creatorRefused: 1, emitted: 0, noPoolCreation: 0 });
    expect(alert).not.toHaveBeenCalled();

    h.stream.logWindowStats();
    expect(alert).toHaveBeenCalledTimes(1);
    for (const part of ['sig-1', mint, STRANGER, authority]) expect(alert.mock.calls[0][0]).toContain(part);
  });

  it('does not alert for a refusal in an hour that also reported a graduation', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(withOtherCreator('pool-migratev2-v0'));
    await h.deliver(recording('pool-migratev2-legacy'));
    h.stream.logWindowStats();
    expect(events).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('[MigrationStream] Hourly graduation stats', expect.objectContaining({ creatorRefused: 1 }));
  });

  it('without the pump line nothing is read, so nothing is counted against the creator', async () => {
    const reply = withOtherCreator('pool-migratev2-v0');
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(reply, { logs: reply.result.meta.logMessages.filter((l: string) => l !== V2) });
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ creatorRefused: 0, poolWithoutMigrateLine: 1 });
    h.stream.logWindowStats();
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

  it('one alert per hour however many are refused, with the count, and none for an hour without refusals', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    const creatorAlerts = () => alert.mock.calls.map((c) => c[0]).filter((m: string) => m.includes('pool-authority'));
    await h.deliver(withOtherCreator('pool-migratev2-v0'));
    await h.deliver(withOtherCreator('pool-migratev2-v1'));
    h.stream.logWindowStats();
    expect(creatorAlerts()).toHaveLength(1);
    expect(creatorAlerts()[0]).toContain('2 migrate transaction(s)');
    expect(h.counts().creatorRefused).toBe(0);

    h.stream.logWindowStats();
    expect(creatorAlerts()).toHaveLength(1);

    await h.deliver(withOtherCreator('pool-migratev2-legacy'));
    h.stream.logWindowStats();
    expect(creatorAlerts()).toHaveLength(2);
    // Hours two and three without a graduation also raised the alert for that, which is separate
    expect(alert).toHaveBeenCalledTimes(4);
    expect(alert.mock.calls[3][0]).toContain('no graduation for 3 hours');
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
      expect(jest.getTimerCount()).toBe(0);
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

/** A copy of a creation with a second create_pool, for another mint or for the same one. */
function withSecondPool(name: string, mint: 'other' | 'same') {
  const reply = recording(name);
  const r = reply.result;
  const first = createPoolOf(r);
  const loaded = (r.meta.loadedAddresses ??= { writable: [], readonly: [] });
  // Appended after every other key, so that no existing index moves.
  const add = (key: string) => { loaded.readonly.push(key); return allKeys(r).length - 1; };
  const fresh = (seed: number) => Keypair.fromSeed(new Uint8Array(32).fill(seed)).publicKey;
  const accounts = [...first.accounts];
  accounts[0] = add(fresh(21).toBase58());
  if (mint === 'other') {
    const second = fresh(22);
    accounts[2] = add(PublicKey.findProgramAddressSync(
      [Buffer.from('pool-authority'), second.toBuffer()], new PublicKey(PUMP))[0].toBase58());
    accounts[3] = add(second.toBase58());
  }
  accounts[10] = add(fresh(23).toBase58());
  r.meta.innerInstructions.find((g: any) => g.instructions.includes(first)).instructions.push({ ...first, accounts });
  r.meta.postTokenBalances.push({ accountIndex: accounts[10], mint: WSOL,
    uiTokenAmount: { amount: '5000000000', decimals: 9, uiAmount: 5, uiAmountString: '5' } });
  return { reply, secondMint: fresh(22).toBase58(), secondPool: fresh(21).toBase58() };
}

describe('two pool creations in one transaction', () => {
  it('two mints: one graduation each, with its own pool and vault balance', async () => {
    const { reply, secondMint, secondPool } = withSecondPool('pool-migratev2-v0', 'other');
    const h = harness();
    await h.deliver(reply);
    const first = expected('pool-migratev2-v0');
    expect(events.map((e) => [e.tokenCA, e.poolAddress])).toEqual([[first.mint, first.pool], [secondMint, secondPool]]);
    expect(events[1].initialLiquiditySOL).toBe(5);
    expect(h.counts()).toMatchObject({ emitted: 2, alreadySeen: 0 });
  });

  it('a listener that throws on one pool does not stop the next, and is counted', async () => {
    const { reply, secondMint } = withSecondPool('pool-migratev2-v0', 'other');
    const { mint } = expected('pool-migratev2-v0');
    const failing = jest.fn().mockImplementationOnce(() => { throw new Error('listener down'); });
    bus.on('pool:graduated', failing);
    try {
      const h = harness();
      await h.deliver(reply);
      expect(failing).toHaveBeenCalledTimes(2);
      expect(events.map((e) => e.tokenCA)).toEqual([mint, secondMint]);
      expect(h.counts()).toMatchObject({ emitted: 2, emitError: 1 });
      expect(logger.error).toHaveBeenCalledWith('MigrationAccountStream: a listener failed on a graduation',
        { sig: 'sig-1', tokenCA: mint, err: 'listener down' });
      h.stream.logWindowStats();
      expect(logger.error).toHaveBeenCalledWith('[MigrationStream] Hourly graduation stats',
        expect.objectContaining({ emitError: 1 }));
    } finally {
      bus.off('pool:graduated', failing);
    }
  });

  it('the same mint twice: one graduation', async () => {
    const h = harness();
    await h.deliver(withSecondPool('pool-migratev2-v0', 'same').reply);
    expect(events).toHaveLength(1);
    expect(h.counts()).toMatchObject({ emitted: 1, alreadySeen: 1 });
  });
});

describe('an instruction that cannot be read', () => {
  const outside = 200;

  it.each([0, 2, 3, 4, 10])('create_pool account %s points outside the account list: skipped and counted', async (position) => {
    const reply = recording('pool-migratev2-v0');
    createPoolOf(reply.result).accounts[position] = outside;
    const h = harness();
    await h.deliver(reply);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ parseError: 1, noPoolCreation: 0, creatorRefused: 0, emitted: 0 });
    expect(logger.warn).toHaveBeenCalledWith('MigrationAccountStream could not read an instruction',
      expect.objectContaining({ sig: 'sig-1', count: 1 }));
  });

  it.each([
    ['its program index points outside the account list', (ix: any) => { ix.programIdIndex = outside; }],
    ['its data is not base58', (ix: any) => { ix.data = '0OIl'; }],
  ])('when %s it is skipped and counted', async (_label, damage) => {
    const reply = recording('pool-migratev2-v0');
    damage(createPoolOf(reply.result));
    const h = harness();
    await h.deliver(reply);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ parseError: 1, noPoolCreation: 0, emitted: 0 });
  });

  it('a reply without loadedAddresses reports nothing and says why', async () => {
    const reply = recording('pool-migratev2-v0');
    const logs = reply.result.meta.logMessages;
    delete reply.result.meta.loadedAddresses;
    const h = harness();
    await h.deliver(reply, { logs });
    expect(events).toEqual([]);
    expect(h.counts().parseError).toBeGreaterThan(0);
    expect(h.counts()).toMatchObject({ noPoolCreation: 0, emitted: 0 });
  });

  it('does not stop the rest of the transaction from being read', async () => {
    const reply = recording('pool-migratev2-v0');
    const group = reply.result.meta.innerInstructions[0].instructions;
    group.unshift({ ...group[0], programIdIndex: outside });
    const h = harness();
    await h.deliver(reply);
    expect(events).toHaveLength(1);
    expect(h.counts()).toMatchObject({ parseError: 1, emitted: 1 });
  });
});

describe('the hourly line and the alert for hours without a graduation', () => {
  const line = '[MigrationStream] Hourly graduation stats';
  const noLine = (reply: any) => ({ logs: reply.result.meta.logMessages.filter((l: string) => l !== V2) });
  const causes: Array<[string, (h: ReturnType<typeof harness>) => Promise<void>]> = [
    ['otherQuote', (h) => h.deliver(recording('pool-migratev2-usdc-quote'))],
    ['noVaultBalance', (h) => {
      const reply = recording('pool-migratev2-v0');
      reply.result.meta.postTokenBalances = [];
      return h.deliver(reply);
    }],
    ['poolWithoutMigrateLine', (h) => {
      const reply = recording('pool-migratev2-v0');
      return h.deliver(reply, noLine(reply));
    }],
    ['fetchError', (h) => {
      // The RPC refuses the version, so the read throws
      const reply = recording('pool-migratev2-v1');
      reply.result.version = 2;
      return h.deliver(reply);
    }],
    ['fetchNull', (h) => {
      const reply = recording('pool-migratev2-v0');
      return h.deliver({ ...reply, result: null }, { logs: reply.result.meta.logMessages, err: null });
    }],
  ];

  it.each(causes)('%s in an hour without a graduation is a warning', async (counter, cause) => {
    const h = harness();
    await cause(h);
    h.stream.logWindowStats();
    expect(logger.warn).toHaveBeenCalledWith(line, expect.objectContaining({ [counter]: 1, emitted: 0 }));
  });

  it.each(causes)('%s in an hour with a graduation stays at info level', async (counter, cause) => {
    const h = harness();
    await h.deliver(recording('pool-migratev2-legacy'));
    await cause(h);
    h.stream.logWindowStats();
    expect(logger.info).toHaveBeenCalledWith(line, expect.objectContaining({ [counter]: 1, emitted: 1 }));
    expect(logger.warn).not.toHaveBeenCalledWith(line, expect.anything());
  });

  it('an unreadable instruction is a warning even in an hour with a graduation', async () => {
    const h = harness();
    await h.deliver(recording('pool-migratev2-legacy'));
    const reply = recording('pool-migratev2-v0');
    createPoolOf(reply.result).data = '0OIl';
    await h.deliver(reply);
    h.stream.logWindowStats();
    expect(logger.warn).toHaveBeenCalledWith(line, expect.objectContaining({ parseError: 1, emitted: 1 }));
  });

  const hours = (h: ReturnType<typeof harness>, n: number) => { for (let i = 0; i < n; i++) h.stream.logWindowStats(); };

  it.each([
    ['repeat calls', (h: ReturnType<typeof harness>) => h.deliver(recording('repeat-migratev2-v0')),
      'without a migrate line: 0, without a pool creation: 1'],
    ['filtered transactions', (h: ReturnType<typeof harness>) => {
      const reply = recording('pool-migratev2-v0');
      return h.deliver(reply, noLine(reply));
    }, 'without a migrate line: 1, without a pool creation: 0'],
  ])('two hours with only %s raise one alert, and another each hour after', async (_label, input, counted) => {
    const alert = jest.fn();
    const h = harness({ alert });
    await input(h);
    hours(h, 1);
    expect(alert).not.toHaveBeenCalled();
    hours(h, 1);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toContain('no graduation for 2 hours');
    expect(alert.mock.calls[0][0]).toContain(counted);
    hours(h, 1);
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('a graduation starts the count again', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(recording('repeat-migratev2-v0'));
    hours(h, 1);
    await h.deliver(recording('pool-migratev2-v0'));
    hours(h, 1);
    await h.deliver(recording('repeat-migratev2-v0'));
    hours(h, 1);
    expect(alert).not.toHaveBeenCalled();
    hours(h, 1);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it.each(causes.filter(([counter]) => counter.startsWith('fetch')))(
    'two hours in which every read ends in %s raise the alert, which counts them', async (counter, cause) => {
      const alert = jest.fn();
      const h = harness({ alert });
      for (let i = 0; i < 2; i++) { await cause(h); hours(h, 1); }
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0][0]).toContain(
        counter === 'fetchError' ? 'failed reads: 2, empty reads: 0' : 'failed reads: 0, empty reads: 2');
    });

  it('two hours in which only failed transactions arrived raise it too', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(recording('pool-migratev2-v0'), { err: { InstructionError: [0, 'x'] } });
    hours(h, 2);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toContain('no graduation for 2 hours');
  });

  it('two hours in which nothing arrived raise the dead-subscription alert, and another each hour after', () => {
    const alert = jest.fn();
    const h = harness({ alert });
    hours(h, 1);
    expect(alert).not.toHaveBeenCalled();
    hours(h, 1);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toContain('nothing received from the migration account for 2 hours');
    hours(h, 1);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(alert.mock.calls[1][0]).toContain('for 3 hours');
  });

  it('one transaction, even a failed one, starts the count of empty hours again', async () => {
    const alert = jest.fn();
    const h = harness({ alert });
    await h.deliver(recording('pool-migratev2-v0'));
    hours(h, 1); // the hour with the graduation
    hours(h, 1);
    await h.deliver(recording('pool-migratev2-legacy'), { err: { InstructionError: [0, 'x'] } });
    hours(h, 1);
    // Two hours without a graduation, one of them with traffic: the other alert
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toContain('no graduation for 2 hours');
    expect(alert.mock.calls[0][0]).not.toContain('nothing received');
    // The next empty hour is the first of a new run, not the second of the old one
    hours(h, 1);
    expect(alert.mock.calls[1][0]).toContain('no graduation for 3 hours');
  });
});

describe('a read that comes back empty', () => {
  const signature = 'sig-empty';
  const never = () => new Promise<never>(() => {});
  let reply: any;
  let tx: any;

  beforeAll(async () => {
    reply = recording('pool-migratev2-v0');
    tx = await rpc(reply).getTransaction('x', { maxSupportedTransactionVersion: 1 });
  });
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  /** Deliver the recording to a stream whose reads are answered by `read`. */
  function deliverTo(read: jest.Mock) {
    const h = harness();
    h.stream.activeConnection = { getTransaction: read };
    let done = false;
    void h.deliver(reply, { signature }).then(() => { done = true; });
    return { h, done: () => done };
  }

  it('is read once more after half a second, and the graduation is reported', async () => {
    const read = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(tx);
    const { h } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(499);
    expect(read).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]).toEqual(read.mock.calls[0]);
    expect(events).toHaveLength(1);
    expect(h.counts()).toMatchObject({ fetches: 1, emptyRecovered: 1, fetchNull: 0, emitted: 1 });
    expect(logger.info).toHaveBeenCalledWith('MigrationAccountStream transaction read on retry', { sig: signature });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('empty twice: two reads and no more, and the signature is logged', async () => {
    const read = jest.fn().mockResolvedValue(null);
    const { h } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(events).toEqual([]);
    expect(h.counts()).toMatchObject({ fetches: 1, emptyRecovered: 0, fetchNull: 1 });
    expect(logger.warn).toHaveBeenCalledWith('MigrationAccountStream getTransaction returned nothing, also on retry',
      { sig: signature, secondRead: 'empty' });
  });

  it('a second read that fails is counted as a failed read', async () => {
    const read = jest.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('rate limited'));
    const { h } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(500);
    expect(h.counts()).toMatchObject({ fetchError: 1, fetchNull: 0, emptyRecovered: 0 });
    expect(logger.warn).toHaveBeenCalledWith('MigrationAccountStream getTransaction failed',
      { sig: signature, err: 'rate limited' });
  });

  it('a second read with no answer is given up after half a second, one second in all', async () => {
    const read = jest.fn().mockResolvedValueOnce(null).mockImplementationOnce(never);
    const { h, done } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(999);
    expect(done()).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(done()).toBe(true);
    expect(h.counts()).toMatchObject({ fetchNull: 1 });
    expect(logger.warn).toHaveBeenCalledWith('MigrationAccountStream getTransaction returned nothing, also on retry',
      { sig: signature, secondRead: 'no answer in time' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    [499, 1, { emptyRecovered: 1, fetchNull: 0 }],
    [501, 0, { emptyRecovered: 0, fetchNull: 1 }],
  ])('a second read that answers after %i ms gives %i graduations', async (ms, graduations, counts) => {
    const read = jest.fn().mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve(tx), ms); }));
    const { h } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(graduations);
    expect(h.counts()).toMatchObject(counts);
  });

  it('a first read that fails is not retried', async () => {
    const read = jest.fn().mockRejectedValue(new Error('down'));
    const { h } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(h.counts()).toMatchObject({ fetchError: 1, fetchNull: 0 });
  });

  it('is not read again once the stream has stopped', async () => {
    const read = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(tx);
    const { h } = deliverTo(read);
    await h.stream.stop();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it('a second read that answers after the stream stopped is not reported', async () => {
    let answer: (value: unknown) => void = () => {};
    const read = jest.fn().mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const { h, done } = deliverTo(read);
    await jest.advanceTimersByTimeAsync(500);
    await h.stream.stop();
    answer(tx);
    await jest.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
    expect(events).toEqual([]);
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
