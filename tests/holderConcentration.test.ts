import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { MintLayout } from '@solana/spl-token';
import {
  ACCOUNT_LOOKUP_CHUNK,
  BURN_OWNERS,
  POOL_PROGRAM_IDS,
  getTopWalletHolder,
  isExcludedHolder,
  pickTopHolder,
  summariseHolders,
} from '../src/safety/holderConcentration';
import { TokenSafetyChecker } from '../src/safety/tokenSafetyChecker';
import { logger } from '../src/core/logger';

jest.mock('../src/core/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const PUMPSWAP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const SYSTEM = '11111111111111111111111111111111';
const SUPPLY = 1_000_000n;

const acc = (amount: number, owner: string, ownerProgram?: string) => ({
  amount: String(amount),
  owner,
  ownerProgram,
});

describe('summariseHolders', () => {
  it('describes up to the limit, marks excluded owners and names a missing owner account', () => {
    const rows = summariseHolders(
      [acc(750_000, 'pool', PUMPSWAP), acc(120_000, 'w', SYSTEM), acc(50_000, 'ghost', undefined), acc(1, 'x', SYSTEM)],
      SUPPLY,
      3,
    );
    expect(rows).toEqual([
      { owner: 'pool', ownerProgram: PUMPSWAP, pct: 0.75, excluded: true },
      { owner: 'w', ownerProgram: SYSTEM, pct: 0.12, excluded: false },
      { owner: 'ghost', ownerProgram: 'no-account', pct: 0.05, excluded: false },
    ]);
  });

  it('returns nothing for a non-positive supply', () => {
    expect(summariseHolders([acc(1, 'w', SYSTEM)], 0n)).toEqual([]);
  });
});

describe('pickTopHolder', () => {
  it('skips a pool vault and counts the largest wallet (the reported bug)', () => {
    const r = pickTopHolder(
      [acc(750_000, 'pool', PUMPSWAP), acc(120_000, 'whale', SYSTEM), acc(50_000, 'w2', SYSTEM)],
      SUPPLY,
    );
    expect(r.pct).toBe(0.12);
    expect(r.owner).toBe('whale');
    expect(r.excludedPct).toBe(0.75);
  });

  it('still reports a real whale above the limit', () => {
    const r = pickTopHolder([acc(100_000, 'pool', PUMPSWAP), acc(400_000, 'whale', SYSTEM)], SUPPLY);
    expect(r.pct).toBe(0.4);
  });

  it('counts a holder whose owner account does not exist as a wallet', () => {
    expect(pickTopHolder([acc(300_000, 'fresh', undefined)], SUPPLY).pct).toBe(0.3);
  });

  it('does not count an owner of an unknown program (a multisig is a holder)', () => {
    expect(pickTopHolder([acc(300_000, 'msig', 'SomeOtherProgram1111111111111111111111111111')], SUPPLY).pct).toBe(0.3);
  });

  it('skips burn owners', () => {
    const r = pickTopHolder([acc(900_000, '1nc1nerator11111111111111111111111111111111', SYSTEM), acc(10_000, 'w', SYSTEM)], SUPPLY);
    expect(r.pct).toBe(0.01);
  });

  it('returns 0 when every listed account is a pool', () => {
    expect(pickTopHolder([acc(500_000, 'pool', PUMPSWAP)], SUPPLY)).toEqual({ pct: 0, owner: null, excludedPct: 0.5 });
  });

  it('returns 0 for an empty list and throws on non-positive supply', () => {
    expect(pickTopHolder([], SUPPLY).pct).toBe(0);
    expect(() => pickTopHolder([], 0n)).toThrow();
  });

  it('matches every known pool program and nothing else', () => {
    for (const p of POOL_PROGRAM_IDS) expect(isExcludedHolder({ owner: 'x', ownerProgram: p })).toBe(true);
    expect(isExcludedHolder({ owner: 'x', ownerProgram: SYSTEM })).toBe(false);
    for (const b of BURN_OWNERS) expect(isExcludedHolder({ owner: b })).toBe(true);
  });
});

// ── connection-level: mocked RPC ────────────────────────────────────────────

function mockConnection(opts: {
  largest: { address: PublicKey; amount: string }[];
  owners: (string | null)[];
  ownerPrograms: Record<string, string | undefined>;
}) {
  return {
    getTokenLargestAccounts: jest.fn().mockResolvedValue({ value: opts.largest }),
    getMultipleParsedAccounts: jest.fn().mockImplementation(async (addrs: PublicKey[]) => ({
      value: addrs.map((a) => {
        const i = opts.largest.findIndex((l) => l.address.toBase58() === a.toBase58());
        const o = opts.owners[i];
        return o === null ? null : { data: { parsed: { info: { owner: o } } } };
      }),
    })),
    getMultipleAccountsInfo: jest.fn().mockImplementation(async (keys: PublicKey[]) =>
      keys.map((k) => {
        const prog = opts.ownerPrograms[k.toBase58()];
        return prog === undefined ? null : { owner: new PublicKey(prog) };
      }),
    ),
  } as unknown as Connection & {
    getTokenLargestAccounts: jest.Mock;
    getMultipleParsedAccounts: jest.Mock;
    getMultipleAccountsInfo: jest.Mock;
  };
}

describe('getTopWalletHolder', () => {
  const mint = Keypair.generate().publicKey;
  const pool = Keypair.generate().publicKey.toBase58();
  const whale = Keypair.generate().publicKey.toBase58();

  it('resolves owners and skips the pool-owned account', async () => {
    const conn = mockConnection({
      largest: [
        { address: Keypair.generate().publicKey, amount: '750000' },
        { address: Keypair.generate().publicKey, amount: '120000' },
      ],
      owners: [pool, whale],
      ownerPrograms: { [pool]: PUMPSWAP, [whale]: SYSTEM },
    });
    const r = await getTopWalletHolder(conn, mint, SUPPLY);
    expect(r).toMatchObject({ pct: 0.12, owner: whale, excludedPct: 0.75 });
    expect(r.largest).toEqual([
      { owner: pool, ownerProgram: PUMPSWAP, pct: 0.75, excluded: true },
      { owner: whale, ownerProgram: SYSTEM, pct: 0.12, excluded: false },
    ]);
    expect(conn.getMultipleParsedAccounts).toHaveBeenCalledTimes(1);
    expect(conn.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
  });

  it('looks up each distinct owner once', async () => {
    const conn = mockConnection({
      largest: [
        { address: Keypair.generate().publicKey, amount: '10' },
        { address: Keypair.generate().publicKey, amount: '10' },
      ],
      owners: [whale, whale],
      ownerPrograms: { [whale]: SYSTEM },
    });
    await getTopWalletHolder(conn, mint, SUPPLY);
    expect(conn.getMultipleAccountsInfo.mock.calls[0][0]).toHaveLength(1);
  });

  it('keeps every lookup within the QuickNode free-plan limit of 5 accounts per call', async () => {
    const n = 12;
    const largest = Array.from({ length: n }, (_, i) => ({ address: Keypair.generate().publicKey, amount: String(1000 - i) }));
    const owners = largest.map(() => Keypair.generate().publicKey.toBase58());
    const programs: Record<string, string> = {};
    owners.forEach((o, i) => (programs[o] = i === 0 ? PUMPSWAP : SYSTEM));
    const conn = mockConnection({ largest, owners, ownerPrograms: programs });
    const r = await getTopWalletHolder(conn, mint, 10_000n);
    expect(ACCOUNT_LOOKUP_CHUNK).toBe(5);
    for (const call of conn.getMultipleParsedAccounts.mock.calls) expect(call[0].length).toBeLessThanOrEqual(5);
    for (const call of conn.getMultipleAccountsInfo.mock.calls) expect(call[0].length).toBeLessThanOrEqual(5);
    expect(conn.getMultipleParsedAccounts).toHaveBeenCalledTimes(3);
    // the first account is the pool and is skipped; the next largest counts
    expect(r.owner).toBe(owners[1]);
    expect(r.pct).toBeCloseTo(0.0999);
    expect(r.largest).toHaveLength(5);
  });

  it('throws when a token account owner cannot be read (so the check reads unavailable)', async () => {
    const conn = mockConnection({
      largest: [{ address: Keypair.generate().publicKey, amount: '500000' }],
      owners: [null],
      ownerPrograms: {},
    });
    await expect(getTopWalletHolder(conn, mint, SUPPLY)).rejects.toThrow(/owner unreadable/);
  });

  it('propagates an RPC failure', async () => {
    const conn = mockConnection({ largest: [], owners: [], ownerPrograms: {} });
    conn.getTokenLargestAccounts.mockRejectedValue(new Error('boom'));
    await expect(getTopWalletHolder(conn, mint, SUPPLY)).rejects.toThrow('boom');
  });
});

// ── through TokenSafetyChecker: the 30% limit is unchanged ──────────────────

function mintData(supply: bigint): Buffer {
  const buf = Buffer.alloc(MintLayout.span);
  MintLayout.encode(
    {
      mintAuthorityOption: 0,
      mintAuthority: PublicKey.default,
      supply,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    buf,
  );
  return buf;
}

describe('TokenSafetyChecker holder check', () => {
  const mint = Keypair.generate();
  const pool = Keypair.generate().publicKey.toBase58();
  const holder = Keypair.generate().publicKey.toBase58();
  let checkers: TokenSafetyChecker[] = [];

  function build(poolAmount: string, holderAmount: string) {
    const conn = mockConnection({
      largest: [
        { address: Keypair.generate().publicKey, amount: poolAmount },
        { address: Keypair.generate().publicKey, amount: holderAmount },
      ],
      owners: [pool, holder],
      ownerPrograms: { [pool]: PUMPSWAP, [holder]: SYSTEM },
    }) as unknown as Connection & { getAccountInfo: jest.Mock };
    (conn as unknown as { getAccountInfo: jest.Mock }).getAccountInfo = jest
      .fn()
      .mockResolvedValue({ data: mintData(SUPPLY) });
    const c = new TokenSafetyChecker(conn, undefined, true);
    checkers.push(c);
    return c;
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    checkers = [];
  });

  it('passes a token whose pool vault is 75% of supply but whose biggest wallet holds 12%', async () => {
    const r = await build('750000', '120000').check(mint.publicKey.toBase58());
    expect(r.holderConcentrationOk).toBe(true);
    expect(r.topHolderPct).toBeCloseTo(0.12);
    expect(r.isSafe).toBe(true);
  });

  it('blocks a token whose biggest wallet holds 40% (limit unchanged at 30%)', async () => {
    const r = await build('300000', '400000').check(mint.publicKey.toBase58());
    expect(r.holderConcentrationOk).toBe(false);
    expect(r.topHolderPct).toBeCloseTo(0.4);
    expect(r.isSafe).toBe(false);
  });

  it('allows exactly 30% and blocks just above', async () => {
    expect((await build('100000', '300000').check(Keypair.generate().publicKey.toBase58())).holderConcentrationOk).toBe(true);
    expect((await build('100000', '300100').check(Keypair.generate().publicKey.toBase58())).holderConcentrationOk).toBe(false);
  });

  it('logs the accounts behind a rejection at info level, and stays quiet at debug for a pass', async () => {
    const info = logger.info as jest.Mock;
    const debug = logger.debug as jest.Mock;
    info.mockClear();
    debug.mockClear();
    await build('300000', '400000').check(Keypair.generate().publicKey.toBase58());
    const over = info.mock.calls.find((c) => c[0] === '[Safety] Top holder over limit');
    expect(over).toBeDefined();
    expect(over![1]).toMatchObject({ topPct: 0.4, topOwner: holder });
    expect(over![1].largest).toHaveLength(2);
    expect(over![1].largest[0]).toMatchObject({ owner: pool, ownerProgram: PUMPSWAP, excluded: true });

    info.mockClear();
    await build('750000', '120000').check(Keypair.generate().publicKey.toBase58());
    expect(info.mock.calls.some((c) => c[0] === '[Safety] Top holder over limit')).toBe(false);
    expect(debug.mock.calls.some((c) => c[0] === '[Safety] Top wallet holder')).toBe(true);
  });

  it('reads as unavailable and not safe when the owner lookup fails', async () => {
    const conn = mockConnection({
      largest: [{ address: Keypair.generate().publicKey, amount: '500000' }],
      owners: [null],
      ownerPrograms: {},
    });
    (conn as unknown as { getAccountInfo: jest.Mock }).getAccountInfo = jest
      .fn()
      .mockResolvedValue({ data: mintData(SUPPLY) });
    const r = await new TokenSafetyChecker(conn, undefined, true).check(Keypair.generate().publicKey.toBase58());
    expect(r.topHolderCheckUnavailable).toBe(true);
    expect(r.holderConcentrationOk).toBe(false);
    expect(r.isSafe).toBe(false);
  });

  describe('retry on the next connection', () => {
    const pool2 = Keypair.generate().publicKey.toBase58();
    const holder2 = Keypair.generate().publicKey.toBase58();

    function good() {
      const c = mockConnection({
        largest: [
          { address: Keypair.generate().publicKey, amount: '750000' },
          { address: Keypair.generate().publicKey, amount: '120000' },
        ],
        owners: [pool2, holder2],
        ownerPrograms: { [pool2]: PUMPSWAP, [holder2]: SYSTEM },
      });
      (c as unknown as { getAccountInfo: jest.Mock }).getAccountInfo = jest.fn().mockResolvedValue({ data: mintData(SUPPLY) });
      return c;
    }

    function planLimited() {
      const c = mockConnection({ largest: [], owners: [], ownerPrograms: {} });
      (c as unknown as { getAccountInfo: jest.Mock }).getAccountInfo = jest.fn().mockResolvedValue({ data: mintData(SUPPLY) });
      c.getTokenLargestAccounts.mockRejectedValue(
        new Error('413 Request Entity Too Large: getMultipleAccounts is limited to a 5 range, upgrade from discover plan'),
      );
      return c;
    }

    it('measures on the second connection when the first answers the mint read but refuses the holder lookup', async () => {
      const first = planLimited();
      const second = good();
      const r = await new TokenSafetyChecker(first, second, true).check(Keypair.generate().publicKey.toBase58());
      expect(first.getTokenLargestAccounts).toHaveBeenCalledTimes(1);
      expect(second.getTokenLargestAccounts).toHaveBeenCalledTimes(1);
      expect(r.topHolderCheckUnavailable).toBeFalsy();
      expect(r.topHolderPct).toBeCloseTo(0.12);
      expect(r.holderConcentrationOk).toBe(true);
      expect(r.isSafe).toBe(true);
    });

    it('declares the check unavailable with the real error only after every connection fails', async () => {
      const r = await new TokenSafetyChecker(planLimited(), planLimited(), true).check(Keypair.generate().publicKey.toBase58());
      expect(r.topHolderCheckUnavailable).toBe(true);
      expect(r.holderConcentrationOk).toBe(false);
      expect(r.isSafe).toBe(false);
      expect(r.topHolderCheckError).toContain('limited to a 5 range');
      expect(r.reasons.join(' ')).toContain('TOP_HOLDER_CHECK_UNAVAILABLE — 413 Request Entity Too Large');
    });

    it('does not retry when the first connection measured it', async () => {
      const first = good();
      const second = good();
      await new TokenSafetyChecker(first, second, true).check(Keypair.generate().publicKey.toBase58());
      expect(second.getTokenLargestAccounts).not.toHaveBeenCalled();
    });
  });
});
