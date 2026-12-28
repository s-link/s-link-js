// 仕様リポジトリのテストベクタ（test/spec/test-vectors.json）との照合。
// ファイルは https://github.com/s-link/s-link-spec の S-LiNK2.0/test-vectors.json の複製（手で直さない）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildFrame } from '../src/codec/frame.js';
import { encodeInt, decodeInt } from '../src/codec/integers.js';
import { encodeAscii, decodeAscii, encodeText, decodeText } from '../src/codec/text.js';
import { SysexReader } from '../src/codec/sysex-reader.js';
import { CMD, decodeDeviceMessage } from '../src/codec/messages.js';
import { createSimulator, createFakeClock } from '../src/simulator/index.js';
import { connect, settle, hex, unhex } from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL('./spec/test-vectors.json', import.meta.url), 'utf8'));

/** バイト列を受信処理に通し、取り出せたメッセージを返す。 */
function parse(bytes) {
  const frames = [];
  const reader = new SysexReader((frame) => frames.push(frame));
  reader.push(unhex(bytes));
  return frames;
}

test('テストベクタは、このライブラリが実装している版のもの', () => {
  assert.equal(vectors.spec, 'S-LiNK 2.0');
  assert.equal(vectors.document_version, '0.6');
  assert.equal(vectors.version_minor, 2);
  assert.equal(vectors.function_table_revision, 1);
});

test('テストベクタ：整数と文字列の符号化', () => {
  for (const { type, value, bytes } of vectors.encoding) {
    const label = `${type} ${value}`;
    if (type === 'TEXT') {
      assert.equal(hex(encodeText(value)), bytes, label);
      assert.equal(decodeText(unhex(bytes)), value, label);
    } else if (type === 'ASCII') {
      assert.equal(hex(encodeAscii(value)), bytes, label);
      assert.equal(decodeAscii(unhex(bytes)), value, label);
    } else {
      assert.equal(hex(encodeInt(type, value)), bytes, label);
      assert.equal(decodeInt(type, unhex(bytes)), value, label);
    }
  }
});

test('テストベクタ：規格書の例を読み取り、同じバイト列に組み立て直せる', () => {
  const messages = [
    ...vectors.spec_examples,
    ...vectors.session.exchanges.flatMap((x) => [{ name: `step ${x.step} request`, ...x.request }, { name: `step ${x.step} response`, ...x.response }]),
  ];
  for (const { name, bytes, fields, malformed } of messages) {
    const frames = parse(bytes);
    if (malformed) {
      // 長さが不正なメッセージ（規格書 5.14.1）。正しいメッセージとしては取り出せない
      assert.equal(frames.length, 0, name);
      continue;
    }
    assert.equal(frames.length, 1, name);
    assert.equal(hex(buildFrame(frames[0].command, [...frames[0].payload])), bytes, name);
    assert.equal(decodeInt('U14', frames[0].payload, 0), fields.transaction_id, name);
  }
});

test('テストベクタ：System Real Time が混ざった受信', () => {
  for (const { name, stream, message } of vectors.receiving) {
    const frames = parse(stream);
    assert.equal(frames.length, 1, name);
    assert.equal(hex(buildFrame(frames[0].command, [...frames[0].payload])), message, name);
  }
});

/** テストベクタの例の機器を、シミュレーターで作るための設定。 */
function exampleDevice() {
  const { device } = vectors.session;
  const values = { '772:0': 23.5, '1027:1': { x: 0.1234, y: -0.0567, z: 9.8066 }, '258:2': 2048 };
  return {
    deviceId: device.device_id,
    portNames: device.unimplemented_commands.includes('PORT_NAME') ? null : {},
    channels: device.channels.map((c) => ({
      function: c.function,
      port: c.port,
      exponent: c.exponent,
      bits: c.bits,
      referenceMv: c.reference_mv,
      placement: c.flags & 0x10 ? 'external' : c.flags & 0x08 ? 'builtin' : 'unknown',
      value: values[`${c.function_id}:${c.port}`],
      status: c.function === 'TEMP' && c.port === 2 ? 'absent' : 'available',
    })),
  };
}

test('テストベクタ：シミュレーターは、例の機器と同じバイト列で応答する', async () => {
  const clock = createFakeClock();
  const sim = createSimulator({ clock });
  const device = sim.addDevice(exampleDevice());
  await device.hostInput.open();
  await device.hostOutput.open();
  /** @type {string[]} */
  const received = [];
  device.hostInput.ondata = (bytes) => received.push(hex(bytes));
  for (const { step, name, request, response } of vectors.session.exchanges) {
    received.length = 0;
    device.hostOutput.send(unhex(request.bytes));
    await clock.advance(50);
    assert.deepEqual(received, [response.bytes], `step ${step}: ${name}`);
  }
});

test('テストベクタ：ライブラリは、例の機器のディスクリプターと値を同じ意味に読む', async () => {
  const { device, clock } = await connect(exampleDevice());
  assert.equal(device.deviceId, 'A1');
  const expected = vectors.session.device.channels;
  assert.deepEqual(
    device.channels.map((c) => [c.name, c.functionId, c.port, c.exponent, c.bits, c.referenceMv]),
    expected.map((c) => [c.function, c.function_id, c.port, c.exponent, c.bits, c.reference_mv]),
  );
  assert.equal(await settle(clock, device.channel('TEMP', 0).read()), 23.5);
  assert.deepEqual(await settle(clock, device.channel('ACCEL').read()), { x: 0.1234, y: -0.0567, z: 9.8066 });
  assert.equal(await settle(clock, device.channel('ANALOG_IN').read()), 2048);
  // 応答のデコードも確かめる（HELLO の例）
  const hello = parse(vectors.spec_examples[1].bytes)[0];
  const m = decodeDeviceMessage(CMD.HELLO, hello.payload);
  assert.equal(m?.versionMinor, 2);
  assert.equal(m?.functionTableRevision, 1);
});
