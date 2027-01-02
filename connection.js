// connection.js
const net = require('net');
const DatagramBuilder = require('./build.js');
const DatagramParser = require('./parse.js');
const { Datagram, Command, Identifier, SOCStrategy, BatteryStatus } = require('./datagram.js');
const Cache = require('./cache.js');
const { RecoverableError } = require('./recoverable.js');

const DIAL_TIMEOUT       = Number(process.env.DIAL_TIMEOUT || 5000);    // nur für Verbindungsaufbau
const MAX_RETRIES        = Number(process.env.MAX_RETRIES || 10);
const INITIAL_BACKOFF    = Number(process.env.INITIAL_BACKOFF || 100);
const BACKOFF_MULTIPLIER = Number(process.env.BACKOFF_MULTIPLIER || 2);
const RECEIVE_TIMEOUT    = Number(process.env.RECEIVE_TIMEOUT || 10000); // robuster als 4000 ms
const KEEPALIVE_INTERVAL = Number(process.env.KEEPALIVE_INTERVAL || 15000);

const _connectionPool = new Map();

class Connection {
  // Only the active FIFO job can contribute evidence to its rejection.
  #handover = null;
  #generation = 0;
  #retired = false;

  constructor(host, port, cacheDuration, cacheMaxSize = 1000) {
    this.host = host;
    this.port = port;

    this.builder = new DatagramBuilder();
    this.parser = new DatagramParser();
    this.cache = new Cache(cacheDuration, cacheMaxSize);

    this.conn = null;
    this.readBuffer = Buffer.alloc(0);

    this.transportEvents = [];
    this._requestQueue = [];
    this._processing = false;

    this._idleTimeoutHandle = null;
    this._idleTimeoutMs = 90000;
    this._activeRequests = 0;
    this._pendingClose = false;

    // Einziger „Waiter“ (wir arbeiten sequentiell), aber mit Match-Funktion
    this._waiter = null;
  }

  setIdleTimeout(ms = this._idleTimeoutMs) {
    if (this._idleTimeoutHandle) {
      clearTimeout(this._idleTimeoutHandle);
      this._idleTimeoutHandle = null;
    }
    this._idleTimeoutMs = ms;

    if (ms > 0) {
      const handle = setTimeout(() => {
        // keine Logs hier, damit Tests nicht nach Abschluss loggen
        this._idleTimeoutHandle = null;
        this.close();
      }, ms);
      // Verhindert, dass der Timer den Event-Loop am Leben hält
      if (typeof handle.unref === 'function') handle.unref();
      this._idleTimeoutHandle = handle;
    } else {
      this._idleTimeoutHandle = null;
    }
  }

  async connect() {
    if (this.conn && !this.conn.destroyed) return;

  // Erzeuge Socket und behalte eine lokale Referenz, um Race-Conditions
  // mit spaeterem this.conn = null zu vermeiden (z. B. in Timern/close()).
    const dialAt = Date.now();
    const trace = this._trace;
  const socket = net.createConnection({ host: this.host, port: this.port });
  if (this.conn) this.cancelModeRequests();
  this.readBuffer = Buffer.alloc(0);
  this.conn = socket;

    // Einmalige Low-Level-Handler
    socket.on('data', chunk => { if (socket === this.conn) this._onData(chunk); });
    socket.on('error', err => {
      if (socket !== this.conn) return;
      this.cancelModeRequests();
      // Offene Waiter sauber ablehnen
      if (this._waiter) {
        const rej = this._waiter.reject;
        this._clearWaiter();
        rej(new RecoverableError(`Socket error: ${err.message || err}`));
      }
    });
    socket.on('close', () => {
      if (socket !== this.conn) return;
      this.conn = null;
      this.cancelModeRequests();
      if (this._waiter) {
        const rej = this._waiter.reject;
        this._clearWaiter();
        rej(new RecoverableError('Socket closed'));
      }
    });

    // Wir verwenden einen eigenen Verbindungsaufbau-Timeout (NICHT socket.setTimeout)
    return new Promise((resolve, reject) => {
      console.log('Setting up event listeners');

      const dialTimer = setTimeout(() => {
        // bricht den Verbindungsaufbau hart ab; verwende lokale Socket-Referenz
        try {
          if (socket && !socket.destroyed) {
            socket.destroy(new Error(`Dial timeout after ${DIAL_TIMEOUT} ms`));
          }
        } catch (e) {
          // ignore
        }
      }, DIAL_TIMEOUT);

      socket.once('connect', () => {
        clearTimeout(dialTimer);
        if (trace) trace.dialMs += Date.now() - dialAt;
        console.log('Connected successfully');
        // WICHTIG: KEIN socket.setTimeout(...) mehr für Inaktivität!
        socket.setKeepAlive(true, KEEPALIVE_INTERVAL); // hält NAT/GW/WR-Verbindung offen
        this.setIdleTimeout();
        resolve();
      });

      socket.once('error', (err) => {
        clearTimeout(dialTimer);
        console.error('Connection error:', err);
        if (socket === this.conn) this.close();
        reject(err);
      });
    });
  }

