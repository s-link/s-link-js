// 機能の定義を引く。正式な機能は機能表から、非公式番号は機種別の登録から。

import { FUNCTION_TABLE } from './table.generated.js';
import { INT_TYPES } from '../codec/integers.js';
import { SLinkUsageError } from '../errors.js';

/** @typedef {import('./table.generated.js').FunctionDef} FunctionDef */

export const UNOFFICIAL_MIN = 0x3e00;
export const UNOFFICIAL_MAX = 0x3eff;

/** 値の部分の上限（符号化後の byte 数）。 */
export const MAX_VALUE_BYTES = 61;

const byId = new Map(FUNCTION_TABLE.functions.map((f) => [f.id, f]));
const byName = new Map(FUNCTION_TABLE.functions.map((f) => [f.name, f]));

/** @type {Map<string, Map<number, FunctionDef>>} */
const models = new Map();

/** @param {FunctionDef} def */
export function valueBytes(def) {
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
export function defineModel(modelId, definition) {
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
export function findFunction(id, modelId) {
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
export function findOfficialByName(name) {
  return byName.get(name) ?? null;
}
