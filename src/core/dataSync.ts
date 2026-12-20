// ── Cloud Data Persistence via Supabase Storage ────────────────────────────
// Syncs local data/ and logs/ files to Supabase Storage so they survive
// Render's ephemeral filesystem restarts.
//
// Strategy:
//   1. On boot: download all files from Supabase → local disk
//   2. Periodic: upload changed files (by mtime) every SYNC_INTERVAL_MS
//   3. On shutdown: final upload of all tracked files
//
// Isolation guard: the Supabase credentials alone are not enough to sync. The bucket holds the
// production trade history and journal, and a second service (staging, a clone, a local run)
// that inherited the credentials would download them over its own files and then upload its own
// over production every 30 s. So sync also requires DATA_SYNC_ALLOW_SERVICE to equal this
// service's own RENDER_SERVICE_ID, which Render injects per service and which cannot be copied
// between services the way an environment variable can. Anything else leaves sync off and makes
// no request to Supabase at all.

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { logger } from './logger';

const SYNC_INTERVAL_MS = 30_000; // 30 seconds

function getTrackedFiles(dataDirName: string, logDirName: string): string[] {
  return [
    `${dataDirName}/paperTrades.json`,
    `${dataDirName}/journal.db`,
    `${dataDirName}/deployer_intelligence.json`,
    `${dataDirName}/deployers.json`,
    `${dataDirName}/wallets.json`,
    `${dataDirName}/ml_model.json`,
    `${dataDirName}/hmm_regime.json`,
    `${dataDirName}/sentinel_events.json`,
    `${logDirName}/engine.log`,
  ];
}

interface FileState {
  localPath: string;
  remotePath: string;
  lastSyncedMtime: number;
}

