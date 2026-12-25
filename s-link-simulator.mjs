/*! s-link.js | Apache-2.0 | https://www.apache.org/licenses/LICENSE-2.0 */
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

// 文字列型の符号化と復元（規格書 4.3）。

const utf8Encoder = new TextEncoder();
new TextDecoder('utf-8');

/**
 * ASCII：表示可能な文字（0x20–0x7E）を 1 文字 1 byte で送る。
 * @param {string} text
 * @returns {number[]}
 */
function encodeAscii(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {
      throw new RangeError(`not a printable ASCII character at ${i}`);
    }
    out.push(c);
  }
  return out;
}

/**
 * TEXT：UTF-8 の各 byte を下位 4 bit、上位 4 bit の順に 2 byte で送る。
 * @param {string} text
 * @returns {number[]}
 */
function encodeText(text) {
  const out = [];
  for (const b of utf8Encoder.encode(text)) {
    out.push(b & 0x0f, (b >> 4) & 0x0f);
  }
  return out;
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

/** `CHANNEL_STATUS` の 2 bit の値の意味（規格書 5.9）。 */
const STATUS_NAMES = Object.freeze(['unknown', 'available', 'absent', 'disabled']);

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

// 機能の定義を引く。正式な機能は機能表から、非公式番号は機種別の登録から。


const byId = new Map(FUNCTION_TABLE.functions.map((f) => [f.id, f]));
const byName = new Map(FUNCTION_TABLE.functions.map((f) => [f.name, f]));

/** @param {FunctionDef} def */
function valueBytes(def) {
  return def.fields.reduce((sum, f) => sum + INT_TYPES[f.type].bytes, 0);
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

// デバイスシミュレーター。規格書 版 0.5 のデバイス側の動作を再現する。
// 実機なしで、ライブラリやその上のアプリケーションを試験するためのもの。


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

class SimDevice {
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
    return this._custom.get(id) ?? findFunction(id);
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

class Simulator {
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
function createSimulator(options) {
  return new Simulator(options);
}

// 試験用の時計。時間を手で進められるので、秒単位の手順も待たずに試験できる。

const flush = () =>
  new Promise((resolve) => (typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0)));

/**
 * @param {number} [start] 開始時刻（ms）
 * @returns {import('../connection/clock.js').Clock & {advance: (ms: number) => Promise<void>}}
 */
function createFakeClock(start = 1_700_000_000_000) {
  let now = start;
  let sequence = 0;
  /** @type {Map<number, {at: number, fn: () => void}>} */
  const timers = new Map();

  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++sequence;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /**
     * 時間を進める。期限の来たタイマーを順に実行し、その都度、待っている処理を先に進める。
     * @param {number} ms
     */
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        await flush();
        let nextId = null;
        let nextAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < nextAt) {
            nextId = id;
            nextAt = timer.at;
          }
        }
        if (nextId === null) break;
        const timer = /** @type {{at: number, fn: () => void}} */ (timers.get(nextId));
        timers.delete(nextId);
        now = Math.max(now, timer.at);
        timer.fn();
      }
      now = target;
      await flush();
    },
  };
}

export { SimDevice, Simulator, createFakeClock, createSimulator };
