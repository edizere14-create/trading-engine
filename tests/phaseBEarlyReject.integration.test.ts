/**
 * Integration: real GraduationHandler -> orchestrator -> Phase B -> honeypot, with only the
 * network (axios) and the RPC-backed TokenSafetyChecker mocked. Pins the safety properties of
 * aborting the honeypot once token safety has rejected a token:
 *
 *   - a token rejected by token safety never produces trade:signal, whatever Jupiter says;
 *   - a cancelled honeypot never approves anything;
 *   - a passing token still needs the honeypot's approval;
 *   - cancelling creates no unhandled rejection (Jest fails the running test on one) and never
 *     counts against the circuit breaker.
 *
 * "The deferred wait was cut short" is asserted through behaviour, not wall-clock bounds: the
 * Jupiter mock answers 404 so the real 5 s deferred wait would start, and each test carries a
 * timeout shorter than that wait. If the abort stopped working, the handler would still be
 * sleeping when the timeout hits and the test would fail.
 */
import axios from 'axios';
import { GraduationHandler } from '../src/safety/graduationHandler';
import { bus } from '../src/core/eventBus';
import { PumpSwapGraduationEvent, TradeSignal, TokenSafetyResult } from '../src/core/types';
import { TokenSafetyChecker } from '../src/safety/tokenSafetyChecker';
import { AntifragileEngine } from '../src/antifragile/antifragileEngine';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const SHORTER_THAN_DEFERRED_WAIT_MS = 4000;

function cleanResult(tokenCA: string, overrides: Partial<TokenSafetyResult> = {}): TokenSafetyResult {
  return {
    tokenCA,
    isSafe: true,
    reasons: [],
    rugScore: 0,
    topHolderPct: 0.15,
    holderConcentrationOk: true,
    lpLocked: true,
    mintAuthRevoked: true,
    freezeAuthRevoked: true,
    isHoneypot: false,
    checkedAt: new Date(),
    ...overrides,
  };
}

function quote(priceImpactPct: string) {
  return {
    data: {
      inputMint: 'token',
      outputMint: 'So11111111111111111111111111111111111111112',
      inAmount: '1000000',
      outAmount: '950000',
      priceImpactPct,
    },
    status: 200,
    statusText: 'OK',
    headers: {},
    config: {} as never,
  };
}

function httpError(status: number) {
  const err = new Error('Request failed') as Error & { response?: { status: number }; isAxiosError?: boolean };
  err.response = { status };
  err.isAxiosError = true;
  return err;
}

