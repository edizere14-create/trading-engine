/**
 * Release check, end to end: a graduation the gate refuses opens no position and builds no order, and a tracked
 * wallet's later buy of it opens none either. The same buy is refused while the gate is still deciding. Boots the real
 * src/index.ts in paper mode against a stand-in RPC; no outside connection. A passing control in the same process
 * shows the refusals are not the pipeline being broken. Last, that nothing learns from a forced close.
 *
 * Part of `npm test`; on its own: npx jest tests/release-check
 */
import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { PublicKey } from '@solana/web3.js';
import WebSocket from 'ws';

const ROOT = path.resolve(__dirname, '../..');
const MIGRATION_ACCOUNT = '39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg';
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM = '11111111111111111111111111111111';
const SUPPLY = 10n ** 15n;

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const recording = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, `tests/fixtures/chain/${name}.json`), 'utf8')).result;
const mintOf = (tx: any): string => tx.meta.postTokenBalances.find((b: any) => b.mint !== WSOL).mint;

/** The same recorded creation with every wrapped SOL balance after it set to `lamports`. */
function withPoolSol(tx: any, lamports: number) {
  for (const b of tx.meta.postTokenBalances.filter((x: any) => x.mint === WSOL)) {
    b.uiTokenAmount = { ...b.uiTokenAmount, amount: String(lamports), uiAmount: lamports / 1e9, uiAmountString: String(lamports / 1e9) };
  }
  return tx;
}

// name -> recorded pool creation, share of supply held by the largest wallet
const cases = {
  concentrated: { tx: recording('pool-migratev2-v1'), share: 40n },
  dustPool: { tx: recording('pool-migratev2-v0-under-3sol'), share: 5n }, // a real pool of 0.87 SOL
  justUnder: { tx: withPoolSol(recording('pool-migrate-v0'), 2_999_000_000), share: 5n },
  control: { tx: recording('pool-migratev2-v0'), share: 20n },
  scamName: { tx: recording('pool-migrate-v1-inner'), share: 5n },
  honeypot: { tx: recording('pool-migratev2-legacy'), share: 5n },
};
type Case = keyof typeof cases;
const mints = Object.fromEntries(Object.entries(cases).map(([n, c]) => [n, mintOf(c.tx)])) as Record<Case, string>;

const listen = (server: http.Server, port: number) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve());
});

