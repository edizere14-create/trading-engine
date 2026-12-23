// Preloaded into an engine booted by a test: only loopback connections are allowed, and the two HTTP
// services that boot needs (a SOL price and Telegram) are answered in-process.
'use strict';
const net = require('net');
const axios = require('axios');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' ? first : { port: first, host: args[1], path: typeof first === 'string' ? first : undefined };
  const host = typeof options.host === 'string' ? options.host : 'localhost';
  if (options.path || LOOPBACK.has(host)) return connect.apply(this, args);
  process.stdout.write(`SMOKE_BLOCKED ${host}\n`);
  process.nextTick(() => this.destroy(new Error('network blocked in this test')));
  return this;
};

const SOL = 'So11111111111111111111111111111111111111112';
axios.defaults.adapter = async (config) => {
  const reply = (data) => ({ data, status: 200, statusText: 'OK', headers: {}, config, request: {} });
  if (config.url.startsWith('https://api.dexscreener.com/')) {
    return reply({ pairs: [{ chainId: 'solana', baseToken: { address: SOL }, quoteToken: { symbol: 'USDC' }, priceUsd: '150' }] });
  }
  if (config.url.startsWith('https://api.telegram.org/')) {
    process.stdout.write(`SMOKE_TELEGRAM ${JSON.stringify(JSON.parse(config.data).text)}\n`);
    return reply({ ok: true });
  }
  throw new Error('network blocked in this test');
};
