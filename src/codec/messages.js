// コマンド番号と、デバイスからのメッセージの復元（規格書 5 章）。
// ペイロードの位置は、規格書の off から 7 を引いた値（ペイロード先頭が 0）。

import { decodeInt } from './integers.js';
import { decodeAscii, decodeText } from './text.js';

export const CMD = Object.freeze({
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
export const NO_FUNCTION = 0x3fff;
export const NO_PORT = 0x7f;

/** この版のチャンネルディスクリプターの長さ。 */
export const DESCRIPTOR_BYTES = 8;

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
export function decodeDeviceMessage(command, p) {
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
export function decodeDescriptor(d, offset) {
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
export const STATUS_NAMES = Object.freeze(['unknown', 'available', 'absent', 'disabled']);

/**
 * 利用状況のバイト列を、チャンネルごとの値に直す。
 * @param {Uint8Array} data
 * @param {number} total
 * @returns {string[]|null} 長さが合わないときは null
 */
export function decodeStatuses(data, total) {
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
export function decodeElectrical(mask, d) {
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