function makeEvent(tokenCA: string): PumpSwapGraduationEvent {
  return {
    signature: `sig-${tokenCA}`,
    slot: 1000,
    tokenCA,
    poolAddress: `pool-${tokenCA}`,
    deployer: 'DeployerWa11et1111111111111111111111111111111',
    initialLiquiditySOL: 99, // clears Phase A so Phase B actually runs
    detectedAt: Date.now(),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Phase B early abort of the honeypot (integration)', () => {
  let tradeSignals: TradeSignal[];
  let blocked: Array<{ tokenCA: string; reasons: string[] }>;
  let breaker: { canUseJupiter: jest.Mock; recordJupiterSuccess: jest.Mock; recordJupiterFailure: jest.Mock };
  let checker: { check: jest.Mock };
  let handler: GraduationHandler;

  const onSignal = (s: TradeSignal) => tradeSignals.push(s);
  const onBlocked = (b: { tokenCA: string; reasons: string[] }) => blocked.push(b);

  // Unhandled rejections surface after the microtask queue drains, so wait a little before the test ends.
  // jest-circus fails the running test on any unhandled rejection (checked: a bare Promise.reject made
  // the test fail with its error), so no listener of our own is needed.
  async function settle() {
    await sleep(30);
    await new Promise((r) => setImmediate(r));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    tradeSignals = [];
    blocked = [];
    bus.on('trade:signal', onSignal);
    bus.on('safety:blocked', onBlocked);

    breaker = {
      canUseJupiter: jest.fn().mockReturnValue(true),
      recordJupiterSuccess: jest.fn(),
      recordJupiterFailure: jest.fn(),
    };
    checker = { check: jest.fn() };
    handler = new GraduationHandler(
      checker as unknown as TokenSafetyChecker,
      breaker as unknown as AntifragileEngine,
    );
  });

  afterEach(() => {
    bus.off('trade:signal', onSignal);
    bus.off('safety:blocked', onBlocked);
  });

  describe('token safety rejects -> never a trade, whatever Jupiter says', () => {
    const rejections: Array<[string, Partial<TokenSafetyResult>, string]> = [
      ['mint authority active', { mintAuthRevoked: false, isSafe: false }, 'MINT_AUTHORITY_ACTIVE'],
      ['freeze authority active', { freezeAuthRevoked: false, isSafe: false }, 'FREEZE_AUTHORITY_ACTIVE'],
      ['LP not locked', { lpLocked: false, isSafe: false }, 'LP_NOT_LOCKED'],
      ['top holder over 30%', { topHolderPct: 0.45, holderConcentrationOk: false, isSafe: false }, 'TOP_HOLDER_CONCENTRATION 45%'],
      [
        'top-holder lookup unavailable',
        { holderConcentrationOk: false, topHolderCheckUnavailable: true, topHolderCheckError: 'rpc down', isSafe: false },
        'TOP_HOLDER_CHECK_UNAVAILABLE',
      ],
    ];

    it.each(rejections)(
      '%s: no trade:signal, one rejection, deferred re-probe never happens',
      async (_name, overrides, reason) => {
        checker.check.mockImplementation(async (ca: string) => cleanResult(ca, overrides));
        // 404 would start the real 5 s deferred wait; the abort must cut it short.
        mockedAxios.get.mockRejectedValue(httpError(404));

        await handler.handle(makeEvent('tok-reject'));
        await settle();

        expect(tradeSignals).toHaveLength(0);
        expect(blocked.filter((b) => b.tokenCA === 'tok-reject' && b.reasons[0].includes(reason))).toHaveLength(1);
        expect(mockedAxios.get).toHaveBeenCalledTimes(1);
        expect(breaker.recordJupiterFailure).not.toHaveBeenCalled();
      },
      SHORTER_THAN_DEFERRED_WAIT_MS,
    );

    it('a clean Jupiter quote cannot rescue a rejected token (honeypot approval is not a vote)', async () => {
      checker.check.mockImplementation(async (ca: string) =>
        cleanResult(ca, { topHolderPct: 0.8, holderConcentrationOk: false, isSafe: false }));
      mockedAxios.get.mockResolvedValue(quote('1'));

      await handler.handle(makeEvent('tok-rescue'));
      await settle();

      expect(tradeSignals).toHaveLength(0);
      expect(blocked).toHaveLength(1);
      expect(blocked[0].reasons[0]).toContain('TOP_HOLDER_CONCENTRATION 80%');
    });

    it('token safety timing out rejects the token and also stops the honeypot wait', async () => {
      checker.check.mockImplementation(() => new Promise(() => { /* never answers */ }));
      mockedAxios.get.mockRejectedValue(httpError(404));

      await handler.handle(makeEvent('tok-timeout'));
      await settle();

      expect(tradeSignals).toHaveLength(0);
      expect(blocked).toHaveLength(1);
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    }, 4500); // the 2.5 s Phase B budget, then the abort; the un-aborted wait would take about 5.1 s

    it('a Jupiter request cancelled in flight neither trips the breaker nor leaks a rejection', async () => {
      checker.check.mockImplementation(async (ca: string) =>
        cleanResult(ca, { mintAuthRevoked: false, isSafe: false }));
      // Behaves like a real HTTP client: rejects when its signal is aborted.
      mockedAxios.get.mockImplementation(((_url: string, cfg?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(quote('5')), 1500);
          cfg?.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('canceled'));
          });
        })) as never);

      await handler.handle(makeEvent('tok-inflight'));
      await settle();

      expect(tradeSignals).toHaveLength(0);
      expect(breaker.recordJupiterFailure).not.toHaveBeenCalled();
      expect(breaker.recordJupiterSuccess).not.toHaveBeenCalled();
    }, SHORTER_THAN_DEFERRED_WAIT_MS);
  });

  describe('a passing token still requires honeypot approval', () => {
    beforeEach(() => {
      checker.check.mockImplementation(async (ca: string) => cleanResult(ca));
    });

    it('clean quote: exactly one trade:signal', async () => {
      mockedAxios.get.mockResolvedValue(quote('5'));

      await handler.handle(makeEvent('tok-pass'));

      expect(tradeSignals).toHaveLength(1);
      expect(tradeSignals[0].tokenCA).toBe('tok-pass');
      expect(blocked).toHaveLength(0);
    });

    it('is not aborted: a slow honeypot answer is awaited, and the signal waits for it', async () => {
      mockedAxios.get.mockImplementation((() =>
        new Promise((resolve) => setTimeout(() => resolve(quote('5')), 400))) as never);

      const pending = handler.handle(makeEvent('tok-slow'));
      await sleep(60); // token safety settled long ago; the honeypot has not answered yet
      expect(tradeSignals).toHaveLength(0);

      await pending;
      expect(tradeSignals).toHaveLength(1);
      expect(blocked).toHaveLength(0);
    });

    it.each([
      ['price impact above 50% (UNCONFIRMED)', () => mockedAxios.get.mockResolvedValue(quote('75')), 'HONEYPOT_UNCONFIRMED'],
      ['Jupiter 5xx (INDEX_LAG)', () => mockedAxios.get.mockRejectedValue(httpError(503)), 'HONEYPOT_INDEX_LAG'],
      ['breaker open (INDEX_LAG)', () => breaker.canUseJupiter.mockReturnValue(false), 'HONEYPOT_INDEX_LAG'],
    ])('no approval, no trade: %s', async (_name, arrange, reason) => {
      arrange();

      await handler.handle(makeEvent('tok-nohp'));

      expect(tradeSignals).toHaveLength(0);
      expect(blocked).toHaveLength(1);
      expect(blocked[0].reasons[0]).toContain(reason);
    });
  });
});
