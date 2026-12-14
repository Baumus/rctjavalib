const Connection = require('./connection');
const { Command, Datagram, Identifier, SOCStrategy } = require('./datagram');

const status = Identifier.BATTERY_STATUS;
const strategy = Identifier.POWER_MNG_SOC_STRATEGY;
const target = Identifier.POWER_MNG_USE_GRID_POWER_ENABLE;
const normal = [0, 0, 0, 0];

let port = 12345;

describe('write dispatch status', () => {
    let conn, trace, replies, writeFailure;

    beforeEach(() => {
        jest.useFakeTimers();
        conn = Connection.getPooledConnection('offline.invalid', ++port, 5000);
        conn.conn = { destroyed: false };
        trace = [];
        replies = [];
        writeFailure = null;
        const names = new Map([[status.id, 'status'], [strategy.id, 'strategy'], [target.id, 'target']]);
        let frame;
        conn.builder.build = dg => { frame = dg; };
        conn.send = jest.fn(async () => {
            const { cmd, id, data } = frame;
            trace.push(cmd === Command.READ ? 'read ' + names.get(id) : 'write ' + names.get(id) + ':' + data);
            if (cmd === Command.WRITE && writeFailure) throw writeFailure;
            if (cmd === Command.READ && replies.length) {
                const reply = replies.shift();
                if (reply instanceof Error) throw reply;
                setTimeout(() => conn._handleDatagram(new Datagram(Command.RESPONSE, id, reply)), 0);
            }
        });
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
    });

    const read = ['read status', 'read strategy'];
    const attempt = [...read, 'write strategy:' + SOCStrategy.INTERNAL];
    const verify = [...attempt, 'read strategy'];
    const on = { identifier: target, value: true };
    const off = { identifier: target, value: false };
    const cycle = n => ['read status', 'write target:' + n, 'read target'];

    test('concurrent plans run in FIFO order without interleaving and check each step', async () => {
        replies.push(normal, [1], normal, [0], normal, [1]);
        const active = conn.writeMode([on, off]);
        const queued = conn.writeMode([on]);
        await jest.advanceTimersByTimeAsync(2500);
        expect(await active).toEqual({ outcome: 'verified', verified: 2 });
        expect(await queued).toEqual({ outcome: 'verified', verified: 1 });
        expect(trace).toEqual([...cycle(1), ...cycle(0), ...cycle(1)]);
    });

    test('abort while awaiting normal evidence stops dispatch', async () => {
        const controller = new AbortController();
        replies.push(normal);
        const pending = conn.writeMode([on], { signal: controller.signal });
        controller.abort();
        await jest.advanceTimersByTimeAsync(5);
        expect(await pending).toEqual({ outcome: 'cancelled', verified: 0 });
        expect(trace).toEqual(['read status']);
    });

    test('cancelModeRequests stops both active tail and queued plan', async () => {
        replies.push(normal, [1]);
        const active = conn.writeMode([on, off]);
        const queued = conn.writeMode([off]);
        await jest.advanceTimersByTimeAsync(50);
        conn.cancelModeRequests();
        await jest.advanceTimersByTimeAsync(800);
        expect(await active).toEqual({ outcome: 'unknown', verified: 0 });
        expect(await queued).toEqual({ outcome: 'cancelled', verified: 0 });
        expect(trace).toEqual(cycle(1));
    });

    test('failed second readback is uncertain; no rollback or tail', async () => {
        replies.push(normal, [1], normal, [1]);
        const pending = conn.writeMode([on, off, on]);
        await jest.advanceTimersByTimeAsync(1700);
        expect(await pending).toMatchObject({ outcome: 'unknown', verified: 1 });
        expect(trace).toEqual([...cycle(1), ...cycle(0)]);
    });

    test('protection precedes rejection; connection loss invalidates queued plan and old socket replies', async () => {
        const { EventEmitter } = require('events');
        const dial = jest.spyOn(require('net'), 'createConnection').mockImplementation(() =>
            Object.assign(new EventEmitter(), { setKeepAlive: jest.fn(), destroyed: false }));
        async function connect() {
            const ready = conn.connect();
            conn.conn.emit('connect');
            await ready;
            return conn.conn;
        }
        try {
            conn.conn = null;
            const old = await connect();
            replies.push(normal, [1], [0, 0, 0, 8], [SOCStrategy.EXTERNAL], [SOCStrategy.INTERNAL]);
            const active = conn.writeMode([on, off, off]).catch(error => {
                trace.push('reject');
                return error;
            });
            const queued = conn.writeMode([off, on]);
            await jest.advanceTimersByTimeAsync(900);
            expect(trace).toEqual([...cycle(1), ...attempt]);
            old.destroyed = true;
            old.emit('close');
            await connect();
            await jest.advanceTimersByTimeAsync(800);
            expect(await active).toMatchObject({ code: 'BATTERY_NOT_NORMAL',
                handover: 'verified', modeResult: { outcome: 'partial', verified: 1 } });
            expect(await queued).toEqual({ outcome: 'cancelled', verified: 0 });
            replies.push(normal, [1]);
            const interrupted = conn.writeMode([on, off]);
            await jest.advanceTimersByTimeAsync(50);
            conn.conn.destroyed = true;
            conn.conn.emit('close');
            await connect();
            await jest.advanceTimersByTimeAsync(810);
            expect(await interrupted).toEqual({ outcome: 'unknown', verified: 0 });
            const fresh = conn.writeMode([off]);
            await jest.advanceTimersByTimeAsync(1);
            const receive = jest.spyOn(conn, '_onData');
            old.emit('data', Buffer.from([1]));
            old.emit('close');
            expect(receive).not.toHaveBeenCalled();
            conn._handleDatagram(new Datagram(Command.RESPONSE, status.id, normal));
            replies.push([0]);
            await jest.advanceTimersByTimeAsync(810);
            expect(await fresh).toEqual({ outcome: 'verified', verified: 1 });
            expect(trace).toEqual([...cycle(1), ...verify, 'reject', ...cycle(1), ...cycle(0)]);
        } finally {
            dial.mockRestore();
        }
    });

    test.each([
        ['already internal', [[SOCStrategy.INTERNAL]], null, read, 'already_internal'],
        ['strategy read failure', [new Error('offline')], null, read, 'unknown'],
        ['write failure', [[SOCStrategy.EXTERNAL]], new Error('offline'), attempt, 'write_failed'],
        ['readback timeout', [[SOCStrategy.EXTERNAL]], null, verify, 'unknown'],
        ['readback mismatch', [[SOCStrategy.EXTERNAL], [SOCStrategy.EXTERNAL]], null, verify, 'verification_failed'],
        ['verified', [[SOCStrategy.EXTERNAL], [SOCStrategy.INTERNAL]], null, verify, 'verified']
    ])('protective handover: %s', async (_, responses, failure, expected, outcome) => {
        replies.push([0, 0, 0, 8], ...responses);
        writeFailure = failure;
        const request = conn.write(target, true).catch(error => {
            trace.push('reject');
            return error;
        });
        await jest.advanceTimersByTimeAsync(9000);
        const error = await request;
        expect(trace).toEqual([...expected, 'reject']);
        expect(error).toBeInstanceOf(Error);
        expect(error.code).toBe('BATTERY_NOT_NORMAL');
        expect(error.handover).toBe(outcome);
    });

    test('queued writes distinguish cached INTERNAL from a previous verified handover', async () => {
        const internal = [SOCStrategy.INTERNAL];
        replies.push([0, 0, 0, 8], [SOCStrategy.EXTERNAL], internal,
            [0, 0, 0, 8], internal, [0, 0, 0, 8]);
        const requests = ['verified', 'already_internal', 'already_internal'].map(handover =>
            expect(conn.write(target, true)).rejects.toMatchObject({ code: 'BATTERY_NOT_NORMAL', handover }));
        await jest.advanceTimersByTimeAsync(810);
        await Promise.all(requests);
        expect(trace).toEqual([...verify, ...read, 'read status']);
    });

    async function prime() {
        replies.push(normal);
        const first = conn.query(status);
        await jest.advanceTimersByTimeAsync(1);
        expect(await first).toBe(0);
        expect(await conn.query(status)).toBe(0);
        expect(trace).toEqual(['read status']);
    }

    test.each([8, 1024, 2048])('cached normal transitions to %i before dispatch', async value => {
        await prime();
        let release;
        const blocker = conn._enqueueRequest(() => new Promise(resolve => { release = resolve; }));
        const request = conn.write(target, true).catch(error => {
            trace.push('reject');
            return error;
        });
        await jest.advanceTimersByTimeAsync(2000);
        expect(trace).toEqual(['read status']);
        replies.push([0, 0, value >> 8, value & 255], [SOCStrategy.EXTERNAL], [SOCStrategy.INTERNAL]);
        release();
        await blocker;
        await jest.advanceTimersByTimeAsync(799);
        const beforeVerification = ['read status', 'read status', 'read strategy', 'write strategy:' + SOCStrategy.INTERNAL];
        expect(trace).toEqual(beforeVerification);
        await jest.advanceTimersByTimeAsync(10);
        expect(await request).toMatchObject({ code: 'BATTERY_NOT_NORMAL' });
        expect(trace).toEqual([...beforeVerification, 'read strategy', 'reject']);
        expect(await conn.query(status)).toBe(value);
    });

    test.each([
        ['verified', [[1]], 1],
        ['mismatch', [[0]], 0],
        ['timeout', [], 0]
    ])('ordinary write invalidates pooled aliases: %s', async (scenario, verification, actual) => {
        const peer = Connection.getPooledConnection('offline.invalid', port, 5000);
        expect(peer).toBe(conn);
        const alias = { ...target };
        replies.push([0], [SOCStrategy.INTERNAL]);
        const old = peer.query(alias);
        const unrelated = conn.query(strategy);
        await jest.advanceTimersByTimeAsync(5);
        expect(await old).toBe(0);
        const previous = await unrelated;

        replies.push(normal, ...verification);
        if (scenario !== 'timeout') replies.push([actual]);
        const outcome = conn.write(target, true).catch(error => error);
        const next = peer.query(alias);
        // For timeout, supply the next reader only once the verification read has been sent.
        await jest.advanceTimersByTimeAsync(810);
        if (scenario === 'timeout') replies.push([actual]);
        if (scenario !== 'timeout') expect(await peer.query(strategy)).toBe(previous);
        else await jest.advanceTimersByTimeAsync(10001);
        if (scenario === 'verified') expect(await outcome).toBeUndefined();
        else expect(await outcome).toBeInstanceOf(Error);
        expect(await next).toBe(actual);
        expect(trace).toEqual(['read target', 'read strategy', 'read status',
            'write target:1', 'read target', 'read target']);
    });

    test('normal dispatch and verification finish before queued telemetry', async () => {
        await prime();
        replies.push(normal, [1], [SOCStrategy.INTERNAL]);
        const request = conn.write(target, true);
        const telemetry = conn.query(strategy);
        await jest.advanceTimersByTimeAsync(810);
        await Promise.all([request, telemetry]);
        expect(trace).toEqual(['read status', 'read status', 'write target:1', 'read target', 'read strategy']);
    });

    test('a second write samples again and skips an already INTERNAL handover', async () => {
        replies.push(normal, [1], [0, 0, 0, 8], [SOCStrategy.INTERNAL]);
        const first = conn.write(target, true);
        const second = expect(conn.write(target, false)).rejects.toMatchObject({ code: 'BATTERY_NOT_NORMAL' });
        await jest.advanceTimersByTimeAsync(810);
        await Promise.all([first, second]);
        expect(trace).toEqual(['read status', 'write target:1', 'read target', 'read status', 'read strategy']);
    });

    test('a lost socket cannot carry normal authorization into a reconnect', async () => {
        replies.push(normal);
        const request = expect(conn.write(target, true)).rejects.toThrow(/Connection changed/);
        conn.conn.destroyed = true;
        await jest.advanceTimersByTimeAsync(1);
        await request;
        expect(trace).toEqual(['read status']);
    });

    test.each([
        ['truncated', [[0, 0, 0]], /Invalid data length/],
        ['oversized', [[0, 0, 0, 0, 0]], /Invalid data length/],
        ['transport failure', [new Error('offline')], /offline/],
        ['timeout', [], /timed out/]
    ])('%s rejects without falling back to cache and releases queue', async (_, responses, failure) => {
        await prime();
        replies.push(...responses);
        const rejected = expect(conn.write(target, true)).rejects.toThrow(failure);
        const next = conn._enqueueRequest(() => trace.push('next'));
        await jest.advanceTimersByTimeAsync(10001);
        await Promise.all([rejected, next]);
        expect(trace).toEqual(['read status', 'read status', 'next']);
    });
});
