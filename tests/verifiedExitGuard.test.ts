import { PositionManager } from '../src/position/positionManager';
import { TradeSignal, SurvivalSnapshot } from '../src/core/types';
import { bus } from '../src/core/eventBus';

jest.mock('../src/core/eventBus', () => ({ bus: { emit: jest.fn(), on: jest.fn(), off: jest.fn() } }));
jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const survival: SurvivalSnapshot = { state: 'NORMAL', dailyPnLPct: 0, weeklyPnLPct: 0, consecutiveLosses: 0, sizeMultiplier: 1, highVarianceEnabled: true, message: '' };
const base = { maxConcurrent: 5, maxTradesPerDay: 20, capitalUSD: 1000, sizePct: 0.05, solPriceUSD: 150, maxHoldMs: 180_000, stopLossPct: 0.4, tightStopWindowMs: 10_000, tightStopPct: 0.25 };
const signal = (ca: string): TradeSignal => ({
  tokenCA: ca, source: 'AUTONOMOUS', triggerWallet: 'w', walletTier: 'A', walletPnL30d: 1, convictionSOL: 1,
  clusterWallets: [], clusterSize: 1, totalClusterSOL: 1, entryPriceSOL: 0.000001, timestamp: new Date(), slot: 1, score: 7, confidence: 0.8,
});
const closedEvents = () => (bus.emit as jest.Mock).mock.calls.filter((c) => c[0] === 'position:closed');
const proof = (o = {}) => ({ ledgerEntryId: 'led-1', signature: 'SELL-SIG', fullyClosed: true, soldRaw: '1000', ...o });

beforeEach(() => (bus.emit as jest.Mock).mockClear());

describe('paper mode (regression): closes on the price signal exactly as before', () => {
  it('forceClose and emergencyCloseAll close positions without any proof', () => {
    const pm = new PositionManager({ ...base, mode: 'PAPER' });
    pm.openTrade(signal('A'), survival);
    pm.openTrade(signal('B'), survival);
    pm.forceClose('A', 'CURVE_SAFETY_EXIT', 0.000001);
    expect(pm.hasPosition('A')).toBe(false);
    pm.emergencyCloseAll('halt');
    expect(pm.getOpenPositions()).toHaveLength(0);
    expect(closedEvents()).toHaveLength(2);
  });

  it('the stop-loss still fires from a price tick', () => {
    const pm = new PositionManager({ ...base, mode: 'PAPER' });
    pm.openTrade(signal('A'), survival);
    pm.updatePrice('A', 0.000001); // anchors entry
    pm.updatePrice('A', 0.0000003); // -70% > 40% stop
    expect(pm.hasPosition('A')).toBe(false);
  });
});

describe('live mode: no position is closed without a verified, complete SELL', () => {
  const live = () => new PositionManager({ ...base, mode: 'LIVE', requireVerifiedExit: true });

  it('blocks forceClose, emergencyCloseAll and the stop-loss; the position stays open', () => {
    const pm = live();
    pm.openTrade(signal('A'), survival);
    pm.forceClose('A', 'CURVE_SAFETY_EXIT', 0.000001);
    pm.emergencyCloseAll('halt');
    pm.updatePrice('A', 0.000001);
    pm.updatePrice('A', 0.0000003);
    expect(pm.hasPosition('A')).toBe(true);
    expect(pm.getOpenPositions()[0].status).toBe('OPEN');
    expect(closedEvents()).toHaveLength(0);
  });

  it('a partial or malformed proof does not unlock the close', () => {
    const pm = live();
    pm.openTrade(signal('A'), survival);
    expect(pm.registerVerifiedExit('A', proof({ fullyClosed: false }))).toBe(false);
    expect(pm.registerVerifiedExit('A', proof({ signature: '' }))).toBe(false);
    expect(pm.registerVerifiedExit('A', proof({ ledgerEntryId: '' }))).toBe(false);
    pm.forceClose('A', 'x', 0.000001);
    expect(pm.hasPosition('A')).toBe(true);
  });

  it('a proof for an unknown position is rejected', () => {
    expect(live().registerVerifiedExit('nope', proof())).toBe(false);
  });

  it('a complete verified proof allows exactly one close, and is then consumed', () => {
    const pm = live();
    pm.openTrade(signal('A'), survival);
    expect(pm.registerVerifiedExit('A', proof())).toBe(true);
    pm.forceClose('A', 'TRAILING_STOP', 0.000001);
    expect(pm.hasPosition('A')).toBe(false);
    expect(closedEvents()).toHaveLength(1);

    // A new position in the same token needs its own proof.
    pm.openTrade(signal('A'), survival);
    pm.forceClose('A', 'again', 0.000001);
    expect(pm.hasPosition('A')).toBe(true);
  });

  it('a proof for one token does not unlock another', () => {
    const pm = live();
    pm.openTrade(signal('A'), survival);
    pm.openTrade(signal('B'), survival);
    pm.registerVerifiedExit('A', proof());
    pm.forceClose('B', 'x', 0.000001);
    expect(pm.hasPosition('B')).toBe(true);
    expect(pm.hasPosition('A')).toBe(true); // not closed until a close is requested
  });
});
