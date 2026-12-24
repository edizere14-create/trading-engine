// Preloaded into the engine under test: loopback connections only; the HTTP services it needs are answered in-process.
// Every HTTP request it makes is printed (host and path only), so the test can check that no swap is asked for.
'use strict';
const net = require('net');
const path = require('path');
const axios = require(require.resolve('axios', { paths: [path.resolve(__dirname, '../..')] }));

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' ? first : { port: first, host: args[1], path: typeof first === 'string' ? first : undefined };
  const host = typeof options.host === 'string' ? options.host : 'localhost';
  if (options.path || LOOPBACK.has(host)) return connect.apply(this, args);
  process.stdout.write(`RELEASE_BLOCKED ${host}\n`);
  process.nextTick(() => this.destroy(new Error('network blocked in this test')));
  return this;
};

// The test can hold one mint's sell quote open, so that its safety check is still running while something else happens.
let release;
const released = new Promise((resolve) => (release = resolve));

const SOL = 'So11111111111111111111111111111111111111112';
axios.defaults.adapter = async (config) => {
  const url = new URL(config.url, config.baseURL);
  process.stdout.write(`RELEASE_HTTP ${url.host}${url.pathname}\n`);
  const reply = (data) => ({ data, status: 200, statusText: 'OK', headers: {}, config, request: {} });
  if (url.pathname.endsWith('/swap/v1/quote')) {
    if (config.params?.inputMint !== process.env.HELD_QUOTE_MINT) return reply({ priceImpactPct: '0.01' });
    process.stdout.write('RELEASE_HELD quote\n');
    await released;
    return reply({ priceImpactPct: '99' }); // a token that cannot really be sold
  }
  if (url.host === 'api.dexscreener.com' && url.pathname.startsWith('/latest')) {
    return reply({ pairs: [{ chainId: 'solana', baseToken: { address: SOL }, quoteToken: { symbol: 'USDC' }, priceUsd: '150' }] });
  }
  if (url.host === 'api.dexscreener.com') return reply([]);
  if (url.host === 'api.telegram.org') return reply({ ok: true });
  throw new Error('network blocked in this test');
};

// The token name lookup goes through fetch. One mint is given a name the filter refuses.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? input.href);
  if (!url.hostname.endsWith('helius-rpc.com')) return realFetch(input, init);
  const call = JSON.parse(init.body);
  process.stdout.write(`RELEASE_HTTP ${url.host} ${call.method}\n`);
  const name = call.params?.id === process.env.SCAM_NAME_MINT ? 'scam token' : 'ordinary';
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { content: { metadata: { name } } } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
};

// Say when the engine learns from a closed position, so that the test can tell which closes it learns from.
let watching = false;
function watchLearning() {
  if (watching) return;
  watching = true;
  for (const [file, name, method] of [
    ['ml/onlineLearner', 'OnlineLearner', 'update'],
    ['intelligence/smartMoneyTracker', 'SmartMoneyTracker', 'updateWalletPerformance'],
  ]) {
    const proto = require(path.resolve(__dirname, '../../src', file))[name].prototype;
    const real = proto[method];
    proto[method] = function (...args) {
      process.stdout.write(`RELEASE_LEARNED ${name}\n`);
      return real.apply(this, args);
    };
  }
}

// The test hands the engine a tracked wallet's buy or another source's trade signal, or lets the held quote go, over the IPC channel.
process.on('message', (m) => {
  if (m.release) return release();
  const { bus } = require(path.resolve(__dirname, '../../src/core/eventBus'));
  if (m.close) {
    watchLearning();
    return bus.emit('position:closed', { ...m.close, entryTimestamp: new Date() });
  }
  if (m.signal) return bus.emit('trade:signal', { ...m.signal, timestamp: new Date() });
  bus.emit('swap:detected', { ...m, timestamp: new Date() });
});