async function fakeRpc() {
  const watching: { socket: WebSocket; id: number }[] = [];
  const calls: { method: string; first: string }[] = [];
  const names = Object.keys(cases) as Case[];
  // one token account and one wallet per case, holding that case's share
  const tokenAccount = (i: number) => key(100 + i);
  const wallet = (i: number) => key(120 + i);

  const mintData = () => {
    const b = Buffer.alloc(82);
    b.writeBigUInt64LE(SUPPLY, 36);
    b[44] = 6;
    b[45] = 1; // initialised, no mint or freeze authority
    return b;
  };
  const account = (owner: string, data: unknown) => ({ owner, data, lamports: 1_000_000, executable: false, rentEpoch: 0 });
  const lookUp = (address: string, encoding: string) => {
    if (Object.values(mints).includes(address)) return account(TOKEN, [mintData().toString('base64'), 'base64']);
    const t = names.findIndex((_, i) => tokenAccount(i) === address);
    if (t >= 0 && encoding === 'jsonParsed') {
      return account(TOKEN, { program: 'spl-token', space: 165, parsed: { type: 'account', info: { owner: wallet(t), mint: mints[names[t]] } } });
    }
    if (names.some((_, i) => wallet(i) === address)) return account(SYSTEM, ['', 'base64']);
    return null;
  };

  const answer = (call: any) => {
    const base = { jsonrpc: '2.0', id: call.id };
    const context = { slot: 1 };
    calls.push({ method: call.method, first: typeof call.params?.[0] === 'string' ? call.params[0] : '' });
    if (call.method === 'getSlot') return { ...base, result: 1 };
    if (call.method === 'getTransaction') return { ...base, result: cases[call.params[0] as Case]?.tx ?? null };
    if (call.method === 'getTokenLargestAccounts') {
      const i = names.findIndex((n) => mints[n] === call.params[0]);
      const amount = String((SUPPLY * cases[names[i]].share) / 100n);
      return { ...base, result: { context, value: [{ address: tokenAccount(i), amount, decimals: 6, uiAmount: 0, uiAmountString: '0' }] } };
    }
    if (call.method === 'getAccountInfo') return { ...base, result: { context, value: lookUp(call.params[0], call.params[1]?.encoding) } };
    if (call.method === 'getMultipleAccounts') {
      return { ...base, result: { context, value: call.params[0].map((a: string) => lookUp(a, call.params[1]?.encoding)) } };
    }
    return { ...base, error: { code: -32601, message: 'not answered in this test' } };
  };

  const httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const call = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(call) ? call.map(answer) : answer(call)));
    });
  });
  const wsHttp = http.createServer();
  let port = 0;
  for (let attempt = 0; !port; attempt++) {
    await listen(httpServer, 0);
    const candidate = (httpServer.address() as AddressInfo).port;
    try {
      await listen(wsHttp, candidate + 1);
      port = candidate;
    } catch (err) {
      if (attempt > 20) throw err;
      await new Promise((r) => httpServer.close(r));
    }
  }
  let subscriptions = 0;
  const ws = new WebSocket.Server({ server: wsHttp });
  ws.on('connection', (socket: WebSocket) => {
    socket.on('message', (data: unknown) => {
      const call = JSON.parse(String(data));
      const id = ++subscriptions;
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: call.method.endsWith('Unsubscribe') ? true : id }));
      // Both the graduation stream and HybridPowerPlay watch this account.
      if (call.method === 'logsSubscribe' && call.params[0]?.mentions?.[0] === MIGRATION_ACCOUNT) watching.push({ socket, id });
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    watchers: () => watching.length,
    notify(name: Case) {
      const { meta, slot } = cases[name].tx;
      for (const { socket, id } of watching) {
        socket.send(JSON.stringify({
          jsonrpc: '2.0', method: 'logsNotification',
          params: { subscription: id, result: { context: { slot }, value: { signature: name, err: null, logs: meta.logMessages } } },
        }));
      }
    },
    async close() {
      ws.clients.forEach((c: WebSocket) => c.terminate());
      httpServer.closeAllConnections();
      await Promise.all([ws, wsHttp, httpServer].map((s) => new Promise((r) => s.close(r))));
    },
  };
}

