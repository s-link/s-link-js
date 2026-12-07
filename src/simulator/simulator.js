// デバイスシミュレーター。規格書 版 0.4 のデバイス側の動作を再現する。
// 実機なしで、ライブラリやその上のアプリケーションを試験するためのもの。

import { buildFrame } from '../codec/frame.js';
import { INT_TYPES, encodeInt, decodeInt } from '../codec/integers.js';
import { encodeAscii, encodeText } from '../codec/text.js';
import { SysexReader } from '../codec/sysex-reader.js';
import { CMD, NO_FUNCTION, NO_PORT, STATUS_NAMES } from '../codec/messages.js';
import { applyExponent, decodeRaw, decodeValue, encodeValue } from '../functions/payload.js';
import { findFunction, findOfficialByName, valueBytes } from '../functions/models.js';
import { systemClock } from '../connection/clock.js';
import { ERROR_NUMBERS } from '../errors.js';

/** @typedef {import('../functions/table.generated.js').FunctionDef} FunctionDef */

const WATCHDOG_MS = 2000;
const RESPONSE_LIMIT_MS = 100;
const U42_SPACE = 2 ** 42;
const U28_SPACE = 2 ** 28;
/** @type {number[]} */
const DEVICE_ONLY = [CMD.ACK, CMD.ERROR, CMD.PENDING, CMD.INPUT_EVENT];
/** @type {Record<number, string>} */
const COMMAND_NAMES = Object.fromEntries(Object.entries(CMD).map(([name, n]) => [n, name]));

/**
 * @typedef {object} SimChannelConfig
 * @property {string|number} function 機能の識別子（`'TEMP'`）または機能番号
 * @property {number} port
 * @property {number} [exponent] 省くと quantity は −2、それ以外は 0
 * @property {number} [bits]
 * @property {number} [referenceMv]
 * @property {'builtin'|'external'|'unknown'} [placement]
 * @property {boolean} [onOffOnly]
 * @property {boolean} [nonNegativeOnly]
 * @property {any} [value] 入力チャンネルの最初の値
 * @property {'unknown'|'available'|'absent'|'disabled'} [status]
 * @property {number} [delayMs] 読み書きにかかる時間。100 を超えると PENDING を返す
 * @property {number} [ledCount] `RGB` の LED の個数
 * @property {Record<string, number>} [electrical] `CHANNEL_ELECTRICAL` で返す項目
 */

/**
 * @typedef {object} SimDeviceConfig
 * @property {string} [name] MIDI ポートの名前
 * @property {string|null} [modelId] null で `MODEL_ID` 未対応
 * @property {string|null} [deviceId]
 * @property {string|null} [firmwareVersion]
 * @property {number} [versionMinor]
 * @property {number} [functionTableRevision]
 * @property {SimChannelConfig[]} [channels]
 * @property {Record<number, string>|null} [portNames] null で `PORT_NAME` 未対応
 * @property {boolean} [supportsStatus]
 * @property {boolean} [supportsSubscribe]
 * @property {boolean} [supportsElectrical]
 * @property {boolean} [keepaliveReportsReset] 起動直後の `KEEPALIVE` に `DEVICE_RESET` を返す（仕様への修正案の動作）
 * @property {number} [perResponse] `CAPABILITY` 1 回で返すディスクリプターの数（1〜7）
 * @property {number} [maxSubscriptions]
 * @property {number} [latencyMs] 応答を返すまでの遅れ
 * @property {number} [chunkSize] 応答をこの byte 数ごとに分けて届ける
 * @property {boolean} [realtimeNoise] 応答の途中に System Real Time（F8）を混ぜる
 * @property {Array<Parameters<typeof import('../functions/models.js').defineModel>[1]['functions'][number]>} [functions]
 *   非公式番号の定義
 */

class SimInput {
  /** @param {string} id @param {string} name */
  constructor(id, name) {
    this.id = id;
    this.name = name;
    this.isOpen = false;
    /** @type {((bytes: Uint8Array) => void)|null} */
    this.ondata = null;
  }
  async open() {
    this.isOpen = true;
  }
  async close() {
    this.isOpen = false;
  }
  /** @param {Uint8Array} bytes */
  deliver(bytes) {
    if (this.isOpen && this.ondata) this.ondata(bytes);
  }
}

