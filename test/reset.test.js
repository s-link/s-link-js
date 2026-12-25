import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, record, settle } from './helpers.js';

const CHANNELS = [
  { function: 'SERVO', port: 4, exponent: -1 },
  { function: 'BUTTON', port: 0, value: false },
  { function: 'TEMP', port: 2, value: 20 },
];

test('再起動を検出して復帰する', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const resets = record(device, 'reset');
  simDevice.reset();
  await clock.advance(1500);
  assert.equal(resets.length, 1);
  assert.equal(device.state, 'ready');
  assert.equal(await device.channel('TEMP').read(), 20);
  // 復帰は HELLO からやり直す
  assert.equal(simDevice.requests('HELLO').length, 2);
});

test('再起動で失われた出力は知らせるだけで、自動では再開しない', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const resets = record(device, 'reset');
  await device.channel('SERVO').write(90);
  simDevice.reset();
  await clock.advance(1500);
  assert.deepEqual(resets, [{ lostOutputs: [4] }]);
  assert.deepEqual(device.heldPorts, []);
  assert.equal(simDevice.portState(4), 'released');
  assert.equal(simDevice.writesTo('SERVO', 4).length, 1);
});

test('通知登録は、再起動後に新しい番号で登録し直す', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const changes = [];
  const sub = await device.channel('BUTTON').subscribe((c) => changes.push(c));
  simDevice.reset();
  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(1500);
  assert.equal(simDevice.subscriptionCount, 1);
  assert.equal(changes.length, 1);
  assert.deepEqual({ value: changes[0].value, resynced: changes[0].resynced, elapsedUs: changes[0].elapsedUs },
    { value: true, resynced: true, elapsedUs: null });
  simDevice.setValue('BUTTON', 0, false);
  await clock.advance(10);
  assert.equal(changes.length, 2);
  assert.equal(changes[1].value, false);
  assert.equal(changes[1].resynced, false);
  assert.equal(sub.active, true);
});

test('再起動直後のリクエストは失敗し、復帰後のリクエストは通る', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus: false });
  simDevice.reset();
  await assert.rejects(device.channel('TEMP').read(), { code: 'DEVICE_RESET' });
  assert.equal(device.state, 'recovering');
  // 復帰中に呼ばれた読み取りは、復帰が終わってから送られる
  assert.equal(await settle(clock, device.channel('TEMP').read()), 20);
  assert.equal(device.state, 'ready');
});

test('復帰の途中でもう一度再起動しても、やり直して復帰する', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, latencyMs: 20 });
  const resets = record(device, 'reset');
  simDevice.reset();
  await clock.advance(1100);
  simDevice.reset();
  await clock.advance(3000);
  assert.equal(device.state, 'ready');
  assert.ok(resets.length >= 1);
  assert.equal(await settle(clock, device.channel('TEMP').read()), 20);
});

test('仕様の制限：出力だけを維持する未対応機器では、KEEPALIVE から再起動に気付けない', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus: false });
  await device.channel('SERVO').write(90);
  simDevice.reset();
  await clock.advance(5000);
  assert.equal(simDevice.portState(4), 'released');
  assert.deepEqual(device.heldPorts, [4]); // ホストは出力中だと思ったまま
  // 次の書き込みで初めて分かる
  await assert.rejects(device.channel('SERVO').write(10), { code: 'DEVICE_RESET' });
});

test('修正案の動作（KEEPALIVE に DEVICE_RESET を返す機器）なら気付ける', async () => {
  const { device, simDevice, clock } = await connect({
    channels: CHANNELS, supportsStatus: false, keepaliveReportsReset: true,
  });
  const resets = record(device, 'reset');
  await device.channel('SERVO').write(90);
  simDevice.reset();
  await clock.advance(2000);
  assert.deepEqual(resets, [{ lostOutputs: [4] }]);
  assert.deepEqual(device.heldPorts, []);
});

for (const supportsStatus of [true, false]) {
  test(`再起動の直後に refresh() を呼んでも、再起動に気付く（CHANNEL_STATUS ${supportsStatus ? 'あり' : 'なし'}）`, async () => {
    const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus });
    const resets = record(device, 'reset');
    await device.channel('SERVO').write(90);
    const sub = await device.channel('BUTTON').subscribe(() => {});
    simDevice.reset();
    await settle(clock, device.refresh());
    assert.deepEqual(resets, [{ lostOutputs: [4] }]);
    assert.deepEqual(device.heldPorts, []);
    assert.equal(device.state, 'ready');
    // 通知登録は登録し直されている
    assert.equal(sub.active, true);
    assert.equal(simDevice.subscriptionCount, 1);
  });
}

test('release() は、割り当て先の番号が正しくなければ何も送らない', async () => {
  const { device, simDevice } = await connect({ channels: CHANNELS });
  const sent = simDevice.log.length;
  for (const port of [undefined, null, NaN, 4.9, -1, 127, 200, '4']) {
    await assert.rejects(device.release(port), { name: 'SLinkUsageError' }, `port = ${port}`);
  }
  assert.equal(simDevice.log.length, sent);
});
