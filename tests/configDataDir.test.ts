/** Startup makes sure the data directory exists: the graduation record and the journal are written there. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../src/core/config';

it('loading the configuration creates DATA_DIR, parents included', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'data-dir-'));
  const dataDir = path.join(root, 'not', 'there', 'yet');
  const saved = process.env;
  process.env = {
    ...saved,
    HELIUS_API_KEY: 'test',
    PRIMARY_RPC: 'http://127.0.0.1:1',
    BACKUP_RPC: 'http://localhost:1',
    INITIAL_CAPITAL_USD: '1000',
    PAPER_MODE: 'true',
    LIVE_TRADING_ARMED: 'false',
    MODE: '',
    DATA_DIR: dataDir,
    LOG_DIR: path.join(root, 'logs'),
  };
  try {
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(config.load().DATA_DIR).toBe(dataDir);
    expect(fs.statSync(dataDir).isDirectory()).toBe(true);
  } finally {
    process.env = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
