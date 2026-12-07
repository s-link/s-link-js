// 規格書 4 章のバイト列の例
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeInt, decodeInt, INT_TYPES } from '../src/codec/integers.js';
import { encodeAscii, decodeAscii, encodeText, decodeText } from '../src/codec/text.js';
import { buildFrame } from '../src/codec/frame.js';
import { SysexReader } from '../src/codec/sysex-reader.js';
import { CMD, decodeDeviceMessage, decodeElectrical, decodeStatuses } from '../src/codec/messages.js';
import { hex, unhex } from './helpers.js';

const cases = [
  ['S7', -2, '7E'],
  ['U14', 5000, '08 27'],
  ['S28', 5000, '08 27 00 00'],
  ['S28', -5000, '78 58 7F 7F'],
  ['S35', 5000, '08 27 00 00 00'],
  ['S35', -5000, '78 58 7F 7F 7F'],
  ['S35', 5000000000, '00 64 17 50 12'],
  ['S35', -5000000000, '00 1C 68 2F 6D'],
  ['U42', 1500, '5C 0B 00 00 00 00'],
];

test('整数型：規格書の例', () => {
  for (const [type, value, bytes] of cases) {
    assert.equal(hex(encodeInt(type, value)), bytes, `${type} ${value}`);
    assert.equal(decodeInt(type, unhex(bytes)), value, `${type} ${bytes}`);
  }
});

test('整数型：境界値の往復と範囲外', () => {
  for (const [type, t] of Object.entries(INT_TYPES)) {
    for (const v of [t.min, t.max, 0]) {
      assert.equal(decodeInt(type, encodeInt(type, v)), v, `${type} ${v}`);
    }
    assert.throws(() => encodeInt(type, t.max + 1), RangeError);
    assert.throws(() => encodeInt(type, t.min - 1), RangeError);
    assert.throws(() => encodeInt(type, 0.5), RangeError);
  }
});

test('文字列型：規格書の例', () => {
  assert.equal(hex(encodeAscii('A1')), '41 31');
  assert.equal(hex(encodeText('A1')), '01 04 01 03');
  assert.equal(hex(encodeText('明')), '06 0E 08 09 0E 08');
  assert.equal(decodeText(unhex('06 0E 08 09 0E 08')), '明');
  assert.equal(decodeAscii(unhex('41 31')), 'A1');
  assert.throws(() => encodeAscii('明'), RangeError);
  assert.equal(decodeText(unhex('06 0E 08')), null);
});

test('メッセージの組み立て：HELLO と DEVICE_ID の例', () => {
  assert.equal(hex(buildFrame(CMD.HELLO, encodeInt('U14', 1))), 'F0 00 40 08 02 00 02 01 00 F7');
  assert.equal(hex(buildFrame(CMD.DEVICE_ID, encodeInt('U14', 2))), 'F0 00 40 08 02 02 02 02 00 F7');
  assert.throws(() => buildFrame(CMD.READ, new Array(67).fill(0)), RangeError);
});

function read(...chunks) {
  const frames = [];
  const invalid = [];
  const reader = new SysexReader((f) => frames.push(f), (f) => invalid.push(f));
  for (const chunk of chunks) reader.push(unhex(chunk));
  return { frames, invalid, stats: reader.stats };
}

test('受信：HELLO レスポンスの例を復元する', () => {
  const { frames } = read('F0 00 40 08 02 00 05 01 00 02 01 00 F7');
  assert.equal(frames.length, 1);
  const m = decodeDeviceMessage(frames[0].command, frames[0].payload);
  assert.deepEqual(m, { command: 0, transactionId: 1, versionMinor: 2, functionTableRevision: 1 });
});

test('受信：途中の System Real Time を数えない', () => {
  const { frames } = read('F0 00 40 08 02 00 02 01 F8 00 F7');
  assert.equal(hex(frames[0].payload), '01 00');
});

test('受信：受信の単位が SysEx の境界と違っていてもよい', () => {
  const { frames } = read('F0 00 40', '08 02 00 02', '01 00 F7 F0 00 40 08 02 08 02 05', '00 F7');
  assert.equal(frames.length, 2);
  assert.equal(frames[1].command, CMD.KEEPALIVE);
});

test('受信：長さが合わないものは渡さない', () => {
  const short = read('F0 00 40 08 02 00 03 01 00 F7');
  assert.equal(short.frames.length, 0);
  assert.equal(short.invalid.length, 1);
  const long = read(`F0 00 40 08 02 10 43 ${new Array(67).fill('00').join(' ')} F7`);
  assert.equal(long.frames.length, 0);
  assert.equal(long.invalid.length, 1);
  const overflow = read(`F0 00 40 08 02 10 42 ${new Array(80).fill('00').join(' ')} F7`);
  assert.equal(overflow.frames.length, 0);
  assert.equal(overflow.invalid[0].payload.length, 66);
});

test('受信：他社の SysEx と旧プロトコルは読み飛ばす', () => {
  const { frames, invalid, stats } = read(
    'F0 7E 7F 06 01 F7',
    'F0 00 40 08 01 00 02 01 00 F7',
    'F0 00 40 08 02 08 02 01 00 F7',
  );
  assert.equal(frames.length, 1);
  assert.equal(invalid.length, 0);
  assert.equal(stats.foreign, 2);
});

test('受信：F7 の前に別のステータスが来たら破棄して再開する', () => {
  const { frames, stats } = read('F0 00 40 08 02 00 02 01 90 3C 40', 'F0 00 40 08 02 00 02', 'F0 00 40 08 02 08 02 07 00 F7');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].command, CMD.KEEPALIVE);
  assert.equal(stats.aborted, 2);
});

test('CHANNEL_ELECTRICAL：規格書 5.10 の例', () => {
  const { frames } = read('F0 00 40 08 02 06 0C 01 00 02 02 02 10 44 13 78 2B 0E 00 F7');
  const m = decodeDeviceMessage(frames[0].command, frames[0].payload);
  assert.equal(m.functionId, 0x0102);
  assert.equal(m.port, 2);
  assert.deepEqual(decodeElectrical(m.fieldMask, m.data), { pullMv: 2500, pullOhm: 235000 });
});

test('CHANNEL_STATUS：規格書 5.9 の例', () => {
  assert.deepEqual(decodeStatuses(Uint8Array.of(0x09), 2), ['available', 'absent']);
  assert.deepEqual(decodeStatuses(Uint8Array.of(0x07), 2), ['disabled', 'available']);
  assert.equal(decodeStatuses(Uint8Array.of(0x07), 4), null);
});

test('短すぎる応答は復元しない', () => {
  assert.equal(decodeDeviceMessage(CMD.HELLO, Uint8Array.of(1, 0, 2)), null);
  assert.equal(decodeDeviceMessage(CMD.ERROR, Uint8Array.of(1, 0, 0x10, 0, 0, 0)), null);
  // 末尾に増えた欄は読み飛ばす
  assert.equal(decodeDeviceMessage(CMD.HELLO, Uint8Array.of(1, 0, 3, 1, 0, 9, 9)).versionMinor, 3);
});
