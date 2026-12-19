const Connection = require('./connection');
const { Command, Datagram, Identifier } = require('./datagram');

const target = Identifier.POWER_MNG_USE_GRID_POWER_ENABLE;
const status = Identifier.BATTERY_STATUS;

describe('transport response ordering', () => {
    let conn, frame;

    beforeEach(() => {
        jest.useFakeTimers();
        conn = new Connection('offline.invalid', 1, 0);
        conn.conn = { destroyed: false };
        conn.builder.build = dg => { frame = dg; };
        conn.send = jest.fn(async () => {
            if (frame.cmd !== Command.READ) return;
            const data = frame.id === status.id ? [0, 0, 0, 0] : [1];
            const reply = new Datagram(Command.RESPONSE, frame.id, data);
            if (frame.id === status.id) setTimeout(() => conn._handleDatagram(reply), 0);
            else conn._handleDatagram(reply);
        });
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    test('a guarded write accepts a response arriving before send settles', async () => {
        const result = conn.writeMode([{ identifier: target, value: true }]);
        await jest.advanceTimersByTimeAsync(11000);
        expect(await result).toEqual({ outcome: 'verified', verified: 1 });
        expect(conn.send).toHaveBeenCalledTimes(3);
        expect(conn._waiter).toBeNull();
    });

    test('a readback send failure clears the waiter and never repeats the write', async () => {
        const failure = new Error('test send failure');
        const send = conn.send.getMockImplementation();
        conn.send.mockImplementation(async (...args) => {
            if (frame.cmd === Command.READ && frame.id === target.id) throw failure;
            return send(...args);
        });
        const result = conn.writeMode([{ identifier: target, value: true }]);
        await jest.advanceTimersByTimeAsync(11000);
        expect(await result).toMatchObject({ outcome: 'unknown', verified: 0, error: failure });
        expect(conn.send).toHaveBeenCalledTimes(3);
        expect(conn._waiter).toBeNull();
    });
    test('a readback timeout preserves the cause and never repeats the write', async () => {
        const send = conn.send.getMockImplementation();
        conn.send.mockImplementation(async (...args) => {
            if (frame.cmd === Command.READ && frame.id === target.id) return;
            return send(...args);
        });
        const result = conn.writeMode([{ identifier: target, value: true }]);
        await jest.advanceTimersByTimeAsync(11000);
        const outcome = await result;
        expect(outcome).toMatchObject({ outcome: 'unknown', verified: 0 });
        expect(outcome.error.message).toMatch(/^Fallback Read failed/);
        expect(outcome.error.cause.message).toBe('Receive timed out after 8000 ms');
        expect(conn.send).toHaveBeenCalledTimes(3);
        expect(conn._waiter).toBeNull();
    });

});
