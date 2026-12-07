// 整数型の符号化と復元（規格書 4.3）。
// S35 と U42 は 32 bit を超えるため、ビット演算を使わず掛け算と割り算で扱う。

/**
 * @typedef {'U7'|'S7'|'U14'|'U28'|'S28'|'S35'|'U42'} IntType
 */

/** @type {Record<IntType, {bytes: number, signed: boolean, min: number, max: number}>} */
export const INT_TYPES = Object.freeze({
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
export function fitsInt(type, value) {
  const t = INT_TYPES[type];
  return Number.isInteger(value) && value >= t.min && value <= t.max;
}

/**
 * 整数を 7 bit ずつ、下位から順のバイト列にする。
 * @param {IntType} type
 * @param {number} value
 * @returns {number[]}
 */
export function encodeInt(type, value) {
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
export function decodeInt(type, bytes, offset = 0) {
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
