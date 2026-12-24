import fs from 'fs';
import os from 'os';
import path from 'path';
import { PaperTradeGate } from '../src/calibration/paperTrader';
import { isForcedClose } from '../src/position/exitMode';

jest.mock('../src/core/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

function group(p: number, wins: number, losses: number, over: Record<string, unknown> = {}): any[] {
  const base = {
    mode: 'PAPER', tokenCA: 't', predictedWP: p, sizeUSD: 50, signal: { totalScore: 8 }, edgesFired: ['AUTONOMOUS'],
    exitMode: 'TRAILING_STOP', entryPriceLamports: '400', ...over,
  };
  return [
    ...Array.from({ length: wins }, (_, i) => ({ ...base, id: `w${p}-${i}`, outcome: 'WIN', realizedMultiple: 2.0 })),
    ...Array.from({ length: losses }, (_, i) => ({ ...base, id: `l${p}-${i}`, outcome: 'LOSS', realizedMultiple: 0.6 })),
  ];
}

async function statusFor(trades: any[]) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')), 'paperTrades.json');
  fs.writeFileSync(file, JSON.stringify(trades));
  return (await PaperTradeGate.load(file)).getStatus();
}

// 60 trades the strategy closed itself, which pass the gate on their own
const GOOD = () => [...group(0.15, 3, 17), ...group(0.55, 11, 9), ...group(0.85, 17, 3)];
/** The same trades with the first `n` changed. */
const changed = (n: number, over: Record<string, unknown>) => GOOD().map((t, i) => (i < n ? { ...t, ...over } : t));

describe('forced closes and the paper gate', () => {
  it.each([
    ['an emergency close', { exitMode: 'EMERGENCY' }],
    ['a stale exit', { exitMode: 'STALE_EXIT' }],
    ['an unknown exit', { exitMode: 'UNKNOWN' }],
    ['a max-hold close of a position that never had a price', { exitMode: 'MAX_HOLD', entryPriceLamports: '0' }],
  ])('does not unlock when the trade count needs %s', async (_name, over) => {
    const s = await statusFor(changed(11, over));
    expect(s.completedTrades).toBe(60);
    expect(s.gateUnlocked).toBe(false);
    expect(s.blockedReasons).toContain('Without the 11 forced close(s): Need 1 more trades (49/50)');
  });

  it('still counts forced losses, so leaving them out cannot unlock it', async () => {
    const s = await statusFor([...GOOD(), ...group(0.5, 0, 90, { exitMode: 'EMERGENCY' })]);
    expect(s.gateUnlocked).toBe(false);
    expect(s.blockedReasons.join(' | ')).toMatch(/Negative EV/);
    expect(s.blockedReasons.filter((r) => r.startsWith('Without'))).toEqual([]);
  });

  it('unlocks when it passes both ways', async () => {
    const s = await statusFor([...GOOD(), ...group(0.55, 2, 1, { exitMode: 'EMERGENCY' })]);
    expect(s.blockedReasons).toEqual([]);
    expect(s.gateUnlocked).toBe(true);
    expect(s.completedTrades).toBe(63);
  });

  it('treats ordinary priced exits, and records with neither field, as the strategy\'s own', () => {
    for (const mode of ['HARD_STOP', 'EARLY_STOP', 'TRAILING_STOP', 'TP_TIER_4', 'MAX_HOLD', 'RUG_TRIGGER', 'CURVE_SAFETY_EXIT'] as const) {
      expect([mode, isForcedClose(mode, '400')]).toEqual([mode, false]);
    }
    expect(isForcedClose(undefined, undefined)).toBe(false);
    expect(isForcedClose('HARD_STOP', 4e-7)).toBe(false);
    expect(isForcedClose('HARD_STOP', 0n)).toBe(true);
  });
});
