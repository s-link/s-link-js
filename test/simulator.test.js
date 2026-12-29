// シミュレーターが、規格書・機能表（版 0.6）のデバイス側の決まりどおりに動くこと。

import test from 'node:test';
import assert from 'node:assert/strict';
import { SLinkError } from '../src/s-link.js';
import { createSimulator } from '../src/simulator/index.js';
import { CMD } from '../src/codec/messages.js';
import { encodeInt } from '../src/codec/integers.js';
import { ERROR_NUMBERS } from '../src/errors.js';
import { connect, rawDevice, settle } from './helpers.js';

const BUTTON = 0x0500;
const TEMP = 0x0304;
const channelBody = (fid, port) => [...encodeInt('U14', fid), port];
const subBody = (fid, port, subId) => [...channelBody(fid, port), ...encodeInt('U42', subId)];
const isError = (code) => (e) => e instanceof SLinkError && e.code === code;

// ---- 規格書 7.1: 拡張モジュールを外したとき ---------------------------------

test('規格書 7.1: 外したチャンネルで処理中の要求は、同じ port にほかのチャンネルが残っていても CANCELLED になる', async () => {
  const { device, simDevice, clock } = await connect({
    channels: [
      { function: 'ANALOG_IN', port: 0, value: 100, delayMs: 300 },
      { function: 'DIGITAL_IN', port: 0, value: true, delayMs: 300 },
    ],
  });
  const removed = device.channel('ANALOG_IN').read();
  const kept = device.channel('DIGITAL_IN').read();
  removed.catch(() => {});
  await clock.advance(50);
  simDevice.removeChannel('ANALOG_IN', 0);
  await assert.rejects(settle(clock, removed), isError('CANCELLED'));
  // 同じ port の、ほかのチャンネルの処理は続く
  assert.equal(await settle(clock, kept), true);
});

test('規格書 7.1: 外したチャンネルで処理中の INPUT_SUBSCRIBE は取り消され、あとから登録が成立しない', async () => {
  const { simDevice, received, send, clock } = await rawDevice({
    channels: [
      { function: 'BUTTON', port: 0, value: false, delayMs: 300 },
      { function: 'DIGITAL_IN', port: 0, value: false },
    ],
  });
  const tid = send(CMD.INPUT_SUBSCRIBE, subBody(BUTTON, 0, 7));
  await clock.advance(50);
  simDevice.removeChannel('BUTTON', 0);
  await clock.advance(500);
  const final = received.filter((m) => m.transactionId === tid).at(-1);
  assert.equal(final.command, CMD.ERROR);
  assert.equal(final.errorCode, ERROR_NUMBERS.CANCELLED);
  assert.equal(simDevice.subscriptionCount, 0);
});

// ---- 規格書 5.15、9 章の 31: 長い処理の PENDING -----------------------------

test('規格書 5.15: PENDING の wait が過ぎる前に、次の応答（PENDING の送りなおしを含む）が出る', async () => {
  const { received, send, advance, clock } = await rawDevice({
    channels: [{ function: 'TEMP', port: 2, value: 23.5, delayMs: 40000 }],
  });
  const t0 = clock.now();
  const tid = send(CMD.READ, channelBody(TEMP, 2));
  await advance(45000);
  const mine = received.filter((m) => m.transactionId === tid);
  assert.ok(mine.length >= 2);
  assert.equal(mine[0].command, CMD.PENDING);
  assert.ok(mine[0].at - t0 <= 100, '最初の応答は 100 ms 以内');
  assert.equal(mine.at(-1).command, CMD.READ);
  assert.equal(mine.at(-1).at - t0, 40000);
  for (let i = 0; i + 1 < mine.length; i++) {
    assert.equal(mine[i].command, CMD.PENDING);
    assert.ok(mine[i].wait <= 16383);
    assert.ok(
      mine[i + 1].at - mine[i].at <= mine[i].wait,
      `PENDING(wait ${mine[i].wait}) の ${mine[i + 1].at - mine[i].at} ms 後に次の応答`,
    );
  }
});

test('規格書 5.15: 16 秒を超える処理の READ も、ホストは期限切れにせず値を受け取る', async () => {
  const { device, clock } = await connect({
    channels: [{ function: 'TEMP', port: 2, value: 23.5, delayMs: 40000 }],
  });
  assert.equal(await settle(clock, device.channel('TEMP').read(), 25, 60000), 23.5);
});

