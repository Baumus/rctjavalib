'use strict';

/* global afterEach:readonly, beforeEach:readonly, describe:readonly, expect:readonly, jest:readonly, test:readonly */
const Connection = require('./connection');
const { Command, Datagram, Identifier, SOCStrategy } = require('./datagram');

function encodeFloat32(value) {
  const buf = Buffer.alloc(4);
  buf.writeFloatBE(value, 0);
  return Array.from(buf);
}

describe('fresh telemetry queries', () => {
  let conn;
  let requests;
  let replies;

  beforeEach(() => {
    jest.useFakeTimers();
    conn = new Connection('offline.invalid', 1, 5000);
    conn.conn = { destroyed: false };
    requests = [];
    replies = [];
    let frame;
    conn.builder.build = (dg) => {
      frame = dg;
    };
    conn.send = jest.fn(async () => {
      requests.push({ cmd: frame.cmd, id: frame.id });
      if (frame.cmd === Command.READ && replies.length) {
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        if (reply === null) return; // simulate silence / timeout
        setTimeout(() => conn._handleDatagram(new Datagram(Command.RESPONSE, frame.id, reply)), 0);
      }
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('query() and fresh: false reuse a valid cache entry within TTL', async () => {
    replies.push(encodeFloat32(1200));

    const first = conn.query(Identifier.SOLAR_GEN_A_POWER_W);
    await jest.advanceTimersByTimeAsync(1);
    expect(await first).toBe(1200);
    expect(await conn.query(Identifier.SOLAR_GEN_A_POWER_W)).toBe(1200);
    expect(await conn.query(Identifier.SOLAR_GEN_A_POWER_W, { fresh: false })).toBe(1200);
    expect(requests).toHaveLength(1);
  });

  test('query(id, { fresh: true }) bypasses valid cache and updates it for later cached reads', async () => {
    replies.push(encodeFloat32(1200), encodeFloat32(1850));

    const initial = conn.query(Identifier.SOLAR_GEN_A_POWER_W);
    await jest.advanceTimersByTimeAsync(1);
    expect(await initial).toBe(1200);

    await jest.advanceTimersByTimeAsync(1000); // still well within 5000ms TTL
    const refreshed = conn.query(Identifier.SOLAR_GEN_A_POWER_W, { fresh: true });
    await jest.advanceTimersByTimeAsync(1);
    expect(await refreshed).toBe(1850);
    expect(requests).toHaveLength(2);

    // Subsequent default read sees the updated cached value with no extra transport call.
    expect(await conn.query(Identifier.SOLAR_GEN_A_POWER_W)).toBe(1850);
    expect(requests).toHaveLength(2);
  });

  test('fresh: true returns decoded values in usual shape across register types', async () => {
    // Enum with mapping
    replies.push([SOCStrategy.INTERNAL], [SOCStrategy.EXTERNAL]);
    const p1 = conn.query(Identifier.POWER_MNG_SOC_STRATEGY);
    await jest.advanceTimersByTimeAsync(1);
    expect(await p1).toBe(SOCStrategy.toString(SOCStrategy.INTERNAL));

    const p2 = conn.query(Identifier.POWER_MNG_SOC_STRATEGY, { fresh: true });
    await jest.advanceTimersByTimeAsync(1);
    expect(await p2).toBe(SOCStrategy.toString(SOCStrategy.EXTERNAL));

    // Raw datagram (no type handler)
    const rawId = { id: Identifier.SOLAR_GEN_A_POWER_W.id, type: null };
    replies.push(encodeFloat32(42));
    const p3 = conn.query(rawId, { fresh: true });
    await jest.advanceTimersByTimeAsync(1);
    const dg = await p3;
    expect(dg).toBeInstanceOf(Datagram);
    expect(dg.float32()).toBe(42);

    // BATTERY_STATUS is just a normal read with no protective handover side effect
    replies.push([0, 0, 0, 0], [0, 0, 0, 8]);
    const s1 = conn.query(Identifier.BATTERY_STATUS);
    await jest.advanceTimersByTimeAsync(1);
    expect(await s1).toBe(0);

    const s2 = conn.query(Identifier.BATTERY_STATUS, { fresh: true });
    await jest.advanceTimersByTimeAsync(1);
    expect(await s2).toBe(8);
    expect(requests.filter((r) => r.cmd === Command.WRITE)).toHaveLength(0);
    expect(requests).toHaveLength(5);
  });

  test('fresh: true rejects on transport failure with a warm cache without returning stale data', async () => {
    replies.push(encodeFloat32(1000), new Error('offline'));

    const warm = conn.query(Identifier.SOLAR_GEN_A_POWER_W);
    await jest.advanceTimersByTimeAsync(1);
    expect(await warm).toBe(1000);

    const fresh = conn.query(Identifier.SOLAR_GEN_A_POWER_W, { fresh: true });
    await expect(fresh).rejects.toThrow(/offline/);
    expect(requests).toHaveLength(2);
  });

  test('fresh: true rejects on timeout with a warm cache without returning stale data', async () => {
    conn.connect = jest.fn(async () => {
      conn.conn = { destroyed: false, destroy: jest.fn() };
    });
    replies.push(encodeFloat32(1000), null, null);

    const warm = conn.query(Identifier.SOLAR_GEN_A_POWER_W);
    await jest.advanceTimersByTimeAsync(1);
    expect(await warm).toBe(1000);

    const fresh = expect(
      conn.query(Identifier.SOLAR_GEN_A_POWER_W, { fresh: true })
    ).rejects.toMatchObject({ code: 'RCT_RX_TIMEOUT' });
    await jest.advanceTimersByTimeAsync(21000);
    await fresh;
    expect(requests).toHaveLength(3); // 1 initial + 1 fresh + 1 timeout retry
  });

  test('fresh: true rejects malformed payload without poisoning cache', async () => {
    replies.push(encodeFloat32(1000), [0, 0], new Error('offline'));

    const warm = conn.query(Identifier.SOLAR_GEN_A_POWER_W);
    await jest.advanceTimersByTimeAsync(1);
    expect(await warm).toBe(1000);

    const fresh = expect(
      conn.query(Identifier.SOLAR_GEN_A_POWER_W, { fresh: true })
    ).rejects.toThrow(/offline/);
    await jest.advanceTimersByTimeAsync(200);
    await fresh;

    // Warm cache remains valid and uncorrupted.
    expect(await conn.query(Identifier.SOLAR_GEN_A_POWER_W)).toBe(1000);
    expect(requests).toHaveLength(3);
  });

  test('legacy helper methods still accept a string second argument and use cache', async () => {
    replies.push(encodeFloat32(750));

    const first = conn.queryFloat32(Identifier.SOLAR_GEN_A_POWER_W);
    await jest.advanceTimersByTimeAsync(1);
    expect(await first).toBe(750);
    expect(await conn.queryFloat32(Identifier.SOLAR_GEN_A_POWER_W)).toBe(750);
    expect(requests).toHaveLength(1);
  });

  test('invalid identifier still rejects', async () => {
    await expect(conn.query({}, { fresh: true })).rejects.toThrow(/Invalid or unknown identifier/);
  });
});
