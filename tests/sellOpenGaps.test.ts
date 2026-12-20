import * as fs from 'fs';
import * as path from 'path';
import { PublicKey, ParsedTransactionWithMeta } from '@solana/web3.js';
import { SellExecutor, SellRequest } from '../src/execution/sellExecutor';
import { verifySellFill, extractSellTxFacts, SellTxFacts } from '../src/execution/sellVerifier';
import { TOKEN_PROGRAM_ID } from '../src/execution/tokenUnits';
import { MINT, POSITION, DECIMALS, tmpLedgerPath, newLedger, seedVerifiedBuy, makeTransport, fakeClock } from './helpers/sellFixtures';

describe('P2: rent refunded by closing the token account is not sale proceeds', () => {
  const facts = (o: Partial<SellTxFacts> = {}): SellTxFacts => ({
    err: null, feeLamports: 5_000n, preLamports: 1_000_000_000n, postLamports: 1_000_995_000n,
    preTokenRaw: 1000n, postTokenRaw: 0n, ...o,
  });
  const base = { requestedRaw: 1000n, minOutLamports: 990_000n, balanceBeforeRaw: 1000n, remainingRaw: 0n as bigint | null };

  it('subtracts the refund from the proceeds', () => {
    const v = verifySellFill({ ...base, facts: facts({ postLamports: 1_000_995_000n + 2_039_280n, rentRefundLamports: 2_039_280n }) });
    expect(v).toMatchObject({ outcome: 'VERIFIED', receivedLamports: 1_000_000n });
  });

  it('a sale that only clears the minimum because of the refund is a MISMATCH', () => {
    // true proceeds 100_000 (< 990_000 minimum); the refund alone makes the wallet look 2.1M richer
    const f = facts({ postLamports: 1_000_000_000n + 100_000n - 5_000n + 2_039_280n, rentRefundLamports: 2_039_280n });
    expect(verifySellFill({ ...base, facts: f }).outcome).toBe('MISMATCH');
    expect(verifySellFill({ ...base, facts: { ...f, rentRefundLamports: undefined } }).outcome).toBe('VERIFIED'); // the old, inflated result
  });

  describe('extraction', () => {
    const wallet = new PublicKey('11111111111111111111111111111112');
    const ata = new PublicKey('SysvarRent111111111111111111111111111111111');
    const m = 'MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const tb = (idx: number, amount: string, mint = m) => ({ accountIndex: idx, mint, owner: wallet.toBase58(), uiTokenAmount: { amount, decimals: 6, uiAmount: 0, uiAmountString: '0' } });
    const parsed = (post: number[], postTok: object[]) => ({
      slot: 1,
      transaction: { message: { accountKeys: [{ pubkey: wallet }, { pubkey: ata }] } },
      meta: { err: null, fee: 5000, preBalances: [1_000, 2_039_280], postBalances: post, preTokenBalances: [tb(1, '1000')], postTokenBalances: postTok },
    }) as unknown as ParsedTransactionWithMeta;

    it('a closed token account (0 lamports after) is counted as a rent refund', () => {
      expect(extractSellTxFacts(parsed([2_041_000, 0], []), wallet.toBase58(), m)?.rentRefundLamports).toBe(2_039_280n);
    });
    it('an account that stays open is not', () => {
      expect(extractSellTxFacts(parsed([5_000, 2_039_280], [tb(1, '400')]), wallet.toBase58(), m)?.rentRefundLamports).toBe(0n);
    });
    it('other mints are ignored', () => {
      const p = parsed([2_041_000, 0], []);
      (p.meta as { preTokenBalances: object[] }).preTokenBalances = [tb(1, '1000', 'OtherMint')];
      expect(extractSellTxFacts(p, wallet.toBase58(), m)?.rentRefundLamports).toBe(0n);
    });
  });
});

