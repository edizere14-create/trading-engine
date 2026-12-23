/**
 * Callers send alerts with `void telegram.send(...)`, so send() must never reject: an unhandled rejection
 * shuts the engine down.
 */
import axios from 'axios';
import { logger } from '../src/core/logger';
import { TelegramNotifier } from '../src/notifications/telegramNotifier';

jest.mock('axios');
jest.mock('../src/core/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const post = axios.post as jest.Mock;
beforeEach(() => jest.clearAllMocks());

it.each<[string, () => void]>([
  ['the request fails', () => post.mockRejectedValue(new Error('network down'))],
  ['the request fails with something that is not an Error', () => post.mockRejectedValue('timeout')],
  ['the request throws at once', () => post.mockImplementation(() => { throw new Error('bad request'); })],
  ['the API answers not ok', () => post.mockResolvedValue({ status: 200, data: { ok: false } })],
  ['there is no reply at all', () => post.mockResolvedValue(undefined)],
])('send() resolves and logs a warning when %s', async (_case, arrange) => {
  arrange();
  await expect(new TelegramNotifier('1:test', '1').send('alert')).resolves.toBeUndefined();
  expect(post).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledTimes(1);
});
