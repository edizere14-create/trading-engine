/**
 * The library decodes version 1 transaction replies (9 recorded from mainnet), and its version is pinned.
 * This covers the library only: a reader gets a version 1 transaction from the RPC only if it asks for
 * version 1, and the engine's readers ask for version 0. No network.
 */
import fs from 'fs';
import path from 'path';
import bs58 from 'bs58';
import { Connection, MessageV1, PublicKey, VersionedTransactionResponse } from '@solana/web3.js';
import { parsePoolCreation } from '../src/ingestion/migrationAccountStream';

const root = path.join(__dirname, '..');
const json = (...p: string[]) => JSON.parse(fs.readFileSync(path.join(root, ...p), 'utf8'));
const fixture = (name: string) => json('tests', 'fixtures', 'rpc', name);
const names = Array.from({ length: 9 }, (_, i) => `v1-0${i + 1}`);

function replay(reply: object) {
  return new Connection('http://127.0.0.1:1', {
    fetch: (async (_url: unknown, init: { body: string }) =>
      new Response(JSON.stringify({ ...reply, id: JSON.parse(init.body).id }), { status: 200 })) as never,
  });
}
const READ = { commitment: 'confirmed' as const, maxSupportedTransactionVersion: 1 };
const b58 = (keys: PublicKey[]) => keys.map((k) => k.toBase58());

describe('version 1 replies', () => {
  it.each(names)('%s: getTransaction returns what the RPC sent', async (name) => {
    const reply = fixture(`${name}.json`);
    const raw = reply.result;
    const tx = (await replay(reply).getTransaction(raw.transaction.signatures[0], READ)) as VersionedTransactionResponse;
    const message = tx.transaction.message as MessageV1;

    expect(tx.version).toBe(1);
    expect(message).toBeInstanceOf(MessageV1);
    expect(b58(message.staticAccountKeys)).toEqual(raw.transaction.message.accountKeys);
    expect(message.compiledInstructions.map((ix) => [ix.programIdIndex, ix.accountKeyIndexes, bs58.encode(ix.data)])).toEqual(
      raw.transaction.message.instructions.map((ix: { programIdIndex: number; accounts: number[]; data: string }) => [
        ix.programIdIndex, ix.accounts, ix.data,
      ]),
    );
    expect(message.transactionConfig).toEqual(raw.transaction.message.transactionConfig);
    expect(tx.meta!.postTokenBalances).toEqual(raw.meta.postTokenBalances);
    expect(tx.meta!.logMessages).toEqual(raw.meta.logMessages);
    expect(tx.meta!.innerInstructions!.length).toBe(raw.meta.innerInstructions.length);
  });

  it.each(names)('%s: getParsedTransaction agrees with the plain reply', async (name) => {
    const plain = fixture(`${name}.json`).result;
    const reply = fixture(`${name}.parsed.json`);
    const signature = reply.result.transaction.signatures[0];
    const tx = (await replay(reply).getParsedTransaction(signature, READ))!;

    expect(tx.version).toBe(1);
    expect(signature).toBe(plain.transaction.signatures[0]);
    const loaded = plain.meta.loadedAddresses ?? { writable: [], readonly: [] };
    expect(tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58())).toEqual([
      ...plain.transaction.message.accountKeys, ...loaded.writable, ...loaded.readonly,
    ]);
    expect(tx.transaction.message.instructions.length).toBe(plain.transaction.message.instructions.length);
    expect(tx.meta!.postTokenBalances).toEqual(plain.meta.postTokenBalances);
  });

  it.each(names)('%s: the graduation parser reads the decoded transaction', async (name) => {
    const reply = fixture(`${name}.json`);
    const raw = reply.result;
    const signature = raw.transaction.signatures[0];
    const tx = (await replay(reply).getTransaction(signature, READ)) as VersionedTransactionResponse;
    const event = parsePoolCreation(tx, signature, raw.slot);

    expect(event).not.toBeNull();
    expect(raw.meta.postTokenBalances.map((b: { mint: string }) => b.mint)).toContain(event!.tokenCA);
    expect(event!.initialLiquiditySOL).toBeGreaterThan(0);
  });
});

describe('the library version is pinned', () => {
  const PINNED = '1.99.0';

  it('package.json, the lockfile and the installed copy name the same exact version', () => {
    const lock = json('package-lock.json').packages;
    expect(json('package.json').dependencies['@solana/web3.js']).toBe(PINNED);
    expect(lock[''].dependencies['@solana/web3.js']).toBe(PINNED);
    expect(lock['node_modules/@solana/web3.js'].version).toBe(PINNED);
    expect(json('node_modules', '@solana', 'web3.js', 'package.json').version).toBe(PINNED);
  });

  it('there is only one copy of it', () => {
    const copies = Object.keys(json('package-lock.json').packages).filter((k) => k.endsWith('node_modules/@solana/web3.js'));
    expect(copies).toEqual(['node_modules/@solana/web3.js']);
  });
});
