import { GraduationHandler } from '../src/safety/graduationHandler';
import { runSafetyPipeline } from '../src/safety/orchestrator';
import { bus } from '../src/core/eventBus';
import { PumpSwapGraduationEvent, TradeSignal } from '../src/core/types';
import { TokenSafetyChecker } from '../src/safety/tokenSafetyChecker';
import { TokenMetadataResolver } from '../src/safety/tokenMetadataResolver';

jest.mock('../src/safety/orchestrator');
const mockedRunSafetyPipeline = runSafetyPipeline as jest.MockedFunction<typeof runSafetyPipeline>;

const baseEvent: PumpSwapGraduationEvent = {
  signature: 'test-sig',
  slot: 416647963,
  tokenCA: '6Aixvhgirbn8rHmAtFnwHNBqgxtenKDz8ycvHeQepump',
  poolAddress: '7ugTEN5mq5kGURByfXrK1AqTAJ76wQMauggskosVzEoK',
  deployer: 'DeployerWa11et1111111111111111111111111111111',
  initialLiquiditySOL: 99,
  detectedAt: Date.now(),
};

const mockTokenSafetyChecker = {} as unknown as TokenSafetyChecker;

let tradeSignals: TradeSignal[];
let blockedEvents: Array<{ tokenCA: string; reasons: string[] }>;
let onTradeSignal: (s: TradeSignal) => void;
let onSafetyBlocked: (b: { tokenCA: string; reasons: string[] }) => void;

beforeEach(() => {
  jest.clearAllMocks();
  tradeSignals = [];
  blockedEvents = [];
  onTradeSignal = (s) => tradeSignals.push(s);
  onSafetyBlocked = (b) => blockedEvents.push(b);
  bus.on('trade:signal', onTradeSignal);
  bus.on('safety:blocked', onSafetyBlocked);
});

afterEach(() => {
  bus.off('trade:signal', onTradeSignal);
  bus.off('safety:blocked', onSafetyBlocked);
});