  close() {
    this.cancelModeRequests();
    if (this._idleTimeoutHandle) {
      clearTimeout(this._idleTimeoutHandle);
      this._idleTimeoutHandle = null;
    }
    if (this._activeRequests > 0) {
      this._pendingClose = true;
    } else {
      this._doClose();
    }
  }

  _doClose() {
    this.#retired = true;
    if (this.conn) {
      this.conn.end();
      this.conn.destroy();
      this.conn = null;
    }
    const key = `${this.host}:${this.port}`;
    _connectionPool.delete(key);
    this._pendingClose = false;
  }

  _onData(chunk) {
    // Jede RX-Aktivität hält den Idle-Timer frisch
    this.setIdleTimeout();

    this.readBuffer = Buffer.concat([this.readBuffer, chunk]);

    // Parser arbeitet stream-sicher und liefert entweder:
    // - null: brauche mehr Daten
    // - { datagram: null, bytesConsumed: N }: N Bytes verwerfen und weitermachen
    // - { datagram, bytesConsumed: N }: N Bytes verbraucht, Datagramm verarbeiten
    while (this.readBuffer.length > 0) {
      this.parser.buffer = this.readBuffer;

      let parsed;
      try {
        parsed = this.parser.parse();
      } catch (err) {
        // Sollte mit neuem Parser praktisch nicht mehr passieren
        console.debug('Parsing exception, dropping 1 byte:', err && err.message ? err.message : err);
        this.readBuffer = this.readBuffer.slice(1);
        continue;
      }

      if (!parsed) {
        // unvollständig -> auf mehr Daten warten
        break;
      }

      if (!parsed.datagram && parsed.bytesConsumed > 0) {
        // Noise/Kurzer Frame/Korrupter Frame o. ä. → still verwerfen
        this.readBuffer = this.readBuffer.slice(parsed.bytesConsumed);
        continue;
      }

      if (parsed.datagram) {
        this.readBuffer = this.readBuffer.slice(parsed.bytesConsumed);
        this._handleDatagram(parsed.datagram);
        continue;
      }

      // Fallback – sollte nicht erreicht werden
      break;
    }
  }

  _handleDatagram(dg) {
    if (this._waiter && typeof this._waiter.match === 'function') {
      if (this._waiter.match(dg)) {
        const res = this._waiter.resolve;
        this._clearWaiter();
        res(dg);
        return;
      }
      // passt nicht zur Erwartung → als asynchrones Telegramm behandeln
      // (keine Warnungen, um Logflut zu vermeiden)
      this.emit && this.emit('datagram', dg);
      return;
    }

    // Kein wartender Request → asynchrones Telegramm
    this.emit && this.emit('datagram', dg);
  }

  _clearWaiter() {
    if (!this._waiter) return;
    if (this._waiter.timer) clearTimeout(this._waiter.timer);
    this._waiter = null;
  }

