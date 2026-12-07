// 機能の値の符号化と復元、指数の適用（規格書 6.2、6.3）。

import { INT_TYPES, encodeInt, decodeInt, fitsInt } from '../codec/integers.js';
import { SLinkUsageError, SLinkProtocolError } from '../errors.js';
import { valueBytes } from './models.js';

/** @typedef {import('./table.generated.js').FunctionDef} FunctionDef */

/**
 * 送受信する整数を物理量に直す。誤差を避けるため、10 の正の整数乗だけを使う。
 * @param {number} raw
 * @param {number} exponent
 */
export function applyExponent(raw, exponent) {
  return exponent < 0 ? raw / 10 ** -exponent : raw * 10 ** exponent;
}

/**
 * 物理量を送受信する整数に直す（四捨五入）。
 * @param {number} value
 * @param {number} exponent
 */
export function removeExponent(value, exponent) {
  return Math.round(exponent < 0 ? value * 10 ** -exponent : value / 10 ** exponent);
}

/**
 * 値のバイト列を、欄ごとの整数に直す。
 * @param {FunctionDef} def
 * @param {ArrayLike<number>} bytes
 * @returns {Record<string, number>}
 */
export function decodeRaw(def, bytes) {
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
export function decodeValue(def, exponent, bytes) {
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
export function encodeValue(def, exponent, value, flags = {}) {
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
