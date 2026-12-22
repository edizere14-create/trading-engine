/**
 * The six transaction reads, each run through the engine's own parser on recorded mainnet replies:
 * two version 0 and nine version 1. The fake RPC applies the server's version rule, so a read that does
 * not allow version 1 is refused here as it is on the network. No network.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import bs58 from 'bs58';
import { createHash } from 'crypto';
import { Connection } from '@solana/web3.js';
import { bus } from '../src/core/eventBus';
import { MigrationAccountStream } from '../src/ingestion/migrationAccountStream';
import { SmartWalletStream } from '../src/ingestion/smartWalletStream';
import { LPCreationStream } from '../src/ingestion/lpCreationStream';
import { DeployerIntelligence } from '../src/intelligence/deployerIntelligence';
import { ExecutionEngine } from '../src/execution/executionEngine';

jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const WSOL = 'So11111111111111111111111111111111111111112';
const V0 = ['v0-01', 'v0-02'];
const V1 = Array.from({ length: 9 }, (_, i) => `v1-0${i + 1}`);
const ALL = [...V0, ...V1];

const load = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'rpc', name), 'utf8'));
type Balance = { accountIndex: number; mint: string; owner: string; uiTokenAmount: { amount: string; uiAmount: number | null } };

/** What a recorded transaction says, read straight from the plain reply (not from any engine parser). */
function facts(name: string) {
  const r = load(`${name}.json`).result;
  const loaded = r.meta.loadedAddresses ?? { writable: [], readonly: [] };
  const keys: string[] = [...r.transaction.message.accountKeys, ...loaded.writable, ...loaded.readonly];
  const solDelta = (address: string) => {
    const i = keys.indexOf(address);
    return (r.meta.postBalances[i] - r.meta.preBalances[i]) / 1e9;
  };
  const tokenDeltas = new Map<string, bigint>();
  for (const [list, sign] of [[r.meta.preTokenBalances, -1n], [r.meta.postTokenBalances, 1n]] as Array<[Balance[], bigint]>) {
    for (const b of list) {
      if (b.mint !== WSOL) tokenDeltas.set(b.owner, (tokenDeltas.get(b.owner) ?? 0n) + sign * BigInt(b.uiTokenAmount.amount));
    }
  }
  const byDelta = [...tokenDeltas].sort((a, b) => (a[1] < b[1] ? -1 : 1));
  const disc = createHash('sha256').update('global:create_pool').digest().subarray(0, 8);
  const create = (r.meta.innerInstructions as Array<{ instructions: Array<{ programIdIndex: number; data: string; accounts: number[] }> }>)
    .flatMap((g) => g.instructions)
    .find((ix) => keys[ix.programIdIndex] === AMM && Buffer.from(bs58.decode(ix.data)).subarray(0, 8).equals(disc))!;
  return {
    version: r.version as 0 | 1,
    signature: r.transaction.signatures[0] as string,
    slot: r.slot as number,
    logs: r.meta.logMessages as string[],
    fee: r.meta.fee as number,
    feePayer: keys[0],
    signers: keys.slice(0, r.transaction.message.header.numRequiredSignatures),
    solDelta,
    /** Account whose tokens went down the most (the bonding curve), and the one that gained the most (the new pool). */
    source: byDelta[0][0],
    receiver: byDelta[byDelta.length - 1][0],
    tokenDelta: (owner: string) => tokenDeltas.get(owner) ?? 0n,
    pool: keys[create.accounts[0]],
    mint: keys[create.accounts[3]],
    poolSol: (r.meta.postTokenBalances as Balance[]).find((b) => b.accountIndex === create.accounts[10])!.uiTokenAmount.uiAmount!,
  };
}