  async send(rdb) {
    if (!this.conn || this.conn.destroyed) {
      await this.connect();
    }

    return new Promise((resolve, reject) => {
      const outBuffer = Buffer.from(rdb.bytes());
      this.conn.write(outBuffer, (err) => {
        if (err) {
          console.error('Error while sending:', err.message);
          this.close();
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  async _receive({ timeoutMs = RECEIVE_TIMEOUT, expect = null } = {}) {
    if (this._waiter) {
      throw new Error('Another request is already waiting for a response');
    }

    return new Promise((resolve, reject) => {
      const match = (dg) => {
        if (!expect) return true;
        if (expect.id != null && dg.id !== expect.id) return false;
        if (expect.cmd != null && dg.cmd !== expect.cmd) return false;
        return true;
      };

      const stream = this.conn;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        if (this._waiter && this._waiter.reject === reject) {
          this._clearWaiter();
          // RCT responses identify registers, not requests. A late reply on
          // this stream must never satisfy a subsequent read of the same ID.
          if (stream && stream === this.conn && typeof stream.destroy === 'function') {
            this.conn = null;
            this.cancelModeRequests();
            stream.destroy();
          }
          const error = new RecoverableError(`Receive timed out after ${timeoutMs} ms`);
          error.code = 'RCT_RX_TIMEOUT';
          if (this._trace) this._trace.timeouts++;
          reject(error);
        }
      }, timeoutMs) : null;

      this._waiter = { resolve, reject, match, timer };
    });
  }

  async _sendRead(expect, timeoutMs, receiveError) {
    if (!this.conn || this.conn.destroyed) await this.connect();
    if (this._waiter) throw new Error('Another request is already waiting for a response');

    // A reply can be processed before the socket write callback settles.
    const started = Date.now();
    const trace = this._trace;
    const response = this._receive({ timeoutMs, expect }).finally(() => {
      if (trace) {
        trace.rxMs += Date.now() - started;
        trace.register = expect.id;
      }
    });
    const waiter = this._waiter;
    // The waiter can reject while send is still pending.
    response.catch(() => {});
    try {
      await this.send(this.builder);
    } catch (error) {
      if (this._waiter === waiter) {
        this._clearWaiter();
        waiter.reject(error);
      }
      throw error;
    }
    try {
      return await response;
    } catch (error) {
      throw receiveError ? receiveError(error) : error;
    }
  }

  async retryOperation(operation, retries = MAX_RETRIES, delay = INITIAL_BACKOFF) {
    let attempt = 0;
    let currentDelay = delay;

    while (attempt < retries) {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof RecoverableError) {
          console.error(`Recoverable error during attempt ${attempt + 1} of ${retries}:`, error.message);
          attempt++;
          if (this._trace) this._trace.cause = error.code || 'recoverable';
          if (attempt >= 2 && error.code === 'RCT_RX_TIMEOUT') throw error;
          if (attempt < retries) {
            console.log(`Waiting ${currentDelay}ms before retrying...`);
            await new Promise(resolve => setTimeout(resolve, currentDelay));
            if (this._trace) this._trace.retries++;
            currentDelay *= BACKOFF_MULTIPLIER;
          }
        } else {
          throw error;
        }
      }
    }
    throw new Error(`Max retries reached`);
  }

  async write(identifier, value) {
    // Reserve one FIFO slot from the status read through verification.
    return this._enqueueRequest(() => this.#guardedWrite(identifier, value));
  }

  cancelModeRequests() {
    this.#generation++;
  }

  async writeMode(steps, { signal } = {}) {
    if (!Array.isArray(steps) || !steps.length) throw new TypeError('Expected mode steps');
    const plan = Array.from(steps, ({ identifier, value }) => ({ identifier: { ...identifier }, value }));
    const generation = this.#generation;
    const obsolete = () => this.#retired || this._pendingClose || signal?.aborted ||
      generation !== this.#generation || this.conn?.destroyed;

    return this._enqueueRequest(async () => {
      let verified = 0;
      const interrupted = () => ({ outcome: verified ? 'partial' : 'cancelled', verified });
      for (const { identifier, value } of plan) {
        if (obsolete()) return interrupted();
        const step = { obsolete, dispatched: false };
        try {
          await this.#guardedWrite(identifier, value, step);
        } catch (error) {
          // Preserve the original rejection and let the FIFO attach handover evidence.
          if (error.code === 'BATTERY_NOT_NORMAL') {
            error.modeResult = { outcome: verified ? 'partial' : 'blocked', verified };
            throw error;
          }
          if (step.dispatched) return { outcome: 'unknown', verified, error };
          if (obsolete()) return interrupted();
          return { outcome: verified ? 'partial' : 'failed', verified, error };
        }
        if (obsolete()) return { outcome: 'unknown', verified };
        verified++;
      }
      return { outcome: 'verified', verified };
    });
  }

  async #guardedWrite(identifier, value, step) {

    // Pre-Check – if battery is not in normal operation mode, force the SoC strategy to INTERNAL (if needed)
    // and only then reject the write operation.
    const batteryStatus = await this._queryNow(Identifier.BATTERY_STATUS, true);
    if (batteryStatus !== 0) {
      try {
        // Query strategy as numeric value (bypass enumMapping string conversion)
        const currentStrategy = await this._queryNow({ ...Identifier.POWER_MNG_SOC_STRATEGY, enumMapping: null });
        if (currentStrategy !== SOCStrategy.INTERNAL) {
          await this._writeAndVerify(
            Identifier.POWER_MNG_SOC_STRATEGY,
            {
              cmd: Command.WRITE,
              id: Identifier.POWER_MNG_SOC_STRATEGY.id,
              data: [SOCStrategy.INTERNAL],
            },
            [SOCStrategy.INTERNAL]
          );

          // Avoid stale cache entries after changing strategy
          this.cache.entries.delete(Identifier.POWER_MNG_SOC_STRATEGY.id);
        }
      } catch (_) {
        // Best-effort: if switching the strategy fails, still throw BATTERY_NOT_NORMAL below.
      }

      const error = new Error(
        `Battery is not in normal operation mode. Current status: ${BatteryStatus.decode(batteryStatus)}`
      );
      error.code = "BATTERY_NOT_NORMAL";
      throw error;
    }

    const checkedSocket = this.conn;
    if (!identifier.writable) {
      throw new Error(`Identifier '${identifier.description}' is not writable.`);
    }

    if (identifier.type === 'uint8' && typeof value === 'boolean') {
      value = value ? 1 : 0;
    }

    if (identifier.validate && !identifier.validate(value)) {
      throw new Error(`Invalid value '${value}' for identifier '${identifier.description}'.`);
    }

    let data;
    switch (identifier.type) {
      case 'float32': {
        data = new Uint8Array(4);
        new DataView(data.buffer).setFloat32(0, value, false);
        break;
      }
      case 'uint8':
        data = [value & 0xFF];
        break;
      case 'uint16': {
        data = new Uint8Array(2);
        new DataView(data.buffer).setUint16(0, value, false);
        break;
      }
      case 'enum':
        data = [value];
        break;
      default:
        throw new Error(`Unsupported data type '${identifier.type}' for '${identifier.description}'.`);
    }

    const datagram = {
      cmd: Command.WRITE,
      id: identifier.id,
      data: Array.from(data),
    };

    // send() may reconnect. Never carry normal evidence across a socket change.
    if (!checkedSocket || checkedSocket !== this.conn || checkedSocket.destroyed) {
      throw new RecoverableError('Connection changed after battery status read');
    }
    if (step) {
      if (step.obsolete()) throw new Error('Obsolete mode request');
      step.dispatched = true;
    }
    // Ordinary dispatch only. A failed verification can still mean the device changed.
    this.cache.entries.delete(identifier.id);
    return this._writeAndVerify(identifier, datagram, data);
  }

  // Already inside the write job: never enqueue a nested request here.
  async _writeAndVerify(identifier, datagram, data) {
    // 1) Write
    // A failed send leaves delivery uncertain; only a matching readback verifies it.
    if (this.#handover) this.#handover = 'write_failed';
    this.builder.build(datagram);
    await this.send(this.builder);
    if (this.#handover) this.#handover = 'unknown';
    console.log(`Write command for '${identifier.description}' sent.`);

    // 2) Optional kurze Pause, dann Read zum Verifizieren
    await new Promise(resolve => setTimeout(resolve, 800));
    const readDatagram = { cmd: Command.READ, id: identifier.id, data: null };
    this.builder.build(readDatagram);
    const readDg = await this._sendRead({ cmd: Command.RESPONSE, id: identifier.id }, 8000, (cause) => {
      console.error(`Read after Write for '${identifier.description}' failed.`);
      const error = new RecoverableError(`Fallback Read failed for '${identifier.description}'`);
      error.cause = cause;
      return error;
    });

    if (
      readDg &&
      readDg.cmd === Command.RESPONSE &&
      readDg.id === identifier.id &&
      this._compareArrays(readDg.data, data)
    ) {
      if (this.#handover) this.#handover = 'verified';
      console.log(`Read verification for '${identifier.description}' was successful.`);
    } else {
      if (this.#handover) this.#handover = 'verification_failed';
      console.error(
        `Write & Read verification for '${identifier.description}' failed. ` +
        `Sent data: ${data}, Got (Read): ${readDg ? readDg.data : "none"}`
      );
      throw new RecoverableError(`Write and Read verification failed for '${identifier.description}'`);
    }
  }

  async query(identifier, options) {
    const fresh = Boolean(options && typeof options === 'object' && options.fresh === true);
    return this._enqueueRequest(() => this._queryNow(identifier, false, fresh));
  }

  async _queryNow(identifier, freshStatus = false, fresh = false) {
    if (typeof identifier !== 'object' || !('id' in identifier && 'type' in identifier)) {
      throw new Error(`Invalid or unknown identifier: ${JSON.stringify(identifier)}`);
    }

    const { id: numericId, type: dataTypeHandler, enumMapping } = identifier;

    const [cachedDg, found] = (freshStatus || fresh) ? [null, false] : this.cache.get(numericId);
    if (found) {
      if (dataTypeHandler) {
        return this._processDataHandler(cachedDg, dataTypeHandler, enumMapping);
      }
      return cachedDg;
    }

    this.builder.build({ cmd: Command.READ, id: numericId, data: null });

    const operation = async () => {
      if (!this.conn || this.conn.destroyed) await this.connect();
      const requestSocket = this.conn;
      const dg = await this._sendRead({ cmd: Command.RESPONSE, id: numericId }, RECEIVE_TIMEOUT);

      // Mit Expectation-Matching sind Mismatch-Fälle sehr unwahrscheinlich,
      // die Prüfung bleibt aber als Sicherheitsnetz bestehen:
      if (dg.cmd === Command.RESPONSE && dg.id === numericId) {
        if (freshStatus) {
          // Decode before caching: even a CRC-valid frame can be truncated.
          const status = dg.uint32();
          if (status === 0 && requestSocket !== this.conn) {
            throw new RecoverableError('Connection changed during battery status read');
          }
          this.cache.put(dg);
          this.cache.cleanup();
          if (status !== 0) this.#handover = 'unknown';
          return status;
        }

        // Decode before caching so a malformed response never poisons the cache.
        const value = dataTypeHandler
          ? this._processDataHandler(dg, dataTypeHandler, enumMapping)
          : dg;
        this.cache.put(dg);
        this.cache.cleanup();
        return value;
      } else {
        throw new RecoverableError(
          `Mismatch between requested id '${numericId}' and response id '${dg ? JSON.stringify(dg) : 'undefined'}'`
        );
      }
    };

    // Do not retry failed status evidence into an authorization.
    return freshStatus ? operation() : this.retryOperation(operation);
  }

  _enqueueRequest(fn) {
    this._activeRequests++;
    return new Promise((resolve, reject) => {
      this._requestQueue.push({
        fn, resolve, reject, queued: Date.now(),
      });
      this._processQueue();
    });
  }

  async _processQueue() {
    if (this._processing) return;
    this._processing = true;

    while (this._requestQueue.length > 0) {
      const job = this._requestQueue.shift();
      const at = Date.now();
      const trace = {
        at, queueMs: at - job.queued, dialMs: 0, rxMs: 0, retries: 0, timeouts: 0,
      };
      this._trace = trace;
      try {
        const result = await job.fn();
        job.resolve(result);
      } catch (err) {
        if (this.#handover && err?.code === 'BATTERY_NOT_NORMAL') {
          err.handover = this.#handover;
        }
        trace.failure = err?.code || err?.name || 'error';
        job.reject(err);
      }
      this.#handover = null;
      trace.totalMs = Date.now() - job.queued;
      this._trace = null;
      if (trace.totalMs >= 1000 || trace.failure || trace.cause || trace.timeouts) {
        this.transportEvents = [...this.transportEvents.slice(-63), trace];
      }
      this._activeRequests--;
      this.setIdleTimeout(); // nach jedem Request
      if (this._pendingClose && this._activeRequests === 0) {
        this._doClose();
      }
    }

    this._processing = false;
  }

  _processDataHandler(dg, dataTypeHandler, enumMapping = null) {
    if (dataTypeHandler === 'string') {
      const result = dg.data.map(b => String.fromCharCode(b)).join('').trim();
      return result.replace(/[^\x20-\x7E]/g, '');
    }

    if (dataTypeHandler === 'enum') {
      const enumValue = dg.uint8();
      if (this.#handover && dg.id === Identifier.POWER_MNG_SOC_STRATEGY.id && enumValue === SOCStrategy.INTERNAL) {
        this.#handover = 'already_internal';
      }
      return enumMapping ? enumMapping(enumValue) : enumValue;
    }

    if (typeof dg[dataTypeHandler] !== 'function') {
      throw new Error(`Handler '${dataTypeHandler}' is not supported by the response.`);
    }

    return dg[dataTypeHandler]();
  }

  async queryString(identifier)  { return await this.query(identifier, 'string'); }
  async queryFloat32(identifier) { return await this.query(identifier, 'float32'); }
  async queryUint16(identifier)  { return await this.query(identifier, 'uint16'); }
  async queryUint8(identifier)   { return await this.query(identifier, 'uint8'); }

  _compareArrays(arr1, arr2) {
    if (arr1.length !== arr2.length) return false;
    for (let i = 0; i < arr1.length; i++) {
      if (arr1[i] !== arr2[i]) return false;
    }
    return true;
  }
}

Connection.getPooledConnection = function(host, port, cacheDuration, cacheMaxSize = 1000) {
  const key = `${host}:${port}`;
  let conn = _connectionPool.get(key);

  if (conn && conn.conn && conn.conn.destroyed) {
    _connectionPool.delete(key);
    conn = null;
  }
  if (conn) return conn;

  conn = new Connection(host, port, cacheDuration, cacheMaxSize);
  _connectionPool.set(key, conn);
  return conn;
};

module.exports = Connection;
