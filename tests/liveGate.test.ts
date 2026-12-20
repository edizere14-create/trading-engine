import * as fs from 'fs';
import * as path from 'path';
import { LIVE_EXECUTION_SUPPORTED, resolveLiveExecution } from '../src/execution/liveGate';

describe('D5: live execution stays disabled until a live SELL transport exists', () => {
  it('the supported flag is false in this change', () => {
    expect(LIVE_EXECUTION_SUPPORTED).toBe(false);
  });

  it('paper mode is not live execution', () => {
    expect(resolveLiveExecution(true, true).enabled).toBe(false);
    expect(resolveLiveExecution(true).enabled).toBe(false);
  });

  it('PAPER_MODE=false does NOT enable execution while unsupported', () => {
    const s = resolveLiveExecution(false);
    expect(s.enabled).toBe(false);
    expect(s.reason).toMatch(/SELL transport/);
  });

  it('only a reviewed future change that sets the flag can enable it', () => {
    expect(resolveLiveExecution(false, true)).toEqual({ enabled: true });
  });
});

describe('index.ts wiring (static checks of the live-only hooks)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8');

  it('the wallet key is only loaded when the live gate is enabled', () => {
    expect(src).toMatch(/if \(!cfg\.isPaperMode && liveGate\.enabled\) \{\s*executionWallet = loadExecutionWallet\(/);
    expect((src.match(/loadExecutionWallet\(cfg\.WALLET_PRIVATE_KEY\)/g) ?? []).length).toBe(1);
  });

  it('a disabled live mode alerts loudly', () => {
    expect(src).toMatch(/LIVE EXECUTION DISABLED/);
  });

  it('positions are opened through registerPosition, never by a bare openTrade call', () => {
    expect(src).toMatch(/registerPosition\(positionManager!, signal, survival, entryFill, cfg\.isPaperMode\)/);
    expect(src).not.toMatch(/positionManager!?\.openTrade\(/);
  });

  it('live BUYs run through runLiveBuy and the engine is never called directly from the handler', () => {
    expect(src).toMatch(/runLiveBuy\(/);
    expect((src.match(/executionEngine!?\.execute\(/g) ?? []).length).toBe(1); // only inside the runLiveBuy callback
  });

  it('tier hits are journaled as exits only in paper mode', () => {
    expect(src).toMatch(/if \(cfg\.isPaperMode\) journal\?\.recordPartialClose\(pc\)/);
  });

  it('live positions require a verified exit; paper mode does not', () => {
    expect(src).toMatch(/requireVerifiedExit: !cfg\.isPaperMode/);
  });
});