class SimOutput {
  /** @param {string} id @param {string} name @param {(bytes: Uint8Array) => void} sink */
  constructor(id, name, sink) {
    this.id = id;
    this.name = name;
    this.isOpen = false;
    this._sink = sink;
    this.connected = true;
  }
  async open() {
    this.isOpen = true;
  }
  async close() {
    this.isOpen = false;
  }
  /** @param {Uint8Array} bytes */
  send(bytes) {
    if (!this.isOpen || !this.connected) throw new Error('port is not open');
    this._sink(Uint8Array.from(bytes));
  }
}

let portSerial = 0;

export class SimDevice {
  /**
   * @param {Simulator} simulator
   * @param {SimDeviceConfig} config
   */
  constructor(simulator, config) {
    this._sim = simulator;
    this._clock = simulator.clock;
    this.config = {
      name: 'S-LiNK Simulator',
      modelId: 'org.example.simulator',
      deviceId: 'SIM-0001',
      firmwareVersion: '1.0.0',
      versionMinor: 2,
      functionTableRevision: 1,
      portNames: /** @type {Record<number, string>|null} */ ({}),
      supportsStatus: true,
      supportsSubscribe: true,
      supportsElectrical: true,
      keepaliveReportsReset: false,
      perResponse: 7,
      maxSubscriptions: 8,
      latencyMs: 0,
      chunkSize: 0,
      realtimeNoise: false,
      ...config,
    };
    /** @type {Map<number, FunctionDef>} */
    this._custom = new Map();
    for (const f of config.functions ?? []) {
      this._custom.set(f.id, {
        id: f.id,
        name: f.name,
        access: f.access,
        kind: f.kind,
        unit: f.unit ?? null,
        fields: f.fields.map((x) => ({
          name: x.name,
          type: /** @type {any} */ (x.type),
          scaled: x.scaled ?? f.kind === 'quantity',
        })),
      });
    }

    const serial = ++portSerial;
    /** ホストがこのデバイスへ送る MIDI 出力ポート。 */
    this.hostOutput = new SimOutput(`sim-out-${serial}`, this.config.name, (bytes) => this._fromHost(bytes));
    /** ホストがこのデバイスから受け取る MIDI 入力ポート。 */
    this.hostInput = new SimInput(`sim-in-${serial}`, this.config.name);
    /** @type {SimInput[]} 同じ応答が届く、余分な入力ポート */
    this.mirrors = [];

    /** @type {Array<ReturnType<SimDevice['_makeChannel']>>} */
    this._channels = [];
    for (const c of this.config.channels ?? []) this._channels.push(this._makeChannel(c));
    this._revision = 0;

    this._reader = new SysexReader(
      (frame) => this._handle(frame.command, frame.payload),
      (bad) => this._handleInvalid(bad.command, bad.payload),
    );

    /** ホストから受け取ったリクエストの記録。 */
    this.log = /** @type {Array<{command: number, name: string, payload: Uint8Array, at: number}>} */ ([]);
    /** true の間、何を受け取っても応答しない。 */
    this.silent = false;
    /** デバイス時刻に足す値（µs）。周回の試験に使う。 */
    this.timeOffsetUs = 0;
    this._dropResponses = 0;
    this._dropEvents = 0;

    this._bootAt = this._clock.now();
    this._capabilityServed = false;
    /** @type {Map<number, 'released'|'input'|'output'>} */
    this._portStates = new Map();
    /** @type {Map<string, {subId: number, eventNumber: number, channel: any}>} */
    this._subs = new Map();
    /** @type {Array<{tid: number, command: number, functionId: number, port: number, timer: any}>} */
    this._ops = [];
    /** @type {any} */
    this._watchdog = null;
  }

  /** 電源が入った直後の状態にする。 */
  _boot() {
    this._bootAt = this._clock.now();
    this._capabilityServed = false;
    this._portStates = new Map();
    this._subs = new Map();
    this._ops = [];
    if (this._watchdog) this._clock.clearTimeout(this._watchdog);
    this._watchdog = null;
  }

  /** @param {number} id */
  _findDef(id) {
    return this._custom.get(id) ?? findFunction(id, null);
  }

