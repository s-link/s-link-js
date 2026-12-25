import test from 'node:test';
import assert from 'node:assert/strict';
import { FUNCTION_TABLE, SLinkUsageError, defineModel } from '../src/s-link.js';
import { findFunction, findOfficialByName } from '../src/functions/models.js';
import { decodeValue, decodeRaw, encodeValue } from '../src/functions/payload.js';
import { encodeInt } from '../src/codec/integers.js';
import { hex, unhex } from './helpers.js';

const fn = (name) => findOfficialByName(name);

test('機能表：63 件（入力 50 / 出力 13）', () => {
  const { functions, revision, specVersion } = FUNCTION_TABLE;
  assert.equal(functions.length, 63);
  assert.equal(functions.filter((f) => f.access === 'read').length, 50);
  assert.equal(functions.filter((f) => f.access === 'write').length, 13);
  assert.equal(revision, 1);
  assert.equal(specVersion, '0.4');
});

test('機能表：payload 列の欄の並び', () => {
  const fields = (name) => fn(name).fields.map((f) => `${f.name}:${f.type}`).join(' ');
  assert.equal(fields('TEMP'), 'value:S28');
  assert.equal(fields('GATE_TIME'), 'duration:U28 count:U14');
  assert.equal(fields('ACCEL'), 'x:S28 y:S28 z:S28');
  assert.equal(fields('RGB'), 'index:U14 r:U7 g:U7 b:U7');
  assert.equal(fields('GEO_POSITION'), 'latitude:S35 longitude:S35');
});

test('値の換算：規格書 6.2 の例', () => {
  assert.equal(decodeValue(fn('ILLUM'), -2, [...unhex('50 06 03 00')]), 500);
  assert.equal(decodeValue(fn('TEMP'), -2, [0x2e, 0x12, 0, 0]), 23.5);
  assert.deepEqual(
    decodeValue(fn('ACCEL'), -4, [...unhex('10 4E 00 00'), ...unhex('60 63 7E 7F'), ...unhex('30 6A 01 00')]),
    { x: 1, y: -2, z: 3 },
  );
  // 指数は duration にだけ適用する
  assert.deepEqual(decodeValue(fn('GATE_TIME'), -6, [...unhex('20 1C 01 00'), 5, 0]), { duration: 0.02, count: 5 });
  assert.equal(hex(encodeValue(fn('SERVO'), -1, 90)), '04 07');
  assert.equal(hex(encodeValue(fn('LEVEL'), -2, 100)), '10 4E');
});

test('値の換算：指数が 0 以上のときと、小数の丸め', () => {
  assert.equal(decodeValue(fn('CO2'), 0, [0x20, 0x03, 0, 0]), 416);
  assert.equal(decodeValue(fn('CO2'), 1, [0x20, 0x03, 0, 0]), 4160);
  assert.equal(hex(encodeValue(fn('LEVEL'), -2, 0.07)), '07 00');
  assert.equal(hex(encodeValue(fn('LEVEL'), -2, 33.335)), '06 1A');
  // 35.6812362 度、139.7671248 度（S35 が要る大きさ）
  const geo = [...encodeInt('S35', 356812362), ...encodeInt('S35', 1397671248)];
  assert.deepEqual(decodeValue(fn('GEO_POSITION'), -7, geo), { latitude: 35.6812362, longitude: 139.7671248 });
  assert.deepEqual(encodeValue(fn('GEO_POSITION'), -7, { latitude: 35.6812362, longitude: 139.7671248 }), geo);
});

test('値の形：boolean、欄が複数の出力、換算前の値', () => {
  assert.equal(decodeValue(fn('BUTTON'), 0, [1]), true);
  assert.deepEqual(encodeValue(fn('RELAY'), 0, true), [1]);
  assert.deepEqual(encodeValue(fn('RELAY'), 0, 0), [0]);
  assert.equal(hex(encodeValue(fn('RGB'), 0, { index: 2, r: 127, g: 0, b: 1 })), '02 00 7F 00 01');
  // STEPPER の speed は整数のまま
  assert.equal(hex(encodeValue(fn('STEPPER'), -1, { angle: -90, speed: 30 })), '7C 78 7F 7F 1E 00');
  assert.deepEqual(decodeRaw(fn('TEMP'), [0x2e, 0x12, 0, 0]), { value: 2350 });
});

test('書き込み前の検査', () => {
  assert.throws(() => encodeValue(fn('LEVEL'), -2, -1), SLinkUsageError);
  assert.throws(() => encodeValue(fn('LEVEL'), -2, 200), SLinkUsageError);
  assert.throws(() => encodeValue(fn('LEVEL'), -2, NaN), SLinkUsageError);
  assert.throws(() => encodeValue(fn('RELAY'), 0, 2), SLinkUsageError);
  assert.throws(() => encodeValue(fn('RGB'), 0, 5), SLinkUsageError);
  assert.throws(() => encodeValue(fn('RGB'), 0, { index: 0, r: 255, g: 0, b: 0 }), SLinkUsageError);
  assert.throws(() => encodeValue(fn('MOTOR'), -2, -50, { nonNegativeOnly: true }), SLinkUsageError);
  assert.equal(hex(encodeValue(fn('MOTOR'), -2, -50)), '78 58 7F 7F');
});

test('非公式番号は、登録した機種でだけ解釈する', () => {
  defineModel('com.example.board', {
    functions: [{ id: 0x3e00, name: 'IR_CODE', access: 'read', kind: 'quantity', unit: '1',
      fields: [{ name: 'value', type: 'U28', scaled: false }] }],
  });
  assert.equal(findFunction(0x3e00, 'com.example.board').name, 'IR_CODE');
  assert.equal(findFunction(0x3e00, 'com.example.other'), null);
  assert.equal(findFunction(0x3e00, null), null);
  assert.equal(findFunction(0x0304, null).name, 'TEMP');
  assert.throws(() => defineModel('x', { functions: [{ id: 0x0304, name: 'X', access: 'read', kind: 'adc',
    fields: [{ name: 'value', type: 'U7' }] }] }), SLinkUsageError);
});
