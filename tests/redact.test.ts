import {
  clearRegisteredSecrets,
  registerSecret,
  registerUrlSecrets,
  scrubDeep,
  scrubSecrets,
} from '../src/core/redact';

// Fake credentials built for these tests; none is real.
const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const KEY = '11111111-2222-3333-4444-555555555555';

beforeEach(() => clearRegisteredSecrets());

describe('api-key query parameters (unchanged behaviour)', () => {
  it('masks api-key and api_key values', () => {
    expect(scrubSecrets(`https://mainnet.helius-rpc.com/?api-key=${KEY}`)).toBe(
      'https://mainnet.helius-rpc.com/?api-key=REDACTED',
    );
    expect(scrubSecrets(`x?a=1&API_KEY=${KEY}&b=2`)).toBe('x?a=1&API_KEY=REDACTED&b=2');
  });
});

describe('path tokens on RPC provider hosts', () => {
  it('masks the QuickNode token (the leak seen in the wallet-stream failover line)', () => {
    const line = `endpoint https://delicate-dimensional-laurel.solana-mainnet.quiknode.pro/${TOKEN}/ role backup`;
    const out = scrubSecrets(line);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain('https://delicate-dimensional-laurel.solana-mainnet.quiknode.pro/REDACTED/ role backup');
  });

  it('masks a wss URL and a key after a version segment', () => {
    expect(scrubSecrets(`wss://x.solana-mainnet.quiknode.pro/${TOKEN}/`)).toBe('wss://x.solana-mainnet.quiknode.pro/REDACTED/');
    expect(scrubSecrets(`https://solana-mainnet.g.alchemy.com/v2/${TOKEN}`)).toBe(
      'https://solana-mainnet.g.alchemy.com/v2/REDACTED',
    );
  });

  it('masks user:password@ on a provider host', () => {
    expect(scrubSecrets('https://user:hunter2hunter2@rpc.ankr.com/solana')).toBe('https://REDACTED@rpc.ankr.com/solana');
  });

  it('leaves short paths and non-provider hosts alone (explorer and DexScreener URLs carry addresses)', () => {
    const dex = 'https://api.dexscreener.com/tokens/v1/solana/72jjQcoN8ki8MtT3p4X186wkAqkGhpzGbjnhMeqNpump';
    expect(scrubSecrets(dex)).toBe(dex);
    const solscan = `https://solscan.io/tx/${TOKEN}${TOKEN}`;
    expect(scrubSecrets(solscan)).toBe(solscan);
    const quick = 'https://x.solana-mainnet.quiknode.pro/health';
    expect(scrubSecrets(quick)).toBe(quick);
  });

  it('keeps a plain sentence untouched', () => {
    const s = 'Graduation safety check FAILED reason LIQUIDITY_INSUFFICIENT — 0.21 SOL below 3.0 SOL minimum';
    expect(scrubSecrets(s)).toBe(s);
  });
});

describe('registered secrets', () => {
  it('masks a registered path token even with no URL around it, e.g. in an error message', () => {
    registerUrlSecrets(`https://some-new-provider.example/${TOKEN}/`);
    expect(scrubSecrets(`fetch failed for token ${TOKEN}: 401`)).toBe('fetch failed for token REDACTED: 401');
  });

  it('registers key-like query values and the userinfo password', () => {
    registerUrlSecrets(`https://h.example/x?token=${KEY}&page=1`);
    expect(scrubSecrets(`got ${KEY} back`)).toBe('got REDACTED back');
    registerUrlSecrets('https://user:p4ssw0rd-p4ssw0rd@h.example/');
    expect(scrubSecrets('pw p4ssw0rd-p4ssw0rd')).toBe('pw REDACTED');
  });

  it('does not register ordinary query values or short strings', () => {
    registerUrlSecrets('https://h.example/short/x?page=1&limit=100000000000000000');
    registerSecret('short');
    expect(scrubSecrets('short page=1 limit 100000000000000000 /short/x')).toBe(
      'short page=1 limit 100000000000000000 /short/x',
    );
  });

  it('masks the longest secret first when one contains another', () => {
    registerSecret('abcdefghijklmnop');
    registerSecret('abcdefghijklmnopqrstuvwxyz');
    expect(scrubSecrets('k=abcdefghijklmnopqrstuvwxyz')).toBe('k=REDACTED');
  });

  it('ignores an invalid URL and undefined', () => {
    expect(() => {
      registerUrlSecrets('not a url');
      registerUrlSecrets(undefined);
      registerSecret(undefined);
    }).not.toThrow();
  });
});

describe('scrubDeep', () => {
  it('scrubs nested objects and arrays without mutating the input', () => {
    const input = { a: [`https://x.solana-mainnet.quiknode.pro/${TOKEN}/`], b: { c: 3, d: `?api-key=${KEY}` } };
    const out = scrubDeep(input) as typeof input;
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(JSON.stringify(out)).not.toContain(KEY);
    expect(out.b.c).toBe(3);
    expect(input.a[0]).toContain(TOKEN);
  });
});
