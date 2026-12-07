#!/usr/bin/env node
// 機能表のマークダウンから src/functions/table.generated.js を作る。
//
//   node tools/build-function-table.mjs <S-LiNK2.0-機能表.md のパス>

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = process.argv[2];
if (!source) {
  console.error('usage: node tools/build-function-table.mjs <S-LiNK2.0-機能表.md>');
  process.exit(2);
}

const INT_TYPES = { U7: 1, S7: 1, U14: 2, U28: 4, S28: 4, S35: 5, U42: 6 };
const KINDS = ['adc', 'quantity', 'boolean', 'color'];

const text = readFileSync(source, 'utf8');
const overrides = JSON.parse(readFileSync(join(here, 'function-overrides.json'), 'utf8'));

function fail(message) {
  console.error(`build-function-table: ${message}`);
  process.exit(1);
}

/** `| a | b |` の行をセルの配列にする。 */
function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

const unquote = (s) => s.replace(/^`|`$/g, '');

/** `x / y / z S28` のような payload 列を欄の並びにする（規格書 6.3）。 */
function parsePayload(payload, name) {
  const fields = [];
  let pending = [];
  for (const token of payload.split('/').map((t) => t.trim())) {
    const parts = token.split(/\s+/);
    if (parts.length === 1) {
      pending.push(parts[0]);
    } else if (parts.length === 2 && parts[1] in INT_TYPES) {
      for (const n of [...pending, parts[0]]) fields.push({ name: n, type: parts[1] });
      pending = [];
    } else {
      fail(`${name}: payload を解釈できません: "${payload}"`);
    }
  }
  if (pending.length > 0 || fields.length === 0) {
    fail(`${name}: payload の型が欠けています: "${payload}"`);
  }
  return fields;
}

// 文書の版と改訂番号
const specVersion = /\|\s*文書の版\s*\|\s*([0-9.]+)/.exec(text)?.[1];
const revision = Number(/\|\s*`function_table_revision`\s*\|\s*(\d+)/.exec(text)?.[1]);
if (!specVersion || !Number.isInteger(revision)) fail('文書の版または function_table_revision が見つかりません');

// 機能の行
const functions = [];
const usedOverrides = new Set();
for (const line of text.split('\n')) {
  if (!/^\|\s*`0x[0-9A-Fa-f]{4}`\s*\|\s*`[A-Z0-9_]+`\s*\|/.test(line)) continue;
  const c = cells(line);
  if (c.length !== 12) fail(`列の数が 12 ではありません: ${line.slice(0, 60)}`);
  const id = parseInt(unquote(c[0]), 16);
  const name = unquote(c[1]);
  const access = unquote(c[4]);
  const kind = unquote(c[5]);
  const unit = c[6] === '—' ? null : c[6];
  if (access !== 'read' && access !== 'write') fail(`${name}: access が不正です: ${access}`);
  if (!KINDS.includes(kind)) fail(`${name}: kind が不正です: ${kind}`);
  if ((kind === 'quantity') !== (unit !== null)) fail(`${name}: kind と単位が合いません`);

  const fields = parsePayload(c[7], name);
  const bytes = fields.reduce((sum, f) => sum + INT_TYPES[f.type], 0);
  if (bytes > 61) fail(`${name}: 値が 61 byte を超えます`);

  let unscaled = [];
  if (kind === 'quantity' && fields.length > 1) {
    const o = overrides.multiField[name];
    if (!o) fail(`${name}: 欄が複数ある quantity の機能です。function-overrides.json に追記してください`);
    usedOverrides.add(name);
    unscaled = o.unscaled;
    for (const u of unscaled) {
      if (!fields.some((f) => f.name === u)) fail(`${name}: 上書き表の欄 "${u}" がありません`);
    }
  }
  for (const f of fields) f.scaled = kind === 'quantity' && !unscaled.includes(f.name);

  functions.push({ id, name, ja: c[2], en: c[3], access, kind, unit, fields });
}

for (const name of Object.keys(overrides.multiField)) {
  if (!usedOverrides.has(name)) fail(`上書き表の ${name} が機能表にありません`);
}

// 件数の照合：「機能   63 件（入力 50 / 出力 13）」
const count = /機能\s+(\d+)\s*件（入力\s*(\d+)\s*\/\s*出力\s*(\d+)）/.exec(text);
if (!count) fail('件数の行が見つかりません');
const inputs = functions.filter((f) => f.access === 'read').length;
const outputs = functions.length - inputs;
if (functions.length !== Number(count[1]) || inputs !== Number(count[2]) || outputs !== Number(count[3])) {
  fail(`件数が合いません: 表 ${functions.length}（入力 ${inputs} / 出力 ${outputs}）、記載 ${count[1]}（${count[2]} / ${count[3]}）`);
}
const ids = new Set(functions.map((f) => f.id));
const names = new Set(functions.map((f) => f.name));
if (ids.size !== functions.length || names.size !== functions.length) fail('機能番号または識別子が重複しています');

const hex = (n) => `0x${n.toString(16).padStart(4, '0')}`;
const lines = functions.map((f) => {
  const fields = f.fields
    .map((x) => `{ name: ${JSON.stringify(x.name)}, type: ${JSON.stringify(x.type)}, scaled: ${x.scaled} }`)
    .join(', ');
  return (
    `    { id: ${hex(f.id)}, name: ${JSON.stringify(f.name)}, ja: ${JSON.stringify(f.ja)}, en: ${JSON.stringify(f.en)}, ` +
    `access: ${JSON.stringify(f.access)}, kind: ${JSON.stringify(f.kind)}, unit: ${JSON.stringify(f.unit)}, fields: [${fields}] },`
  );
});

const output = `// このファイルは tools/build-function-table.mjs が生成する。手で編集しない。
// 元の文書: S-LiNK 2.0 機能表 版 ${specVersion}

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
export const FUNCTION_TABLE = {
  specVersion: ${JSON.stringify(specVersion)},
  revision: ${revision},
  functions: [
${lines.join('\n')}
  ],
};
`;

const target = join(here, '..', 'src', 'functions', 'table.generated.js');
writeFileSync(target, output);
console.log(`wrote ${target}: ${functions.length} functions (read ${inputs} / write ${outputs}), spec ${specVersion}, revision ${revision}`);
