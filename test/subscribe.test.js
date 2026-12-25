import test from 'node:test';
import assert from 'node:assert/strict';
import { SLinkUsageError } from '../src/s-link.js';
import { deviceTimeDiff } from '../src/device/subscription.js';
import { connect, record } from './helpers.js';

const CHANNELS = [
  { function: 'BUTTON', port: 0, value: false },
  { function: 'LEVEL', port: 0 },
  { function: 'PIR', port: 1, value: true },
  { function: 'TEMP', port: 2, value: 20 },
];

test('変化の通知を受け取る', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const changes = [];
  const sub = await device.channel('BUTTON').subscribe((c) => changes.push(c));
  assert.equal(sub.mode, 'event');
  assert.equal(sub.initial.value, false);
  assert.equal(typeof sub.initial.deviceTime, 'number');

  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(30);
  simDevice.setValue('BUTTON', 0, false);
  await clock.advance(1);
  assert.deepEqual(changes.map((c) => [c.value, c.eventNumber, c.resynced]), [[true, 1, false], [false, 2, false]]);
  // 押していた時間は、デバイス時刻の差から求める
  assert.equal(changes[1].elapsedUs, 30000);

  await sub.unsubscribe();
  assert.equal(simDevice.subscriptionCount, 0);
  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(1);
  assert.equal(changes.length, 2);
});

test('同じチャンネルへの複数の登録は、デバイス上の登録 1 つを共有する', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const a = [];
  const b = [];
  const button = device.channel('BUTTON');
  const [subA, subB] = await Promise.all([button.subscribe((c) => a.push(c)), button.subscribe((c) => b.push(c))]);
  assert.equal(simDevice.requests('INPUT_SUBSCRIBE').length, 1);
  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(1);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  await subA.unsubscribe();
  assert.equal(simDevice.subscriptionCount, 1);
  simDevice.setValue('BUTTON', 0, false);
  await clock.advance(1);
  assert.equal(a.length, 1);
  assert.equal(b.length, 2);
  await subB.unsubscribe();
  assert.equal(simDevice.subscriptionCount, 0);
});

test('通知の欠落を検出したら登録し直し、現在値を新しい基準にする', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const changes = [];
  await device.channel('BUTTON').subscribe((c) => changes.push(c));
  simDevice.dropEvents(1);
  simDevice.setValue('BUTTON', 0, true); // 届かない
  await clock.advance(5);
  simDevice.setValue('BUTTON', 0, false); // 番号が飛んで届く
  await clock.advance(5);
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].value, changes[0].resynced, changes[0].eventNumber], [false, true, 0]);
  assert.equal(simDevice.requests('INPUT_SUBSCRIBE').length, 2);
  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(1);
  assert.deepEqual([changes[1].value, changes[1].resynced, changes[1].eventNumber], [true, false, 1]);
});

test('通知に未対応の機器では、定期的な読み取りに切り替える', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsSubscribe: false });
  const changes = [];
  const sub = await device.channel('BUTTON').subscribe((c) => changes.push(c));
  assert.equal(sub.mode, 'poll');
  assert.equal(sub.initial.value, false);
  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(120);
  assert.deepEqual(changes, [{ value: true, deviceTime: null, eventNumber: null, elapsedUs: null, resynced: false }]);
  await sub.unsubscribe();
  const reads = simDevice.requests('READ').length;
  await clock.advance(500);
  assert.equal(simDevice.requests('READ').length, reads);
});

test('poll: false なら、未対応の機器では例外にする', async () => {
  const { device } = await connect({ channels: CHANNELS, supportsSubscribe: false });
  await assert.rejects(device.channel('BUTTON').subscribe(() => {}, { poll: false }), { code: 'UNSUPPORTED_COMMAND' });
});

test('同じ割り当て先に書き込むと、登録は終わる', async () => {
  const { device, simDevice } = await connect({ channels: CHANNELS });
  const sub = await device.channel('BUTTON').subscribe(() => {});
  const ends = record(sub, 'end');
  await device.channel('LEVEL').write(50);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].reason, 'write');
  assert.equal(sub.active, false);
  assert.equal(simDevice.subscriptionCount, 0);
  // 出力中は登録できない
  await assert.rejects(device.channel('BUTTON').subscribe(() => {}), { code: 'ROLE_CONFLICT' });
});

test('登録数の上限を超えると BUSY', async () => {
  const { device } = await connect({ channels: CHANNELS, maxSubscriptions: 1 });
  await device.channel('BUTTON').subscribe(() => {});
  await assert.rejects(device.channel('PIR').subscribe(() => {}), { code: 'BUSY' });
});

test('boolean の入力チャンネル以外は登録できない', async () => {
  const { device } = await connect({ channels: CHANNELS });
  await assert.rejects(device.channel('TEMP').subscribe(() => {}), SLinkUsageError);
  await assert.rejects(device.channel('LEVEL').subscribe(() => {}), SLinkUsageError);
});

test('デバイス時刻の差は、周回を補正する（規格書 5.17 の例）', () => {
  assert.equal(deviceTimeDiff(500, 2 ** 42 - 1000), 1500);
  assert.equal(deviceTimeDiff(2000, 500), 1500);
});

test('listener が例外を出しても、通知は続く', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  let calls = 0;
  await device.channel('BUTTON').subscribe(() => { calls++; throw new Error('boom'); });
  simDevice.setValue('BUTTON', 0, true);
  simDevice.setValue('BUTTON', 0, false);
  await clock.advance(1);
  assert.equal(calls, 2);
});

test('watch() は最新値を持ち続ける', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const temp = device.channel('TEMP').watch({ intervalMs: 100 });
  assert.equal(temp.latest, undefined);
  await clock.advance(10);
  assert.equal(temp.latest, 20);
  simDevice.setValue('TEMP', 2, 21.5);
  await clock.advance(150);
  assert.equal(temp.latest, 21.5);
  simDevice.setFault('TEMP', 2, 'MEASURE_FAILED');
  await clock.advance(150);
  assert.equal(temp.error.code, 'MEASURE_FAILED');
  assert.equal(temp.latest, 21.5);
  simDevice.setFault('TEMP', 2, null);
  await clock.advance(150);
  assert.equal(temp.error, null);
  temp.stop();
  const reads = simDevice.requests('READ').length;
  await clock.advance(500);
  assert.equal(simDevice.requests('READ').length, reads);
});

test('watch() は boolean では通知登録を使う', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  const button = device.channel('BUTTON').watch();
  await clock.advance(10);
  assert.equal(button.latest, false);
  assert.equal(simDevice.subscriptionCount, 1);
  simDevice.setValue('BUTTON', 0, true);
  await clock.advance(1);
  assert.equal(button.latest, true);
  button.stop();
  await clock.advance(10);
  assert.equal(simDevice.subscriptionCount, 0);
});
