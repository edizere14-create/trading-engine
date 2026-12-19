/**
 * Secret scrubbing for log output.
 *
 * Three layers, so a key does not reach the logs whichever way it is written:
 *   1. api-key query parameters (?api-key=...), as before.
 *   2. Registered secrets: the key parts of the configured RPC URLs and API keys, registered at
 *      startup and masked wherever they appear, including inside error text with no URL around it.
 *   3. Path tokens and user:password@ parts of URLs on known RPC providers (QuickNode puts the
 *      token in the path: https://name.solana-mainnet.quiknode.pro/<token>/). Other hosts are left
 *      alone, because explorer and DexScreener URLs carry token addresses that are not secrets.
 */

const REDACTED = 'REDACTED';
const MIN_SECRET_LENGTH = 16;
const MIN_PATH_TOKEN_LENGTH = 20;

const RPC_HOST =
  /(?:^|\.)(?:quiknode\.pro|quicknode\.com|alchemy(?:api)?\.(?:com|io)|infura\.io|helius-rpc\.com|helius\.xyz|ankr\.com|chainstack\.com|getblock\.(?:io|us)|drpc\.(?:org|live)|blastapi\.io|nownodes\.io|tatum\.io|rpcpool\.com|triton\.one)$/i;

const secrets = new Set<string>();

/** Register a value to mask everywhere. Values shorter than 16 characters are ignored. */
export function registerSecret(value: string | undefined | null): void {
  if (typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) secrets.add(value);
}

/** Register the secret parts of a URL: long path segments, key-like query values, userinfo. */
export function registerUrlSecrets(rawUrl: string | undefined | null): void {
  if (!rawUrl) return;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return;
  }
  for (const seg of u.pathname.split('/')) registerSecret(seg);
  for (const [k, v] of u.searchParams) {
    if (/key|token|secret|auth|sig|pass/i.test(k)) registerSecret(v);
  }
  registerSecret(u.password);
}

/** Test helper. */
export function clearRegisteredSecrets(): void {
  secrets.clear();
}

const URL_WITH_PATH = /((?:https?|wss?):\/\/)([^\s"'<>/?#]*@)?([^\s"'<>/?#:]+)(:\d+)?((?:\/[^\s"'<>/?#]*)*)/gi;

export function scrubSecrets(input: string): string {
  let s = input.replace(/([?&]api[-_]key=)[^&"'\s)]+/gi, `$1${REDACTED}`);

  s = s.replace(URL_WITH_PATH, (match, scheme: string, userinfo: string | undefined, host: string, port: string | undefined, path: string) => {
    if (!RPC_HOST.test(host)) return match;
    const maskedPath = path
      .split('/')
      .map((seg) => (seg.length >= MIN_PATH_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(seg) ? REDACTED : seg))
      .join('/');
    return `${scheme}${userinfo ? `${REDACTED}@` : ''}${host}${port ?? ''}${maskedPath}`;
  });

  if (secrets.size > 0) {
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      if (s.includes(secret)) s = s.split(secret).join(REDACTED);
    }
  }
  return s;
}

/** Scrub every string inside a value, copying objects and arrays. */
export function scrubDeep(v: unknown): unknown {
  if (typeof v === 'string') return scrubSecrets(v);
  if (Array.isArray(v)) return v.map(scrubDeep);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, u]) => [k, scrubDeep(u)]));
  }
  return v;
}