  /** @param {SimChannelConfig} c */
  _makeChannel(c) {
    const def =
      typeof c.function === 'number'
        ? this._findDef(c.function)
        : findOfficialByName(c.function) ?? [...this._custom.values()].find((f) => f.name === c.function) ?? null;
    if (!def) throw new Error(`simulator: unknown function ${c.function}`);
    const exponent = c.exponent ?? (def.kind === 'quantity' ? -2 : 0);
    const channel = {
      def,
      functionId: def.id,
      port: c.port,
      exponent,
      bits: c.bits ?? 0,
      referenceMv: c.referenceMv ?? 0,
      placement: c.placement ?? 'unknown',
      onOffOnly: c.onOffOnly ?? false,
      nonNegativeOnly: c.nonNegativeOnly ?? false,
      status: c.status ?? 'available',
      delayMs: c.delayMs ?? 0,
      ledCount: c.ledCount ?? 1,
      electrical: c.electrical ?? null,
      /** @type {string|null} 次の READ / INPUT_SUBSCRIBE に返すエラー */
      fault: null,
      /** @type {Record<string, number>|null} */
      raw: null,
      /** @type {Array<Record<string, number>>} 書き込まれた値の履歴（出力チャンネル） */
      writes: [],
    };
    if (def.access === 'read') {
      const initial = c.value ?? (def.fields.length === 1 ? 0 : Object.fromEntries(def.fields.map((f) => [f.name, 0])));
      channel.raw = decodeRaw(def, encodeValue(def, exponent, initial));
    }
    return channel;
  }

  /** @param {string|number} fn @param {number} port */
  _channel(fn, port) {
    const c = this._channels.find(
      (x) => (typeof fn === 'number' ? x.functionId === fn : x.def.name === fn) && x.port === port,
    );
    if (!c) throw new Error(`simulator: no channel ${fn} on port ${port}`);
    return c;
  }

  // ---- 試験から操作する口 ---------------------------------------------------

  /**
   * 入力チャンネルの値を変える。通知登録中の boolean は `INPUT_EVENT` を送る。
   * @param {string|number} fn
   * @param {number} port
   * @param {any} value
   */
  setValue(fn, port, value) {
    const c = this._channel(fn, port);
    const raw = decodeRaw(c.def, encodeValue(c.def, c.exponent, value));
    const before = c.raw;
    c.raw = raw;
    const sub = this._subs.get(`${c.functionId}:${port}`);
    if (!sub || c.def.kind !== 'boolean') return;
    const name = c.def.fields[0].name;
    if (before && before[name] === raw[name]) return;
    sub.eventNumber = (sub.eventNumber + 1) % U28_SPACE;
    if (this._dropEvents > 0) {
      this._dropEvents--;
      return;
    }
    this._send(CMD.INPUT_EVENT, [
      ...encodeInt('U42', sub.subId),
      ...encodeInt('U28', sub.eventNumber),
      ...encodeInt('U14', c.functionId),
      port,
      ...encodeInt('U42', this._deviceTime()),
      raw[name],
    ], true);
  }

  /**
   * チャンネルの現在の値。出力チャンネルでは最後に書き込まれた値（まだなければ undefined）。
   * @param {string|number} fn
   * @param {number} port
   */
  getValue(fn, port) {
    const c = this._channel(fn, port);
    if (!c.raw) return undefined;
    const bytes = c.def.fields.flatMap((f) => encodeInt(f.type, /** @type {any} */ (c.raw)[f.name]));
    return decodeValue(c.def, c.exponent, bytes);
  }

  /** 出力チャンネルに書き込まれた値の履歴。 @param {string|number} fn @param {number} port */
  writesTo(fn, port) {
    const c = this._channel(fn, port);
    return c.writes.map((raw) =>
      decodeValue(c.def, c.exponent, c.def.fields.flatMap((f) => encodeInt(f.type, raw[f.name]))),
    );
  }

  /** 割り当て先の状態。 @param {number} port @returns {'released'|'input'|'output'} */
  portState(port) {
    return this._portStates.get(port) ?? 'released';
  }

  /** 通知登録の数。 */
  get subscriptionCount() {
    return this._subs.size;
  }

  /** @param {string|number} fn @param {number} port @param {'unknown'|'available'|'absent'|'disabled'} status */
  setStatus(fn, port, status) {
    this._channel(fn, port).status = status;
  }

