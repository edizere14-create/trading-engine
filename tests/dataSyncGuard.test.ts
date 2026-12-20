/**
 * DataSync isolation guard: Supabase credentials alone must not enable sync. The bucket holds the
 * production trade history, so a second service that inherited the credentials (staging, a clone,
 * a local run) has to stay completely off Supabase: no download over its own files, no upload.
 */
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import * as https from 'https';
import * as http from 'http';
import { DataSync } from '../src/core/dataSync';
import { logger } from '../src/core/logger';

jest.mock('https');
jest.mock('http');

const mockedHttpsRequest = https.request as unknown as jest.Mock;
const mockedHttpRequest = http.request as unknown as jest.Mock;

const KEYS = [
  'SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'SUPABASE_BUCKET',
  'DATA_SYNC_ALLOW_SERVICE', 'RENDER_SERVICE_ID', 'DATA_DIR', 'LOG_DIR',
];
const TMP_DIR = 'tmp-datasync-guard-test';
const TRADES = path.resolve(process.cwd(), TMP_DIR, 'paperTrades.json');

const saved: Record<string, string | undefined> = {};

/** A Supabase that answers every GET with 404 and every PUT with 200, recording the calls. */
function fakeSupabase() {
  const calls: Array<{ method: string; path: string }> = [];
  const impl = (opts: { method: string; path: string }, cb: (res: EventEmitter & { statusCode?: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & Record<string, unknown>;
    req.write = () => true;
    req.setTimeout = () => req;
    req.destroy = () => req;
    req.end = () => {
      calls.push({ method: opts.method, path: opts.path });
      const res = new EventEmitter() as EventEmitter & { statusCode?: number };
      res.statusCode = opts.method === 'GET' ? 404 : 200;
      cb(res);
      process.nextTick(() => res.emit('end'));
    };
    return req;
  };
  mockedHttpsRequest.mockImplementation(impl);
  mockedHttpRequest.mockImplementation(impl);
  return calls;
}

function configure(env: Record<string, string | undefined>): DataSync {
  for (const k of KEYS) delete process.env[k];
  process.env.DATA_DIR = TMP_DIR;
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) process.env[k] = v;
  }
  return new DataSync();
}

const CREDS = { SUPABASE_URL: 'https://prod-project.supabase.co', SUPABASE_SERVICE_KEY: 'service-key' };

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k];
});

beforeEach(() => {
  jest.clearAllMocks();
  fs.mkdirSync(path.dirname(TRADES), { recursive: true });
  fs.writeFileSync(TRADES, '[{"local":"staging trade"}]');
});

