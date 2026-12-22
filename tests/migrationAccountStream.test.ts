/**
 * Integration-style tests for MigrationAccountStream.
 *
 * Mocks connection.onLogs + connection.getTransaction to deliver a recorded transaction and verifies
 * bus emission behaviour. The rule for what counts as a graduation is covered in graduationRule.test.ts.
 */

import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { Connection, Logs, Context, VersionedTransactionResponse } from '@solana/web3.js';
import { MigrationAccountStream } from '../src/ingestion/migrationAccountStream';
import { bus } from '../src/core/eventBus';
import { PumpSwapGraduationEvent } from '../src/core/types';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const MIGRATE_LOG = 'Program log: Instruction: MigrateV2';
const PUMP        = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

const RECORDING = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'chain', 'pool-migratev2-v0.json'), 'utf8'));
const TOKEN_CA  = 'J1QNV21qzdFL3xrpfH35caMtW51RTK6crWZHvUGFpump';
const POOL_ADDR = '5CF3QPX5ck1am9rM4g6RuPmYSu4eQa3HGGzMPHbivns8';
const FEE_PAYER = RECORDING.result.transaction.message.accountKeys[0];

/** The recording as web3.js decodes it. */
let recorded: VersionedTransactionResponse;
beforeAll(async () => {
  const connection = new Connection('http://127.0.0.1:1', {
    fetch: (async (_url: unknown, init: { body: string }) =>
      new Response(JSON.stringify({ ...RECORDING, id: JSON.parse(init.body).id }), { status: 200 })) as never,
  });
  recorded = (await connection.getTransaction('recorded', { maxSupportedTransactionVersion: 1 }))!;
});

function makeLogs(sig: string, withMigrateLog = true, hasErr = false): Logs {
  return {
    signature: sig,
    err: hasErr ? new Error('tx failed') : null,
    logs: [`Program ${PUMP} invoke [1]`, withMigrateLog ? MIGRATE_LOG : 'Program log: Instruction: SomethingElse'],
  };
}

const MOCK_CTX: Context = { slot: 416647963 };

// ── Connection mock factory ───────────────────────────────────────────────────

type LogsCallback = (logs: Logs, ctx: Context) => void;

function makeConnection(txToReturn: VersionedTransactionResponse | null = recorded): {
  conn: Connection;
  triggerLogs: (logs: Logs) => void;
} {
  let capturedCallback: LogsCallback | null = null;

  const conn = {
    onLogs: jest.fn().mockImplementation((_acct: unknown, cb: LogsCallback) => {
      capturedCallback = cb;
      return 1;
    }),
    removeOnLogsListener: jest.fn().mockResolvedValue(undefined),
    getSlot: jest.fn().mockResolvedValue(416647963),
    getTransaction: jest.fn().mockResolvedValue(txToReturn),
  } as unknown as Connection;

  return {
    conn,
    triggerLogs: (logs: Logs) => {
      if (!capturedCallback) throw new Error('No logs callback registered — did you call start()?');
      capturedCallback(logs, MOCK_CTX);
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('MigrationAccountStream', () => {
  let stream: MigrationAccountStream;

  // Silence logger output during tests
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  afterEach(async () => {
    await stream?.stop();
    // Remove all pool:graduated listeners added during tests
    bus.removeAllListeners('pool:graduated');
    jest.clearAllMocks();
  });

  it('emits pool:graduated with correct fields on a valid migration log', async () => {
    const { conn, triggerLogs } = makeConnection();
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-001'));
    // Let the async handleLogs settle
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(1);
    expect(received[0].signature).toBe('sig-001');
    expect(received[0].tokenCA).toBe(TOKEN_CA);
    expect(received[0].poolAddress).toBe(POOL_ADDR);
    expect(received[0].deployer).toBe(FEE_PAYER);
    expect(received[0].initialLiquiditySOL).toBeCloseTo(67.405854762, 9);
    expect(received[0].slot).toBe(416647963);
    expect(typeof received[0].detectedAt).toBe('number');
  });

  it('does NOT emit for the same signature within TTL (sig dedup)', async () => {
    const { conn, triggerLogs } = makeConnection();
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-dup'));
    await new Promise((r) => setImmediate(r));
    triggerLogs(makeLogs('sig-dup'));
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(1);
  });

  it('does NOT emit the same tokenCA again at a different signature', async () => {
    const { conn, triggerLogs } = makeConnection();
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-first'));
    await new Promise((r) => setImmediate(r));
    triggerLogs(makeLogs('sig-second')); // different sig, same tokenCA in tx
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(1);
    expect(received[0].signature).toBe('sig-first');
  });

  it('does NOT emit when log does not contain a migrate instruction', async () => {
    const { conn, triggerLogs } = makeConnection();
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-no-migrate', false /* no migrate log */));
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(0);
  });

  it('does NOT emit when logs.err is set', async () => {
    const { conn, triggerLogs } = makeConnection();
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-err', true, true /* err set */));
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(0);
  });

  it('does NOT emit when getTransaction returns null', async () => {
    const { conn, triggerLogs } = makeConnection(null /* tx = null */);
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-no-tx'));
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(0);
  });

  it('does NOT emit when the transaction shows no SOL balance for the pool vault', async () => {
    const badTx = {
      ...recorded,
      meta: { ...recorded.meta!, postTokenBalances: [] },
    } as VersionedTransactionResponse;

    const { conn, triggerLogs } = makeConnection(badTx);
    stream = new MigrationAccountStream(conn);
    await stream.start();

    const received: PumpSwapGraduationEvent[] = [];
    bus.on('pool:graduated', (e) => received.push(e));

    triggerLogs(makeLogs('sig-bad-parse'));
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(0);
  });
});