// ---- 規格書 5.8、5.18: flags bit2 -------------------------------------------

test('規格書 5.8: flags bit2 を宣言した SERVO は、0 と最大値（180 度）だけを受け付ける', async () => {
  const { device, simDevice } = await connect({
    channels: [{ function: 'SERVO', port: 4, exponent: -1, onOffOnly: true }],
  });
  const servo = device.channel('SERVO');
  assert.equal(servo.onOffOnly, true);
  await assert.rejects(servo.write(90), isError('BAD_REQUEST'));
  await assert.rejects(servo.write(179.9), isError('BAD_REQUEST'));
  assert.equal(simDevice.portState(4), 'released');
  await servo.write(0);
  await servo.write(180);
  assert.deepEqual(simDevice.writesTo('SERVO', 4), [0, 180]);
});

test('規格書 5.8: flags bit2 を宣言した RGB は、各成分に 0 と最大値（127）だけを受け付ける', async () => {
  const { device, simDevice } = await connect({
    channels: [{ function: 'RGB', port: 3, onOffOnly: true, ledCount: 2 }],
  });
  const rgb = device.channel('RGB');
  await assert.rejects(rgb.write({ index: 0, r: 64, g: 0, b: 0 }), isError('BAD_REQUEST'));
  await rgb.write({ index: 1, r: 127, g: 0, b: 127 });
  assert.deepEqual(simDevice.writesTo('RGB', 3), [{ index: 1, r: 127, g: 0, b: 127 }]);
});

test('規格書 5.8: flags bit2 を宣言した percent の機能は、0 % と 100 % だけを受け付ける', async () => {
  const { device } = await connect({
    channels: [
      { function: 'LEVEL', port: 0, onOffOnly: true },
      { function: 'MOTOR', port: 5, onOffOnly: true, nonNegativeOnly: true },
      { function: 'HEATER', port: 6, onOffOnly: true },
    ],
  });
  for (const name of ['LEVEL', 'MOTOR', 'HEATER']) {
    const channel = device.channel(name);
    await assert.rejects(channel.write(50), isError('BAD_REQUEST'), name);
    await channel.write(0);
    await channel.write(100);
  }
  // 最大値は 100 % だけ。−100 % は受け付けない
  await assert.rejects(device.channel('HEATER').write(-100), isError('BAD_REQUEST'));
});

test('規格書 5.8: 機能表が最大値を定めていない機能には、flags bit2 を宣言できない', () => {
  const sim = createSimulator();
  for (const fn of ['VOLT_OUT', 'STEPPER']) {
    assert.throws(() => sim.addDevice({ channels: [{ function: fn, port: 1, onOffOnly: true }] }), /onOffOnly/, fn);
  }
});

// ---- 機能表 0x020C GATE_TIME、0x040C GEO_POSITION ---------------------------

test('機能表 0x020C: 一度も通過が完了していない GATE_TIME の READ は MEASURE_FAILED', async () => {
  const { device, simDevice } = await connect({
    channels: [{ function: 'GATE_TIME', port: 1, exponent: -6 }],
  });
  const gate = device.channel('GATE_TIME');
  await assert.rejects(gate.read(), isError('MEASURE_FAILED'));
  // 100 ms 以内に ERROR で終わった READ は、割り当て先の状態を変えない（規格書 7.1）
  assert.equal(simDevice.portState(1), 'released');
  assert.equal(simDevice.getValue('GATE_TIME', 1), undefined);
  simDevice.setValue('GATE_TIME', 1, { duration: 0.02, count: 1 });
  assert.deepEqual(await gate.read(), { duration: 0.02, count: 1 });
  assert.equal(simDevice.portState(1), 'input');
});

test('機能表 0x020C: 最初の値を与えた GATE_TIME は、その値を返す', async () => {
  const { device } = await connect({
    channels: [{ function: 'GATE_TIME', port: 1, exponent: -6, value: { duration: 0.5, count: 3 } }],
  });
  assert.deepEqual(await device.channel('GATE_TIME').read(), { duration: 0.5, count: 3 });
});