afterEach(() => {
  jest.useRealTimers();
  fs.rmSync(path.resolve(process.cwd(), TMP_DIR), { recursive: true, force: true });
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** Runs every public entry point. Returns the timer count right after start(), before shutdown() clears it. */
async function exerciseEverything(sync: DataSync): Promise<number> {
  await sync.restore();
  await sync.syncChanged();
  sync.start();
  const timersAfterStart = jest.getTimerCount();
  await sync.shutdown();
  return timersAfterStart;
}

describe('DataSync isolation guard', () => {
  describe('nothing may reach Supabase', () => {
    const blockedCases: Array<[string, Record<string, string | undefined>]> = [
      ['credentials but no DATA_SYNC_ALLOW_SERVICE', { ...CREDS }],
      ['credentials copied from production, but this is a different service (staging)',
        { ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod', RENDER_SERVICE_ID: 'srv-staging' }],
      ['credentials and allow-list, but not running on Render (no RENDER_SERVICE_ID)',
        { ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod' }],
      ['service id differs only by case', { ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod', RENDER_SERVICE_ID: 'SRV-PROD' }],
      ['RENDER_SERVICE_ID set but no allow-list', { ...CREDS, RENDER_SERVICE_ID: 'srv-prod' }],
    ];

    it.each(blockedCases)('%s: disabled, no request, local files untouched, no timer', async (_n, env) => {
      const calls = fakeSupabase();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const sync = configure(env);
      const timersBefore = jest.getTimerCount();

      expect(sync.enabled).toBe(false);
      expect(sync.blockedReason).toEqual(expect.any(String));

      const timersAfterStart = await exerciseEverything(sync);

      expect(calls).toHaveLength(0);
      expect(mockedHttpsRequest).not.toHaveBeenCalled();
      expect(mockedHttpRequest).not.toHaveBeenCalled();
      expect(timersAfterStart).toBe(timersBefore); // start() armed nothing
      expect(fs.readFileSync(TRADES, 'utf8')).toBe('[{"local":"staging trade"}]');
    });

    // The ids must match in full. A prefix, a suffix, a substring, a list or a pattern is not a match.
    it.each([
      ['actual id extends the allowed one (prefix)', 'srv-prod', 'srv-prod-staging'],
      ['allowed id extends the actual one', 'srv-prod-staging', 'srv-prod'],
      ['allowed id is only a prefix of the actual id', 'srv-pro', 'srv-prod'],
      ['allowed id is only a suffix of the actual id', 'prod', 'srv-prod'],
      ['allowed id is only a substring of the actual id', 'v-pro', 'srv-prod'],
      ['allowed value is a list containing the actual id', 'srv-prod,srv-staging', 'srv-staging'],
      ['allowed value is a wildcard', '*', 'srv-staging'],
      ['allowed value is a regular expression', 'srv-.*', 'srv-staging'],
      ['whitespace inside the id', 'srv- prod', 'srv-prod'],
    ])('exact match only: %s', async (_n, allowed, actual) => {
      const calls = fakeSupabase();
      const sync = configure({ ...CREDS, DATA_SYNC_ALLOW_SERVICE: allowed, RENDER_SERVICE_ID: actual });

      expect(sync.enabled).toBe(false);
      await sync.restore();
      await sync.syncChanged();
      expect(calls).toHaveLength(0);
    });

    it('the blocked-restore warning names both ids so a mistake is easy to spot', async () => {
      fakeSupabase();
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const sync = configure({ ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod', RENDER_SERVICE_ID: 'srv-staging' });

      await sync.restore();

      const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('srv-staging');
      expect(text).toContain('srv-prod');
      expect(text).toContain('No request to Supabase will be made');
      warn.mockRestore();
    });

    it.each([
      ['no allow-list', { ...CREDS, RENDER_SERVICE_ID: 'srv-x' }, 'DATA_SYNC_ALLOW_SERVICE is not set'],
      ['not on Render', { ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod' }, 'RENDER_SERVICE_ID is not set'],
      ['other service', { ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod', RENDER_SERVICE_ID: 'srv-x' }, 'allowed only for "srv-prod"'],
    ])('blockedReason says what is wrong: %s', (_n, env, text) => {
      expect(configure(env).blockedReason).toContain(text);
    });

    it('a direct upload attempt on a blocked instance is refused at the network layer too', async () => {
      const calls = fakeSupabase();
      const sync = configure({ ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod', RENDER_SERVICE_ID: 'srv-staging' });

      await expect(
        (sync as unknown as { upload(p: string, d: Buffer): Promise<unknown> }).upload('data/paperTrades.json', Buffer.from('x')),
      ).rejects.toThrow('refusing to contact Supabase');
      expect(calls).toHaveLength(0);
    });
  });

  describe('no credentials: behaviour unchanged', () => {
    it('stays off, makes no request, and logs the original message (the staging boot check)', async () => {
      const calls = fakeSupabase();
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      const sync = configure({});

      await exerciseEverything(sync);

      expect(sync.enabled).toBe(false);
      expect(sync.blockedReason).toBeUndefined();
      expect(calls).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith('DataSync disabled — SUPABASE_URL or SUPABASE_SERVICE_KEY not set');
      warn.mockRestore();
    });
  });

  describe('the production service keeps syncing', () => {
    const PROD = { ...CREDS, DATA_SYNC_ALLOW_SERVICE: 'srv-prod', RENDER_SERVICE_ID: 'srv-prod' };

    it('allowed: restore downloads, syncChanged uploads, the timer runs', async () => {
      const calls = fakeSupabase();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      const sync = configure(PROD);
      const timersBefore = jest.getTimerCount();

      expect(sync.enabled).toBe(true);
      expect(sync.blockedReason).toBeUndefined();

      await sync.restore();
      expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThan(0);

      await sync.syncChanged();
      expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('paperTrades.json'))).toBe(true);

      sync.start();
      expect(jest.getTimerCount()).toBe(timersBefore + 1);
      await sync.shutdown();
      expect(jest.getTimerCount()).toBe(timersBefore);
    });

    it('ignores surrounding whitespace in the allow-list value', async () => {
      fakeSupabase();
      const sync = configure({ ...PROD, DATA_SYNC_ALLOW_SERVICE: '  srv-prod \n' });
      expect(sync.enabled).toBe(true);
    });
  });
});