describe('a refused graduation', () => {
  let dir: string;
  let rpc: Awaited<ReturnType<typeof fakeRpc>>;
  let child: ChildProcess;
  let output = '';

  const until = async (what: string, done: () => boolean, ms = 40_000) => {
    const deadline = Date.now() + ms;
    while (!done()) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`no ${what}:\n${output.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const lines = (message: string, mint: string) => output.split('\n').filter((l) => l.includes(message) && l.includes(mint));

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-release-'));
    fs.mkdirSync(path.join(dir, 'disk'));
    fs.writeFileSync(path.join(dir, 'disk', 'wallets.json'), JSON.stringify([
      { address: key(7), pnl30d: 0, tier: 'S', tradeCount: 10, lastActive: '2026-01-01T00:00:00.000Z' },
    ]));
    rpc = await fakeRpc();
    const system = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'];
    child = spawn(process.execPath, [
      '-r', require.resolve('ts-node/register/transpile-only'),
      '-r', path.join(__dirname, 'preload.js'),
      path.join(ROOT, 'src/index.ts'),
    ], {
      cwd: dir, // empty, so no .env file is read
      env: {
        ...Object.fromEntries(system.filter((k) => process.env[k]).map((k) => [k, process.env[k]!])),
        NODE_ENV: 'production',
        TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'),
        HELIUS_API_KEY: 'release-check',
        PRIMARY_RPC: rpc.url,
        BACKUP_RPC: rpc.url.replace('127.0.0.1', 'localhost'),
        PAPER_MODE: 'true',
        LIVE_TRADING_ARMED: 'false',
        ENABLE_LP_STREAM: 'false',
        INITIAL_CAPITAL_USD: '1000',
        MAX_TRADES_PER_DAY: '20', // production's limits, so that neither cap can be what keeps a refused token out
        MAX_CONCURRENT_POSITIONS: '5',
        DATA_DIR: path.join(dir, 'disk'),
        LOG_DIR: path.join(dir, 'logs'),
        TELEGRAM_BOT_TOKEN: '1:release-check',
        TELEGRAM_CHAT_ID: '1',
        SCAM_NAME_MINT: mints.scamName,
        HELD_QUOTE_MINT: mints.honeypot,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], // ipc: the second test injects a tracked wallet's buys
    });
    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    await until('active engine', () => output.includes('STATUS: ACTIVE'), 60_000);
    await until('both watchers of the migration account', () => rpc.watchers() >= 2);
  }, 90_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
    await rpc.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('opens no position and builds no order, while a passing one opens', async () => {
    const refused: [Case, string][] = [
      ['concentrated', 'holderConcentration'], ['dustPool', 'liquidity'], ['justUnder', 'liquidity'], ['scamName', 'scammyName'],
    ];
    for (const [name] of refused) {
      rpc.notify(name);
      await until(`refusal of ${name}`, () => lines('Graduation safety check FAILED', mints[name]).length > 0);
    }
    rpc.notify('control');
    await until('control position', () => lines('Trade OPENED', mints.control).length > 0);
    await new Promise((r) => setTimeout(r, 3_000)); // anything late from the refused ones would show by now

    for (const [name, check] of refused) {
      expect(lines('Graduation safety check FAILED', mints[name])[0]).toContain(check);
      expect(lines('Trade signal received', mints[name])).toEqual([]);
      expect(lines('TRADE OPENED', mints[name])).toEqual([]);
      expect(lines('Trade OPENED', mints[name])).toEqual([]);
    }
    expect((output.match(/Trade OPENED/g) ?? []).length).toBe(1);
    expect(output).not.toContain('signal SUPPRESSED'); // HybridPowerPlay saw the same logs and let the first entry through

    // No transaction is simulated or sent, and no swap is asked for, by any of the five.
    expect(rpc.calls.filter((c) => /simulate|send|Bundle/i.test(c.method))).toEqual([]);
    expect(output).not.toMatch(/RELEASE_HTTP \S*(\/swap\/v1\/swap|jito|bundles)/);

    // The trade handler's own safety check for the passed token is answered from the cache: one holder read, not two.
    expect(rpc.calls.filter((c) => c.method === 'getTokenLargestAccounts' && c.first === mints.control)).toHaveLength(1);
  }, 120_000);

  it('refuses a tracked wallet buying a migrated token the check has not passed', async () => {
    let slot = 1;
    const outcomes = (name: Case) => output.split('\n')
      .filter((l) => /Trade BLOCKED|Trade OPENED|DUPLICATE REJECTED/.test(l) && l.includes(mints[name]));
    /** Buy as the tracked wallet and return what the engine did with it. */
    const buy = async (name: Case) => {
      const before = outcomes(name).length;
      child.send({
        wallet: key(7), tokenCA: mints[name], action: 'BUY', amountSOL: 1, priceSOL: 1e-7, isSmartWallet: true, slot: ++slot,
      });
      await until(`outcome of the buy of ${name}`, () => outcomes(name).length > before, 10_000);
      return outcomes(name)[before];
    };
    const HELD = 'Trade BLOCKED — graduation check not passed';

    // While the check is still waiting for the sell quote, and again once it has refused.
    rpc.notify('honeypot');
    await until('the held sell quote', () => output.includes('RELEASE_HELD'));
    const whileDeciding = await buy('honeypot');
    expect(lines('Graduation safety check FAILED', mints.honeypot)).toEqual([]); // it really was still deciding
    expect(whileDeciding).toContain(HELD);
    child.send({ release: true });
    await until('refusal of honeypot', () => lines('Graduation safety check FAILED', mints.honeypot).length > 0);
    expect(lines('Graduation safety check FAILED', mints.honeypot)[0]).toContain('honeypot');

    const refused: Case[] = ['honeypot', 'dustPool', 'justUnder', 'scamName'];
    for (const name of refused) expect([name, await buy(name)]).toEqual([name, expect.stringContaining(HELD)]);
    // Concentration never gets that far: the trade handler's own check refuses it first.
    expect(await buy('concentrated')).toContain('Trade BLOCKED by safety');
    for (const name of [...refused, 'concentrated' as Case]) expect(lines('Trade OPENED', mints[name])).toEqual([]);

    // The same holds for a signal that does not come from a copied wallet, as the other signal sources raise.
    const before = outcomes('dustPool').length;
    child.send({ signal: {
      tokenCA: mints.dustPool, source: 'AUTONOMOUS', triggerWallet: key(7), walletTier: 'S', walletPnL30d: 0, convictionSOL: 1,
      clusterWallets: [], clusterSize: 1, totalClusterSOL: 1, entryPriceSOL: 1e-7, slot: ++slot, score: 9, confidence: 1,
    } });
    await until('outcome of the other signal', () => outcomes('dustPool').length > before, 10_000);
    expect(outcomes('dustPool')[before]).toContain(HELD);
    expect(lines('Trade OPENED', mints.dustPool)).toEqual([]);

    // A token that passed is not held back: the buy reaches the position manager, which already has it open.
    expect(await buy('control')).toContain('DUPLICATE REJECTED');
    expect((output.match(/Trade OPENED/g) ?? []).length).toBe(1);
    expect(rpc.calls.filter((c) => /simulate|send|Bundle/i.test(c.method))).toEqual([]);
    expect(output).not.toMatch(/RELEASE_HTTP \S*(\/swap\/v1\/swap|jito|bundles)/);
  }, 90_000);

  it('trains nothing and promotes no wallet on a forced close', async () => {
    const recorded = () => output.split('\n').filter((l) => l.includes('PAPER TRADES:')).length;
    const learned = () => (output.match(/RELEASE_LEARNED \w+/g) ?? []).map((l) => l.split(' ')[1]).sort();
    let n = 0;
    /** Hand the engine a closed position and return what learned from it. */
    const close = async (exitReason: string, entryPriceSOL: number) => {
      const [trades, before] = [recorded(), learned().length];
      child.send({ close: {
        id: `closed-${++n}`, mode: 'PAPER', tokenCA: key(9), exitReason, entryPriceSOL, lastPriceSOL: entryPriceSOL,
        sizeUSD: 50, realizedMultiple: 1.5, realizedPnLSOL: 0.1, outcome: 'WIN', stopLossPct: 0.4, maxHoldMs: 180_000,
        sourceWallets: [key(7)],
      } });
      await until(`record of ${exitReason}`, () => recorded() > trades, 10_000);
      return learned().slice(before);
    };
    expect(await close('EMERGENCY: halt', 4e-7)).toEqual([]);
    expect(await close('STALE_EXIT (no price data for 61s)', 4e-7)).toEqual([]);
    expect(await close('MAX_HOLD (held 181s)', 0)).toEqual([]);
    // The control: a close the strategy chose is learned from by both.
    expect(await close('TRAILING_STOP (peak 2.00x)', 4e-7)).toEqual(['OnlineLearner', 'SmartMoneyTracker']);
  }, 60_000);
});