/** A real Connection whose RPC answers with `reply`, or refuses it under the server's version rule. */
function rpc(reply: { result: { version?: number | string } | null }, asked: unknown[] = []) {
  return new Connection('http://127.0.0.1:1', {
    fetch: (async (_url: unknown, init: { body: string }) => {
      const request = JSON.parse(init.body);
      const allowed = request.params[1]?.maxSupportedTransactionVersion;
      asked.push(allowed);
      const version = reply.result?.version;
      const refused = typeof version === 'number' && !(typeof allowed === 'number' && version <= allowed);
      const body = refused
        ? { jsonrpc: '2.0', id: request.id, error: { code: -32015, message: `Transaction version (${version}) is not supported by the requesting client.` } }
        : { ...reply, jsonrpc: '2.0', id: request.id };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never,
  });
}
const nothing = () => rpc({ result: null });

describe('1. migration stream: getTransaction', () => {
  async function run(name: string) {
    const f = facts(name);
    const asked: unknown[] = [];
    const events: Array<Record<string, unknown>> = [];
    const listen = (e: unknown) => events.push(e as Record<string, unknown>);
    bus.on('pool:graduated', listen);
    try {
      const stream = new MigrationAccountStream(rpc(load(`${name}.json`), asked));
      await (stream as any).handleLogs({ signature: f.signature, err: null, logs: f.logs }, { slot: f.slot });
    } finally {
      bus.off('pool:graduated', listen);
    }
    return { f, asked, events };
  }

  it.each(['v0-01', ...V1])('%s: reports the pool the transaction created', async (name) => {
    const { f, asked, events } = await run(name);
    expect(asked).toEqual([1]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tokenCA: f.mint, poolAddress: f.pool, initialLiquiditySOL: f.poolSol, deployer: f.feePayer, signature: f.signature, slot: f.slot,
    });
  });

  it('v0-02 (MigrateV2) is dropped by the log filter before any read, as before', async () => {
    const { asked, events } = await run('v0-02');
    expect(asked).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe('2. wallet stream: getParsedTransaction', () => {
  const BUYER = '3Qh1P'; // in every version 1 recording, an account that pays SOL and receives the token
  async function run(name: string, wallet: string) {
    const f = facts(name);
    const asked: unknown[] = [];
    const registry: any = { getWalletStats: () => ({ pnl30d: 0 }), getAll: () => [] };
    const stream = new SmartWalletStream(rpc(load(`${name}.parsed.json`), asked), registry);
    const outcome: { nullReason?: string } = {};
    const event = await (stream as any).parseSwap(f.signature, f.slot, wallet, outcome);
    expect(asked).toEqual([1]);
    return { f, event, outcome };
  }

  it.each(ALL)('%s: the account that only paid the fee is not a swap', async (name) => {
    const { event, outcome } = await run(name, facts(name).feePayer);
    expect(event).toBeNull();
    expect(outcome.nullReason).toBe('no_token_balance');
  });

  it.each(ALL)('%s: the account that gave up the tokens reads as a SELL with its SOL change', async (name) => {
    const f = facts(name);
    const { event } = await run(name, f.source);
    expect(event).toMatchObject({ action: 'SELL', tokenCA: f.mint, amountTokens: -f.tokenDelta(f.source) });
    expect(event.amountSOL).toBeCloseTo(Math.abs(f.solDelta(f.source)), 9);
  });

  it.each(V1)('%s: a buyer in the same transaction reads as a BUY', async (name) => {
    const buyer = load(`${name}.json`).result.transaction.message.accountKeys.find((k: string) => k.startsWith(BUYER));
    const f = facts(name);
    const { event } = await run(name, buyer);
    expect(event).toMatchObject({ action: 'BUY', tokenCA: f.mint, amountTokens: f.tokenDelta(buyer) });
    expect(event.amountSOL).toBeCloseTo(-f.solDelta(buyer), 9);
    expect(event.amountSOL).toBeCloseTo(0.1024, 3);
  });
});

describe('3. pool-creation stream: getParsedTransaction', () => {
  it.each(ALL)('%s: token, fee payer, and the fee payer\'s SOL change as "liquidity"', async (name) => {
    const f = facts(name);
    const asked: unknown[] = [];
    const stream = new LPCreationStream(rpc(load(`${name}.parsed.json`), asked));
    const event = await (stream as any).parsePoolCreation(f.signature, f.slot, 'test');
    expect(asked).toEqual([1]);
    expect(event).toMatchObject({ tokenCA: f.mint, deployer: f.feePayer, poolAddress: '' });
    expect(event.initialLiquiditySOL).toBeCloseTo(Math.abs(f.solDelta(f.feePayer)), 9);
    // Current behaviour, not a correct one: this is not the pool's liquidity, on any version.
    expect(event.initialLiquiditySOL).toBeLessThan(0.01);
    expect(f.poolSol).toBeGreaterThan(event.initialLiquiditySOL * 10);
    if (f.version === 1) expect(event.initialLiquiditySOL).toBe(0);
  });
});

describe('4. deployer intelligence: getParsedTransaction', () => {
  async function funders(name: string, deployer: string): Promise<string[]> {
    const asked: unknown[] = [];
    const file = path.join(os.tmpdir(), 'versioned-reads-unused.json');
    const intel = new DeployerIntelligence(rpc(load(`${name}.parsed.json`), asked), file);
    const found = await (intel as any).analyzeFundingSources(deployer, [{ signature: facts(name).signature }]);
    expect(asked).toEqual([1]);
    return [...found];
  }

  it.each(ALL)('%s: every signer other than the deployer is counted as a funder', async (name) => {
    const f = facts(name);
    expect(f.signers).toHaveLength(f.version === 1 ? 2 : 1);
    expect(await funders(name, f.source)).toEqual(f.signers);
    expect(await funders(name, f.feePayer)).toEqual(f.signers.slice(1));
  });
});

describe.each(['primary', 'backup'])('fill check, %s connection: getParsedTransaction', (which) => {
  async function verify(name: string, wallet: string, side: 'BUY' | 'SELL') {
    const f = facts(name);
    const asked: unknown[] = [];
    const answering = rpc(load(`${name}.parsed.json`), asked);
    const [primary, backup] = which === 'primary' ? [answering, nothing()] : [nothing(), answering];
    const engine = new ExecutionEngine(primary, backup, undefined, { txFetchTimeoutMs: 2_000 });
    const result = await (engine as any).verifyFill({
      txSignature: f.signature, side, walletAddress: wallet, outputMint: f.mint,
      expectedOutAmount: Number(f.tokenDelta(wallet)), expectedInSOL: 1,
    });
    expect(asked).toEqual([1]);
    return { f, result };
  }

  it.each(ALL)('%s: BUY amounts for the account that received the tokens', async (name) => {
    const f = facts(name);
    const { result } = await verify(name, f.receiver, 'BUY');
    expect(result).toMatchObject({ verified: true, actualOutAmount: Number(f.tokenDelta(f.receiver)), fillRatio: 1, feeSOL: f.fee / 1e9 });
    // that account gained a little SOL (rent), so nothing counts as spent
    expect(result.executedPriceSOL).toBe(0);
  });

  it.each(V1)('%s: BUY for the buyer in the same transaction counts the SOL spent', async (name) => {
    const buyer = load(`${name}.json`).result.transaction.message.accountKeys.find((k: string) => k.startsWith('3Qh1P'));
    const f = facts(name);
    const { result } = await verify(name, buyer, 'BUY');
    const out = Number(f.tokenDelta(buyer));
    expect(result).toMatchObject({ verified: true, actualOutAmount: out, fillRatio: 1 });
    expect(result.executedPriceSOL * out).toBeCloseTo(-f.solDelta(buyer), 9);
  });

  it.each(ALL)('%s: SELL proceeds are that account\'s SOL gain', async (name) => {
    const f = facts(name);
    const { result } = await verify(name, f.receiver, 'SELL');
    expect(result).toMatchObject({ verified: true, actualOutAmount: Math.round(f.solDelta(f.receiver) * 1e9), feeSOL: f.fee / 1e9 });
  });
});

describe('version 1 compute settings', () => {
  it.each(V1)('%s: no ComputeBudget instruction; the settings are in the message config', (name) => {
    const r = load(`${name}.json`).result;
    const keys: string[] = r.transaction.message.accountKeys;
    const all = [...r.transaction.message.instructions, ...r.meta.innerInstructions.flatMap((g: any) => g.instructions)];
    expect(all.filter((ix: any) => keys[ix.programIdIndex].startsWith('ComputeBudget'))).toEqual([]);
    expect(r.transaction.message.transactionConfig).toMatchObject({ computeUnitLimit: 510000, priorityFee: 150001 });
    expect(load(`${name}.parsed.json`).result.transaction.message.transactionConfig).toEqual(r.transaction.message.transactionConfig);
  });
});