describe('GraduationHandler', () => {
  describe('start/stop lifecycle', () => {
    it('registers listener on start, removes on stop', () => {
      const handler = new GraduationHandler(mockTokenSafetyChecker);
      const before = bus.listenerCount('pool:graduated');
      handler.start();
      expect(bus.listenerCount('pool:graduated')).toBe(before + 1);
      handler.stop();
      expect(bus.listenerCount('pool:graduated')).toBe(before);
    });

    it('start is idempotent (second start does not add listener)', () => {
      const handler = new GraduationHandler(mockTokenSafetyChecker);
      handler.start();
      const after1 = bus.listenerCount('pool:graduated');
      handler.start();
      expect(bus.listenerCount('pool:graduated')).toBe(after1);
      handler.stop();
    });
  });

  describe('pipeline pass path', () => {
    it('emits trade:signal when pipeline passes', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: true,
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        trace: {},
        durationMs: 10,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(tradeSignals).toHaveLength(1);
      expect(blockedEvents).toHaveLength(0);
    });

    it('synthesized signal has correct source and entryPriceSOL=0', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: true,
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        trace: {},
        durationMs: 10,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      const signal = tradeSignals[0];
      expect(signal.source).toBe('AUTONOMOUS');
      expect(signal.entryPriceSOL).toBe(0);
      expect(signal.tokenCA).toBe(baseEvent.tokenCA);
      expect(signal.triggerWallet).toBe(baseEvent.deployer);
      expect(signal.convictionSOL).toBe(baseEvent.initialLiquiditySOL);
      expect(signal.score).toBe(10);
    });
  });

  describe('pipeline fail path', () => {
    it('emits safety:blocked when Phase A liquidity fails', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: false,
        failedPhase: 'A',
        phaseA: {
          passed: false,
          failedCheck: 'liquidity',
          trace: { liquidity: { passed: false, valueSOL: 1.5 } },
          durationMs: 1,
        },
        trace: { liquidity: { passed: false, valueSOL: 1.5 } },
        durationMs: 5,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(tradeSignals).toHaveLength(0);
      expect(blockedEvents).toHaveLength(1);
      expect(blockedEvents[0].tokenCA).toBe(baseEvent.tokenCA);
      expect(blockedEvents[0].reasons[0]).toContain('LIQUIDITY_INSUFFICIENT');
      expect(blockedEvents[0].reasons[0]).toContain('1.50 SOL');
    });

    it('emits safety:blocked with HONEYPOT_ reason on Phase B honeypot fail', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: false,
        failedPhase: 'B',
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        phaseB: {
          passed: false,
          failedCheck: 'honeypot',
          trace: {
            lpLock: { passed: true, locked: true },
            mintAuthority: { passed: true, revoked: true },
            freezeAuthority: { passed: true, revoked: true },
            holderConcentration: { passed: true, topPct: 15 },
            honeypot: { passed: false, classification: 'INDEX_LAG' },
            deployerBlacklist: { passed: true },
          },
          durationMs: 250,
        },
        trace: {},
        durationMs: 260,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(blockedEvents[0].reasons[0]).toBe('HONEYPOT_INDEX_LAG — sellability check failed');
    });

    it('says the holder check was unavailable, not that the top holder read 0%', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: false,
        failedPhase: 'B',
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        phaseB: {
          passed: false,
          failedCheck: 'holderConcentration',
          trace: {
            lpLock: { passed: true, locked: true },
            mintAuthority: { passed: true, revoked: true },
            freezeAuthority: { passed: true, revoked: true },
            holderConcentration: { passed: false, topPct: 0, unavailable: true, error: '413 Request Entity Too Large' },
            honeypot: { passed: true, classification: 'CLEAN' },
            deployerBlacklist: { passed: true },
          },
          durationMs: 250,
        },
        trace: {},
        durationMs: 260,
      });
      await new GraduationHandler(mockTokenSafetyChecker).handle(baseEvent);
      expect(blockedEvents[0].reasons[0]).toBe('TOP_HOLDER_CHECK_UNAVAILABLE — 413 Request Entity Too Large');
      expect(blockedEvents[0].reasons[0]).not.toContain('0%');
    });

    it('emits SCAMMY_NAME reason on scammyName fail', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: false,
        failedPhase: 'A',
        phaseA: {
          passed: false,
          failedCheck: 'scammyName',
          trace: {},
          durationMs: 1,
        },
        trace: {},
        durationMs: 1,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(blockedEvents[0].reasons[0]).toContain('SCAMMY_NAME');
    });
  });

  describe('token name resolution', () => {
    it('passes resolved name to pipeline when resolver is provided', async () => {
      const mockResolver = {
        resolveName: jest.fn().mockResolvedValue('Real Token Name'),
      } as unknown as TokenMetadataResolver;
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: true,
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        trace: {},
        durationMs: 10,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker, undefined, mockResolver);

      await handler.handle(baseEvent);

      expect(mockResolver.resolveName).toHaveBeenCalledWith(baseEvent.tokenCA);
      expect(mockedRunSafetyPipeline).toHaveBeenCalledWith(
        baseEvent,
        mockTokenSafetyChecker,
        'Real Token Name',
        undefined,
      );
    });

    it('passes undefined to pipeline when resolver returns null', async () => {
      const mockResolver = {
        resolveName: jest.fn().mockResolvedValue(null),
      } as unknown as TokenMetadataResolver;
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: true,
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        trace: {},
        durationMs: 10,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker, undefined, mockResolver);

      await handler.handle(baseEvent);

      expect(mockedRunSafetyPipeline).toHaveBeenCalledWith(
        baseEvent,
        mockTokenSafetyChecker,
        undefined,
        undefined,
      );
    });

    it('passes undefined to pipeline when no resolver is injected', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: true,
        phaseA: { passed: true, trace: {}, durationMs: 1 },
        trace: {},
        durationMs: 10,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(mockedRunSafetyPipeline).toHaveBeenCalledWith(
        baseEvent,
        mockTokenSafetyChecker,
        undefined,
        undefined,
      );
    });
  });

  describe('error handling', () => {
    it('catches pipeline exceptions and does not emit any event', async () => {
      mockedRunSafetyPipeline.mockRejectedValueOnce(new Error('pipeline boom'));
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent); // must not throw

      expect(tradeSignals).toHaveLength(0);
      expect(blockedEvents).toHaveLength(0);
    });
  });

  describe('holding a mint until it passes', () => {
    const passed = {
      passed: true,
      phaseA: { passed: true, trace: {}, durationMs: 1 },
      trace: {},
      durationMs: 10,
    };

    it('holds nothing it has not seen', () => {
      expect(new GraduationHandler(mockTokenSafetyChecker).holds(baseEvent.tokenCA)).toBe(false);
    });

    it('holds from the moment the event arrives, before any lookup returns', () => {
      const resolver = {
        resolveName: jest.fn().mockReturnValue(new Promise(() => {})),
      } as unknown as TokenMetadataResolver;
      const handler = new GraduationHandler(mockTokenSafetyChecker, undefined, resolver);

      void handler.handle(baseEvent);

      expect(handler.holds(baseEvent.tokenCA)).toBe(true);
    });

    it('holds while the check is still running, and has let go when the signal is emitted', async () => {
      let finish!: (r: typeof passed) => void;
      mockedRunSafetyPipeline.mockReturnValueOnce(new Promise((r) => (finish = r)));
      const handler = new GraduationHandler(mockTokenSafetyChecker);
      let heldAtSignal: boolean | undefined;
      const atSignal = () => (heldAtSignal = handler.holds(baseEvent.tokenCA));
      bus.on('trade:signal', atSignal);

      const running = handler.handle(baseEvent);
      expect(handler.holds(baseEvent.tokenCA)).toBe(true);
      finish(passed);
      await running;
      bus.off('trade:signal', atSignal);

      expect(heldAtSignal).toBe(false);
      expect(handler.holds(baseEvent.tokenCA)).toBe(false);
    });

    it('keeps holding a refused mint', async () => {
      mockedRunSafetyPipeline.mockResolvedValueOnce({
        passed: false,
        failedPhase: 'A',
        phaseA: { passed: false, failedCheck: 'scammyName', trace: {}, durationMs: 1 },
        trace: {},
        durationMs: 1,
      });
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(handler.holds(baseEvent.tokenCA)).toBe(true);
    });

    it('keeps holding a mint whose check errored', async () => {
      mockedRunSafetyPipeline.mockRejectedValueOnce(new Error('pipeline boom'));
      const handler = new GraduationHandler(mockTokenSafetyChecker);

      await handler.handle(baseEvent);

      expect(handler.holds(baseEvent.tokenCA)).toBe(true);
    });
  });
});