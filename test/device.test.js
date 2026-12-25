import test from 'node:test';
import assert from 'node:assert/strict';
import { SLink, SLinkError, SLinkTimeoutError, SLinkUsageError } from '../src/s-link.js';
import { connect, settle, hex } from './helpers.js';

const BOARD = {
  modelId: 'org.example.board',
  deviceId: 'A1B2',
  firmwareVersion: '2026.12.04',
  portNames: { 0: '左端子', 2: 'A1', 4: 'サーボ', 6: '明るさ' },
  channels: [
    { function: 'ILLUM', port: 6, value: 500, placement: 'builtin' },
    { function: 'TEMP', port: 2, value: 23.5, placement: 'external' },
    { function: 'ANALOG_IN', port: 0, value: 2048, bits: 12, referenceMv: 3300,
      electrical: { pullMv: 2500, pullOhm: 235000 } },
    { function: 'SERVO', port: 4, exponent: -1 },
    { function: 'DIGITAL_IN', port: 0, value: true },
    { function: 'LEVEL', port: 0, onOffOnly: true },
    { function: 'MOTOR', port: 5, nonNegativeOnly: true },
    { function: 'ACCEL', port: 7, exponent: -4, value: { x: 1, y: -2, z: 3 } },
  ],
};

test('接続すると、機器の情報とチャンネル一覧が分かる', async () => {
  const { device } = await connect(BOARD);
  assert.equal(device.state, 'ready');
  assert.equal(device.modelId, 'org.example.board');
  assert.equal(device.deviceId, 'A1B2');
  assert.equal(device.firmwareVersion, '2026.12.04');
  assert.equal(device.versionMinor, 2);
  assert.equal(device.functionTableRevision, 1);
  assert.deepEqual(device.channels.map((c) => `${c.name}@${c.port}`), [
    'ILLUM@6', 'TEMP@2', 'ANALOG_IN@0', 'SERVO@4', 'DIGITAL_IN@0', 'LEVEL@0', 'MOTOR@5', 'ACCEL@7',
  ]);
  const temp = device.channel('TEMP');
  assert.equal(temp.unit, 'degC');
  assert.equal(temp.kind, 'quantity');
  assert.equal(temp.access, 'read');
  assert.equal(temp.exponent, -2);
  assert.equal(temp.placement, 'external');
  assert.equal(temp.portName, 'A1');
  assert.equal(temp.status, 'available');
  assert.deepEqual(temp.displayName, { ja: '温度', en: 'Temperature' });
  assert.equal(device.channel('ILLUM').placement, 'builtin');
  assert.equal(device.channel('LEVEL').onOffOnly, true);
  assert.equal(device.channel('MOTOR').nonNegativeOnly, true);
  assert.equal(device.channel(0x0304), temp);
});

test('値を読む', async () => {
  const { device, simDevice } = await connect(BOARD);
  assert.equal(await device.channel('TEMP').read(), 23.5);
  assert.equal(await device.channel('ILLUM').read(), 500);
  assert.equal(await device.channel('DIGITAL_IN').read(), true);
  assert.deepEqual(await device.channel('ACCEL').read(), { x: 1, y: -2, z: 3 });
  assert.deepEqual(await device.channel('TEMP').readRaw(), { value: 2350 });
  const analog = device.channel('ANALOG_IN');
  const count = await analog.read();
  assert.equal(count, 2048);
  assert.ok(Math.abs(analog.toMillivolts(count) - 1650.4) < 0.05);
  assert.equal(device.channel('TEMP').toMillivolts(1), null);
  simDevice.setValue('TEMP', 2, -5.25);
  assert.equal(await device.channel('TEMP').read(), -5.25);
  // READ のバイト列：transaction_id、TEMP（0x0304）、port 2
  const last = simDevice.requests('READ').at(-1);
  assert.equal(hex(last.payload.subarray(2)), '04 06 02');
});

test('値を書き、解放する', async () => {
  const { device, simDevice } = await connect(BOARD);
  const servo = device.channel('SERVO');
  await servo.write(90);
  assert.equal(simDevice.getValue('SERVO', 4), 90);
  assert.equal(simDevice.portState(4), 'output');
  assert.deepEqual(device.heldPorts, [4]);
  await servo.write(45.5);
  assert.deepEqual(simDevice.writesTo('SERVO', 4), [90, 45.5]);
  await servo.release();
  assert.equal(simDevice.portState(4), 'released');
  assert.deepEqual(device.heldPorts, []);
});

