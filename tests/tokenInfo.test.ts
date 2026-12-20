import { PublicKey } from '@solana/web3.js';
import { readMintInfo, readWalletTokenBalance } from '../src/execution/tokenInfo';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '../src/execution/tokenUnits';

const MINT = '11111111111111111111111111111112';
const OWNER = 'SysvarRent111111111111111111111111111111111';
const pk = (s: string) => new PublicKey(s);

const mintConn = (value: unknown) => ({ getParsedAccountInfo: jest.fn().mockResolvedValue({ value }) });
const mintAccount = (program: string, decimals: unknown) => ({ owner: pk(program), data: { parsed: { info: { decimals } } } });

const acctConn = (accounts: Array<{ program: string; amount: unknown; decimals: unknown }>) => ({
  getParsedTokenAccountsByOwner: jest.fn().mockResolvedValue({
    value: accounts.map((a) => ({ account: { owner: pk(a.program), data: { parsed: { info: { tokenAmount: { amount: a.amount, decimals: a.decimals } } } } } })),
  }),
});

describe('readMintInfo', () => {
  it('reads decimals and the owning token program for Token and Token-2022 mints', async () => {
    expect(await readMintInfo(mintConn(mintAccount(TOKEN_PROGRAM_ID, 6)) as never, MINT)).toEqual({ decimals: 6, tokenProgram: TOKEN_PROGRAM_ID });
    expect(await readMintInfo(mintConn(mintAccount(TOKEN_2022_PROGRAM_ID, 9)) as never, MINT)).toEqual({ decimals: 9, tokenProgram: TOKEN_2022_PROGRAM_ID });
  });

  it.each([[-1], [19], [6.5], ['6'], [undefined]])('rejects invalid decimals %p', async (d) => {
    await expect(readMintInfo(mintConn(mintAccount(TOKEN_PROGRAM_ID, d)) as never, MINT)).rejects.toThrow(/decimals/);
  });

  it('rejects an unknown owner program and a missing account', async () => {
    await expect(readMintInfo(mintConn(mintAccount('SysvarRent111111111111111111111111111111111', 6)) as never, MINT)).rejects.toThrow(/token program/);
    await expect(readMintInfo(mintConn(null) as never, MINT)).rejects.toThrow(/not found/);
  });
});

describe('readWalletTokenBalance', () => {
  it('returns null when the wallet has no account for the mint', async () => {
    expect(await readWalletTokenBalance(acctConn([]) as never, OWNER, MINT)).toBeNull();
  });

  it('sums every account, exactly, above 2^53', async () => {
    const c = acctConn([
      { program: TOKEN_PROGRAM_ID, amount: '9007199254740993', decimals: 6 },
      { program: TOKEN_PROGRAM_ID, amount: '7', decimals: 6 },
    ]);
    expect(await readWalletTokenBalance(c as never, OWNER, MINT)).toEqual({ raw: 9_007_199_254_741_000n, decimals: 6, tokenProgram: TOKEN_PROGRAM_ID });
  });

  it('reports Token-2022 balances with their program', async () => {
    const r = await readWalletTokenBalance(acctConn([{ program: TOKEN_2022_PROGRAM_ID, amount: '5', decimals: 9 }]) as never, OWNER, MINT);
    expect(r).toEqual({ raw: 5n, decimals: 9, tokenProgram: TOKEN_2022_PROGRAM_ID });
  });

  it('refuses inconsistent accounts, bad amounts and invalid decimals rather than guessing', async () => {
    await expect(readWalletTokenBalance(acctConn([{ program: TOKEN_PROGRAM_ID, amount: '1', decimals: 6 }, { program: TOKEN_PROGRAM_ID, amount: '1', decimals: 9 }]) as never, OWNER, MINT)).rejects.toThrow(/inconsistent/);
    await expect(readWalletTokenBalance(acctConn([{ program: TOKEN_PROGRAM_ID, amount: '1', decimals: 6 }, { program: TOKEN_2022_PROGRAM_ID, amount: '1', decimals: 6 }]) as never, OWNER, MINT)).rejects.toThrow(/inconsistent/);
    await expect(readWalletTokenBalance(acctConn([{ program: TOKEN_PROGRAM_ID, amount: '1.5', decimals: 6 }]) as never, OWNER, MINT)).rejects.toThrow();
    await expect(readWalletTokenBalance(acctConn([{ program: TOKEN_PROGRAM_ID, amount: '1', decimals: 40 }]) as never, OWNER, MINT)).rejects.toThrow(/decimals/);
  });
});
