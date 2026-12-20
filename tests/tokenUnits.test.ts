import {
  parseRawAmount,
  validateDecimals,
  validateTokenProgram,
  rawToUiString,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  U64_MAX,
  TokenUnitError,
} from '../src/execution/tokenUnits';

describe('tokenUnits: SELL amounts are integer base units', () => {
  it('accepts bigint and digit strings', () => {
    expect(parseRawAmount(5n)).toBe(5n);
    expect(parseRawAmount('123456789012345678')).toBe(123456789012345678n); // > 2^53, exact
  });

  it('refuses JS numbers (floats, lamport-scaled values, precision loss)', () => {
    for (const bad of [100, 1.5, NaN, Infinity, 2 ** 60]) {
      expect(() => parseRawAmount(bad)).toThrow(TokenUnitError);
    }
  });

  it('refuses decimals strings, negatives, empty, exponent and hex forms', () => {
    for (const bad of ['1.5', '-1', '', ' 1', '1e6', '0x10', 'abc', null, undefined, {}]) {
      expect(() => parseRawAmount(bad)).toThrow(TokenUnitError);
    }
  });

  it('refuses zero unless allowed, and anything above u64', () => {
    expect(() => parseRawAmount(0n)).toThrow(/greater than zero/);
    expect(parseRawAmount(0n, { allowZero: true })).toBe(0n);
    expect(parseRawAmount(U64_MAX)).toBe(U64_MAX);
    expect(() => parseRawAmount(U64_MAX + 1n)).toThrow(/u64/);
    expect(() => parseRawAmount(-1n)).toThrow(TokenUnitError);
  });

  it('validates decimals', () => {
    expect(validateDecimals(0)).toBe(0);
    expect(validateDecimals(9)).toBe(9);
    for (const bad of [-1, 19, 1.5, NaN, '6', null, undefined]) {
      expect(() => validateDecimals(bad)).toThrow(/decimals/);
    }
  });

  it('knows exactly two token programs', () => {
    expect(validateTokenProgram(TOKEN_PROGRAM_ID)).toBe(TOKEN_PROGRAM_ID);
    expect(validateTokenProgram(TOKEN_2022_PROGRAM_ID)).toBe(TOKEN_2022_PROGRAM_ID);
    expect(() => validateTokenProgram('11111111111111111111111111111111')).toThrow(TokenUnitError);
    expect(() => validateTokenProgram(undefined)).toThrow(TokenUnitError);
  });

  it('formats for display only', () => {
    expect(rawToUiString(1_500_000n, 6)).toBe('1.5');
    expect(rawToUiString(5n, 6)).toBe('0.000005');
    expect(rawToUiString(42n, 0)).toBe('42');
    expect(rawToUiString(1_000_000n, 6)).toBe('1');
  });
});