test('出力中の割り当て先は読めない。解放すると読める', async () => {
  const { device, simDevice } = await connect(BOARD);
  await device.channel('LEVEL').write(100);
  await assert.rejects(device.channel('DIGITAL_IN').read(), (e) => e instanceof SLinkError && e.code === 'ROLE_CONFLICT');
  assert.equal(simDevice.portState(0), 'output');
  await device.release(0);
  assert.equal(await device.channel('DIGITAL_IN').read(), true);
  assert.equal(simDevice.portState(0), 'input');
});

test('デバイスのエラーは例外になる。範囲外の値は丸めない', async () => {
  const { device, simDevice } = await connect(BOARD);
  await assert.rejects(device.channel('SERVO').write(200), (e) =>
    e instanceof SLinkError && e.code === 'BAD_REQUEST' && e.port === 4 && e.functionId === 0x1001);
  await assert.rejects(device.channel('LEVEL').write(50), { code: 'BAD_REQUEST' });
  assert.deepEqual(device.heldPorts, []);
  simDevice.setFault('TEMP', 2, 'MEASURE_FAILED');
  await assert.rejects(device.channel('TEMP').read(), { code: 'MEASURE_FAILED' });
  simDevice.setFault('TEMP', 2, 'BUSY');
  await assert.rejects(device.channel('TEMP').read(), (e) => e.code === 'BUSY' && e.retryable === true);
  simDevice.setFault('TEMP', 2, null);
  simDevice.setStatus('TEMP', 2, 'absent');
  await assert.rejects(device.channel('TEMP').read(), { code: 'NOT_PRESENT' });
  simDevice.setStatus('TEMP', 2, 'disabled');
  await assert.rejects(device.channel('TEMP').read(), { code: 'CHANNEL_DISABLED' });
  await assert.rejects(device.release(99), { code: 'BAD_PORT' });
});

test('送る前に分かる誤りは、送らずに例外にする', async () => {
  const { device, simDevice } = await connect(BOARD);
  const before = simDevice.log.length;
  await assert.rejects(device.channel('TEMP').write(1), SLinkUsageError);
  await assert.rejects(device.channel('SERVO').read(), SLinkUsageError);
  await assert.rejects(device.channel('MOTOR').write(-10), SLinkUsageError);
  await assert.rejects(device.channel('SERVO').write(99999), SLinkUsageError);
  await assert.rejects(device.channel('TEMP').subscribe(() => {}), SLinkUsageError);
  assert.throws(() => device.channel('HUMID'), /no channel/);
  assert.throws(() => device.channel('NOPE'), /unknown function/);
  assert.throws(() => device.channel('TEMP', 9), /no channel/);
  assert.equal(simDevice.log.length, before);
});

test('同じ機能が複数の割り当て先にあるときは port を指定する', async () => {
  const { device } = await connect({ channels: [
    { function: 'TEMP', port: 1, value: 10 }, { function: 'TEMP', port: 2, value: 20 },
  ] });
  assert.throws(() => device.channel('TEMP'), /specify the port/);
  assert.equal(await device.channel('TEMP', 2).read(), 20);
  assert.equal(device.channelsOf('TEMP').length, 2);
});

test('任意コマンドに未対応の機器でも接続できる', async () => {
  const { device } = await connect({
    modelId: null, deviceId: null, firmwareVersion: null, portNames: null,
    supportsStatus: false, supportsElectrical: false,
    channels: [{ function: 'TEMP', port: 2, value: 1 }],
  });
  assert.equal(device.modelId, null);
  assert.equal(device.deviceId, null);
  assert.equal(device.firmwareVersion, null);
  const temp = device.channel('TEMP');
  assert.equal(temp.portName, null);
  assert.equal(temp.status, null);
  assert.equal(device.statusSupported, false);
  assert.equal(await temp.electrical(), null);
  assert.equal(await temp.read(), 1);
});

test('電気特性を問い合わせる', async () => {
  const { device } = await connect(BOARD);
  assert.deepEqual(await device.channel('ANALOG_IN').electrical(), { pullMv: 2500, pullOhm: 235000 });
  assert.deepEqual(await device.channel('TEMP').electrical(), {});
});