describe('P3: a reconcile pass never marks an order that sell() is still broadcasting', () => {
  const req: SellRequest = { positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID, maxSlippageBps: 100 };

  it('settle/reconcileAll during the broadcast leave the order SIGNED; sell() then finishes normally', async () => {
    const ledger = newLedger(tmpLedgerPath());
    seedVerifiedBuy(ledger, { raw: 1000n });
    const transport = makeTransport({ status: { state: 'confirmed', slot: 5 }, balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, null] });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const realSend = transport.send.bind(transport);
    let sending!: () => void;
    const started = new Promise<void>((r) => { sending = r; });
    transport.send = async (swap) => { sending(); await gate; return realSend(swap); };
    const exec = new SellExecutor(ledger, transport, { ...fakeClock(), confirmTimeoutMs: 5_000, pollIntervalMs: 1_000 });

    const selling = exec.sell(req);
    await started;
    const id = ledger.all().find((e) => e.kind === 'SELL')!.id;
    expect(ledger.get(id)?.state).toBe('SIGNED');

    const during = await exec.settle(id);
    const all = await exec.reconcileAll();
    expect(during).toMatchObject({ status: 'UNCERTAIN', code: 'IN_PROGRESS' });
    expect(all.every((r) => r.code === 'IN_PROGRESS')).toBe(true);
    expect(ledger.get(id)?.state).toBe('SIGNED'); // not demoted to UNCERTAIN

    release();
    const result = await selling;
    expect(result.status).toBe('VERIFIED');
    expect(ledger.get(id)?.state).toBe('VERIFIED');
  });

  it('after a crash (no in-flight sell) a SIGNED order is still demoted and settled', async () => {
    const ledger = newLedger(tmpLedgerPath());
    seedVerifiedBuy(ledger, { raw: 1000n });
    const transport = makeTransport({ send: new Error('socket closed'), status: { state: 'not_found' }, blockHeight: 1 });
    const exec1 = new SellExecutor(ledger, transport, fakeClock());
    await exec1.sell(req);
    const id = ledger.all().find((e) => e.kind === 'SELL')!.id;
    // a fresh executor has no in-flight set
    const r = await new SellExecutor(ledger, transport, fakeClock()).settle(id);
    expect(r.code).not.toBe('IN_PROGRESS');
  });
});