  /**
   * 次からの READ / INPUT_SUBSCRIBE に返すエラーを決める。null で解除。
   * @param {string|number} fn @param {number} port @param {string|null} code
   */
  setFault(fn, port, code) {
    this._channel(fn, port).fault = code;
  }

  /** @param {string|number} fn @param {number} port @param {number} ms */
  setDelay(fn, port, ms) {
    this._channel(fn, port).delayMs = ms;
  }

  /** チャンネルを一覧に加える（拡張モジュールの装着）。 @param {SimChannelConfig} config */
  addChannel(config) {
    this._channels.push(this._makeChannel(config));
    this._revision = (this._revision + 1) % 16384;
  }

  /** チャンネルを一覧から外す（拡張モジュールの取り外し）。 @param {string|number} fn @param {number} port */
  removeChannel(fn, port) {
    const c = this._channel(fn, port);
    this._channels.splice(this._channels.indexOf(c), 1);
    this._revision = (this._revision + 1) % 16384;
    this._subs.delete(`${c.functionId}:${port}`);
    if (!this._channels.some((x) => x.port === port)) {
      this._cancelOps(port, () => true);
      this._portStates.delete(port);
    }
  }

  /** デバイスを再起動する。出力、通知登録、処理中のリクエストはすべて失われる。 */
  reset() {
    for (const op of this._ops) this._clock.clearTimeout(op.timer);
    this._reader.reset();
    this._boot();
  }

  /** 次の n 個の応答を送らない。 @param {number} n */
  dropResponses(n) {
    this._dropResponses = n;
  }

  /** 次の n 個の `INPUT_EVENT` を送らない（イベント番号は進む）。 @param {number} n */
  dropEvents(n) {
    this._dropEvents = n;
  }

  /** 記録したリクエストのうち、指定したコマンドのもの。 @param {string} name */
  requests(name) {
    return this.log.filter((r) => r.name === name);
  }

  // ---- 送受信 ---------------------------------------------------------------

  _deviceTime() {
    return ((this._clock.now() - this._bootAt) * 1000 + this.timeOffsetUs) % U42_SPACE;
  }

  /** @param {Uint8Array} bytes */
  _fromHost(bytes) {
    queueMicrotask(() => {
      if (this.hostOutput.connected) this._reader.push(bytes);
    });
  }

  /**
   * @param {number} command
   * @param {number[]} payload
   * @param {boolean} [isEvent]
   */
  _send(command, payload, isEvent = false) {
    if (!isEvent && this._dropResponses > 0) {
      this._dropResponses--;
      return;
    }
    let bytes = Array.from(buildFrame(command, payload));
    if (this.config.realtimeNoise) bytes.splice(Math.min(8, bytes.length - 1), 0, 0xf8);
    const size = this.config.chunkSize > 0 ? this.config.chunkSize : bytes.length;
    /** @type {Uint8Array[]} */
    const chunks = [];
    for (let i = 0; i < bytes.length; i += size) chunks.push(Uint8Array.from(bytes.slice(i, i + size)));
    const deliver = () => {
      if (!this.hostOutput.connected) return;
      for (const chunk of chunks) {
        this.hostInput.deliver(chunk);
        for (const mirror of this.mirrors) mirror.deliver(chunk);
      }
    };
    if (this.config.latencyMs > 0) this._clock.setTimeout(deliver, this.config.latencyMs);
    else queueMicrotask(deliver);
  }

  /** @param {number} tid @param {number} command @param {string} code @param {number} [fid] @param {number} [port] */
  _error(tid, command, code, fid = NO_FUNCTION, port = NO_PORT) {
    this._send(CMD.ERROR, [...encodeInt('U14', tid), command, ...encodeInt('U14', fid), port, ERROR_NUMBERS[code]]);
  }

  /** @param {number} tid @param {number} command @param {number} fid @param {number} port */
  _ack(tid, command, fid, port) {
    this._send(CMD.ACK, [...encodeInt('U14', tid), command, ...encodeInt('U14', fid), port]);
  }

  /** 形式の整ったリクエストを受け取った。通信途絶の監視時間を更新する。 */
  _touch() {
    if (this._watchdog) this._clock.clearTimeout(this._watchdog);
    this._watchdog = this._clock.setTimeout(() => this._expire(), WATCHDOG_MS);
  }

