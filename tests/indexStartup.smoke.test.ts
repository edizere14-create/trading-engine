/**
 * Boots src/index.ts in a child process against a local stand-in for the RPC, to check the startup lines
 * that hand the graduation stream its record file and its alert. No outside connection is made: see
 * helpers/offlinePreload.js. The child runs from an empty directory, so it reads no .env file.
 */
import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { PublicKey } from '@solana/web3.js';
// ws is installed by @solana/web3.js (through rpc-websockets); package.json does not declare it.
import WebSocket from 'ws';

const ROOT = path.resolve(__dirname, '..');
const MIGRATION_ACCOUNT = '39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg';
const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const MINT = 'J1QNV21qzdFL3xrpfH35caMtW51RTK6crWZHvUGFpump';
const SECOND_MINT = 'J3U8hN3w8oKSdrat632o2ZVEcmoyPYpqFxcAnC59pump';
const OTHER_CREATOR = new PublicKey(new Uint8Array(32).fill(7)).toBase58();

const recording = (name = 'pool-migratev2-v0') => JSON.parse(fs.readFileSync(path.join(__dirname, `fixtures/chain/${name}.json`), 'utf8'));

/** The same creation with another account in place of pump's pool-authority. */
function withOtherCreator() {
  const reply = recording();
  const [authority] = PublicKey.findProgramAddressSync([Buffer.from('pool-authority'), new PublicKey(MINT).toBuffer()], PUMP);
  const { accountKeys } = reply.result.transaction.message;
  const at = accountKeys.indexOf(authority.toBase58());
  expect(at).toBeGreaterThanOrEqual(0);
  accountKeys[at] = OTHER_CREATOR;
  return reply;
}

const transactions: Record<string, any> = {
  created: recording(), refused: withOtherCreator(), second: recording('pool-migratev2-v1'),
};

const listen = (server: http.Server, port: number) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve());
});

/** HTTP and, one port up as web3.js expects, WebSocket. */
async function fakeRpc() {
  // More than one part of the engine watches the migration account; like the real RPC, tell all of them.
  const watching: { socket: WebSocket; id: number }[] = [];

  const answer = (call: any) => {
    const base = { jsonrpc: '2.0', id: call.id };
    if (call.method === 'getSlot') return { ...base, result: 1 };
    if (call.method === 'getTransaction') return { ...base, result: transactions[call.params[0]]?.result ?? null };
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
      if (call.method === 'logsSubscribe' && call.params[0]?.mentions?.[0] === MIGRATION_ACCOUNT) watching.push({ socket, id });
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    forget: () => { watching.length = 0; },
    notify(signature: string) {
      const { meta, slot } = transactions[signature].result;
      for (const { socket, id } of watching) {
        socket.send(JSON.stringify({
          jsonrpc: '2.0', method: 'logsNotification',
          params: { subscription: id, result: { context: { slot }, value: { signature, err: null, logs: meta.logMessages } } },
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

function bootEngine(dir: string, rpcUrl: string) {
  const system = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'];
  const child: ChildProcess = spawn(process.execPath, [
    '-r', require.resolve('ts-node/register/transpile-only'),
    '-r', path.join(__dirname, 'helpers/offlinePreload.js'),
    path.join(ROOT, 'src/index.ts'),
  ], {
    cwd: dir,
    env: {
      ...Object.fromEntries(system.filter((k) => process.env[k]).map((k) => [k, process.env[k]!])),
      NODE_ENV: 'production',
      TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json'),
      HELIUS_API_KEY: 'smoke-test',
      PRIMARY_RPC: rpcUrl,
      // Config insists on a second host; this is the same server under its other name.
      BACKUP_RPC: rpcUrl.replace('127.0.0.1', 'localhost'),
      PAPER_MODE: 'true',
      LIVE_TRADING_ARMED: 'false',
      ENABLE_LP_STREAM: 'false',
      INITIAL_CAPITAL_USD: '1000',
      DATA_DIR: path.join(dir, 'disk'), // not ./data: only the configured directory will do
      LOG_DIR: path.join(dir, 'logs'),
      TELEGRAM_BOT_TOKEN: '1:smoke-test',
      TELEGRAM_CHAT_ID: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));

  return {
    output: () => output,
    async until(what: string, done: () => boolean, ms = 40_000) {
      const deadline = Date.now() + ms;
      while (!done()) {
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`no ${what}:\n${output.slice(-3000)}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    },
  };
}

describe('engine startup', () => {
  let dir: string;
  let rpc: Awaited<ReturnType<typeof fakeRpc>>;
  let engine: ReturnType<typeof bootEngine> | null = null;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-smoke-'));
    fs.mkdirSync(path.join(dir, 'disk'));
    fs.writeFileSync(path.join(dir, 'disk', 'wallets.json'), JSON.stringify([
      { address: OTHER_CREATOR, pnl30d: 0, tier: 'B', tradeCount: 10, lastActive: '2026-01-01T00:00:00.000Z' },
    ]));
    rpc = await fakeRpc();
  });

  afterAll(async () => {
    await engine?.stop();
    await rpc.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('records graduations in DATA_DIR, keeps them across a restart and sends the alert to Telegram', async () => {
    const record = () => {
      const file = path.join(dir, 'disk', 'graduated_mints.txt');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    };
    const detected = (mint: string) => new RegExp(`PumpSwap graduation detected.*${mint}`).test(engine!.output());
    /** 'STATUS: ACTIVE' follows the stream's start; the pause lets its subscription reach the server. */
    const boot = async () => {
      engine = bootEngine(dir, rpc.url);
      await engine.until('active engine', () => engine!.output().includes('STATUS: ACTIVE'));
      await new Promise((r) => setTimeout(r, 1_500));
    };

    await boot();
    rpc.notify('created');
    await engine!.until('graduation', () => detected(MINT));
    expect(record()).toBe(`${MINT}\n`);

    rpc.notify('refused');
    await engine!.until('alert', () => /SMOKE_TELEGRAM .*not pump's pool-authority/.test(engine!.output()));
    await engine!.stop();

    rpc.forget();
    await boot();
    rpc.notify('created');
    rpc.notify('second');
    await engine!.until('second graduation', () => detected(SECOND_MINT));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(detected(MINT)).toBe(false);
    expect(record()).toBe(`${MINT}\n${SECOND_MINT}\n`);
  }, 90_000);
});
