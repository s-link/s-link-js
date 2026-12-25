import test from 'node:test';
import assert from 'node:assert/strict';
import { SLink, SLinkUsageError } from '../src/s-link.js';
import { createSimulator, createFakeClock } from '../src/simulator/index.js';
import { connect, record, settle } from './helpers.js';

const many = (n) => Array.from({ length: n }, (_, i) => ({ function: 'TEMP', port: i, value: i }));

test('一覧を分割して取得する（規格書 5.8 の例：15 チャンネル）', async () => {
  const { device, simDevice } = await connect({ channels: many(15), supportsStatus: false });
  assert.equal(device.channels.length, 15);
  assert.deepEqual(simDevice.requests('CAPABILITY').map((r) => r.payload[2]), [0, 7, 14]);
  assert.equal(await device.channel('TEMP', 14).read(), 14);
});

test('1 回に返す数が少ない機器でも、返された数だけ進めて読む', async () => {
  const { device } = await connect({ channels: many(10), perResponse: 3 });
  assert.deepEqual(device.channels.map((c) => c.port), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('チャンネルのない機器にも接続できる', async () => {
  const { device } = await connect({ channels: [] });
  assert.deepEqual(device.channels, []);
  assert.equal(device.state, 'ready');
});

test('利用状況を、一覧の順にチャンネルへ対応付ける', async () => {
  const { device } = await connect({ channels: [
    { function: 'TEMP', port: 0, status: 'disabled' },
    { function: 'TEMP', port: 1, status: 'available' },
    { function: 'HUMID', port: 1, status: 'absent' },
    { function: 'ILLUM', port: 2, status: 'unknown' },
  ] });
  assert.deepEqual(device.channels.map((c) => c.status), ['disabled', 'available', 'absent', 'unknown']);
});

test('利用状況の変化を知らせる（外付けプローブを挿した例）', async () => {
  const { device, simDevice, clock } = await connect({ channels: [
    { function: 'TEMP', port: 0, status: 'available', placement: 'builtin' },
    { function: 'TEMP', port: 1, status: 'absent', placement: 'external' },
  ] });
  const changes = record(device, 'statuschange');
  simDevice.setStatus('TEMP', 0, 'disabled');
  simDevice.setStatus('TEMP', 1, 'available');
  await clock.advance(1500);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].channels.map((c) => [c.port, c.status]), [[0, 'disabled'], [1, 'available']]);
});

test('拡張モジュールの着脱で一覧が変わったら、取り直して知らせる', async () => {
  const { device, simDevice, clock } = await connect({ channels: [
    { function: 'TEMP', port: 0, value: 20 },
    { function: 'BUTTON', port: 1, value: false },
  ] });
  const changes = record(device, 'channelschange');
  const temp = device.channel('TEMP');
  const button = device.channel('BUTTON');
  const sub = await button.subscribe(() => {});
  const ends = record(sub, 'end');

  simDevice.addChannel({ function: 'HUMID', port: 5, value: 40 });
  await clock.advance(1500);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].added.map((c) => c.name), ['HUMID']);
  assert.equal(await device.channel('HUMID').read(), 40);
  // 残ったチャンネルは同じオブジェクトのまま
  assert.equal(device.channel('TEMP'), temp);

  simDevice.removeChannel('BUTTON', 1);
  await clock.advance(1500);
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1].removed, [button]);
  assert.equal(button.removed, true);
  assert.equal(ends[0].reason, 'removed');
  await assert.rejects(button.read(), SLinkUsageError);
  assert.throws(() => device.channel('BUTTON'), /no channel/);
  assert.deepEqual(device.channels.map((c) => c.name), ['TEMP', 'HUMID']);
});

test('取得の途中で一覧が変わったら、やり直して食い違いのない一覧を得る', async () => {
  const clock = createFakeClock();
  const sim = createSimulator({ clock });
  const simDevice = sim.addDevice({ channels: many(5), perResponse: 1, latencyMs: 10 });
  const slink = await SLink.open({ ports: sim.ports, clock });
  // 探索の応答待ち（1 秒）のあと、一覧を読んでいる最中にチャンネルが増える
  clock.setTimeout(() => simDevice.addChannel({ function: 'HUMID', port: 9, value: 1 }), 1100);
  const [device] = await settle(clock, slink.discover(), 5);
  assert.equal(device.channels.length, 6);
  assert.equal(device.channels.at(-1).name, 'HUMID');
  assert.ok(simDevice.requests('CHANNEL_STATUS').length >= 3);
});

test('refresh() で一覧を取り直せる', async () => {
  const { device, simDevice, clock } = await connect({ channels: many(2), supportsStatus: false });
  simDevice.addChannel({ function: 'HUMID', port: 9, value: 1 });
  await clock.advance(3000);
  assert.equal(device.channels.length, 2); // 未対応の機器では自動では気付かない
  await device.refresh();
  assert.equal(device.channels.length, 3);
});