  /** 2 秒間リクエストがなかった（規格書 8 章）。 */
  _expire() {
    this._watchdog = null;
    for (const [port, state] of this._portStates) {
      if (state === 'output') this._portStates.set(port, 'released');
    }
    this._subs.clear();
    for (const op of this._ops.splice(0)) {
      this._clock.clearTimeout(op.timer);
      this._error(op.tid, op.command, 'CANCELLED', op.functionId, op.port);
    }
  }

  /**
   * 割り当て先で処理中のリクエストを取り消す。
   * @param {number} port
   * @param {(op: {command: number}) => boolean} which
   */
  _cancelOps(port, which) {
    for (const op of this._ops.filter((o) => o.port === port && which(o))) {
      this._ops.splice(this._ops.indexOf(op), 1);
      this._clock.clearTimeout(op.timer);
      this._error(op.tid, op.command, 'CANCELLED', op.functionId, op.port);
    }
  }

  /**
   * 時間のかかる処理を始める。100 ms を超えるなら PENDING を返す。
   * @param {{tid: number, command: number, functionId: number, port: number}} request
   * @param {number} delayMs
   * @param {() => void} complete
   */
  _run(request, delayMs, complete) {
    if (delayMs <= 0) {
      complete();
      return;
    }
    if (delayMs > RESPONSE_LIMIT_MS) {
      this._send(CMD.PENDING, [
        ...encodeInt('U14', request.tid),
        request.command,
        ...encodeInt('U14', request.functionId),
        request.port,
        ...encodeInt('U14', Math.min(16383, delayMs + 20)),
      ]);
    }
    const op = {
      ...request,
      timer: this._clock.setTimeout(() => {
        this._ops.splice(this._ops.indexOf(op), 1);
        complete();
      }, delayMs),
    };
    this._ops.push(op);
  }

  /** 長さが不正なメッセージ（規格書 5.14.1）。 @param {number} command @param {Uint8Array} payload */
  _handleInvalid(command, payload) {
    if (this.silent || DEVICE_ONLY.includes(command) || payload.length < 2) return;
    this._error(decodeInt('U14', payload, 0), command, 'BAD_REQUEST');
  }