describe('P4/P10: directory sync and a previous-generation copy', () => {
  it('syncs the containing directory after every successful write', () => {
    const dirs: string[] = [];
    const file = tmpLedgerPath();
    const l = newLedger(file, { dirSync: (d: string) => { dirs.push(d); } });
    seedVerifiedBuy(l);
    expect(dirs.length).toBeGreaterThan(0);
    expect(new Set(dirs)).toEqual(new Set([path.dirname(file)]));
  });

  it('a failed write does not sync the directory', () => {
    const dirs: string[] = [];
    const l = newLedger(tmpLedgerPath(), { dirSync: (d: string) => { dirs.push(d); }, beforeRename: () => { throw new Error('disk'); } });
    expect(() => seedVerifiedBuy(l)).toThrow();
    expect(dirs).toHaveLength(0);
  });

  it('a directory-sync failure is reported but never rolls the entry back (the file is already in place)', () => {
    const file = tmpLedgerPath();
    const l = newLedger(file, { dirSync: () => { throw new Error('EIO'); } });
    const e = l.begin({ kind: 'BUY', positionId: 'p', tokenMint: MINT, rawAmount: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    expect(l.get(e.id)?.state).toBe('INTENT');
    expect(newLedger(file).get(e.id)?.state).toBe('INTENT');
    expect(l.durabilityWarnings().directorySync).toMatch(/EIO/);
  });

  it('keeps the previous good generation as <ledger>.bak', () => {
    const file = tmpLedgerPath();
    const l = newLedger(file);
    const e = l.begin({ kind: 'BUY', positionId: 'p', tokenMint: MINT, rawAmount: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    l.transition(e.id, 'FAILED', { note: 'x' });
    const bak = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
    expect(bak.entries[e.id].state).toBe('INTENT'); // one generation behind
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries[e.id].state).toBe('FAILED');
    expect(newLedger(`${file}.bak`).get(e.id)?.state).toBe('INTENT'); // and it is loadable
    expect(fs.existsSync(`${file}.bak.tmp`)).toBe(false);
  });

  it('a backup failure never blocks or fails a ledger write', () => {
    const file = tmpLedgerPath();
    const l = newLedger(file);
    l.begin({ kind: 'BUY', positionId: 'p1', tokenMint: MINT, rawAmount: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });
    fs.mkdirSync(`${file}.bak.tmp`); // a directory squats on the temp name: the copy cannot succeed
    expect(() => l.begin({ kind: 'BUY', positionId: 'p2', tokenMint: 'Other', rawAmount: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID })).not.toThrow();
    expect(l.durabilityWarnings().backupCopy).not.toBeNull();
    expect(newLedger(file).all()).toHaveLength(2);
  });
});

describe('review checks: warnings surface, interrupted writes keep a valid ledger, IN_PROGRESS never unlocks', () => {
  const buy = (l: ReturnType<typeof newLedger>, p: string, m = MINT) =>
    l.begin({ kind: 'BUY', positionId: p, tokenMint: m, rawAmount: 0n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID });

  it('durability warnings reach the callback once per distinct message, and never fail a write', () => {
    const seen: Array<[string, string]> = [];
    let n = 0;
    const l = newLedger(tmpLedgerPath(), {
      dirSync: () => { throw new Error(n++ < 3 ? 'EIO' : 'ENOSPC'); },
      onDurabilityWarning: (k: string, m: string) => { seen.push([k, m]); throw new Error('alert hook crashed'); },
    });
    buy(l, 'a'); buy(l, 'b', 'M2'); buy(l, 'c', 'M3'); buy(l, 'd', 'M4');
    expect(seen).toEqual([['DIRECTORY_SYNC', 'EIO'], ['DIRECTORY_SYNC', 'ENOSPC']]);
    expect(l.all()).toHaveLength(4);
  });

  it('a backup-copy failure is reported through the same callback', () => {
    const file = tmpLedgerPath();
    const seen: string[] = [];
    const l = newLedger(file, { onDurabilityWarning: (k: string) => { seen.push(k); } });
    buy(l, 'a');
    fs.mkdirSync(`${file}.bak.tmp`);
    buy(l, 'b', 'M2');
    expect(seen).toEqual(['BACKUP_COPY']);
  });

  it('index.ts wires the callback to the log and to Telegram', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8');
    expect(src).toMatch(/onDurabilityWarning: \(kind, message\) => \{\s*logger\.error\('EXECUTION LEDGER DURABILITY WARNING'/);
    expect(src).toMatch(/telegram\.send\(`EXECUTION LEDGER DURABILITY WARNING/);
  });

  it.each(['beforeRename', 'rename'] as const)('an interrupted write (%s) leaves both the ledger and its .bak loadable and unchanged', (where) => {
    const file = tmpLedgerPath();
    const good = newLedger(file);
    const a = buy(good, 'a');
    buy(good, 'b', 'M2'); // two generations on disk now
    const before = fs.readFileSync(file, 'utf8');
    const bakBefore = fs.readFileSync(`${file}.bak`, 'utf8');

    const bad = newLedger(file, where === 'beforeRename'
      ? { beforeRename: () => { throw new Error('power cut'); } }
      : { rename: () => { throw new Error('power cut'); } });
    expect(() => buy(bad, 'c', 'M3')).toThrow(/write failed/);

    expect(fs.existsSync(`${file}.bak.tmp`)).toBe(false); // no half-staged backup either
    expect(fs.existsSync(`${file}.tmp`)).toBe(false); // checked before any load, which would also clean a stale temp file
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(newLedger(file).get(a.id)?.state).toBe('INTENT');
    expect(newLedger(`${file}.bak`).all().length).toBeGreaterThan(0);
    expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(bakBefore);
  });

  it('while sell() is broadcasting, IN_PROGRESS keeps the mint locked: a second SELL is refused and nothing is sent twice', async () => {
    const ledger = newLedger(tmpLedgerPath());
    seedVerifiedBuy(ledger, { raw: 1000n });
    const transport = makeTransport({ balances: [{ raw: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID }, null] });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const up = new Promise<void>((r) => { started = r; });
    const realSend = transport.send.bind(transport);
    let sends = 0;
    transport.send = async (swap) => { sends++; started(); await gate; return realSend(swap); };
    const exec = new SellExecutor(ledger, transport, { ...fakeClock(), confirmTimeoutMs: 5_000, pollIntervalMs: 1_000 });
    const req: SellRequest = { positionId: POSITION, tokenMint: MINT, rawAmount: 1000n, decimals: DECIMALS, tokenProgram: TOKEN_PROGRAM_ID, maxSlippageBps: 100 };

    const first = exec.sell(req);
    await up;
    const id = ledger.all().find((e) => e.kind === 'SELL')!.id;
    const during = await exec.settle(id);
    expect(during.code).toBe('IN_PROGRESS');
    expect(during.status).not.toBe('VERIFIED');
    expect(during.status).not.toBe('FAILED'); // IN_PROGRESS neither confirms nor releases the order
    expect(await exec.sell(req)).toMatchObject({ status: 'REFUSED', code: 'DUPLICATE' });
    expect(sends).toBe(1);

    release();
    await first;
    expect(sends).toBe(1);
  });
});