test('PENDING を受けたら、示された時間まで待つ', async () => {
  const { device, simDevice, clock } = await connect(BOARD);
  simDevice.setDelay('TEMP', 2, 600);
  const started = clock.now();
  assert.equal(await settle(clock, device.channel('TEMP').read(), 10), 23.5);
  assert.ok(clock.now() - started >= 600);
});

test('応答がなければ期限切れになり、その後も使える', async () => {
  const { device, simDevice, clock } = await connect(BOARD);
  simDevice.dropResponses(1);
  const started = clock.now();
  await assert.rejects(settle(clock, device.channel('TEMP').read(), 10), SLinkTimeoutError);
  assert.ok(clock.now() - started >= 250 && clock.now() - started < 300);
  assert.equal(await device.channel('TEMP').read(), 23.5);
  assert.equal(device.stats.timeouts, 1);
});

test('処理中の読み取りは、同じ割り当て先への書き込みで取り消される', async () => {
  const { device, simDevice, clock } = await connect(BOARD);
  simDevice.setDelay('DIGITAL_IN', 0, 500);
  const reading = device.channel('DIGITAL_IN').read();
  reading.catch(() => {});
  await clock.advance(50);
  await device.channel('LEVEL').write(0);
  await assert.rejects(reading, { code: 'CANCELLED' });
  assert.equal(simDevice.portState(0), 'output');
});

test('応答が分割され、System Real Time が混ざっても読める', async () => {
  const { device } = await connect({ ...BOARD, chunkSize: 3, realtimeNoise: true });
  assert.equal(device.channels.length, 8);
  assert.equal(await device.channel('TEMP').read(), 23.5);
  assert.deepEqual(await device.channel('ACCEL').read(), { x: 1, y: -2, z: 3 });
});

test('同時に多数のリクエストを出しても、すべてに応答が対応付く', async () => {
  const { device, simDevice, clock } = await connect({ ...BOARD, latencyMs: 5 });
  simDevice.setValue('TEMP', 2, 1);
  const reads = [];
  for (let i = 0; i < 12; i++) {
    reads.push(device.channel(i % 2 ? 'TEMP' : 'ILLUM').read());
  }
  const values = await settle(clock, Promise.all(reads), 1);
  assert.deepEqual(values, [500, 1, 500, 1, 500, 1, 500, 1, 500, 1, 500, 1]);
});

test('定義のない機能番号は、生のバイト列で読み書きする。機種の定義を登録すると換算される', async () => {
  const functions = [
    { id: 0x3e10, name: 'SIM_COUNTER', access: 'read', kind: 'quantity', unit: '1',
      fields: [{ name: 'value', type: 'U14', scaled: false }] },
    { id: 0x3e11, name: 'SIM_LAMP', access: 'write', kind: 'boolean', fields: [{ name: 'value', type: 'U7' }] },
  ];
  const channels = [{ function: 0x3e10, port: 1, value: 300 }, { function: 0x3e11, port: 2 }];
  const unknown = await connect({ modelId: 'org.example.unregistered', functions, channels });
  const counter = unknown.device.channel(0x3e10);
  assert.equal(counter.name, null);
  assert.equal(counter.access, 'read');
  assert.deepEqual([...(await counter.read())], [0x2c, 0x02]);
  await unknown.device.channel(0x3e11).write([1]);
  assert.equal(unknown.simDevice.getValue(0x3e11, 2), true);

  SLink.defineModel('org.example.registered', { functions });
  const known = await connect({ modelId: 'org.example.registered', functions, channels });
  assert.equal(await known.device.channel('SIM_COUNTER').read(), 300);
  await known.device.channel('SIM_LAMP').write(true);
  assert.equal(known.simDevice.getValue('SIM_LAMP', 2), true);
});

test('close() は出力を解放して接続を閉じる', async () => {
  const { device, simDevice, slink } = await connect(BOARD);
  await device.channel('SERVO').write(10);
  await device.close();
  assert.equal(simDevice.portState(4), 'released');
  assert.equal(device.state, 'closed');
  assert.deepEqual(slink.devices, []);
  await assert.rejects(device.channel('TEMP').read(), { name: 'SLinkDisconnectedError' });
});
