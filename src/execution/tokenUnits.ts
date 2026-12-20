/**
 * Token base-unit helpers.
 *
 * INVARIANT: every SELL quantity is an integer count of token base units
 * (never SOL lamports, never a UI amount, never a float). Quantities are held
 * as bigint in memory and as base-10 strings on disk, so values above 2^53
 * survive intact.
 */

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** Largest value an SPL token amount (u64) can hold. */
export const U64_MAX = (1n << 64n) - 1n;

/** Mints with more decimals than this are refused rather than guessed at. */
export const MAX_SUPPORTED_DECIMALS = 18;

export class TokenUnitError extends Error {
  constructor(public readonly code: 'INVALID_AMOUNT' | 'INVALID_DECIMALS' | 'UNKNOWN_TOKEN_PROGRAM', message: string) {
    super(message);
    this.name = 'TokenUnitError';
  }
}

/**
 * Parse a raw token quantity. Accepts a bigint or a string of decimal digits.
 * JS numbers are refused outright: a float or a lamport-scaled number is the
 * exact mistake this guards against, and numbers above 2^53 silently lose
 * precision.
 */
export function parseRawAmount(value: unknown, opts: { allowZero?: boolean } = {}): bigint {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    parsed = BigInt(value);
  } else {
    throw new TokenUnitError(
      'INVALID_AMOUNT',
      `token amount must be a bigint or a digit string of base units, got ${typeof value}`
    );
  }
  if (parsed < 0n || parsed > U64_MAX) {
    throw new TokenUnitError('INVALID_AMOUNT', 'token amount is outside the u64 range');
  }
  if (parsed === 0n && !opts.allowZero) {
    throw new TokenUnitError('INVALID_AMOUNT', 'token amount must be greater than zero');
  }
  return parsed;
}

export function validateDecimals(decimals: unknown): number {
  if (
    typeof decimals !== 'number' ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > MAX_SUPPORTED_DECIMALS
  ) {
    throw new TokenUnitError(
      'INVALID_DECIMALS',
      `decimals must be an integer in 0..${MAX_SUPPORTED_DECIMALS}, got ${String(decimals)}`
    );
  }
  return decimals;
}

export function isKnownTokenProgram(program: unknown): program is string {
  return program === TOKEN_PROGRAM_ID || program === TOKEN_2022_PROGRAM_ID;
}

export function validateTokenProgram(program: unknown): string {
  if (!isKnownTokenProgram(program)) {
    throw new TokenUnitError('UNKNOWN_TOKEN_PROGRAM', `unknown token program: ${String(program)}`);
  }
  return program;
}

/** Display only. Never feed the result back into an order amount. */
export function rawToUiString(raw: bigint, decimals: number): string {
  validateDecimals(decimals);
  if (decimals === 0) return raw.toString();
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