test('機能表 0x020C: センサーが未接続なら、MEASURE_FAILED より先に NOT_PRESENT（規格書 5.14.2）', async () => {
  const { device } = await connect({
    channels: [{ function: 'GATE_TIME', port: 1, exponent: -6, status: 'absent' }],
  });
  await assert.rejects(device.channel('GATE_TIME').read(), isError('NOT_PRESENT'));
});

test('機能表 0x040C: 一度も測位していない GEO_POSITION の READ は MEASURE_FAILED', async () => {
  const { device, simDevice } = await connect({
    channels: [{ function: 'GEO_POSITION', port: 1, exponent: -7 }],
  });
  const geo = device.channel('GEO_POSITION');
  await assert.rejects(geo.read(), isError('MEASURE_FAILED'));
  simDevice.setValue('GEO_POSITION', 1, { latitude: 35.6812362, longitude: 139.7671248 });
  assert.deepEqual(await geo.read(), { latitude: 35.6812362, longitude: 139.7671248 });
});

// ---- 規格書 5.17: 登録と解除は受信順 ----------------------------------------

for (const delayMs of [50, 300]) {
  test(`規格書 5.17: INPUT_SUBSCRIBE の処理中（${delayMs} ms）に届いた INPUT_UNSUBSCRIBE は、登録のあとに処理される`, async () => {
    const { simDevice, received, send, clock } = await rawDevice({
      channels: [{ function: 'BUTTON', port: 0, value: false, delayMs }],
    });
    const t0 = clock.now();
    const sub = send(CMD.INPUT_SUBSCRIBE, subBody(BUTTON, 0, 7));
    const unsub = send(CMD.INPUT_UNSUBSCRIBE, subBody(BUTTON, 0, 7));
    await clock.advance(1000);
    const finals = received.filter((m) => m.command !== CMD.PENDING);
    assert.deepEqual(
      finals.map((m) => [m.command, m.transactionId]),
      [[CMD.INPUT_SUBSCRIBE, sub], [CMD.INPUT_UNSUBSCRIBE, unsub]],
    );
    // どちらのリクエストにも、100 ms 以内に最初の応答が出る（規格書 9 章の 31）
    for (const tid of [sub, unsub]) {
      const first = received.find((m) => m.transactionId === tid);
      assert.ok(first.at - t0 <= 100, `tid ${tid}: ${first.at - t0} ms`);
    }
    // 解除があとなので、登録は残らない
    assert.equal(simDevice.subscriptionCount, 0);
    received.length = 0;
    simDevice.setValue('BUTTON', 0, true);
    await clock.advance(10);
    assert.deepEqual(received.filter((m) => m.command === CMD.INPUT_EVENT), []);
  });
}

test('規格書 5.17: 番号の違う INPUT_UNSUBSCRIBE は、あとに処理されても登録を残す', async () => {
  const { simDevice, received, send, clock } = await rawDevice({
    channels: [{ function: 'BUTTON', port: 0, value: false, delayMs: 50 }],
  });
  const sub = send(CMD.INPUT_SUBSCRIBE, subBody(BUTTON, 0, 7));
  const unsub = send(CMD.INPUT_UNSUBSCRIBE, subBody(BUTTON, 0, 8));
  await clock.advance(200);
  assert.deepEqual(received.map((m) => m.transactionId), [sub, unsub]);
  assert.equal(simDevice.subscriptionCount, 1);
});

test('規格書 5.17: 待っていた INPUT_UNSUBSCRIBE は、登録が取り消されたときも応答する', async () => {
  const { simDevice, received, send, clock } = await rawDevice({
    channels: [{ function: 'BUTTON', port: 0, value: false, delayMs: 300 }],
  });
  const sub = send(CMD.INPUT_SUBSCRIBE, subBody(BUTTON, 0, 7));
  const unsub = send(CMD.INPUT_UNSUBSCRIBE, subBody(BUTTON, 0, 7));
  await clock.advance(50);
  const release = send(CMD.PORT_RELEASE, [0]);
  await clock.advance(500);
  const finals = received.filter((m) => m.command !== CMD.PENDING);
  assert.deepEqual(
    finals.map((m) => [m.command, m.transactionId]),
    [[CMD.ERROR, sub], [CMD.INPUT_UNSUBSCRIBE, unsub], [CMD.ACK, release]],
  );
  assert.equal(simDevice.subscriptionCount, 0);
});