  /** @param {number} command @param {Uint8Array} p */
  _handle(command, p) {
    this.log.push({ command, name: COMMAND_NAMES[command] ?? `0x${command.toString(16)}`, payload: p, at: this._clock.now() });
    if (this.silent) return;
    // 判定順は規格書 5.14.2 に従う
    if (DEVICE_ONLY.includes(command) || p.length < 2) return;
    this._touch();
    const tid = decodeInt('U14', p, 0);
    const cfg = this.config;
    const reply = (/** @type {number[]} */ body) => this._send(command, [...encodeInt('U14', tid), ...body]);

    const supported =
      command in COMMAND_NAMES &&
      !(command === CMD.MODEL_ID && cfg.modelId === null) &&
      !(command === CMD.DEVICE_ID && cfg.deviceId === null) &&
      !(command === CMD.FIRMWARE_VERSION && cfg.firmwareVersion === null) &&
      !(command === CMD.CHANNEL_STATUS && !cfg.supportsStatus) &&
      !(command === CMD.CHANNEL_ELECTRICAL && !cfg.supportsElectrical) &&
      !(command === CMD.PORT_NAME && cfg.portNames === null) &&
      !((command === CMD.INPUT_SUBSCRIBE || command === CMD.INPUT_UNSUBSCRIBE) && !cfg.supportsSubscribe);
    if (!supported) return this._error(tid, command, 'UNSUPPORTED_COMMAND');

    // 機能番号と割り当て先を持つリクエストの、読み取れた分
    const hasChannel = /** @type {number[]} */ ([CMD.READ, CMD.WRITE, CMD.INPUT_SUBSCRIBE, CMD.INPUT_UNSUBSCRIBE, CMD.CHANNEL_ELECTRICAL]).includes(command);
    const fid = hasChannel && p.length >= 4 ? decodeInt('U14', p, 2) : NO_FUNCTION;
    const port = hasChannel
      ? p.length >= 5 ? p[4] : NO_PORT
      : (command === CMD.PORT_NAME || command === CMD.PORT_RELEASE) && p.length >= 3 ? p[2] : NO_PORT;

    const minLength = /** @type {Record<number, number>} */ ({
      [CMD.CAPABILITY]: 3, [CMD.CHANNEL_ELECTRICAL]: 5, [CMD.PORT_NAME]: 3, [CMD.READ]: 5,
      [CMD.INPUT_SUBSCRIBE]: 11, [CMD.INPUT_UNSUBSCRIBE]: 11, [CMD.WRITE]: 5, [CMD.PORT_RELEASE]: 3,
    })[command] ?? 2;
    if (p.length < minLength) return this._error(tid, command, 'BAD_REQUEST', fid, port);

    /** @type {number[]} */
    const needsCapability = [CMD.READ, CMD.WRITE, CMD.PORT_RELEASE, CMD.INPUT_SUBSCRIBE, CMD.CHANNEL_STATUS];
    if (cfg.keepaliveReportsReset) needsCapability.push(CMD.KEEPALIVE);
    if (!this._capabilityServed && needsCapability.includes(command)) {
      return this._error(tid, command, 'DEVICE_RESET', fid, port);
    }

    switch (command) {
      case CMD.HELLO:
        return reply([cfg.versionMinor, ...encodeInt('U14', cfg.functionTableRevision)]);
      case CMD.MODEL_ID:
        return reply(encodeAscii(/** @type {string} */ (cfg.modelId)));
      case CMD.DEVICE_ID:
        return reply(encodeAscii(/** @type {string} */ (cfg.deviceId)));
      case CMD.FIRMWARE_VERSION:
        return reply(encodeAscii(/** @type {string} */ (cfg.firmwareVersion)));
      case CMD.KEEPALIVE:
        return reply([]);
      case CMD.CAPABILITY:
        return this._capability(tid, p[2], reply);
      case CMD.CHANNEL_STATUS:
        return this._channelStatus(reply);
      case CMD.PORT_NAME: {
        if (!this._channels.some((c) => c.port === port)) return this._error(tid, command, 'BAD_PORT', NO_FUNCTION, port);
        return reply([port, ...encodeText(/** @type {Record<number, string>} */ (cfg.portNames)[port] ?? '')]);
      }
      case CMD.PORT_RELEASE: {
        if (!this._channels.some((c) => c.port === port)) return this._error(tid, command, 'BAD_PORT', NO_FUNCTION, port);
        this._cancelOps(port, () => true);
        this._dropSubsOnPort(port);
        this._portStates.set(port, 'released');
        return this._ack(tid, command, NO_FUNCTION, port);
      }
      default:
        break;
    }

    // ここから先は (function_id, port) を指定するコマンド
    if (command === CMD.INPUT_UNSUBSCRIBE) {
      const key = `${fid}:${port}`;
      const subId = decodeInt('U42', p, 5);
      if (this._subs.get(key)?.subId === subId) this._subs.delete(key);
      return reply(Array.from(p.subarray(2, 11)));
    }
    if (!this._channels.some((c) => c.functionId === fid)) {
      return this._error(tid, command, 'UNSUPPORTED_FUNCTION_ID', fid, port);
    }
    const channel = this._channels.find((c) => c.functionId === fid && c.port === port);
    if (!channel) return this._error(tid, command, 'BAD_PORT', fid, port);
    const request = { tid, command, functionId: fid, port };
    const fail = (/** @type {string} */ code) => this._error(tid, command, code, fid, port);

    if (command === CMD.CHANNEL_ELECTRICAL) return this._electrical(channel, reply);
    if (command === CMD.WRITE) return this._write(channel, request, p.subarray(5), fail);

    // READ / INPUT_SUBSCRIBE
    if (channel.def.access !== 'read') return fail('BAD_REQUEST');
    if (command === CMD.INPUT_SUBSCRIBE && channel.def.kind !== 'boolean') return fail('BAD_REQUEST');
    if (this.portState(port) === 'output') return fail('ROLE_CONFLICT');
    if (channel.status === 'disabled') return fail('CHANNEL_DISABLED');
    const key = `${fid}:${port}`;
    if (command === CMD.INPUT_SUBSCRIBE && !this._subs.has(key) && this._subs.size >= cfg.maxSubscriptions) {
      return fail('BUSY');
    }
    if (channel.fault === 'BUSY') return fail('BUSY');
    if (channel.status === 'absent') return fail('NOT_PRESENT');
    if (channel.fault) return fail(channel.fault);

    // 100 ms を超える処理では、PENDING を返した時点で状態を切り替える
    if (channel.delayMs > RESPONSE_LIMIT_MS) this._portStates.set(port, 'input');
    this._run(request, channel.delayMs, () => {
      this._portStates.set(port, 'input');
      const raw = /** @type {Record<string, number>} */ (channel.raw);
      const value = channel.def.fields.flatMap((f) => encodeInt(f.type, raw[f.name]));
      if (command === CMD.READ) {
        reply([...encodeInt('U14', fid), port, ...value]);
        return;
      }
      const subId = decodeInt('U42', p, 5);
      this._subs.set(key, { subId, eventNumber: 0, channel });
      reply([
        ...encodeInt('U14', fid), port, ...encodeInt('U42', subId),
        ...encodeInt('U28', 0), ...encodeInt('U42', this._deviceTime()), value[0],
      ]);
    });
  }

