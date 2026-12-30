'use strict';

/* global expect:readonly, jest:readonly, test:readonly */
const Connection = require('./connection');

test('timed out read retires stream before another same-register request', async () => {
  const c = new Connection('offline.invalid', 1, 0);
  const old = { destroy: jest.fn() };
  c.conn = old;
  c.send = async () => {};
  await expect(c._sendRead({ id: 42 }, 10)).rejects.toThrow(/timed out/);
  expect(old.destroy).toHaveBeenCalledTimes(1);
  expect(c.conn).toBeNull();
  expect(c._waiter).toBeNull();
});
test('silent peer allows only one retry and releases FIFO', async () => {
  jest.useFakeTimers();
  try {
    const c = new Connection('offline.invalid', 1, 0);
    c.connect = jest.fn(async () => {
      c.conn = { destroy: jest.fn() };
    });
    c.send = async () => {};
    const read = c._enqueueRequest(() => c.retryOperation(() => c._sendRead({ id: 42 }, 10))).catch((e) => e);
    const next = c._enqueueRequest(async () => 7);
    await jest.advanceTimersByTimeAsync(150);
    expect((await read).code).toBe('RCT_RX_TIMEOUT');
    expect(c.connect).toHaveBeenCalledTimes(2);
    expect(await next).toBe(7);
    expect(c.transportEvents[0]).toMatchObject({ timeouts: 2, retries: 1, register: 42 });
  } finally {
    jest.clearAllTimers(); jest.useRealTimers();
  }
});
