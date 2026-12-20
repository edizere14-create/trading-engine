import axios from 'axios';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { ExecutionEngine, ExecutionPlan } from '../src/execution/executionEngine';

jest.mock('../src/core/eventBus', () => ({ bus: { emit: jest.fn(), on: jest.fn(), off: jest.fn() } }));
jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('axios');

const wallet = Keypair.generate();
const TOKEN = 'MintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function unsignedSwapBase64(): string {
  const msg = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
}

function makePlan(over: Partial<ExecutionPlan> = {}): ExecutionPlan {
  return {
    tokenCA: TOKEN, side: 'BUY', amountSOL: 0.1, strategy: 'IMMEDIATE', maxSlippageBps: 100, priority: 'MEDIUM',
    jitoProtection: false, forceJitoBundle: false, jitoTipLamports: 0, simulation: null, ...over,
  };
}

function makeEngine(order: string[]) {
  const conn = {
    sendRawTransaction: jest.fn().mockImplementation(async () => { order.push('send'); return 'sent-sig'; }),
    confirmTransaction: jest.fn().mockResolvedValue({ value: { err: null } }),
    getParsedTransaction: jest.fn().mockResolvedValue(null), // fill details never arrive: verification fails, which is fine here
  } as unknown as Connection;
  return { engine: new ExecutionEngine(conn, conn, undefined, { txFetchTimeoutMs: 1 }), conn };
}

beforeEach(() => {
  (axios.get as jest.Mock).mockResolvedValue({ data: { outAmount: '1000', priceImpactPct: '0.1' } });
  (axios.post as jest.Mock).mockResolvedValue({ data: { swapTransaction: unsignedSwapBase64() } });
});

describe('ExecutionEngine onSigned hook', () => {
  it('is called with the real transaction signature BEFORE the transaction is broadcast', async () => {
    const order: string[] = [];
    const { engine, conn } = makeEngine(order);
    let seen = '';
    await engine.execute(makePlan({ onSigned: (sig) => { seen = sig; order.push('hook'); } }), wallet);

    expect(order.slice(0, 2)).toEqual(['hook', 'send']);
    // A base58-encoded 64-byte ed25519 signature, and the one actually broadcast.
    expect(bs58.decode(seen)).toHaveLength(64);
    const sentBytes = (conn.sendRawTransaction as jest.Mock).mock.calls[0][0] as Uint8Array;
    expect(bs58.encode(VersionedTransaction.deserialize(sentBytes).signatures[0])).toBe(seen);
  });

  it('if the hook throws (ledger write failed), nothing is sent and the result is a failure', async () => {
    const order: string[] = [];
    const { engine, conn } = makeEngine(order);
    const result = await engine.execute(makePlan({ onSigned: () => { throw new Error('ledger write failed'); } }), wallet);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ledger write failed/);
    expect(conn.sendRawTransaction).not.toHaveBeenCalled();
  });

  it('paper-style plans without a hook behave as before', async () => {
    const order: string[] = [];
    const { engine, conn } = makeEngine(order);
    await engine.execute(makePlan(), wallet);
    expect(conn.sendRawTransaction).toHaveBeenCalledTimes(1);
  });
});
