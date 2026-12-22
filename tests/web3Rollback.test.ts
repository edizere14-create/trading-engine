/**
 * What must be the same before an @solana/web3.js version change, after it, and after reverting it:
 * the bytes we sign, the requests the readers send, and what a recorded reply decodes to.
 * The expected values were captured on 1.98.4. No network, and the keys are throwaway test seeds.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';

const payer = Keypair.fromSeed(new Uint8Array(32).fill(7));
const other = Keypair.fromSeed(new Uint8Array(32).fill(9)).publicKey;
const blockhash = new PublicKey(new Uint8Array(32).fill(3)).toBase58();
const instructions = () => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 }),
  SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: other, lamports: 1_234_567 }),
];

/** Stable text form of a decoded reply: sorted keys, keys as base58, bytes as base64. */
function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof PublicKey) return JSON.stringify(value.toBase58());
  if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString('base64'));
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);

const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'rpc', name), 'utf8'));

/** A Connection whose only "network" is the recorded reply; `sent` collects the requests. */
function replay(reply: object, sent: Array<{ method: string; params: unknown[] }> = []) {
  return new Connection('http://127.0.0.1:1', {
    fetch: (async (_url: unknown, init: { body: string }) => {
      const request = JSON.parse(init.body);
      sent.push({ method: request.method, params: request.params });
      return new Response(JSON.stringify({ ...reply, id: request.id }), { status: 200 });
    }) as never,
  });
}

const READ = { commitment: 'confirmed' as const, maxSupportedTransactionVersion: 0 };

describe('unchanged across a web3.js version change', () => {
  it('legacy transaction: identical signed bytes', () => {
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(...instructions());
    tx.sign(payer);
    const bytes = tx.serialize();
    expect(sha(bytes.toString('base64'))).toBe('79d7aca5a395c94089a359b4c36b5c73');
    expect(Transaction.from(bytes).serialize().equals(bytes)).toBe(true);
  });

  it('v0 transaction with a lookup table: identical signed bytes', () => {
    const table = new AddressLookupTableAccount({
      key: new PublicKey(new Uint8Array(32).fill(5)),
      state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [other] },
    });
    const tx = new VersionedTransaction(
      new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: instructions() })
        .compileToV0Message([table]),
    );
    tx.sign([payer]);
    const bytes = tx.serialize();
    expect(sha(Buffer.from(bytes).toString('base64'))).toBe('e68a754f85606f976d2c9b3a698ca094');
    expect(Buffer.from(VersionedTransaction.deserialize(bytes).serialize()).equals(Buffer.from(bytes))).toBe(true);
  });

  it('derived addresses are identical', () => {
    const [address, bump] = PublicKey.findProgramAddressSync([Buffer.from('seed'), other.toBuffer()], SystemProgram.programId);
    expect(`${address.toBase58()}:${bump}`).toBe('FCrE3HoSvyJxPiVJYng4Vb17RzaXdy3S5zaacBQA4B3b:254');
  });

  it('the readers send the same requests', async () => {
    const sent: Array<{ method: string; params: unknown[] }> = [];
    const signature = fixture('v0-01.json').result.transaction.signatures[0];
    await replay(fixture('v0-01.json'), sent).getTransaction(signature, READ);
    await replay(fixture('v0-01.parsed.json'), sent).getParsedTransaction(signature, READ);
    expect(sent.map((s) => ({ ...s, params: s.params.slice(1) }))).toEqual([
      { method: 'getTransaction', params: [{ commitment: 'confirmed', maxSupportedTransactionVersion: 0 }] },
      { method: 'getTransaction', params: [{ encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }] },
    ]);
    expect(sent.every((s) => s.params[0] === signature)).toBe(true);
  });

  it.each([
    ['legacy-01', '7a03333645b29257c7b41ebf86c982eb 12d87eedf67c6952dbf15cff954975f3'],
    ['v0-01', '878963e89b75196903bd69c2c48a219d 5665e43518700465384bb2b0d9617822'],
    ['v0-02', 'e35715874c7257c00a2bb081ee9430ef bc887a7ebb4d30c2d2c4500bc796f7ca'],
  ])('recorded reply %s decodes to the same values', async (name, expected) => {
    const signature = fixture(`${name}.json`).result.transaction.signatures[0];
    const plain = await replay(fixture(`${name}.json`)).getTransaction(signature, READ);
    const parsed = await replay(fixture(`${name}.parsed.json`)).getParsedTransaction(signature, READ);
    expect(plain).not.toBeNull();
    expect(parsed).not.toBeNull();
    expect(`${sha(canonical(plain))} ${sha(canonical(parsed))}`).toBe(expected);
  });
});