  /** @param {number} port */
  _dropSubsOnPort(port) {
    for (const [key, sub] of this._subs) if (sub.channel.port === port) this._subs.delete(key);
  }

  /** @param {number} tid @param {number} index @param {(body: number[]) => void} reply */
  _capability(tid, index, reply) {
    const total = this._channels.length;
    if (index >= total && !(total === 0 && index === 0)) {
      return this._error(tid, CMD.CAPABILITY, 'BAD_REQUEST');
    }
    if (index === 0) this._capabilityServed = true;
    const body = [total, index, 8];
    for (const c of this._channels.slice(index, index + this.config.perResponse)) {
      const placement = { unknown: 0, builtin: 1, external: 2 }[c.placement];
      const flags =
        (c.def.access === 'write' ? 0x01 : 0) | (c.onOffOnly ? 0x04 : 0) | (placement << 3) | (c.nonNegativeOnly ? 0x20 : 0);
      body.push(
        ...encodeInt('U14', c.functionId), c.port, flags, c.bits,
        ...encodeInt('U14', c.referenceMv), ...encodeInt('S7', c.exponent),
      );
    }
    reply(body);
  }

  /** @param {(body: number[]) => void} reply */
  _channelStatus(reply) {
    const total = this._channels.length;
    const bytes = new Array(Math.ceil(total / 3)).fill(0);
    this._channels.forEach((c, i) => {
      bytes[Math.floor(i / 3)] |= STATUS_NAMES.indexOf(c.status) << (2 * (i % 3));
    });
    reply([...encodeInt('U14', this._revision), total, ...bytes]);
  }

  /** @param {any} channel @param {(body: number[]) => void} reply */
  _electrical(channel, reply) {
    const e = channel.electrical ?? {};
    let mask = 0;
    const data = [];
    /** @type {[number, [string, import('../codec/integers.js').IntType][]][]} */
    const layout = [
      [0, [['inputMinMv', 'S28'], ['inputMaxMv', 'S28']]],
      [1, [['outputMinMv', 'S28'], ['outputMaxMv', 'S28']]],
      [2, [['sourceMaxMa', 'U28']]],
      [3, [['sinkMaxMa', 'U28']]],
      [4, [['pullMv', 'U14'], ['pullOhm', 'U28']]],
    ];
    for (const [bit, fields] of layout) {
      if (!fields.every(([name]) => name in e)) continue;
      mask |= 1 << bit;
      for (const [name, type] of fields) data.push(...encodeInt(type, e[name]));
    }
    reply([...encodeInt('U14', channel.functionId), channel.port, mask, ...data]);
  }

