/*! s-link.js | Apache-2.0 | https://www.apache.org/licenses/LICENSE-2.0 */
var SLinkJS = (function (exports) {
  'use strict';

  // メッセージの外枠（規格書 4.1）。
  //   F0 00 40 08 02 <コマンド> <payload_length> <ペイロード...> F7

  const SYSEX_START = 0xf0;
  const SYSEX_END = 0xf7;
  const MANUFACTURER_ID = Object.freeze([0x00, 0x40, 0x08]);
  const PROTOCOL_ID = 0x02;
  const MAX_PAYLOAD = 66;

  /**
   * メッセージを組み立てる。
   * @param {number} command コマンド番号（U7）
   * @param {ArrayLike<number>} payload 符号化後のペイロード（各 byte は 0–127）
   * @returns {Uint8Array}
   */
  function buildFrame(command, payload) {
    if (payload.length > MAX_PAYLOAD) {
      throw new RangeError(`payload too long: ${payload.length} > ${MAX_PAYLOAD}`);
    }
    const out = new Uint8Array(8 + payload.length);
    out[0] = SYSEX_START;
    out[1] = MANUFACTURER_ID[0];
    out[2] = MANUFACTURER_ID[1];
    out[3] = MANUFACTURER_ID[2];
    out[4] = PROTOCOL_ID;
    out[5] = command & 0x7f;
    out[6] = payload.length;
    for (let i = 0; i < payload.length; i++) {
      const b = payload[i];
      if (!Number.isInteger(b) || b < 0 || b > 0x7f) throw new RangeError(`payload byte out of range at ${i}`);
      out[7 + i] = b;
    }
    out[out.length - 1] = SYSEX_END;
    return out;
  }

  // 整数型の符号化と復元（規格書 4.3）。
  // S35 と U42 は 32 bit を超えるため、ビット演算を使わず掛け算と割り算で扱う。

  /**
   * @typedef {'U7'|'S7'|'U14'|'U28'|'S28'|'S35'|'U42'} IntType
   */

  /** @type {Record<IntType, {bytes: number, signed: boolean, min: number, max: number}>} */
  const INT_TYPES = Object.freeze({
    U7: { bytes: 1, signed: false, min: 0, max: 127 },
    S7: { bytes: 1, signed: true, min: -64, max: 63 },
    U14: { bytes: 2, signed: false, min: 0, max: 16383 },
    U28: { bytes: 4, signed: false, min: 0, max: 268435455 },
    S28: { bytes: 4, signed: true, min: -134217728, max: 134217727 },
    S35: { bytes: 5, signed: true, min: -17179869184, max: 17179869183 },
    U42: { bytes: 6, signed: false, min: 0, max: 4398046511103 },
  });

  /**
   * 型で表せる整数かどうか。
   * @param {IntType} type
   * @param {number} value
   */
  function fitsInt(type, value) {
    const t = INT_TYPES[type];
    return Number.isInteger(value) && value >= t.min && value <= t.max;
  }

  /**
   * 整数を 7 bit ずつ、下位から順のバイト列にする。
   * @param {IntType} type
   * @param {number} value
   * @returns {number[]}
   */
  function encodeInt(type, value) {
    const t = INT_TYPES[type];
    if (!t) throw new RangeError(`unknown integer type: ${type}`);
    if (!fitsInt(type, value)) {
      throw new RangeError(`${value} does not fit in ${type}`);
    }
    let v = value < 0 ? value + 2 ** (7 * t.bytes) : value;
    const out = [];
    for (let i = 0; i < t.bytes; i++) {
      out.push(v % 128);
      v = Math.floor(v / 128);
    }
    return out;
  }

  /**
   * バイト列から整数を復元する。
   * @param {IntType} type
   * @param {ArrayLike<number>} bytes
   * @param {number} [offset]
   * @returns {number}
   */
  function decodeInt(type, bytes, offset = 0) {
    const t = INT_TYPES[type];
    if (!t) throw new RangeError(`unknown integer type: ${type}`);
    if (offset + t.bytes > bytes.length) {
      throw new RangeError(`not enough bytes for ${type}`);
    }
    let v = 0;
    let scale = 1;
    for (let i = 0; i < t.bytes; i++) {
      v += (bytes[offset + i] & 0x7f) * scale;
      scale *= 128;
    }
    if (t.signed && v >= scale / 2) v -= scale;
    return v;
  }

  // 受信したバイト列から S-LiNK のメッセージを取り出す（規格書 4.4、5.14.1）。
  // 受信の単位（USB 転送や API のイベント）を SysEx の境界とみなさず、1 byte ずつ処理する。


  const IDLE = 0;
  const COLLECT = 1;
  const SKIP = 2;

  // F0 を除いたヘッダー：Manufacturer ID 3 byte、Protocol ID、コマンド番号、payload_length
  const HEADER = 6;

  /**
   * @typedef {{command: number, payload: Uint8Array}} Frame
   */

  class SysexReader {
    /**
     * @param {(frame: Frame) => void} onFrame 長さの検証を通ったメッセージ
     * @param {(info: {command: number, payload: Uint8Array}) => void} [onInvalid]
     *   S-LiNK 2.0 宛で F7 まで届いたが、長さが不正だったメッセージ。
     *   `payload` は実際に受け取った分（上限超過のときは途中まで）
     */
    constructor(onFrame, onInvalid) {
      this._onFrame = onFrame;
      this._onInvalid = onInvalid ?? null;
      this._state = IDLE;
      /** @type {number[]} */
      this._buf = [];
      this._overflow = false;
      /** 診断用の件数。 */
      this.stats = { frames: 0, invalid: 0, foreign: 0, aborted: 0 };
    }

    /** 組み立て途中のデータを捨てる（切断時）。 */
    reset() {
      this._state = IDLE;
      this._buf = [];
      this._overflow = false;
    }

    /** @param {ArrayLike<number>} bytes */
    push(bytes) {
      for (let i = 0; i < bytes.length; i++) this._byte(bytes[i]);
    }

    /** @param {number} b */
    _byte(b) {
      // System Real Time は SysEx の途中でも現れる。長さに数えず読み飛ばす
      if (b >= 0xf8) return;

      if (b === SYSEX_START) {
        if (this._state !== IDLE) this.stats.aborted++;
        this._state = COLLECT;
        this._buf = [];
        this._overflow = false;
        return;
      }

      if (this._state === IDLE) return;

      if (b === SYSEX_END) {
        const state = this._state;
        const buf = this._buf;
        const overflow = this._overflow;
        this.reset();
        if (state === COLLECT) this._finish(buf, overflow);
        else this.stats.foreign++;
        return;
      }

      if (b >= 0x80) {
        // F7 より先に別のステータスが来た。途中の SysEx は破棄する
        this.stats.aborted++;
        this.reset();
        return;
      }

      if (this._state === SKIP) return;

      const n = this._buf.length;
      if (n < 4) {
        const expected = n < 3 ? MANUFACTURER_ID[n] : PROTOCOL_ID;
        if (b !== expected) {
          // S-LiNK 2.0 宛ではない。終端まで読み飛ばす
          this._state = SKIP;
          return;
        }
      }
      if (n >= HEADER + MAX_PAYLOAD) {
        // 上限を超えた分は蓄積しない
        this._overflow = true;
        return;
      }
      this._buf.push(b);
    }

    /**
     * @param {number[]} buf
     * @param {boolean} overflow
     */
    _finish(buf, overflow) {
      if (buf.length < 4) {
        this.stats.foreign++;
        return;
      }
      if (buf.length < HEADER) {
        // コマンド番号か長さフィールドがない
        this.stats.invalid++;
        if (this._onInvalid && buf.length >= 5) {
          this._onInvalid({ command: buf[4], payload: new Uint8Array(0) });
        }
        return;
      }
      const command = buf[4];
      const declared = buf[5];
      const payload = Uint8Array.from(buf.slice(HEADER));
      if (overflow || declared > MAX_PAYLOAD || declared !== payload.length) {
        this.stats.invalid++;
        if (this._onInvalid) this._onInvalid({ command, payload });
        return;
      }
      this.stats.frames++;
      this._onFrame({ command, payload });
    }
  }

  // 文字列型の符号化と復元（規格書 4.3）。

  new TextEncoder();
  const utf8Decoder = new TextDecoder('utf-8');

  /**
   * @param {ArrayLike<number>} bytes
   * @param {number} [start]
   * @param {number} [end]
   * @returns {string|null} 表示可能な ASCII 以外を含むときは null
   */
  function decodeAscii(bytes, start = 0, end = bytes.length) {
    let s = '';
    for (let i = start; i < end; i++) {
      const c = bytes[i];
      if (c < 0x20 || c > 0x7e) return null;
      s += String.fromCharCode(c);
    }
    return s;
  }

  /**
   * @param {ArrayLike<number>} bytes
   * @param {number} [start]
   * @param {number} [end]
   * @returns {string|null} 長さが奇数、または 4 bit を超える値を含むときは null
   */
  function decodeText(bytes, start = 0, end = bytes.length) {
    const n = end - start;
    if (n % 2 !== 0) return null;
    const raw = new Uint8Array(n / 2);
    for (let i = 0; i < raw.length; i++) {
      const lo = bytes[start + 2 * i];
      const hi = bytes[start + 2 * i + 1];
      if (lo > 0x0f || hi > 0x0f) return null;
      raw[i] = lo | (hi << 4);
    }
    return utf8Decoder.decode(raw);
  }

  // コマンド番号と、デバイスからのメッセージの復元（規格書 5 章）。
  // ペイロードの位置は、規格書の off から 7 を引いた値（ペイロード先頭が 0）。


  const CMD = Object.freeze({
    HELLO: 0x00,
    MODEL_ID: 0x01,
    DEVICE_ID: 0x02,
    FIRMWARE_VERSION: 0x03,
    CAPABILITY: 0x04,
    CHANNEL_STATUS: 0x05,
    CHANNEL_ELECTRICAL: 0x06,
    PORT_NAME: 0x07,
    KEEPALIVE: 0x08,
    ACK: 0x09,
    ERROR: 0x0a,
    PENDING: 0x0b,
    READ: 0x10,
    INPUT_SUBSCRIBE: 0x11,
    INPUT_UNSUBSCRIBE: 0x12,
    INPUT_EVENT: 0x13,
    WRITE: 0x20,
    PORT_RELEASE: 0x21,
  });

  /** 「該当なし」を表す値。 */
  const NO_FUNCTION = 0x3fff;
  const NO_PORT = 0x7f;

  /** この版のチャンネルディスクリプターの長さ。 */
  const DESCRIPTOR_BYTES = 8;

  /**
   * @typedef {object} Message
   * @property {number} command
   * @property {number} [transactionId]
   * @property {number} [requestCommand]
   * @property {number} [functionId]
   * @property {number} [port]
   * @property {number} [errorCode]
   * @property {number} [wait]
   * @property {number} [versionMinor]
   * @property {number} [functionTableRevision]
   * @property {string|null} [text]
   * @property {number} [total]
   * @property {number} [index]
   * @property {number} [descriptorBytes]
   * @property {number} [capabilityRevision]
   * @property {number} [fieldMask]
   * @property {Uint8Array} [data]
   * @property {number} [subscriptionId]
   * @property {number} [eventNumber]
   * @property {number} [deviceTime]
   * @property {number} [value]
   */

  /**
   * デバイスから届いたメッセージを復元する。
   * 知っている欄より短いものは null（不正として破棄）。末尾に増えた欄は読み飛ばす。
   * @param {number} command
   * @param {Uint8Array} p ペイロード
   * @returns {Message|null}
   */
  function decodeDeviceMessage(command, p) {
    const n = p.length;
    if (command === CMD.INPUT_EVENT) {
      if (n < 20) return null;
      return {
        command,
        subscriptionId: decodeInt('U42', p, 0),
        eventNumber: decodeInt('U28', p, 6),
        functionId: decodeInt('U14', p, 10),
        port: p[12],
        deviceTime: decodeInt('U42', p, 13),
        value: p[19],
      };
    }
    if (n < 2) return null;
    /** @type {Message} */
    const m = { command, transactionId: decodeInt('U14', p, 0) };
    switch (command) {
      case CMD.HELLO:
        if (n < 5) return null;
        m.versionMinor = p[2];
        m.functionTableRevision = decodeInt('U14', p, 3);
        return m;
      case CMD.MODEL_ID:
      case CMD.DEVICE_ID:
      case CMD.FIRMWARE_VERSION:
        if (n < 3 || n > 66) return null;
        m.text = decodeAscii(p, 2);
        return m.text === null ? null : m;
      case CMD.CAPABILITY:
        if (n < 5) return null;
        m.total = p[2];
        m.index = p[3];
        m.descriptorBytes = p[4];
        m.data = p.subarray(5);
        return m;
      case CMD.CHANNEL_STATUS:
        if (n < 5) return null;
        m.capabilityRevision = decodeInt('U14', p, 2);
        m.total = p[4];
        m.data = p.subarray(5);
        return m;
      case CMD.CHANNEL_ELECTRICAL:
        if (n < 6) return null;
        m.functionId = decodeInt('U14', p, 2);
        m.port = p[4];
        m.fieldMask = p[5];
        m.data = p.subarray(6);
        return m;
      case CMD.PORT_NAME:
        if (n < 3) return null;
        m.port = p[2];
        m.text = decodeText(p, 3);
        return m.text === null ? null : m;
      case CMD.KEEPALIVE:
        return m;
      case CMD.ACK:
        if (n < 6) return null;
        m.requestCommand = p[2];
        m.functionId = decodeInt('U14', p, 3);
        m.port = p[5];
        return m;
      case CMD.ERROR:
        if (n < 7) return null;
        m.requestCommand = p[2];
        m.functionId = decodeInt('U14', p, 3);
        m.port = p[5];
        m.errorCode = p[6];
        return m;
      case CMD.PENDING:
        if (n < 8) return null;
        m.requestCommand = p[2];
        m.functionId = decodeInt('U14', p, 3);
        m.port = p[5];
        m.wait = decodeInt('U14', p, 6);
        return m;
      case CMD.READ:
        if (n < 5) return null;
        m.functionId = decodeInt('U14', p, 2);
        m.port = p[4];
        m.data = p.subarray(5);
        return m;
      case CMD.INPUT_SUBSCRIBE:
        if (n < 22) return null;
        m.functionId = decodeInt('U14', p, 2);
        m.port = p[4];
        m.subscriptionId = decodeInt('U42', p, 5);
        m.eventNumber = decodeInt('U28', p, 11);
        m.deviceTime = decodeInt('U42', p, 15);
        m.value = p[21];
        return m;
      case CMD.INPUT_UNSUBSCRIBE:
        if (n < 11) return null;
        m.functionId = decodeInt('U14', p, 2);
        m.port = p[4];
        m.subscriptionId = decodeInt('U42', p, 5);
        return m;
      default:
        return null;
    }
  }

  /**
   * チャンネルディスクリプター（8 byte）を復元する（規格書 5.8）。
   * @param {Uint8Array} d
   * @param {number} offset
   */
  function decodeDescriptor(d, offset) {
    const flags = d[offset + 3];
    return {
      functionId: decodeInt('U14', d, offset),
      port: d[offset + 2],
      flags,
      output: (flags & 0x01) !== 0,
      onOffOnly: (flags & 0x04) !== 0,
      placement: /** @type {'unknown'|'builtin'|'external'} */ (
        ['unknown', 'builtin', 'external', 'unknown'][(flags >> 3) & 0x03]
      ),
      nonNegativeOnly: (flags & 0x20) !== 0,
      bits: d[offset + 4],
      referenceMv: decodeInt('U14', d, offset + 5),
      exponent: decodeInt('S7', d, offset + 7),
    };
  }

  /** `CHANNEL_STATUS` の 2 bit の値の意味（規格書 5.9）。 */
  const STATUS_NAMES = Object.freeze(['unknown', 'available', 'absent', 'disabled']);

  /**
   * 利用状況のバイト列を、チャンネルごとの値に直す。
   * @param {Uint8Array} data
   * @param {number} total
   * @returns {string[]|null} 長さが合わないときは null
   */
  function decodeStatuses(data, total) {
    if (data.length < Math.ceil(total / 3)) return null;
    const out = [];
    for (let i = 0; i < total; i++) {
      out.push(STATUS_NAMES[(data[Math.floor(i / 3)] >> (2 * (i % 3))) & 0x03]);
    }
    return out;
  }

  /**
   * `CHANNEL_ELECTRICAL` の電気特性を復元する（規格書 5.10）。
   * 予約ビット（5–6）の項目は長さが分からないので読まない。
   * @param {number} mask
   * @param {Uint8Array} d
   * @returns {Record<string, number>|null} 長さが足りないときは null
   */
  function decodeElectrical(mask, d) {
    /** @type {Record<string, number>} */
    const out = {};
    let o = 0;
    /** @type {[number, [string, import('./integers.js').IntType, number][]][]} */
    const layout = [
      [0, [['inputMinMv', 'S28', 4], ['inputMaxMv', 'S28', 4]]],
      [1, [['outputMinMv', 'S28', 4], ['outputMaxMv', 'S28', 4]]],
      [2, [['sourceMaxMa', 'U28', 4]]],
      [3, [['sinkMaxMa', 'U28', 4]]],
      [4, [['pullMv', 'U14', 2], ['pullOhm', 'U28', 4]]],
    ];
    for (const [bit, fields] of layout) {
      if (!(mask & (1 << bit))) continue;
      for (const [name, type, size] of fields) {
        if (o + size > d.length) return null;
        out[name] = decodeInt(type, d, o);
        o += size;
      }
    }
    return out;
  }

  // 時計とタイマーの口。試験では差し替える。

  /**
   * @typedef {object} Clock
   * @property {() => number} now ミリ秒
   * @property {(fn: () => void, ms: number) => any} setTimeout
   * @property {(id: any) => void} clearTimeout
   */

  /** @type {Clock} */
  const systemClock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };

  /**
   * @param {Clock} clock
   * @param {number} ms
   * @returns {Promise<void>}
   */
  function sleep(clock, ms) {
    return new Promise((resolve) => clock.setTimeout(resolve, ms));
  }

  /**
   * 一定間隔で合図を出す仕組み。
   * @typedef {(fn: () => void, intervalMs: number) => (() => void)} Ticker 戻り値は停止用の関数
   */

  /**
   * 時計のタイマーで合図を出す。
   * @param {Clock} clock
   * @returns {Ticker}
   */
  function clockTicker(clock) {
    return (fn, intervalMs) => {
      let stopped = false;
      /** @type {any} */
      let id = null;
      const tick = () => {
        if (stopped) return;
        id = clock.setTimeout(tick, intervalMs);
        fn();
      };
      id = clock.setTimeout(tick, intervalMs);
      return () => {
        stopped = true;
        clock.clearTimeout(id);
      };
    };
  }

  /**
   * Web Worker の中のタイマーで合図を出す。
   * ブラウザーは非表示のタブのタイマーを間引くことがあるため、メインスレッドのタイマーを避ける。
   * Worker を作れない環境では null を返す。
   * @returns {Ticker|null}
   */
  function workerTicker() {
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') {
      return null;
    }
    return (fn, intervalMs) => {
      const source = 'let t;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}';
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      /** @type {Worker|null} */
      let worker = null;
      /** @type {any} */
      let fallback = null;
      try {
        worker = new Worker(url);
        worker.onmessage = () => fn();
        worker.onerror = () => {
          // Worker が動かなければ通常のタイマーに切り替える
          if (fallback === null) fallback = setInterval(fn, intervalMs);
        };
        worker.postMessage(intervalMs);
      } catch {
        fallback = setInterval(fn, intervalMs);
      }
      return () => {
        if (worker) worker.terminate();
        if (fallback !== null) clearInterval(fallback);
        URL.revokeObjectURL(url);
      };
    };
  }

  // transaction_id の採番（規格書 9 章の 8、9、32）。

  const SPACE = 16384; // U14

  /** 期限切れの番号を再利用するまで空ける時間（ms）。 */
  const REUSE_DELAY_MS = 1000;

  class TransactionIds {
    /** @param {import('./clock.js').Clock} clock */
    constructor(clock) {
      this._clock = clock;
      this._last = -1;
      /** @type {Set<number>} */
      this._inUse = new Set();
      /** @type {Map<number, number>} 番号 → 再利用できる時刻 */
      this._quarantine = new Map();
    }

    /**
     * 前回の次から探し、応答待ちと再利用待ちの番号を飛ばして割り当てる。
     * @returns {number}
     */
    allocate() {
      const now = this._clock.now();
      for (let i = 1; i <= SPACE; i++) {
        const id = (this._last + i) % SPACE;
        if (this._inUse.has(id)) continue;
        const until = this._quarantine.get(id);
        if (until !== undefined) {
          if (until > now) continue;
          this._quarantine.delete(id);
        }
        this._last = id;
        this._inUse.add(id);
        return id;
      }
      throw new Error('no transaction_id available');
    }

    /** 応答を受け取った番号を返す。 @param {number} id */
    release(id) {
      this._inUse.delete(id);
    }

    /** 応答がなかった番号を返す。しばらく再利用しない。 @param {number} id */
    expire(id) {
      this._inUse.delete(id);
      this._quarantine.set(id, this._clock.now() + REUSE_DELAY_MS);
    }
  }

  // Web MIDI API を搬送の口に合わせる。

  /**
   * @param {any} midiAccess `navigator.requestMIDIAccess({ sysex: true })` の結果
   * @returns {import('./types.js').PortProvider}
   */
  function createWebMidiPorts(midiAccess) {
    /** @type {Map<string, import('./types.js').InputPort>} */
    const inputs = new Map();
    /** @type {Map<string, import('./types.js').OutputPort>} */
    const outputs = new Map();

    /**
     * ポートごとに、開閉を呼ばれた順に 1 つずつ行う。
     * Chrome の `close()` は少し後で効くので、閉じ終わる前に `open()` を呼ぶと、
     * 「すでに開いている」として解決したあとでポートが閉じてしまう。
     */
    const serial = () => {
      /** @type {Promise<void>} */
      let last = Promise.resolve();
      return (/** @type {() => Promise<void>} */ task) => {
        const run = last.then(task);
        last = run.catch(() => {});
        return run;
      };
    };

    /** @param {any} port */
    const wrapInput = (port) => {
      const inOrder = serial();
      /** @type {import('./types.js').InputPort} */
      const wrapped = {
        id: port.id,
        name: port.name ?? '',
        open: () => inOrder(async () => {
          // onmidimessage を設定するとポートが開くので、開くときにだけ設定する
          port.onmidimessage = (/** @type {any} */ event) => {
            if (wrapped.ondata && event.data) wrapped.ondata(event.data);
          };
          await port.open();
        }),
        close: () => inOrder(async () => {
          port.onmidimessage = null;
          await port.close();
        }),
        ondata: null,
      };
      return wrapped;
    };

    /** @param {any} port */
    const wrapOutput = (port) => {
      const inOrder = serial();
      return {
        id: port.id,
        name: port.name ?? '',
        open: () => inOrder(async () => {
          await port.open();
        }),
        close: () => inOrder(async () => {
          await port.close();
        }),
        send: (/** @type {Uint8Array} */ bytes) => port.send(bytes),
      };
    };

    /**
     * @template T
     * @param {any} live MIDIInputMap / MIDIOutputMap
     * @param {Map<string, T>} cache
     * @param {(port: any) => T} wrap
     * @returns {T[]}
     */
    const list = (live, cache, wrap) => {
      const present = new Set();
      /** @type {T[]} */
      const out = [];
      live.forEach((/** @type {any} */ port) => {
        if (port.state !== 'connected') return;
        present.add(port.id);
        let wrapped = cache.get(port.id);
        if (!wrapped) {
          wrapped = wrap(port);
          cache.set(port.id, wrapped);
        }
        out.push(wrapped);
      });
      for (const id of [...cache.keys()]) {
        if (!present.has(id)) cache.delete(id);
      }
      return out;
    };

    /** @type {import('./types.js').PortProvider} */
    const provider = {
      inputs: () => list(midiAccess.inputs, inputs, wrapInput),
      outputs: () => list(midiAccess.outputs, outputs, wrapOutput),
      onchange: null,
    };
    midiAccess.onstatechange = () => provider.onchange?.();
    return provider;
  }

  // このファイルは tools/build-function-table.mjs が生成する。手で編集しない。
  // 元の文書: S-LiNK 2.0 機能表 版 0.5

  /**
   * @typedef {object} FieldDef
   * @property {string} name
   * @property {import('../codec/integers.js').IntType} type
   * @property {boolean} scaled 指数（exponent）を適用する欄か
   */

  /**
   * @typedef {object} FunctionDef
   * @property {number} id
   * @property {string} name
   * @property {string} [ja]
   * @property {string} [en]
   * @property {'read'|'write'} access
   * @property {'adc'|'quantity'|'boolean'|'color'} kind
   * @property {string|null} unit
   * @property {FieldDef[]} fields
   */

  /** @type {{specVersion: string, revision: number, functions: FunctionDef[]}} */
  const FUNCTION_TABLE = {
    specVersion: "0.5",
    revision: 1,
    functions: [
      { id: 0x0100, name: "DIGITAL_IN", ja: "デジタル入力", en: "Digital input", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x0101, name: "DIGITAL_IN_PU", ja: "デジタル入力（プルアップ）", en: "Digital input, pull-up", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x0102, name: "ANALOG_IN", ja: "アナログ入力", en: "Analog input", access: "read", kind: "adc", unit: null, fields: [{ name: "value", type: "U28", scaled: false }] },
      { id: 0x0200, name: "VOLT", ja: "電圧", en: "Voltage", access: "read", kind: "quantity", unit: "V", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0201, name: "VOLT_RMS", ja: "電圧（実効値）", en: "Root mean square voltage", access: "read", kind: "quantity", unit: "V", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0202, name: "CURRENT", ja: "電流", en: "Current", access: "read", kind: "quantity", unit: "A", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0203, name: "CURRENT_RMS", ja: "電流（実効値）", en: "Root mean square current", access: "read", kind: "quantity", unit: "A", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0204, name: "RESIST", ja: "抵抗", en: "Resistance", access: "read", kind: "quantity", unit: "ohm", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0205, name: "CAP", ja: "静電容量", en: "Capacitance", access: "read", kind: "quantity", unit: "F", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0206, name: "IND", ja: "インダクタンス", en: "Inductance", access: "read", kind: "quantity", unit: "H", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0207, name: "POWER", ja: "電力", en: "Power", access: "read", kind: "quantity", unit: "W", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0208, name: "ENERGY", ja: "電力量", en: "Energy", access: "read", kind: "quantity", unit: "J", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0209, name: "EFIELD", ja: "電界", en: "Electric field", access: "read", kind: "quantity", unit: "V/m", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x020a, name: "MAG", ja: "磁束密度", en: "Magnetic flux density", access: "read", kind: "quantity", unit: "T", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
      { id: 0x020b, name: "FREQ", ja: "周波数", en: "Frequency", access: "read", kind: "quantity", unit: "Hz", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x020c, name: "GATE_TIME", ja: "通過時間", en: "Gate time", access: "read", kind: "quantity", unit: "s", fields: [{ name: "duration", type: "U28", scaled: true }, { name: "count", type: "U14", scaled: false }] },
      { id: 0x0300, name: "ILLUM", ja: "明るさ", en: "Illuminance", access: "read", kind: "quantity", unit: "lx", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0301, name: "UV", ja: "紫外線", en: "Ultraviolet index", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x0302, name: "WAVELENGTH", ja: "波長", en: "Wavelength", access: "read", kind: "quantity", unit: "nm", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x0303, name: "REFRACT", ja: "屈折率", en: "Refractive index", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0304, name: "TEMP", ja: "温度", en: "Temperature", access: "read", kind: "quantity", unit: "degC", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0305, name: "HUMID", ja: "湿度", en: "Humidity", access: "read", kind: "quantity", unit: "percentRH", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x0306, name: "PRESS", ja: "気圧", en: "Pressure", access: "read", kind: "quantity", unit: "hPa", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0307, name: "DIFF_PRESS", ja: "差圧", en: "Differential pressure", access: "read", kind: "quantity", unit: "hPa", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0308, name: "CO2", ja: "二酸化炭素", en: "Carbon dioxide", access: "read", kind: "quantity", unit: "ppm", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0309, name: "O2", ja: "酸素", en: "Oxygen", access: "read", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x030a, name: "PH", ja: "pH", en: "pH", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x030b, name: "ORP", ja: "酸化還元電位", en: "Redox potential", access: "read", kind: "quantity", unit: "V", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x030c, name: "DO", ja: "溶存酸素", en: "Dissolved oxygen", access: "read", kind: "quantity", unit: "mg/L", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x030d, name: "TURB", ja: "濁度", en: "Turbidity", access: "read", kind: "quantity", unit: "FNU", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x030e, name: "EC", ja: "導電率", en: "Conductivity", access: "read", kind: "quantity", unit: "S/m", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0400, name: "DIST", ja: "距離", en: "Distance", access: "read", kind: "quantity", unit: "mm", fields: [{ name: "value", type: "U28", scaled: true }] },
      { id: 0x0401, name: "DISP", ja: "変位", en: "Displacement", access: "read", kind: "quantity", unit: "mm", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0402, name: "SPEED", ja: "速度", en: "Velocity", access: "read", kind: "quantity", unit: "m/s", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0403, name: "ACCEL", ja: "加速度", en: "Acceleration", access: "read", kind: "quantity", unit: "m/s2", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
      { id: 0x0404, name: "GYRO", ja: "角速度", en: "Angular rate", access: "read", kind: "quantity", unit: "deg/s", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
      { id: 0x0405, name: "ANG_ACCEL", ja: "角加速度", en: "Angular acceleration", access: "read", kind: "quantity", unit: "deg/s2", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
      { id: 0x0406, name: "FORCE", ja: "力", en: "Force", access: "read", kind: "quantity", unit: "N", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0407, name: "TORQUE", ja: "トルク", en: "Torque", access: "read", kind: "quantity", unit: "N·m", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0408, name: "STRAIN", ja: "ひずみ", en: "Strain", access: "read", kind: "quantity", unit: "1", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x0409, name: "MASS", ja: "質量", en: "Mass", access: "read", kind: "quantity", unit: "kg", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x040a, name: "ENCODER", ja: "回転量", en: "Rotation", access: "read", kind: "quantity", unit: "deg", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x040b, name: "POSITION", ja: "位置", en: "Position", access: "read", kind: "quantity", unit: "mm", fields: [{ name: "x", type: "S28", scaled: true }, { name: "y", type: "S28", scaled: true }, { name: "z", type: "S28", scaled: true }] },
      { id: 0x040c, name: "GEO_POSITION", ja: "緯度・経度", en: "Geographic position", access: "read", kind: "quantity", unit: "deg", fields: [{ name: "latitude", type: "S35", scaled: true }, { name: "longitude", type: "S35", scaled: true }] },
      { id: 0x0500, name: "BUTTON", ja: "ボタン", en: "Button", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x0501, name: "POT", ja: "つまみの位置", en: "Potentiometer", access: "read", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x0502, name: "PIR", ja: "人の検知", en: "Passive infrared motion detection", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x0503, name: "PROXIMITY", ja: "近接", en: "Proximity", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x0504, name: "MAGNET_NEAR", ja: "磁気近接", en: "Magnet proximity", access: "read", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x0505, name: "HEART", ja: "心拍", en: "Heart rate", access: "read", kind: "quantity", unit: "bpm", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x1000, name: "LEVEL", ja: "出力の強さ", en: "Output level", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x1001, name: "SERVO", ja: "サーボモーター", en: "Servo motor", access: "write", kind: "quantity", unit: "deg", fields: [{ name: "angle", type: "U14", scaled: true }] },
      { id: 0x1002, name: "VOLT_OUT", ja: "電圧を出す", en: "Voltage output", access: "write", kind: "quantity", unit: "V", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x1003, name: "RELAY", ja: "制御スイッチ（リレー）", en: "Relay", access: "write", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x1004, name: "MOTOR", ja: "モーター", en: "Motor", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "S28", scaled: true }] },
      { id: 0x1005, name: "PUMP", ja: "ポンプ", en: "Pump", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x1006, name: "FAN", ja: "送風", en: "Fan", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x1007, name: "VIBRATOR", ja: "振動", en: "Vibration", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x1008, name: "ELECTROMAG", ja: "電磁石", en: "Electromagnet", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "U14", scaled: true }] },
      { id: 0x1009, name: "SOLENOID", ja: "押し出し", en: "Solenoid", access: "write", kind: "boolean", unit: null, fields: [{ name: "value", type: "U7", scaled: false }] },
      { id: 0x100a, name: "STEPPER", ja: "ステッピングモーター", en: "Stepper", access: "write", kind: "quantity", unit: "deg", fields: [{ name: "angle", type: "S28", scaled: true }, { name: "speed", type: "U14", scaled: false }] },
      { id: 0x100b, name: "RGB", ja: "フルカラー LED", en: "RGB LED", access: "write", kind: "color", unit: null, fields: [{ name: "index", type: "U14", scaled: false }, { name: "r", type: "U7", scaled: false }, { name: "g", type: "U7", scaled: false }, { name: "b", type: "U7", scaled: false }] },
      { id: 0x100c, name: "HEATER", ja: "加熱・冷却", en: "Heater / cooler", access: "write", kind: "quantity", unit: "percent", fields: [{ name: "value", type: "S28", scaled: true }] },
    ],
  };

  /** デバイスが返すエラーコード（規格書 5.14）。 */
  const ERROR_CODES = Object.freeze({
    0x01: 'BAD_REQUEST',
    0x02: 'UNSUPPORTED_FUNCTION_ID',
    0x03: 'BAD_PORT',
    0x04: 'NOT_PRESENT',
    0x05: 'MEASURE_FAILED',
    0x06: 'ROLE_CONFLICT',
    0x07: 'BUSY',
    0x08: 'DEVICE_RESET',
    0x09: 'UNSUPPORTED_COMMAND',
    0x0a: 'CANCELLED',
    0x0b: 'CHANNEL_DISABLED',
  });

  /** エラー名から番号を引く表。 */
  const ERROR_NUMBERS = Object.freeze(
    Object.fromEntries(Object.entries(ERROR_CODES).map(([n, name]) => [name, Number(n)])),
  );

  /** デバイスが `ERROR` を返したときの例外。 */
  class SLinkError extends Error {
    /**
     * @param {string} code エラー名（`'BAD_REQUEST'` など）。未知の番号は `'UNKNOWN_0x..'`
     * @param {{codeNumber?: number, command?: number, functionId?: number|null, port?: number|null}} [info]
     */
    constructor(code, info = {}) {
      super(`S-LiNK device error: ${code}`);
      this.name = 'SLinkError';
      this.code = code;
      this.codeNumber = info.codeNumber ?? ERROR_NUMBERS[code] ?? null;
      this.command = info.command ?? null;
      this.functionId = info.functionId ?? null;
      this.port = info.port ?? null;
      /** 時間を置いて送り直せば成功しうるか。 */
      this.retryable = code === 'BUSY';
    }
  }

  /** 期限までに応答がなかったときの例外。 */
  class SLinkTimeoutError extends Error {
    /** @param {number} command */
    constructor(command) {
      super(`S-LiNK request timed out (command 0x${command.toString(16).padStart(2, '0')})`);
      this.name = 'SLinkTimeoutError';
      this.command = command;
    }
  }

  /** 接続が切れた、または閉じたあとの操作で起きる例外。 */
  class SLinkDisconnectedError extends Error {
    /** @param {string} reason */
    constructor(reason) {
      super(`S-LiNK device disconnected: ${reason}`);
      this.name = 'SLinkDisconnectedError';
      this.reason = reason;
    }
  }

  /** 送信前の検査で分かる、呼び出し側の誤り。 */
  class SLinkUsageError extends Error {
    /** @param {string} message */
    constructor(message) {
      super(message);
      this.name = 'SLinkUsageError';
    }
  }

  /** デバイスの応答が仕様に合わず、処理を続けられないときの例外。 */
  class SLinkProtocolError extends Error {
    /** @param {string} message */
    constructor(message) {
      super(message);
      this.name = 'SLinkProtocolError';
    }
  }

  // 機能の定義を引く。正式な機能は機能表から、非公式番号は機種別の登録から。


  /** @typedef {import('./table.generated.js').FunctionDef} FunctionDef */

  const UNOFFICIAL_MIN = 0x3e00;
  const UNOFFICIAL_MAX = 0x3eff;

  /** 値の部分の上限（符号化後の byte 数）。 */
  const MAX_VALUE_BYTES = 61;

  const byId = new Map(FUNCTION_TABLE.functions.map((f) => [f.id, f]));
  const byName = new Map(FUNCTION_TABLE.functions.map((f) => [f.name, f]));

  /** @type {Map<string, Map<number, FunctionDef>>} */
  const models = new Map();

  /** @param {FunctionDef} def */
  function valueBytes(def) {
    return def.fields.reduce((sum, f) => sum + INT_TYPES[f.type].bytes, 0);
  }

  /**
   * 非公式の機能番号（0x3E00–0x3EFF）の、機種別の定義を登録する。
   * 定義は、その接続で得た `model_id` が完全に一致したときだけ使われる。
   * @param {string} modelId
   * @param {{functions: Array<{id: number, name: string, access: 'read'|'write',
   *   kind: 'adc'|'quantity'|'boolean'|'color', unit?: string|null, ja?: string, en?: string,
   *   fields: Array<{name: string, type: string, scaled?: boolean}>}>}} definition
   */
  function defineModel(modelId, definition) {
    if (typeof modelId !== 'string' || modelId.length === 0) {
      throw new SLinkUsageError('modelId must be a non-empty string');
    }
    /** @type {Map<number, FunctionDef>} */
    const map = new Map();
    const seenNames = new Set();
    for (const f of definition?.functions ?? []) {
      if (!Number.isInteger(f.id) || f.id < UNOFFICIAL_MIN || f.id > UNOFFICIAL_MAX) {
        throw new SLinkUsageError(`function id must be in 0x3E00–0x3EFF: ${f.id}`);
      }
      if (map.has(f.id)) throw new SLinkUsageError(`duplicate function id: ${f.id}`);
      if (typeof f.name !== 'string' || !f.name || byName.has(f.name) || seenNames.has(f.name)) {
        throw new SLinkUsageError(`function name is missing or already used: ${f.name}`);
      }
      if (f.access !== 'read' && f.access !== 'write') {
        throw new SLinkUsageError(`${f.name}: access must be 'read' or 'write'`);
      }
      if (!['adc', 'quantity', 'boolean', 'color'].includes(f.kind)) {
        throw new SLinkUsageError(`${f.name}: unknown kind ${f.kind}`);
      }
      if (!Array.isArray(f.fields) || f.fields.length === 0) {
        throw new SLinkUsageError(`${f.name}: fields must not be empty`);
      }
      const fields = f.fields.map((x) => {
        if (!(x.type in INT_TYPES)) throw new SLinkUsageError(`${f.name}: unknown type ${x.type}`);
        return {
          name: x.name,
          type: /** @type {import('../codec/integers.js').IntType} */ (x.type),
          scaled: x.scaled ?? f.kind === 'quantity',
        };
      });
      /** @type {FunctionDef} */
      const def = {
        id: f.id,
        name: f.name,
        ja: f.ja ?? f.name,
        en: f.en ?? f.name,
        access: f.access,
        kind: f.kind,
        unit: f.unit ?? null,
        fields,
      };
      if (valueBytes(def) > MAX_VALUE_BYTES) {
        throw new SLinkUsageError(`${f.name}: value exceeds ${MAX_VALUE_BYTES} bytes`);
      }
      seenNames.add(f.name);
      map.set(f.id, def);
    }
    models.set(modelId, map);
  }

  /**
   * 機能番号から定義を引く。
   * @param {number} id
   * @param {string|null} modelId その接続で得た `model_id`
   * @returns {FunctionDef|null}
   */
  function findFunction(id, modelId) {
    const official = byId.get(id);
    if (official) return official;
    if (id >= UNOFFICIAL_MIN && id <= UNOFFICIAL_MAX && modelId !== null) {
      return models.get(modelId)?.get(id) ?? null;
    }
    return null;
  }

  /**
   * 識別子から正式な機能の定義を引く。
   * @param {string} name
   * @returns {FunctionDef|null}
   */
  function findOfficialByName(name) {
    return byName.get(name) ?? null;
  }

  // 1 台のデバイスとの通信。リクエストと応答の対応付け、期限、PENDING を扱う。


  /** デバイスが最初の応答を返すまでの上限（規格書 9 章の 31）。 */
  const DEVICE_RESPONSE_MS = 100;

  /**
   * @typedef {object} RequestMeta
   * @property {number} [functionId] リクエストに入れた機能番号（応答の照合に使う）
   * @property {number} [port] リクエストに入れた割り当て先
   * @property {() => void} [onPending] デバイスが PENDING を返した（リクエストを受け付けた）
   */

  /**
   * @typedef {object} Pending
   * @property {number} tid
   * @property {number} command
   * @property {RequestMeta} meta
   * @property {(m: import('../codec/messages.js').Message) => void} resolve
   * @property {(e: Error) => void} reject
   * @property {any} timer
   */

  class Connection {
    /**
     * @param {object} init
     * @param {import('../transport/types.js').InputPort} init.input
     * @param {import('../transport/types.js').OutputPort} init.output
     * @param {import('./clock.js').Clock} init.clock
     * @param {number} [init.responseMarginMs] 応答期限に足す余裕（転送とホスト側の処理の時間）
     * @param {number} [init.maxInFlight] 同時に応答を待つリクエストの上限
     * @param {(m: import('../codec/messages.js').Message) => void} [init.onEvent] INPUT_EVENT
     * @param {(e: Error) => void} [init.onSendError] 送信に失敗した
     */
    constructor({ input, output, clock, responseMarginMs = 150, maxInFlight = 4, onEvent, onSendError }) {
      this.input = input;
      this.output = output;
      this._clock = clock;
      this._margin = responseMarginMs;
      this._maxInFlight = maxInFlight;
      this._onEvent = onEvent ?? (() => {});
      this._onSendError = onSendError ?? (() => {});
      this._ids = new TransactionIds(clock);
      /** @type {Map<number, Pending>} */
      this._pending = new Map();
      /** @type {Array<{command: number, body: number[], meta: RequestMeta, resolve: Function, reject: Function}>} */
      this._queue = [];
      this._closed = false;
      /** 最後にリクエストを送った時刻。まだ送っていなければ null。 */
      this.lastSendAt = /** @type {number|null} */ (null);
      /** 応答なしが続いた回数。応答が届くと 0 に戻る。 */
      this.consecutiveTimeouts = 0;
      /** 診断用の件数。 */
      this.stats = { sent: 0, received: 0, discarded: 0, timeouts: 0 };

      this._reader = new SysexReader((frame) => this._onFrame(frame));
      input.ondata = (bytes) => this._reader.push(bytes);
    }

    /** 応答待ちと送信待ちの合計。 */
    get pendingCount() {
      return this._pending.size + this._queue.length;
    }

    get closed() {
      return this._closed;
    }

    /** 受信処理の診断用の件数。 */
    get readerStats() {
      return this._reader.stats;
    }

    /**
     * リクエストを送り、最終レスポンスを待つ。
     * 正常レスポンス（または ACK）で解決し、ERROR・期限切れ・切断で失敗する。
     * @param {number} command
     * @param {number[]} [body] `transaction_id` の後ろに続くバイト列
     * @param {RequestMeta} [meta]
     * @returns {Promise<import('../codec/messages.js').Message>}
     */
    request(command, body = [], meta = {}) {
      return new Promise((resolve, reject) => {
        if (this._closed) {
          reject(new SLinkDisconnectedError('closed'));
          return;
        }
        this._queue.push({ command, body, meta, resolve, reject });
        this._pump();
      });
    }

    _pump() {
      while (!this._closed && this._pending.size < this._maxInFlight && this._queue.length > 0) {
        const item = /** @type {NonNullable<ReturnType<typeof this._queue.shift>>} */ (this._queue.shift());
        const tid = this._ids.allocate();
        /** @type {Pending} */
        const entry = {
          tid,
          command: item.command,
          meta: item.meta,
          resolve: /** @type {any} */ (item.resolve),
          reject: /** @type {any} */ (item.reject),
          timer: null,
        };
        let frame;
        try {
          frame = buildFrame(item.command, [...encodeInt('U14', tid), ...item.body]);
        } catch (e) {
          this._ids.release(tid);
          entry.reject(/** @type {Error} */ (e));
          continue;
        }
        this._pending.set(tid, entry);
        this._arm(entry, DEVICE_RESPONSE_MS + this._margin);
        try {
          this.output.send(frame);
        } catch (e) {
          this._settle(entry, false);
          const error = new SLinkDisconnectedError('send-failed');
          entry.reject(error);
          this._onSendError(/** @type {Error} */ (e));
          continue;
        }
        this.lastSendAt = this._clock.now();
        this.stats.sent++;
      }
    }

    /**
     * @param {Pending} entry
     * @param {number} ms
     */
    _arm(entry, ms) {
      if (entry.timer !== null) this._clock.clearTimeout(entry.timer);
      entry.timer = this._clock.setTimeout(() => {
        entry.timer = null;
        this._settle(entry, true);
        this.stats.timeouts++;
        this.consecutiveTimeouts++;
        entry.reject(new SLinkTimeoutError(entry.command));
        this._pump();
      }, ms);
    }

    /**
     * 応答待ちから外す。
     * @param {Pending} entry
     * @param {boolean} expired 応答がなかったか
     */
    _settle(entry, expired) {
      if (entry.timer !== null) {
        this._clock.clearTimeout(entry.timer);
        entry.timer = null;
      }
      this._pending.delete(entry.tid);
      if (expired) this._ids.expire(entry.tid);
      else this._ids.release(entry.tid);
    }

    /** @param {import('../codec/sysex-reader.js').Frame} frame */
    _onFrame(frame) {
      if (this._closed) return;
      const m = decodeDeviceMessage(frame.command, frame.payload);
      if (m === null) {
        this.stats.discarded++;
        return;
      }
      if (m.command === CMD.INPUT_EVENT) {
        this.stats.received++;
        this._onEvent(m);
        return;
      }
      const entry = this._pending.get(/** @type {number} */ (m.transactionId));
      if (!entry || !this._matches(entry, m)) {
        this.stats.discarded++;
        return;
      }
      this.stats.received++;
      this.consecutiveTimeouts = 0;

      if (m.command === CMD.PENDING) {
        // 受信時刻から wait ms 後まで待つ。受け取るたびに数え直す
        this._arm(entry, /** @type {number} */ (m.wait) + this._margin);
        entry.meta.onPending?.();
        return;
      }

      this._settle(entry, false);
      if (m.command === CMD.ERROR) {
        const number = /** @type {number} */ (m.errorCode);
        const code = ERROR_CODES[/** @type {keyof typeof ERROR_CODES} */ (number)]
          ?? `UNKNOWN_0x${number.toString(16).padStart(2, '0')}`;
        entry.reject(
          new SLinkError(code, {
            codeNumber: number,
            command: entry.command,
            functionId: entry.meta.functionId ?? null,
            port: entry.meta.port ?? null,
          }),
        );
      } else {
        entry.resolve(m);
      }
      this._pump();
    }

    /**
     * 応答がリクエストに対応するものかを確かめる。
     * @param {Pending} entry
     * @param {import('../codec/messages.js').Message} m
     */
    _matches(entry, m) {
      const common = m.command === CMD.ACK || m.command === CMD.ERROR || m.command === CMD.PENDING;
      if (common) {
        if (m.requestCommand !== entry.command) return false;
        // ACK を成功の応答とするのは WRITE と PORT_RELEASE だけ
        if (m.command === CMD.ACK && entry.command !== CMD.WRITE && entry.command !== CMD.PORT_RELEASE) {
          return false;
        }
        // ERROR は、欠けた欄に「該当なし」が入ることがあるので番号だけで対応付ける
        if (m.command === CMD.ERROR) return true;
      } else {
        if (m.command !== entry.command) return false;
        if (entry.command === CMD.WRITE || entry.command === CMD.PORT_RELEASE) return false;
      }
      const { functionId, port } = entry.meta;
      if (functionId !== undefined && m.functionId !== undefined && m.functionId !== NO_FUNCTION) {
        if (m.functionId !== functionId) return false;
      }
      if (port !== undefined && m.port !== undefined && m.port !== port) return false;
      return true;
    }

    /**
     * 応答待ちと送信待ちをすべて失敗させる。接続は保つ。
     * @param {Error} error
     */
    failAll(error) {
      const pending = [...this._pending.values()];
      const queued = this._queue.splice(0);
      for (const entry of pending) {
        // 応答が遅れて届いても取り違えないよう、番号はしばらく使わない
        this._settle(entry, true);
        entry.reject(error);
      }
      for (const item of queued) item.reject(error);
    }

    /**
     * 接続を閉じる。応答待ちはすべて失敗させる。
     * @param {Error} [error]
     */
    close(error = new SLinkDisconnectedError('closed')) {
      if (this._closed) return;
      this._closed = true;
      this.failAll(error);
      this.input.ondata = null;
      this._reader.reset();
    }
  }

  // チャンネル一覧と利用状況の取得手順（規格書 5.8、5.9）。


  const MAX_ATTEMPTS = 5;
  const RETRY_DELAY_MS = 100;

  /** 1 回の応答で返せるディスクリプターの最大数（この版では 7）。 */
  const MAX_PER_RESPONSE = Math.floor((66 - 5) / DESCRIPTOR_BYTES);

  /**
   * @typedef {ReturnType<typeof decodeDescriptor>} Descriptor
   * @typedef {(command: number, body?: number[]) => Promise<import('../codec/messages.js').Message>} Requester
   */

  /** 一覧が取得中に変わった（やり直す）ことを表す。 */
  class Unstable extends Error {}

  /**
   * `CAPABILITY` の応答 1 つを検証して、ディスクリプターを取り出す。
   * @param {import('../codec/messages.js').Message} m
   * @param {number} index 要求した位置
   * @returns {Descriptor[]}
   */
  function descriptorsOf(m, index) {
    if (m.descriptorBytes !== DESCRIPTOR_BYTES) {
      throw new SLinkProtocolError(`unsupported descriptor_bytes: ${m.descriptorBytes}`);
    }
    const data = /** @type {Uint8Array} */ (m.data);
    const total = /** @type {number} */ (m.total);
    const n = data.length / DESCRIPTOR_BYTES;
    const valid =
      m.index === index &&
      Number.isInteger(n) &&
      (total === 0 ? n === 0 && index === 0 : n >= 1 && n <= Math.min(total - index, MAX_PER_RESPONSE));
    if (!valid) throw new SLinkProtocolError('invalid CAPABILITY response');
    const out = [];
    for (let i = 0; i < n; i++) out.push(decodeDescriptor(data, i * DESCRIPTOR_BYTES));
    return out;
  }

  /**
   * 一覧を先頭から最後まで読む。
   * @param {Requester} request
   * @param {import('../codec/messages.js').Message|null} first すでに受け取った `index = 0` の応答
   * @param {number|null} expectedTotal 途中で総数が変わったら Unstable
   * @returns {Promise<Descriptor[]>}
   */
  async function readAll(request, first, expectedTotal) {
    /** @type {Descriptor[]} */
    const list = [];
    let total = expectedTotal;
    let index = 0;
    for (;;) {
      let m;
      if (index === 0 && first) {
        m = first;
      } else {
        try {
          m = await request(CMD.CAPABILITY, [index]);
        } catch (e) {
          // 一覧が短くなって index が範囲外になった
          if (e instanceof SLinkError && e.code === 'BAD_REQUEST' && index > 0) throw new Unstable();
          throw e;
        }
      }
      if (total === null) total = /** @type {number} */ (m.total);
      else if (m.total !== total) throw new Unstable();
      if (index >= total) {
        if (total === 0) descriptorsOf(m, 0);
        return list;
      }
      const part = descriptorsOf(m, index);
      list.push(...part);
      index += part.length;
      if (index >= total) return list;
    }
  }

  /**
   * チャンネル一覧と、機器が対応していれば利用状況を取得する。
   * @param {Requester} request
   * @param {import('./clock.js').Clock} clock
   * @returns {Promise<{descriptors: Descriptor[], statusSupported: boolean,
   *   revision: number|null, statuses: string[]|null}>}
   */
  async function loadCapabilities(request, clock) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(clock, RETRY_DELAY_MS * attempt);
      try {
        // 起動直後のデバイスは、これに正常レスポンスを返すまで DEVICE_RESET を返す
        const first = await request(CMD.CAPABILITY, [0]);
        descriptorsOf(first, 0);

        let before;
        try {
          before = await request(CMD.CHANNEL_STATUS);
        } catch (e) {
          if (e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND') {
            const descriptors = await readAll(request, first, null);
            return { descriptors, statusSupported: false, revision: null, statuses: null };
          }
          throw e;
        }

        // 更新番号と総数を控えてから一覧を読み直し、前後で変わっていないことを確かめる
        const total = /** @type {number} */ (before.total);
        const descriptors = await readAll(request, null, total);
        const after = await request(CMD.CHANNEL_STATUS);
        if (after.capabilityRevision !== before.capabilityRevision || after.total !== total) continue;
        const statuses = decodeStatuses(/** @type {Uint8Array} */ (after.data), total);
        if (statuses === null) throw new SLinkProtocolError('invalid CHANNEL_STATUS response');
        return {
          descriptors,
          statusSupported: true,
          revision: /** @type {number} */ (after.capabilityRevision),
          statuses,
        };
      } catch (e) {
        if (e instanceof Unstable) continue;
        throw e;
      }
    }
    throw new SLinkProtocolError('channel list kept changing while it was being read');
  }

  // 機能の値の符号化と復元、指数の適用（規格書 6.2、6.3）。


  /** @typedef {import('./table.generated.js').FunctionDef} FunctionDef */

  /**
   * 送受信する整数を物理量に直す。誤差を避けるため、10 の正の整数乗だけを使う。
   * @param {number} raw
   * @param {number} exponent
   */
  function applyExponent(raw, exponent) {
    return exponent < 0 ? raw / 10 ** -exponent : raw * 10 ** exponent;
  }

  /**
   * 物理量を送受信する整数に直す（四捨五入）。
   * @param {number} value
   * @param {number} exponent
   */
  function removeExponent(value, exponent) {
    return Math.round(exponent < 0 ? value * 10 ** -exponent : value / 10 ** exponent);
  }

  /**
   * 値のバイト列を、欄ごとの整数に直す。
   * @param {FunctionDef} def
   * @param {ArrayLike<number>} bytes
   * @returns {Record<string, number>}
   */
  function decodeRaw(def, bytes) {
    if (bytes.length < valueBytes(def)) {
      throw new SLinkProtocolError(`${def.name}: value is shorter than the function table defines`);
    }
    /** @type {Record<string, number>} */
    const out = {};
    let o = 0;
    for (const f of def.fields) {
      out[f.name] = decodeInt(f.type, bytes, o);
      o += INT_TYPES[f.type].bytes;
    }
    return out;
  }

  /**
   * 値のバイト列を、利用者に渡す形に直す。
   * @param {FunctionDef} def
   * @param {number} exponent
   * @param {ArrayLike<number>} bytes
   * @returns {number|boolean|Record<string, number>}
   */
  function decodeValue(def, exponent, bytes) {
    const raw = decodeRaw(def, bytes);
    if (def.kind === 'boolean') return raw[def.fields[0].name] !== 0;
    /** @type {Record<string, number>} */
    const out = {};
    for (const f of def.fields) {
      out[f.name] = f.scaled ? applyExponent(raw[f.name], exponent) : raw[f.name];
    }
    return def.fields.length === 1 ? out[def.fields[0].name] : out;
  }

  /**
   * 利用者が渡した値をバイト列にする。型で表せない値は例外。
   * @param {FunctionDef} def
   * @param {number} exponent
   * @param {unknown} value
   * @param {{nonNegativeOnly?: boolean}} [flags]
   * @returns {number[]}
   */
  function encodeValue(def, exponent, value, flags = {}) {
    /** @type {Record<string, unknown>} */
    let record;
    if (def.fields.length === 1) {
      const only = def.fields[0].name;
      record =
        value !== null && typeof value === 'object' ? /** @type {any} */ (value) : { [only]: value };
    } else {
      if (value === null || typeof value !== 'object') {
        throw new SLinkUsageError(
          `${def.name}: value must be an object with ${def.fields.map((f) => f.name).join(', ')}`,
        );
      }
      record = /** @type {any} */ (value);
    }

    const out = [];
    for (const f of def.fields) {
      let v = record[f.name];
      if (def.kind === 'boolean' && typeof v === 'boolean') v = v ? 1 : 0;
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new SLinkUsageError(`${def.name}: "${f.name}" must be a finite number`);
      }
      const raw = f.scaled ? removeExponent(v, exponent) : v;
      if (!fitsInt(f.type, raw)) {
        throw new SLinkUsageError(`${def.name}: "${f.name}" = ${v} does not fit in ${f.type}`);
      }
      if (def.kind === 'boolean' && raw !== 0 && raw !== 1) {
        throw new SLinkUsageError(`${def.name}: "${f.name}" must be true/false or 1/0`);
      }
      if (flags.nonNegativeOnly && INT_TYPES[f.type].signed && raw < 0) {
        throw new SLinkUsageError(`${def.name}: this channel accepts only non-negative "${f.name}"`);
      }
      out.push(...encodeInt(f.type, raw));
    }
    return out;
  }

  /** 付加情報を `detail` に持つイベント。 */
  class SLinkEvent extends Event {
    /**
     * @param {string} type
     * @param {Record<string, any>} [detail]
     */
    constructor(type, detail = {}) {
      super(type);
      this.detail = detail;
    }
  }

  /**
   * 利用者の関数を呼ぶ。例外が出ても、ライブラリの処理は止めない。
   * @param {Function} fn
   * @param {any[]} args
   */
  function callListener(fn, ...args) {
    try {
      fn(...args);
    } catch (e) {
      console.error('s-link: listener threw', e);
    }
  }

  // 入力値の変化通知（規格書 5.17）。


  const U42_SPACE = 2 ** 42;
  const U28_SPACE = 2 ** 28;

  /** @type {number|null} */
  let nextId = null;

  /**
   * 通知登録の番号を割り当てる。
   * 読み込んだ時刻（ミリ秒）から始めて 1 ずつ増やすので、ページを読み込み直しても
   * 以前の登録の番号と重ならない。
   */
  function nextSubscriptionId() {
    if (nextId === null) nextId = Date.now() % U42_SPACE;
    const id = nextId;
    nextId = (nextId + 1) % U42_SPACE;
    return id;
  }

  /**
   * デバイス時刻の差（µs）。U42 の周回を補正する。
   * @param {number} later
   * @param {number} earlier
   */
  function deviceTimeDiff(later, earlier) {
    const d = later - earlier;
    return d < 0 ? d + U42_SPACE : d;
  }

  /**
   * @typedef {object} InputChange
   * @property {boolean} value 変化後の値
   * @property {number|null} deviceTime デバイス時刻（µs）。定期読み取りのときは null
   * @property {number|null} eventNumber 登録内の通し番号。定期読み取りのときは null
   * @property {number|null} elapsedUs 直前のイベントからの経過時間（µs）。求められないときは null
   * @property {boolean} resynced 欠落や再起動のあとで基準を取り直した直後か
   */

  /**
   * `subscribe()` が返す、1 回の登録を表すオブジェクト。
   * 登録が利用者の解除以外の理由で終わると `end` イベントを出す。
   */
  class Subscription extends EventTarget {
    /**
     * @param {SharedSubscription} shared
     * @param {(change: InputChange) => void} listener
     */
    constructor(shared, listener) {
      super();
      this._shared = shared;
      this._listener = listener;
      /** 登録した時点の値と時刻。 */
      this.initial = { value: shared.last.value, deviceTime: shared.last.deviceTime };
      /** まだ通知を受け取れる状態か。 */
      this.active = true;
    }

    /** `'event'`（INPUT_EVENT）または `'poll'`（定期読み取り）。 */
    get mode() {
      return this._shared.mode;
    }

    /** 通知の受け取りをやめる。 */
    async unsubscribe() {
      if (!this.active) return;
      this.active = false;
      await this._shared.removeHandle(this);
    }
  }

  /**
   * 1 チャンネルにつき 1 つの、デバイスへの登録。複数の `Subscription` が共有する。
   */
  class SharedSubscription {
    /**
     * @param {import('./channel.js').Channel} channel
     * @param {{poll?: boolean, pollIntervalMs?: number}} [options]
     */
    constructor(channel, options = {}) {
      this.channel = channel;
      this.device = channel.device;
      /** @type {Set<Subscription>} */
      this.handles = new Set();
      /** @type {'event'|'poll'|null} */
      this.mode = null;
      /** @type {number|null} */
      this.subId = null;
      /** @type {{value: boolean, deviceTime: number|null, eventNumber: number|null}} */
      this.last = { value: false, deviceTime: null, eventNumber: null };
      this.ended = false;
      this._allowPoll = options.poll !== false;
      this._pollMs = options.pollIntervalMs ?? 50;
      /** @type {any} */
      this._pollTimer = null;
      /** @type {number|null} 応答を待っている登録の番号 */
      this._pendingId = null;
      /** @type {import('../codec/messages.js').Message[]} */
      this._queued = [];
      /** @type {Promise<void>|null} */
      this._resyncing = null;
      /** @type {Promise<void>|null} */
      this.ready = null;
    }

    /** 登録を始める。通知に未対応の機器では、定期読み取りに切り替える。 */
    async start() {
      try {
        await this._register(false);
        this.mode = 'event';
        this._drain();
      } catch (e) {
        if (!(e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND' && this._allowPoll)) throw e;
        const value = /** @type {boolean} */ (await this.channel.read());
        this.mode = 'poll';
        this.last = { value, deviceTime: null, eventNumber: null };
        this._schedulePoll();
      }
      this.device._shared.add(this);
    }

    /**
     * `INPUT_SUBSCRIBE` を新しい番号で送る。
     * @param {boolean} internal 復帰中の再登録か
     */
    async _register(internal) {
      const device = this.device;
      const { functionId, port } = this.channel;
      const id = nextSubscriptionId();
      // 応答の直後に届く通知を取りこぼさないよう、送る前に番号を登録しておく
      this._pendingId = id;
      this._queued = [];
      device._subs.set(id, this);
      let m;
      try {
        m = await device._request(
          CMD.INPUT_SUBSCRIBE,
          [...encodeInt('U14', functionId), port, ...encodeInt('U42', id)],
          { functionId, port },
          { internal },
        );
      } catch (e) {
        device._subs.delete(id);
        if (this._pendingId === id) this._pendingId = null;
        throw e;
      }
      if (this.subId !== null) device._subs.delete(this.subId);
      this.subId = id;
      this._pendingId = null;
      this.last = {
        value: m.value !== 0,
        deviceTime: /** @type {number} */ (m.deviceTime),
        eventNumber: /** @type {number} */ (m.eventNumber),
      };
    }

    /** 応答を待つ間に届いていた通知を処理する。 */
    _drain() {
      const queued = this._queued;
      this._queued = [];
      for (const m of queued) this._onEvent(m);
    }

    /** @param {import('../codec/messages.js').Message} m `INPUT_EVENT` */
    _onEvent(m) {
      if (this.ended) return;
      if (m.subscriptionId === this._pendingId) {
        this._queued.push(m);
        return;
      }
      if (m.subscriptionId !== this.subId || this.last.eventNumber === null) return;
      const expected = (this.last.eventNumber + 1) % U28_SPACE;
      if (m.eventNumber !== expected) {
        // 途中の通知が欠落した。登録し直して、応答の現在値を新しい基準にする
        this.resync(true, false);
        return;
      }
      const deviceTime = /** @type {number} */ (m.deviceTime);
      const elapsedUs = this.last.deviceTime === null ? null : deviceTimeDiff(deviceTime, this.last.deviceTime);
      this.last = { value: m.value !== 0, deviceTime, eventNumber: expected };
      this._emit({ value: this.last.value, deviceTime, eventNumber: expected, elapsedUs, resynced: false });
    }

    /**
     * 新しい番号で登録し直す。
     * @param {boolean} sameBoot デバイスが再起動していないか（経過時間を求められるか）
     * @param {boolean} internal 復帰中の再登録か
     * @returns {Promise<void>}
     */
    resync(sameBoot, internal) {
      if (this.ended || this.mode !== 'event') return Promise.resolve();
      if (this._resyncing) return this._resyncing;
      const previousTime = sameBoot ? this.last.deviceTime : null;
      // 古い番号の通知は、この時点から読み飛ばす
      if (this.subId !== null) {
        this.device._subs.delete(this.subId);
        this.subId = null;
      }
      this._resyncing = (async () => {
        try {
          await this._register(internal);
        } catch (e) {
          // 再起動が分かった場合は、復帰の手順が登録し直す
          if (!internal && e instanceof SLinkError && e.code === 'DEVICE_RESET') return;
          this._end('error', /** @type {Error} */ (e));
          return;
        }
        if (this.ended) return;
        const { value, deviceTime, eventNumber } = this.last;
        const elapsedUs =
          previousTime === null || deviceTime === null ? null : deviceTimeDiff(deviceTime, previousTime);
        this._emit({ value, deviceTime, eventNumber, elapsedUs, resynced: true });
        this._drain();
      })().finally(() => {
        this._resyncing = null;
      });
      return this._resyncing;
    }

    _schedulePoll() {
      const clock = this.device._clock;
      this._pollTimer = clock.setTimeout(async () => {
        this._pollTimer = null;
        if (this.ended) return;
        try {
          const value = /** @type {boolean} */ (await this.channel.read());
          if (this.ended) return;
          if (value !== this.last.value) {
            this.last = { value, deviceTime: null, eventNumber: null };
            this._emit({ value, deviceTime: null, eventNumber: null, elapsedUs: null, resynced: false });
          }
        } catch (e) {
          const fatal =
            e instanceof SLinkUsageError ||
            e instanceof SLinkDisconnectedError ||
            (e instanceof SLinkError &&
              ['ROLE_CONFLICT', 'BAD_PORT', 'UNSUPPORTED_FUNCTION_ID', 'CHANNEL_DISABLED'].includes(e.code));
          if (fatal) {
            this._end('error', /** @type {Error} */ (e));
            return;
          }
        }
        if (!this.ended) this._schedulePoll();
      }, this._pollMs);
    }

    /** @param {InputChange} change */
    _emit(change) {
      for (const handle of [...this.handles]) {
        if (handle.active) callListener(handle._listener, change);
      }
    }

    /**
     * @param {(change: InputChange) => void} listener
     * @returns {Subscription}
     */
    addHandle(listener) {
      const handle = new Subscription(this, listener);
      this.handles.add(handle);
      return handle;
    }

    /** @param {Subscription} handle */
    async removeHandle(handle) {
      this.handles.delete(handle);
      if (this.handles.size > 0 || this.ended) return;
      const { mode, subId } = this;
      this._end('unsubscribed');
      if (mode === 'event' && subId !== null) {
        const { functionId, port } = this.channel;
        try {
          await this.device._request(
            CMD.INPUT_UNSUBSCRIBE,
            [...encodeInt('U14', functionId), port, ...encodeInt('U42', subId)],
            { functionId, port },
          );
        } catch {
          // 解除に失敗しても、通信が途絶えればデバイス側で解除される
        }
      }
    }

    /**
     * 登録を終わらせる（デバイスには何も送らない）。
     * @param {string} reason `'unsubscribed'` / `'write'` / `'release'` / `'removed'` / `'disconnect'` / `'error'`
     * @param {Error} [error]
     */
    _end(reason, error) {
      if (this.ended) return;
      this.ended = true;
      if (this._pollTimer !== null) {
        this.device._clock.clearTimeout(this._pollTimer);
        this._pollTimer = null;
      }
      if (this.subId !== null) this.device._subs.delete(this.subId);
      if (this._pendingId !== null) this.device._subs.delete(this._pendingId);
      this.device._shared.delete(this);
      if (this.channel._shared === this) this.channel._shared = null;
      const handles = [...this.handles];
      this.handles.clear();
      for (const handle of handles) {
        const wasActive = handle.active;
        handle.active = false;
        if (wasActive && reason !== 'unsubscribed') {
          handle.dispatchEvent(new SLinkEvent('end', { reason, error: error ?? null }));
        }
      }
    }
  }

  // 最新値を持ち続ける仕組み。同期的に値を返す必要がある利用者のためのもの。


  /**
   * `watch()` が返すオブジェクト。
   * イベント: `value`（読めた）、`error`（読めなかった）、`end`（止まった）。
   */
  class Watcher extends EventTarget {
    /**
     * @param {import('./channel.js').Channel} channel
     * @param {{intervalMs?: number}} [options]
     */
    constructor(channel, options = {}) {
      super();
      this.channel = channel;
      /** 直近に読めた値。まだ読めていなければ undefined。 */
      this.latest = /** @type {any} */ (undefined);
      /** 直近の読み取りが失敗していれば、その例外。 */
      this.error = /** @type {Error|null} */ (null);
      this.stopped = false;
      this._intervalMs = options.intervalMs ?? 100;
      /** @type {import('./subscription.js').Subscription|null} */
      this._subscription = null;
      channel.device._watchers.add(this);
      this._run();
    }

    async _run() {
      const channel = this.channel;
      if (channel.kind === 'boolean') {
        try {
          const subscription = await channel.subscribe((change) => this._set(change.value));
          if (this.stopped) {
            await subscription.unsubscribe();
            return;
          }
          this._subscription = subscription;
          subscription.addEventListener('end', (event) => {
            const { reason, error } = /** @type {SLinkEvent} */ (event).detail;
            this._stop(error ?? new SLinkUsageError(`subscription ended: ${reason}`));
          });
          this._set(subscription.initial.value);
          return;
        } catch {
          // 通知登録ができなければ、下の定期読み取りを使う
        }
      }
      const clock = channel.device._clock;
      while (!this.stopped) {
        try {
          const value = await channel.read();
          if (this.stopped) return;
          this._set(value);
        } catch (e) {
          if (this.stopped) return;
          this.error = /** @type {Error} */ (e);
          this.dispatchEvent(new SLinkEvent('error', { error: e }));
          if (e instanceof SLinkUsageError || e instanceof SLinkDisconnectedError) {
            this._stop(/** @type {Error} */ (e));
            return;
          }
        }
        await sleep(clock, this._intervalMs);
      }
    }

    /** @param {any} value */
    _set(value) {
      if (this.stopped) return;
      this.latest = value;
      this.error = null;
      this.dispatchEvent(new SLinkEvent('value', { value }));
    }

    /** @param {Error|null} error */
    _stop(error) {
      if (this.stopped) return;
      this.stopped = true;
      if (error) this.error = error;
      this.channel.device._watchers.delete(this);
      const subscription = this._subscription;
      this._subscription = null;
      if (subscription) subscription.unsubscribe().catch(() => {});
      this.dispatchEvent(new SLinkEvent('end', { error }));
    }

    /** 読み取りをやめる。 */
    stop() {
      this._stop(null);
    }
  }

  // チャンネル：機能番号と割り当て先の組（規格書 3 章）。


  class Channel {
    /**
     * @param {import('./device.js').Device} device
     * @param {import('../connection/capability.js').Descriptor} descriptor
     * @param {string|null} status
     */
    constructor(device, descriptor, status) {
      this.device = device;
      /** 機能番号。 */
      this.functionId = descriptor.functionId;
      /** 割り当て先の番号。 */
      this.port = descriptor.port;
      /** 一覧から消えたチャンネルか。 */
      this.removed = false;
      /** @type {SharedSubscription|null} */
      this._shared = null;
      /** @type {import('../functions/table.generated.js').FunctionDef|null} */
      this._def = null;
      this._descriptor = descriptor;
      /**
       * `'unknown'` / `'available'` / `'absent'` / `'disabled'`。機器が未対応なら null。
       * @type {string|null}
       */
      this.status = status;
      this._update(descriptor, status);
    }

    /**
     * @param {import('../connection/capability.js').Descriptor} descriptor
     * @param {string|null} status
     */
    _update(descriptor, status) {
      this._def = findFunction(this.functionId, this.device.modelId);
      this._descriptor = descriptor;
      this.status = status;
    }

    /** 機能の識別子（`'TEMP'` など）。定義のない番号では null。 */
    get name() {
      return this._def?.name ?? null;
    }

    /** 表示名。定義のない番号では null。 */
    get displayName() {
      return this._def ? { ja: this._def.ja ?? this._def.name, en: this._def.en ?? this._def.name } : null;
    }

    /** 割り当て先の名前（`PORT_NAME`）。取得できなければ null。 */
    get portName() {
      return this.device._portNames.get(this.port) ?? null;
    }

    /** `'read'`（入力機能）または `'write'`（出力機能）。機能表と食い違うときは機能表を正とする。 */
    get access() {
      return this._def?.access ?? (this._descriptor.output ? 'write' : 'read');
    }

    /** 値の種別。定義のない番号では null。 */
    get kind() {
      return this._def?.kind ?? null;
    }

    /** 単位。`quantity` 以外と、定義のない番号では null。 */
    get unit() {
      return this._def?.unit ?? null;
    }

    /** 値 × 10^exponent が物理量。 */
    get exponent() {
      return this._descriptor.exponent;
    }

    /** A/D 変換の分解能。該当しなければ 0。 */
    get bits() {
      return this._descriptor.bits;
    }

    /** A/D 変換の基準電圧（mV）。該当しなければ 0。 */
    get referenceMv() {
      return this._descriptor.referenceMv;
    }

    /** `'builtin'`（内蔵）/ `'external'`（外付け）/ `'unknown'`。 */
    get placement() {
      return this._descriptor.placement;
    }

    /** 0 と最大値だけを受け付けるか。 */
    get onOffOnly() {
      return this._descriptor.onOffOnly;
    }

    /** 符号付きの欄に 0 以上だけを受け付けるか。 */
    get nonNegativeOnly() {
      return this._descriptor.nonNegativeOnly;
    }

    /** @param {'read'|'write'} access */
    _check(access) {
      if (this.removed) throw new SLinkUsageError('channel is no longer in the capability list');
      if (this.access !== access) {
        throw new SLinkUsageError(
          `${this.name ?? this.functionId} is ${this.access === 'read' ? 'an input' : 'an output'} channel`,
        );
      }
    }

    async _readBytes() {
      this._check('read');
      const { functionId, port } = this;
      const m = await this.device._request(CMD.READ, [...encodeInt('U14', functionId), port], {
        functionId,
        port,
      });
      return /** @type {Uint8Array} */ (m.data);
    }

    /**
     * 値を 1 つ読む。物理量は指数を適用した数値、`boolean` は true / false、
     * 欄が複数ある機能は欄の名前をキーにしたオブジェクトで返す。
     * 定義のない番号では `Uint8Array`（7 bit のデータバイト列）。
     * @returns {Promise<number|boolean|Record<string, number>|Uint8Array>}
     */
    async read() {
      const data = await this._readBytes();
      return this._def ? decodeValue(this._def, this.exponent, data) : Uint8Array.from(data);
    }

    /**
     * 換算前の整数を欄ごとに返す。定義のない番号では `Uint8Array`。
     * @returns {Promise<Record<string, number>|Uint8Array>}
     */
    async readRaw() {
      const data = await this._readBytes();
      return this._def ? decodeRaw(this._def, data) : Uint8Array.from(data);
    }

    /**
     * 値を書き込む。デバイスが `ACK` を返すと完了する。
     * @param {number|boolean|Record<string, number>|ArrayLike<number>} value
     */
    async write(value) {
      this._check('write');
      const { functionId, port } = this;
      let bytes;
      if (this._def) {
        bytes = encodeValue(this._def, this.exponent, value, { nonNegativeOnly: this.nonNegativeOnly });
      } else {
        const raw = /** @type {ArrayLike<number>} */ (value);
        if (raw === null || typeof raw !== 'object' || typeof raw.length !== 'number') {
          throw new SLinkUsageError('value for an undefined function must be an array of 7-bit bytes');
        }
        bytes = Array.from(raw);
        if (bytes.length > MAX_VALUE_BYTES || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 0x7f)) {
          throw new SLinkUsageError(`value must be at most ${MAX_VALUE_BYTES} bytes of 0–127`);
        }
      }
      // デバイスがリクエストを受け付けた時点（PENDING または ACK）で、割り当て先は出力状態になる
      let accepted = false;
      const accept = () => {
        if (accepted) return;
        accepted = true;
        this.device._portBecameOutput(port);
      };
      await this.device._request(CMD.WRITE, [...encodeInt('U14', functionId), port, ...bytes], {
        functionId,
        port,
        onPending: accept,
      });
      accept();
    }

    /** このチャンネルの割り当て先の駆動を止め、解放状態に戻す。 */
    release() {
      return this.device.release(this.port);
    }

    /**
     * 値の変化の通知を受け取る。対象は `boolean` の入力チャンネル。
     * 通知に未対応の機器では、定期的な読み取りに切り替える（`options.poll: false` で例外にする）。
     * @param {(change: import('./subscription.js').InputChange) => void} listener
     * @param {{poll?: boolean, pollIntervalMs?: number}} [options]
     * @returns {Promise<import('./subscription.js').Subscription>}
     */
    async subscribe(listener, options) {
      this._check('read');
      if (this.kind !== 'boolean') {
        throw new SLinkUsageError('only boolean input channels can be subscribed');
      }
      if (typeof listener !== 'function') throw new SLinkUsageError('listener must be a function');
      if (!this._shared) {
        const shared = new SharedSubscription(this, options);
        this._shared = shared;
        shared.ready = shared.start().catch((e) => {
          if (this._shared === shared) this._shared = null;
          throw e;
        });
      }
      const shared = this._shared;
      await shared.ready;
      if (shared.ended) throw new SLinkUsageError('subscription ended before it was ready');
      return shared.addHandle(listener);
    }

    /**
     * 最新値を持ち続ける。`boolean` では通知登録を、それ以外では定期的な読み取りを使う。
     * @param {{intervalMs?: number}} [options]
     * @returns {Watcher}
     */
    watch(options) {
      this._check('read');
      return new Watcher(this, options);
    }

    /**
     * 信号端子の電気特性（`CHANNEL_ELECTRICAL`）。機器が未対応なら null。
     * 返すキー: `inputMinMv` `inputMaxMv` `outputMinMv` `outputMaxMv` `sourceMaxMa` `sinkMaxMa`
     * `pullMv` `pullOhm`（機器が返した項目だけ）。
     * @returns {Promise<Record<string, number>|null>}
     */
    async electrical() {
      if (this.removed) throw new SLinkUsageError('channel is no longer in the capability list');
      const { functionId, port } = this;
      let m;
      try {
        m = await this.device._request(CMD.CHANNEL_ELECTRICAL, [...encodeInt('U14', functionId), port], {
          functionId,
          port,
        });
      } catch (e) {
        if (e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND') return null;
        throw e;
      }
      return decodeElectrical(/** @type {number} */ (m.fieldMask), /** @type {Uint8Array} */ (m.data)) ?? {};
    }

    /**
     * A/D 値を ADC 入力の電圧（mV）に直す。`bits` か `referenceMv` が 0 なら null。
     * @param {number} count
     */
    toMillivolts(count) {
      if (!this.bits || !this.referenceMv) return null;
      return (count * this.referenceMv) / (2 ** this.bits - 1);
    }
  }

  // 1 台のデバイス。チャンネル一覧、維持送信、再起動からの復帰を受け持つ。


  /** デバイスが出力と通知登録を手放すまでの時間（規格書 9 章の 29）。 */
  const DEVICE_WATCHDOG_MS = 2000;
  const RECOVERY_ATTEMPTS = 3;
  const TIMEOUTS_BEFORE_DISCONNECT = 3;

  /**
   * @typedef {object} DeviceOptions
   * @property {number} responseMarginMs
   * @property {number} maxInFlight
   * @property {number} keepaliveMs 維持が必要な間の、送信間隔の上限
   * @property {number} statusPollMs 何も維持していないときの `CHANNEL_STATUS` の間隔。0 で送らない
   * @property {number} tickMs
   * @property {boolean} portNames 接続時に `PORT_NAME` を取得するか
   */

  /**
   * イベント:
   * - `channelschange` — 一覧が変わった。`detail: { added, removed }`
   * - `statuschange` — 利用状況が変わった。`detail: { channels }`
   * - `reset` — デバイスが再起動し、復帰した。`detail: { lostOutputs }`（解放された port の一覧）
   * - `outputslost` — 維持送信が間に合わず、出力が解放されたとみなした。`detail: { ports }`
   * - `disconnect` — 接続が切れた。`detail: { reason }`
   */
  class Device extends EventTarget {
    /**
     * @param {object} init
     * @param {import('../transport/types.js').InputPort} init.input
     * @param {import('../transport/types.js').OutputPort} init.output
     * @param {{versionMinor: number, functionTableRevision: number}} init.hello
     * @param {import('../connection/clock.js').Clock} init.clock
     * @param {import('../connection/clock.js').Ticker} init.ticker
     * @param {DeviceOptions} init.options
     * @param {(device: Device, reason: string) => void} init.onClosed
     */
    constructor({ input, output, hello, clock, ticker, options, onClosed }) {
      super();
      this._input = input;
      this._output = output;
      this._clock = clock;
      this._ticker = ticker;
      this._options = options;
      this._onClosed = onClosed;

      /** `HELLO` の応答の値。 */
      this.versionMinor = hello.versionMinor;
      this.functionTableRevision = hello.functionTableRevision;
      /** 機種の識別子。機器が未対応なら null。 */
      this.modelId = /** @type {string|null} */ (null);
      /** 個体の識別子。機器が未対応なら null。 */
      this.deviceId = /** @type {string|null} */ (null);
      /** ファームウェアの版。機器が未対応なら null。 */
      this.firmwareVersion = /** @type {string|null} */ (null);
      /** @type {'connecting'|'ready'|'recovering'|'closed'} */
      this.state = 'connecting';

      /** @type {Channel[]} */
      this._channels = [];
      /** @type {Map<string, Channel>} */
      this._byKey = new Map();
      this._statusSupported = false;
      /** @type {number|null} */
      this._revision = null;
      /** @type {Map<number, string|null>} */
      this._portNames = new Map();
      /** @type {boolean|null} */
      this._portNameSupported = options.portNames ? null : false;

      /** @type {Set<number>} 出力状態の割り当て先 */
      this._held = new Set();
      /** @type {Map<number, import('./subscription.js').SharedSubscription>} 登録番号 → 登録 */
      this._subs = new Map();
      /** @type {Set<import('./subscription.js').SharedSubscription>} */
      this._shared = new Set();
      /** @type {Set<import('./watcher.js').Watcher>} */
      this._watchers = new Set();

      this._lastStatusAt = 0;
      this._probing = false;
      /** @type {Promise<void>|null} */
      this._reloading = null;
      /** @type {Promise<void>|null} */
      this._recovery = null;
      /** @type {(() => void)|null} */
      this._stopTicker = null;

      this._conn = new Connection({
        input,
        output,
        clock,
        responseMarginMs: options.responseMarginMs,
        maxInFlight: options.maxInFlight,
        onEvent: (m) => this._subs.get(/** @type {number} */ (m.subscriptionId))?._onEvent(m),
        onSendError: () => this._disconnect('send-failed'),
      });
    }

    /** MIDI ポートの名前。 */
    get inputName() {
      return this._input.name;
    }

    get outputName() {
      return this._output.name;
    }

    /** チャンネルの一覧（`CAPABILITY` の順）。 */
    get channels() {
      return [...this._channels];
    }

    /** 機器が `CHANNEL_STATUS` に対応しているか。 */
    get statusSupported() {
      return this._statusSupported;
    }

    /** 出力状態として記録している割り当て先。 */
    get heldPorts() {
      return [...this._held];
    }

    /** 通信の診断用の件数。 */
    get stats() {
      return { ...this._conn.stats, reader: { ...this._conn.readerStats } };
    }

    // ---- チャンネルの取得 -------------------------------------------------

    /**
     * 該当するチャンネルをすべて返す。
     * @param {string|number} nameOrId 機能の識別子（`'TEMP'`）または機能番号
     * @returns {Channel[]}
     */
    channelsOf(nameOrId) {
      if (typeof nameOrId === 'number') {
        return this._channels.filter((c) => c.functionId === nameOrId);
      }
      return this._channels.filter((c) => c.name === nameOrId);
    }

    /**
     * チャンネルを 1 つ返す。該当がないとき、`port` を省いて複数該当するときは例外。
     * @param {string|number} nameOrId
     * @param {number} [port]
     * @returns {Channel}
     */
    channel(nameOrId, port) {
      let found = this.channelsOf(nameOrId);
      if (port !== undefined) found = found.filter((c) => c.port === port);
      const label = port === undefined ? `${nameOrId}` : `${nameOrId} on port ${port}`;
      if (found.length === 0) {
        const known = typeof nameOrId === 'number'
          ? findFunction(nameOrId, this.modelId)
          : findOfficialByName(nameOrId) ?? this._channels.find((c) => c.name === nameOrId);
        throw new SLinkUsageError(
          known ? `this device has no channel ${label}` : `unknown function: ${nameOrId}`,
        );
      }
      if (found.length > 1) {
        throw new SLinkUsageError(
          `${label} matches ${found.length} channels (ports ${found.map((c) => c.port).join(', ')}); specify the port`,
        );
      }
      return found[0];
    }

    // ---- 割り当て先の操作 ---------------------------------------------------

    /**
     * 割り当て先の駆動を止め、解放状態に戻す（`PORT_RELEASE`）。
     * @param {number} port
     */
    async release(port) {
      if (!Number.isInteger(port) || port < 0 || port >= NO_PORT) {
        throw new SLinkUsageError(`port must be an integer from 0 to ${NO_PORT - 1}: ${port}`);
      }
      await this._request(CMD.PORT_RELEASE, [port], { port });
      this._portReleased(port);
    }

    /** 出力状態として記録している割り当て先をすべて解放する。 */
    async releaseAll() {
      for (const port of [...this._held]) await this.release(port);
    }

    /** @param {number} port */
    _portBecameOutput(port) {
      this._held.add(port);
      // デバイスは、同じ割り当て先の通知登録を解除する
      this._endSubscriptionsOnPort(port, 'write');
    }

    /** @param {number} port */
    _portReleased(port) {
      this._held.delete(port);
      this._endSubscriptionsOnPort(port, 'release');
    }

    /**
     * @param {number} port
     * @param {string} reason
     */
    _endSubscriptionsOnPort(port, reason) {
      for (const shared of [...this._shared]) {
        if (shared.channel.port === port) shared._end(reason);
      }
    }

    // ---- リクエスト -----------------------------------------------------------

    /**
     * @param {number} command
     * @param {number[]} [body]
     * @param {import('../connection/connection.js').RequestMeta} [meta]
     * @param {{internal?: boolean}} [how] `internal`: 初期化・復帰の手順の中から送る
     * @returns {Promise<import('../codec/messages.js').Message>}
     */
    async _request(command, body = [], meta = {}, { internal = false } = {}) {
      if (!internal) {
        // 復帰中は、終わるまで待ってから送る
        while (this._recovery) await this._recovery.catch(() => {});
      }
      if (this.state === 'closed') throw new SLinkDisconnectedError('closed');
      try {
        return await this._conn.request(command, body, meta);
      } catch (e) {
        if (!internal && e instanceof SLinkError && e.code === 'DEVICE_RESET') this._beginRecovery();
        throw e;
      }
    }

    // ---- 初期化 ---------------------------------------------------------------

    async _initialize() {
      await this._loadInfo();
      await this._reloadChannels(true);
      this.state = 'ready';
      this._stopTicker = this._ticker(() => this._tick(), this._options.tickMs);
    }

    async _loadInfo() {
      /** @param {number} command */
      const text = async (command) => {
        try {
          return (await this._request(command, [], {}, { internal: true })).text ?? null;
        } catch (e) {
          // 任意コマンド。未対応でも接続手順は続ける
          if (e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND') return null;
          throw e;
        }
      };
      this.modelId = await text(CMD.MODEL_ID);
      this.deviceId = await text(CMD.DEVICE_ID);
      this.firmwareVersion = await text(CMD.FIRMWARE_VERSION);
    }

    /**
     * チャンネル一覧と利用状況を取り直す。
     * @param {boolean} [initial] 接続時の最初の取得か（イベントを出さない）
     * @returns {Promise<void>}
     */
    _reloadChannels(initial = false) {
      if (this._reloading) return this._reloading;
      this._reloading = this._doReload(initial).finally(() => {
        this._reloading = null;
      });
      return this._reloading;
    }

    /** @param {boolean} initial */
    async _doReload(initial) {
      const result = await loadCapabilities(
        (command, body) => this._request(command, body, {}, { internal: true }),
        this._clock,
      );
      this._statusSupported = result.statusSupported;
      this._revision = result.revision;
      this._lastStatusAt = this._clock.now();

      /** @type {Channel[]} */
      const list = [];
      /** @type {Channel[]} */
      const added = [];
      /** @type {Channel[]} */
      const statusChanged = [];
      const seen = new Set();
      result.descriptors.forEach((d, i) => {
        const key = `${d.functionId}:${d.port}`;
        if (seen.has(key)) return;
        seen.add(key);
        const status = result.statuses ? result.statuses[i] : null;
        let channel = this._byKey.get(key);
        if (channel) {
          if (channel.status !== status) statusChanged.push(channel);
          channel._update(d, status);
        } else {
          channel = new Channel(this, d, status);
          this._byKey.set(key, channel);
          added.push(channel);
        }
        list.push(channel);
      });
      const removed = this._channels.filter((c) => !seen.has(`${c.functionId}:${c.port}`));
      for (const channel of removed) {
        channel.removed = true;
        this._byKey.delete(`${channel.functionId}:${channel.port}`);
        channel._shared?._end('removed');
      }
      this._channels = list;

      await this._loadPortNames();

      if (!initial) {
        if (added.length > 0 || removed.length > 0) {
          this.dispatchEvent(new SLinkEvent('channelschange', { added, removed }));
        }
        if (statusChanged.length > 0) {
          this.dispatchEvent(new SLinkEvent('statuschange', { channels: statusChanged }));
        }
      }
    }

    /** まだ名前を取得していない割り当て先について `PORT_NAME` を送る。 */
    async _loadPortNames() {
      if (this._portNameSupported === false) return;
      const ports = [...new Set(this._channels.map((c) => c.port))].filter((p) => !this._portNames.has(p));
      for (const port of ports) {
        try {
          const m = await this._request(CMD.PORT_NAME, [port], { port }, { internal: true });
          this._portNameSupported = true;
          this._portNames.set(port, m.text ? m.text : null);
        } catch (e) {
          if (!(e instanceof SLinkError)) throw e;
          if (e.code === 'UNSUPPORTED_COMMAND') {
            this._portNameSupported = false;
            return;
          }
          if (e.code === 'DEVICE_RESET') throw e;
          this._portNames.set(port, null);
        }
      }
    }

    /** チャンネル一覧と利用状況を取り直す。 */
    async refresh() {
      while (this._recovery) await this._recovery.catch(() => {});
      if (this.state === 'closed') throw new SLinkDisconnectedError('closed');
      try {
        await this._detectReset();
        await this._reloadChannels();
      } catch (e) {
        if (e instanceof SLinkError && e.code === 'DEVICE_RESET') {
          this._beginRecovery();
          if (this._recovery) await this._recovery;
          return;
        }
        throw e;
      }
    }

    /**
     * 再起動していれば `DEVICE_RESET` の例外にする。
     * 一覧の取り直しは `CAPABILITY`（index 0）から始まり、デバイスはこれに正常に応答した時点で
     * `DEVICE_RESET` を返さなくなる（規格書 5.14.2）。その前に、再起動を検出できるリクエストを送る。
     */
    async _detectReset() {
      const internal = { internal: true };
      if (this._statusSupported) {
        await this._request(CMD.CHANNEL_STATUS, [], {}, internal);
        return;
      }
      // `CHANNEL_STATUS` のない機器では、出力中でない入力チャンネルを 1 つ読む
      const channel = this._channels.find((c) => c.access === 'read' && !c.removed && !this._held.has(c.port));
      if (!channel) return;
      try {
        const { functionId, port } = channel;
        await this._request(CMD.READ, [...encodeInt('U14', functionId), port], { functionId, port }, internal);
      } catch (e) {
        // 読めない理由がほかにあっても、取り直しは続ける
        if (!(e instanceof SLinkError) || e.code === 'DEVICE_RESET') throw e;
      }
    }

    // ---- 定期問い合わせ（維持送信） ----------------------------------------

    /** 通知登録（`INPUT_EVENT` を使うもの）があるか。 */
    _hasEventSubscriptions() {
      for (const shared of this._shared) if (shared.mode === 'event') return true;
      return false;
    }

    _tick() {
      if (this.state !== 'ready') return;
      const now = this._clock.now();
      const since = now - (this._conn.lastSendAt ?? now);
      const maintaining = this._held.size > 0 || this._hasEventSubscriptions();

      if (maintaining && since >= DEVICE_WATCHDOG_MS) {
        // 送信の間隔が空きすぎた。デバイスは出力を解放し、通知登録を解除している
        this._handleOutputsLost();
        return;
      }
      if (maintaining || this._conn.pendingCount > 0) {
        if (since >= this._options.keepaliveMs) this._probe();
        return;
      }
      if (
        this._statusSupported &&
        this._options.statusPollMs > 0 &&
        now - this._lastStatusAt >= this._options.statusPollMs
      ) {
        this._probe();
      }
    }

    /**
     * 維持のためのリクエストを 1 つ送る。
     * 再起動を検出できるものを優先する（`KEEPALIVE` は再起動後も正常に応答するため）。
     */
    async _probe() {
      if (this._probing) return;
      this._probing = true;
      try {
        if (this._statusSupported) {
          this._lastStatusAt = this._clock.now();
          const m = await this._request(CMD.CHANNEL_STATUS);
          await this._applyStatus(m);
        } else {
          const subscribed = [...this._shared].find((s) => s.mode === 'event');
          if (subscribed) await subscribed.channel.read();
          else await this._request(CMD.KEEPALIVE);
        }
      } catch (e) {
        if (e instanceof SLinkTimeoutError && this._conn.consecutiveTimeouts >= TIMEOUTS_BEFORE_DISCONNECT) {
          this._disconnect('timeout');
        }
        // ほかの失敗は次の回に任せる（DEVICE_RESET は _request が復帰を始めている）
      } finally {
        this._probing = false;
      }
    }

    /** @param {import('../codec/messages.js').Message} m `CHANNEL_STATUS` の応答 */
    async _applyStatus(m) {
      if (m.capabilityRevision !== this._revision || m.total !== this._channels.length) {
        await this._reloadChannels();
        return;
      }
      const statuses = decodeStatuses(/** @type {Uint8Array} */ (m.data), this._channels.length);
      if (statuses === null) return;
      /** @type {Channel[]} */
      const changed = [];
      this._channels.forEach((channel, i) => {
        if (channel.status !== statuses[i]) {
          channel.status = statuses[i];
          changed.push(channel);
        }
      });
      if (changed.length > 0) {
        this.dispatchEvent(new SLinkEvent('statuschange', { channels: changed }));
      }
    }

    _handleOutputsLost() {
      const ports = [...this._held];
      this._held.clear();
      for (const shared of [...this._shared]) shared.resync(true, false);
      if (this._shared.size === 0 && ports.length === 0) return;
      // 次の合図でまた「空きすぎ」と判定しないよう、何か 1 つ送っておく
      this._probe();
      this.dispatchEvent(new SLinkEvent('outputslost', { ports }));
    }

    // ---- 再起動からの復帰 -----------------------------------------------------

    _beginRecovery() {
      if (this._recovery || this.state === 'closed') return;
      this.state = 'recovering';
      this._recovery = this._recover().finally(() => {
        this._recovery = null;
      });
      this._recovery.catch(() => {});
    }

    async _recover() {
      // 再起動前のリクエストに応答は来ない
      this._conn.failAll(new SLinkError('DEVICE_RESET'));
      /** @type {unknown} */
      let failure = null;
      for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt++) {
        try {
          const hello = await this._request(CMD.HELLO, [], {}, { internal: true });
          this.versionMinor = /** @type {number} */ (hello.versionMinor);
          this.functionTableRevision = /** @type {number} */ (hello.functionTableRevision);
          await this._loadInfo();
          await this._reloadChannels();
          failure = null;
          break;
        } catch (e) {
          failure = e;
          if (this.state === 'closed') throw e;
        }
      }
      if (failure) {
        this._disconnect('recovery-failed');
        throw failure;
      }
      const lostOutputs = [...this._held];
      this._held.clear();
      await Promise.all([...this._shared].map((shared) => shared.resync(false, true)));
      if (/** @type {string} */ (this.state) === 'closed') return;
      this.state = 'ready';
      this.dispatchEvent(new SLinkEvent('reset', { lostOutputs }));
    }

    // ---- 終了 -----------------------------------------------------------------

    /**
     * 接続が切れたときの後始末。デバイスには何も送らない。
     * @param {string} reason
     */
    _disconnect(reason) {
      if (this.state === 'closed') return;
      this.state = 'closed';
      this._stopTicker?.();
      this._stopTicker = null;
      const error = new SLinkDisconnectedError(reason);
      this._conn.close(error);
      for (const shared of [...this._shared]) shared._end('disconnect', error);
      for (const watcher of [...this._watchers]) watcher._stop(error);
      this._held.clear();
      this._subs.clear();
      this._onClosed(this, reason);
      this._input.close().catch(() => {});
      this._output.close().catch(() => {});
      this.dispatchEvent(new SLinkEvent('disconnect', { reason }));
    }

    /**
     * 出力中の割り当て先を解放し、通知登録を解除して接続を閉じる。
     */
    async close() {
      if (this.state === 'closed') return;
      if (this.state === 'ready') {
        for (const watcher of [...this._watchers]) watcher._stop(null);
        const tasks = [];
        for (const shared of [...this._shared]) {
          for (const handle of [...shared.handles]) tasks.push(handle.unsubscribe());
        }
        for (const port of [...this._held]) tasks.push(this.release(port));
        await Promise.allSettled(tasks);
      }
      this._disconnect('closed');
    }
  }

  // 機器の探索と管理（規格書 5.4、附属書 A・B）。


  /** このライブラリが対応する最小の `version_minor`（規格書 版 0.4 以降）。 */
  const MIN_VERSION_MINOR = 2;

  /**
   * @typedef {object} SLinkOptions
   * @property {import('../transport/types.js').PortProvider} [ports] 搬送の口。省くと Web MIDI を使う
   * @property {import('../connection/clock.js').Clock} [clock]
   * @property {import('../connection/clock.js').Ticker} [ticker] 維持送信の合図を出す仕組み
   * @property {(port: {id: string, name: string, type: 'input'|'output'}) => boolean} [filter]
   *   探索の対象にするポートを絞る。省くとすべてのポートが対象
   * @property {boolean} [autoDiscover] ポートが増えたときに自動で探索するか（既定 true。最初の `discover()` の後から働く）
   * @property {number[]} [rediscoverDelaysMs] 応答しなかったポートと、抜かれていないのに接続が切れたポートを
   *   探し直すまでの待ち時間（既定 [3000, 6000, 12000]。ポートごとに、この回数だけ探し直す。空の配列で探し直さない）
   * @property {number} [helloTimeoutMs] `HELLO` の応答を待つ時間（既定 1000）
   * @property {number} [helloRetries] `HELLO` の再送回数（既定 2）
   * @property {number} [responseMarginMs] 応答期限に足す余裕（既定 150）
   * @property {number} [maxInFlight] 同時に応答を待つリクエストの上限（既定 4）
   * @property {number} [keepaliveMs] 出力や通知登録を維持する間の、送信間隔の上限（既定 500）
   * @property {number} [statusPollMs] 維持するものがないときの `CHANNEL_STATUS` の間隔（既定 1000、0 で送らない）
   * @property {boolean} [portNames] 接続時に `PORT_NAME` を取得するか（既定 true）
   */

  const DEFAULTS = {
    autoDiscover: true,
    rediscoverDelaysMs: [3000, 6000, 12000],
    helloTimeoutMs: 1000,
    helloRetries: 2,
    responseMarginMs: 150,
    maxInFlight: 4,
    keepaliveMs: 500,
    statusPollMs: 1000,
    tickMs: 250,
    portNames: true,
  };

  /**
   * イベント:
   * - `deviceconnected` — 機器が見つかり、使える状態になった。`detail: { device }`
   * - `devicedisconnected` — 機器との接続が切れた。`detail: { device }`
   * - `discovery` — 探索が 1 回終わった（自動の探索も含む）。`detail: { found, report }`。
   *   `report` は `lastReport` と同じもの
   */
  class SLink extends EventTarget {
    /**
     * 利用を開始する。`options.ports` を省くと、Web MIDI（SysEx の許可つき）を取得する。
     * @param {SLinkOptions} [options]
     * @returns {Promise<SLink>}
     */
    static async open(options = {}) {
      let ports = options.ports;
      if (!ports) {
        const nav = /** @type {any} */ (globalThis).navigator;
        if (typeof nav?.requestMIDIAccess !== 'function') {
          throw new SLinkUsageError('Web MIDI is not available; pass options.ports');
        }
        ports = createWebMidiPorts(await nav.requestMIDIAccess({ sysex: true }));
      }
      return new SLink(ports, options);
    }

    /** 非公式の機能番号（0x3E00–0x3EFF）の、機種別の定義を登録する。 */
    static defineModel = defineModel;

    /**
     * @param {import('../transport/types.js').PortProvider} ports
     * @param {SLinkOptions} [options]
     */
    constructor(ports, options = {}) {
      super();
      this._ports = ports;
      this._options = { ...DEFAULTS, ...options };
      this._clock = options.clock ?? systemClock;
      this._ticker =
        options.ticker ?? (options.clock ? null : workerTicker()) ?? clockTicker(this._clock);
      this._filter = options.filter ?? (() => true);
      /** @type {Device[]} */
      this._devices = [];
      this._discoveryIds = new TransactionIds(this._clock);
      /** @type {Promise<any>} */
      this._discovering = Promise.resolve();
      this._autoArmed = false;
      this._closed = false;
      /** @type {Set<string>} 探索済みで、まだ接続されているポート */
      this._probedInputs = new Set();
      /** @type {Set<string>} */
      this._probedOutputs = new Set();
      /** @type {Map<string, number>} 出力ポートの id → 探し直した回数 */
      this._rediscoverCounts = new Map();
      /** @type {any} 探し直しのタイマー。無ければ null */
      this._rediscoverTimer = null;
      /**
       * 直近の探索で接続しなかったポートとその理由。
       * `reason`: `'no-response'` / `'ambiguous'` / `'incompatible-version'` / `'send-failed'` / `'init-failed'`
       * @type {Array<{output: string, input?: string, reason: string, versionMinor?: number, error?: unknown}>}
       */
      this.lastReport = [];
      ports.onchange = () => this._onPortsChange();
    }

    /** 接続中のデバイス。 */
    get devices() {
      return [...this._devices];
    }

    /**
     * 機器を探す。まだ接続していないすべての MIDI 出力ポートから `HELLO` を送り、
     * 応答した機器を初期化して返す。応答のないポートがあると、最長で
     * `helloTimeoutMs × (helloRetries + 1)` かかる。
     * @returns {Promise<Device[]>} この呼び出しで新しく見つかったデバイス
     */
    discover() {
      if (this._closed) return Promise.reject(new SLinkUsageError('SLink is closed'));
      this._autoArmed = true;
      const run = this._discovering.then(() => this._discover());
      this._discovering = run.catch(() => {});
      return run;
    }

    async _discover() {
      const { helloTimeoutMs, helloRetries } = this._options;
      const usedInputs = new Set(this._devices.map((d) => d._input.id));
      const usedOutputs = new Set(this._devices.map((d) => d._output.id));
      let inputs = this._ports
        .inputs()
        .filter((p) => !usedInputs.has(p.id) && this._filter({ id: p.id, name: p.name, type: 'input' }));
      let outputs = this._ports
        .outputs()
        .filter((p) => !usedOutputs.has(p.id) && this._filter({ id: p.id, name: p.name, type: 'output' }));
      for (const p of inputs) this._probedInputs.add(p.id);
      for (const p of outputs) this._probedOutputs.add(p.id);

      /** @type {typeof this.lastReport} */
      const report = [];
      this.lastReport = report;
      /** @type {Device[]} */
      const found = [];

      /** @param {Array<{open: () => Promise<void>}>} ports */
      const openAll = async (ports) => {
        const results = await Promise.allSettled(ports.map((p) => p.open()));
        return ports.filter((_, i) => results[i].status === 'fulfilled');
      };
      inputs = /** @type {typeof inputs} */ (await openAll(inputs));
      outputs = /** @type {typeof outputs} */ (await openAll(outputs));

      /** @type {Map<number, import('../transport/types.js').OutputPort>} */
      const tidToOutput = new Map();
      /** @type {Map<number, Map<import('../transport/types.js').InputPort, import('../codec/messages.js').Message>>} */
      const responses = new Map();
      for (const input of inputs) {
        const reader = new SysexReader((frame) => {
          if (frame.command !== CMD.HELLO) return;
          const m = decodeDeviceMessage(frame.command, frame.payload);
          if (!m || !tidToOutput.has(/** @type {number} */ (m.transactionId))) return;
          const tid = /** @type {number} */ (m.transactionId);
          let byInput = responses.get(tid);
          if (!byInput) responses.set(tid, (byInput = new Map()));
          byInput.set(input, m);
        });
        input.ondata = (bytes) => reader.push(bytes);
      }

      const unresolved = new Set(outputs);
      /** @type {Set<import('../transport/types.js').InputPort>} */
      const pairedInputs = new Set();
      /** @type {Promise<void>[]} */
      const initializing = [];
      /** @type {string[]} あとで探し直す出力ポートの id */
      const retry = [];

      for (let round = 0; round <= helloRetries && unresolved.size > 0 && inputs.length > 0; round++) {
        for (const output of [...unresolved]) {
          // 探索全体で重ならない番号を使い、どの出力ポートへの応答かを見分ける
          const tid = this._discoveryIds.allocate();
          tidToOutput.set(tid, output);
          try {
            output.send(buildFrame(CMD.HELLO, encodeInt('U14', tid)));
          } catch (error) {
            unresolved.delete(output);
            retry.push(output.id);
            report.push({ output: output.name, reason: 'send-failed', error });
          }
        }
        await sleep(this._clock, helloTimeoutMs);

        // 出力ポートごとに、応答を受け取った入力ポートを集める
        /** @type {Map<import('../transport/types.js').OutputPort, Map<import('../transport/types.js').InputPort, import('../codec/messages.js').Message>>} */
        const byOutput = new Map();
        for (const [tid, byInput] of responses) {
          const output = /** @type {import('../transport/types.js').OutputPort} */ (tidToOutput.get(tid));
          if (!unresolved.has(output)) continue;
          let merged = byOutput.get(output);
          if (!merged) byOutput.set(output, (merged = new Map()));
          for (const [input, m] of byInput) merged.set(input, m);
        }
        /** @type {Map<import('../transport/types.js').InputPort, number>} */
        const inputUse = new Map();
        for (const merged of byOutput.values()) {
          for (const input of merged.keys()) inputUse.set(input, (inputUse.get(input) ?? 0) + 1);
        }
        for (const [output, merged] of byOutput) {
          unresolved.delete(output);
          const [[input, hello]] = [...merged];
          // 応答が複数の入力ポートに届いた、または 1 つの入力ポートに複数の出力ポートへの応答が
          // 届いた場合は、組を決められないので接続しない
          if (merged.size > 1 || (inputUse.get(input) ?? 0) > 1 || pairedInputs.has(input)) {
            report.push({ output: output.name, reason: 'ambiguous' });
            output.close().catch(() => {});
            continue;
          }
          pairedInputs.add(input);
          const versionMinor = /** @type {number} */ (hello.versionMinor);
          if (versionMinor < MIN_VERSION_MINOR) {
            // 対応していない旧版の機器には、それ以上リクエストを送らない
            report.push({ output: output.name, input: input.name, reason: 'incompatible-version', versionMinor });
            input.ondata = null;
            input.close().catch(() => {});
            output.close().catch(() => {});
            continue;
          }
          initializing.push(this._attach(input, output, hello, report, found, retry));
        }
      }

      for (const tid of tidToOutput.keys()) this._discoveryIds.expire(tid);
      for (const output of unresolved) {
        // `HELLO` を送って応答がなかったポートは、起動が遅いだけかもしれない
        if (inputs.length > 0) retry.push(output.id);
        report.push({ output: output.name, reason: 'no-response' });
        output.close().catch(() => {});
      }
      for (const input of inputs) {
        if (pairedInputs.has(input)) continue;
        input.ondata = null;
        input.close().catch(() => {});
      }
      await Promise.all(initializing);
      for (const device of found) this._rediscoverCounts.delete(device._output.id);
      this._scheduleRediscovery(retry);
      this.dispatchEvent(new SLinkEvent('discovery', { found: [...found], report: [...report] }));
      return found;
    }

    /**
     * @param {import('../transport/types.js').InputPort} input
     * @param {import('../transport/types.js').OutputPort} output
     * @param {import('../codec/messages.js').Message} hello
     * @param {typeof this.lastReport} report
     * @param {Device[]} found
     * @param {string[]} retry
     */
    async _attach(input, output, hello, report, found, retry) {
      const device = new Device({
        input,
        output,
        hello: {
          versionMinor: /** @type {number} */ (hello.versionMinor),
          functionTableRevision: /** @type {number} */ (hello.functionTableRevision),
        },
        clock: this._clock,
        ticker: this._ticker,
        options: this._options,
        onClosed: (d, reason) => this._forget(d, reason),
      });
      try {
        await device._initialize();
      } catch (error) {
        device._disconnect('init-failed');
        retry.push(output.id);
        report.push({ output: output.name, input: input.name, reason: 'init-failed', error });
        return;
      }
      if (this._closed) {
        await device.close();
        return;
      }
      this._devices.push(device);
      found.push(device);
      this.dispatchEvent(new SLinkEvent('deviceconnected', { device }));
    }

    /**
     * 応答しなかったポートを、しばらく待ってから探し直す。回数はポートごとに
     * `rediscoverDelaysMs` の長さまで。S-LiNK でない MIDI 機器に送り続けないための上限。
     * @param {string[]} outputIds
     */
    _scheduleRediscovery(outputIds) {
      if (this._closed || !this._autoArmed || !this._options.autoDiscover) return;
      if (this._rediscoverTimer !== null) return;
      const delays = this._options.rediscoverDelaysMs;
      let delay = Infinity;
      for (const id of new Set(outputIds)) {
        const count = this._rediscoverCounts.get(id) ?? 0;
        if (count >= delays.length) continue;
        delay = Math.min(delay, delays[count]);
        this._rediscoverCounts.set(id, count + 1);
      }
      if (delay === Infinity) return;
      this._rediscoverTimer = this._clock.setTimeout(() => {
        this._rediscoverTimer = null;
        if (!this._closed) this.discover().catch(() => {});
      }, delay);
    }

    /**
     * @param {Device} device
     * @param {string} reason
     */
    _forget(device, reason) {
      const i = this._devices.indexOf(device);
      if (i < 0) return;
      this._devices.splice(i, 1);
      if (reason !== 'unplugged' && reason !== 'closed') {
        // ポートは残っている。機器が戻ってくるかもしれないので、探し直す
        this._rediscoverCounts.delete(device._output.id);
        this._scheduleRediscovery([device._output.id]);
      }
      this.dispatchEvent(new SLinkEvent('devicedisconnected', { device }));
    }

    _onPortsChange() {
      if (this._closed) return;
      const inputs = new Set(this._ports.inputs().map((p) => p.id));
      const outputs = new Set(this._ports.outputs().map((p) => p.id));
      for (const device of [...this._devices]) {
        if (!inputs.has(device._input.id) || !outputs.has(device._output.id)) {
          device._disconnect('unplugged');
        }
      }
      for (const id of [...this._probedInputs]) if (!inputs.has(id)) this._probedInputs.delete(id);
      for (const id of [...this._probedOutputs]) if (!outputs.has(id)) this._probedOutputs.delete(id);
      for (const id of [...this._rediscoverCounts.keys()]) if (!outputs.has(id)) this._rediscoverCounts.delete(id);
      const fresh =
        [...inputs].some((id) => !this._probedInputs.has(id)) ||
        [...outputs].some((id) => !this._probedOutputs.has(id));
      if (fresh && this._autoArmed && this._options.autoDiscover) {
        this.discover().catch(() => {});
      }
    }

    /** すべてのデバイスを閉じる。 */
    async close() {
      if (this._closed) return;
      this._closed = true;
      this._ports.onchange = null;
      if (this._rediscoverTimer !== null) this._clock.clearTimeout(this._rediscoverTimer);
      this._rediscoverTimer = null;
      await this._discovering;
      await Promise.allSettled(this._devices.map((d) => d.close()));
    }
  }

  exports.Channel = Channel;
  exports.Device = Device;
  exports.ERROR_CODES = ERROR_CODES;
  exports.FUNCTION_TABLE = FUNCTION_TABLE;
  exports.MIN_VERSION_MINOR = MIN_VERSION_MINOR;
  exports.SLink = SLink;
  exports.SLinkDisconnectedError = SLinkDisconnectedError;
  exports.SLinkError = SLinkError;
  exports.SLinkEvent = SLinkEvent;
  exports.SLinkProtocolError = SLinkProtocolError;
  exports.SLinkTimeoutError = SLinkTimeoutError;
  exports.SLinkUsageError = SLinkUsageError;
  exports.Subscription = Subscription;
  exports.Watcher = Watcher;
  exports.createWebMidiPorts = createWebMidiPorts;
  exports.defineModel = defineModel;

  return exports;

})({});