export class DataSync {
  private supabaseUrl: string;
  private supabaseKey: string;
  private bucket: string;
  private files: FileState[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private rootDir: string;
  private allowedServiceId: string;
  private serviceId: string;

  constructor() {
    this.supabaseUrl = process.env.SUPABASE_URL || '';
    this.supabaseKey = process.env.SUPABASE_SERVICE_KEY || '';
    this.bucket = process.env.SUPABASE_BUCKET || 'trading-data';
    this.allowedServiceId = (process.env.DATA_SYNC_ALLOW_SERVICE || '').trim();
    this.serviceId = (process.env.RENDER_SERVICE_ID || '').trim();
    this.rootDir = process.cwd();

    const dataDirName = (process.env.DATA_DIR || './data').replace(/^\.\//, '').replace(/\\/g, '/').replace(/^\/+/, '');
    const logDirName = (process.env.LOG_DIR || './logs').replace(/^\.\//, '').replace(/\\/g, '/').replace(/^\/+/, '');

    for (const rel of getTrackedFiles(dataDirName, logDirName)) {
      this.files.push({
        localPath: path.resolve(this.rootDir, rel),
        remotePath: rel.replace(/\\/g, '/'),
        lastSyncedMtime: 0,
      });
    }
  }

  private get configured(): boolean {
    return !!(this.supabaseUrl && this.supabaseKey);
  }

  /**
   * Why sync is off although Supabase credentials are present, or undefined when it may run
   * (or when there are no credentials, in which case there is nothing to guard).
   */
  get blockedReason(): string | undefined {
    if (!this.configured) return undefined;
    if (!this.allowedServiceId) {
      return 'DATA_SYNC_ALLOW_SERVICE is not set; set it to this service\'s RENDER_SERVICE_ID to allow sync';
    }
    if (!this.serviceId) {
      return 'RENDER_SERVICE_ID is not set (not running on Render); sync is only allowed on the Render service named in DATA_SYNC_ALLOW_SERVICE';
    }
    if (this.allowedServiceId !== this.serviceId) {
      return `this service is "${this.serviceId}" but sync is allowed only for "${this.allowedServiceId}"`;
    }
    return undefined;
  }

  get enabled(): boolean {
    return this.configured && this.blockedReason === undefined;
  }

  // ── Restore all files from Supabase on boot ──────────────────────────────
  async restore(): Promise<void> {
    if (!this.enabled) {
      const blocked = this.blockedReason;
      if (blocked) {
        logger.warn(`DataSync disabled — Supabase credentials are present but ${blocked}. No request to Supabase will be made.`);
      } else {
        logger.warn('DataSync disabled — SUPABASE_URL or SUPABASE_SERVICE_KEY not set');
      }
      return;
    }

    logger.info('DataSync: restoring files from Supabase Storage...');
    let restored = 0;

    for (const file of this.files) {
      try {
        const data = await this.download(file.remotePath);
        if (data) {
          // Ensure directory exists
          const dir = path.dirname(file.localPath);
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          fs.writeFileSync(file.localPath, data);
          const stat = fs.statSync(file.localPath);
          file.lastSyncedMtime = stat.mtimeMs;
          restored++;
          logger.info(`DataSync: restored ${file.remotePath} (${data.length} bytes)`);
        }
      } catch (err) {
        // File might not exist in cloud yet — that's fine
        logger.debug(`DataSync: ${file.remotePath} not in cloud yet`);
      }
    }

    logger.info(`DataSync: restore complete (${restored}/${this.files.length} files)`);
  }

  // ── Start periodic sync ──────────────────────────────────────────────────
  start(): void {
    if (!this.enabled) return;

    this.timer = setInterval(() => {
      this.syncChanged().catch((err) => {
        logger.error('DataSync: periodic sync failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, SYNC_INTERVAL_MS);

    logger.info(`DataSync: periodic sync started (every ${SYNC_INTERVAL_MS / 1000}s)`);
  }

  // ── Upload only files that changed since last sync ───────────────────────
  async syncChanged(): Promise<void> {
    if (!this.enabled) return;
    for (const file of this.files) {
      try {
        if (!fs.existsSync(file.localPath)) continue;

        const stat = fs.statSync(file.localPath);
        if (stat.mtimeMs <= file.lastSyncedMtime) continue;

        const data = fs.readFileSync(file.localPath);
        await this.upload(file.remotePath, data);
        file.lastSyncedMtime = stat.mtimeMs;
        logger.debug(`DataSync: synced ${file.remotePath} (${data.length} bytes)`);
      } catch (err) {
        logger.error(`DataSync: failed to sync ${file.remotePath}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // ── Final sync + stop timer ──────────────────────────────────────────────
  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (!this.enabled) return;

    logger.info('DataSync: final sync on shutdown...');
    // Force-sync all existing files regardless of mtime
    for (const file of this.files) {
      try {
        if (!fs.existsSync(file.localPath)) continue;
        const data = fs.readFileSync(file.localPath);
        await this.upload(file.remotePath, data);
        logger.info(`DataSync: final sync ${file.remotePath}`);
      } catch (err) {
        logger.error(`DataSync: shutdown sync failed for ${file.remotePath}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // ── Supabase Storage: download ───────────────────────────────────────────
  private download(remotePath: string): Promise<Buffer | null> {
    const url = `${this.supabaseUrl}/storage/v1/object/${this.bucket}/${remotePath}`;
    return this.httpRequest('GET', url);
  }

  // ── Supabase Storage: upload (upsert) ────────────────────────────────────
  private upload(remotePath: string, data: Buffer): Promise<Buffer | null> {
    const url = `${this.supabaseUrl}/storage/v1/object/${this.bucket}/${remotePath}`;
    return this.httpRequest('PUT', url, data);
  }

  // ── HTTP helper ──────────────────────────────────────────────────────────
  private httpRequest(
    method: string,
    url: string,
    body?: Buffer,
  ): Promise<Buffer | null> {
    // Single choke point for all Supabase traffic: nothing goes out unless sync is allowed.
    if (!this.enabled) {
      return Promise.reject(new Error('DataSync is disabled; refusing to contact Supabase'));
    }
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const mod = parsed.protocol === 'https:' ? https : http;

      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.supabaseKey}`,
        apikey: this.supabaseKey,
      };

      if (body) {
        headers['Content-Type'] = 'application/octet-stream';
        headers['Content-Length'] = String(body.length);
        headers['x-upsert'] = 'true';
      }

      const req = mod.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const result = Buffer.concat(chunks);
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve(result);
            } else if (res.statusCode === 404 && method === 'GET') {
              resolve(null); // File doesn't exist yet
            } else {
              reject(
                new Error(
                  `Supabase ${method} ${parsed.pathname} → ${res.statusCode}: ${result.toString().slice(0, 200)}`,
                ),
              );
            }
          });
        },
      );

      req.on('error', reject);
      req.setTimeout(15_000, () => {
        req.destroy(new Error('Request timed out'));
      });

      if (body) req.write(body);
      req.end();
    });
  }
}