  /**
   * @param {any} channel
   * @param {{tid: number, command: number, functionId: number, port: number}} request
   * @param {Uint8Array} value
   * @param {(code: string) => void} fail
   */
  _write(channel, request, value, fail) {
    /** @type {FunctionDef} */
    const def = channel.def;
    if (def.access !== 'write') return fail('BAD_REQUEST');
    if (value.length !== valueBytes(def)) return fail('BAD_REQUEST');
    const raw = decodeRaw(def, value);
    if (!this._valueAccepted(channel, raw)) return fail('BAD_REQUEST');
    if (channel.status === 'disabled') return fail('CHANNEL_DISABLED');

    const { port } = request;
    // 受け付けた。同じ割り当て先で処理中のものを取り消し、通知登録を解除する
    this._cancelOps(port, () => true);
    this._dropSubsOnPort(port);
    if (channel.delayMs > RESPONSE_LIMIT_MS) this._portStates.set(port, 'output');
    this._run(request, channel.delayMs, () => {
      this._portStates.set(port, 'output');
      channel.raw = raw;
      channel.writes.push(raw);
      this._ack(request.tid, request.command, request.functionId, port);
    });
  }

  /** 機能表の説明欄が定める範囲と、flags の制限を確かめる。 @param {any} channel @param {Record<string, number>} raw */
  _valueAccepted(channel, raw) {
    /** @type {FunctionDef} */
    const def = channel.def;
    for (const f of def.fields) {
      const v = raw[f.name];
      if (def.kind === 'boolean' && v !== 0 && v !== 1) return false;
      if (channel.nonNegativeOnly && INT_TYPES[f.type].signed && v < 0) return false;
      if (!f.scaled) continue;
      const physical = applyExponent(v, channel.exponent);
      if (def.unit === 'percent') {
        if (physical > 100 || physical < (INT_TYPES[f.type].signed ? -100 : 0)) return false;
        if (channel.onOffOnly && physical !== 0 && physical !== 100) return false;
      }
      if (def.name === 'SERVO' && (physical < 0 || physical > 180)) return false;
    }
    if (def.name === 'RGB' && raw.index >= channel.ledCount) return false;
    return true;
  }
}

export class Simulator {
  /** @param {{clock?: import('../connection/clock.js').Clock}} [options] */
  constructor(options = {}) {
    this.clock = options.clock ?? systemClock;
    /** @type {SimDevice[]} */
    this.devices = [];
    /** @type {SimInput[]} */
    this._extraInputs = [];
    /** @type {SimOutput[]} */
    this._extraOutputs = [];
    /** `SLink.open({ ports })` に渡す搬送の口。 @type {import('../transport/types.js').PortProvider} */
    this.ports = {
      inputs: () => [
        ...this.devices.flatMap((d) => [d.hostInput, ...d.mirrors]),
        ...this._extraInputs,
      ],
      outputs: () => [...this.devices.map((d) => d.hostOutput), ...this._extraOutputs],
      onchange: null,
    };
  }

  /**
   * デバイスを作って接続する。
   * @param {SimDeviceConfig} [config]
   * @returns {SimDevice}
   */
  addDevice(config = {}) {
    const device = new SimDevice(this, config);
    this.devices.push(device);
    this.ports.onchange?.();
    return device;
  }

  /** デバイスを取り外す。 @param {SimDevice} device */
  unplug(device) {
    const i = this.devices.indexOf(device);
    if (i < 0) return;
    this.devices.splice(i, 1);
    device.hostOutput.connected = false;
    this.ports.onchange?.();
  }

  /** 取り外したデバイスを挿し直す（電源が入り直るので、再起動した状態になる）。 @param {SimDevice} device */
  plug(device) {
    if (this.devices.includes(device)) return;
    device.reset();
    device.hostOutput.connected = true;
    this.devices.push(device);
    this.ports.onchange?.();
  }

  /** S-LiNK に応答しない MIDI 機器（シンセサイザーなど）のポートを加える。 @param {string} [name] */
  addSilentPorts(name = 'Other MIDI device') {
    const serial = ++portSerial;
    this._extraInputs.push(new SimInput(`sim-in-${serial}`, name));
    this._extraOutputs.push(new SimOutput(`sim-out-${serial}`, name, () => {}));
    this.ports.onchange?.();
  }

  /** デバイスの応答が重複して届く、余分な入力ポートを加える。 @param {SimDevice} device @param {string} [name] */
  addMirrorInput(device, name = 'Mirror') {
    device.mirrors.push(new SimInput(`sim-in-${++portSerial}`, name));
    this.ports.onchange?.();
  }
}

/**
 * @param {{clock?: import('../connection/clock.js').Clock}} [options]
 * @returns {Simulator}
 */
export function createSimulator(options) {
  return new Simulator(options);
}
