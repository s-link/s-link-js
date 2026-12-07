import test from 'node:test';
import assert from 'node:assert/strict';
import { SLink } from '../src/index.js';
import { createSimulator, createFakeClock } from '../src/simulator/index.js';
import { record, settle } from './helpers.js';

const TEMP = (value) => [{ function: 'TEMP', port: 2, value }];

async function setup(build, options = {}) {
  const clock = createFakeClock();
  const sim = createSimulator({ clock });
  const made = build(sim);
  const slink = await SLink.open({ ports: sim.ports, clock, ...options });
  return { clock, sim, slink, made };
}

test('複数台と、S-LiNK ではない MIDI 機器が混ざっていても見つける', async () => {
  const { clock, slink } = await setup((sim) => {
    sim.addSilentPorts('Synth');
    sim.addDevice({ name: 'Board A', deviceId: 'A', channels: TEMP(10) });
    sim.addDevice({ name: 'Board B', deviceId: 'B', channels: TEMP(20) });
  });
  const connected = record(slink, 'deviceconnected');
  const started = clock.now();
  const devices = await settle(clock, slink.discover());
  assert.deepEqual(devices.map((d) => d.deviceId).sort(), ['A', 'B']);
  assert.equal(connected.length, 2);
  // 応答のないポートには 1 秒おきに計 3 回送ってあきらめる
  assert.ok(clock.now() - started <= 3100);
  assert.deepEqual(slink.lastReport, [{ output: 'Synth', reason: 'no-response' }]);
  // 同じ番号の応答が別の機器から届いても、接続ごとに区別する
  const [a, b] = devices[0].deviceId === 'A' ? devices : [devices[1], devices[0]];
  assert.deepEqual(await Promise.all([a.channel('TEMP').read(), b.channel('TEMP').read()]), [10, 20]);
  assert.equal(a.outputName, 'Board A');
});

test('機器だけなら、最初の応答待ち（1 秒）で探索が終わる', async () => {
  const { clock, slink } = await setup((sim) => sim.addDevice({ channels: TEMP(1) }));
  const started = clock.now();
  await settle(clock, slink.discover());
  assert.ok(clock.now() - started <= 1100);
});

test('旧版の機器には、HELLO のあと何も送らない', async () => {
  const { clock, slink, made } = await setup((sim) => sim.addDevice({ name: 'Old', versionMinor: 0, channels: TEMP(1) }));
  const devices = await settle(clock, slink.discover());
  assert.deepEqual(devices, []);
  assert.deepEqual(slink.lastReport, [{ output: 'Old', input: 'Old', reason: 'incompatible-version', versionMinor: 0 }]);
  assert.deepEqual(made.log.map((r) => r.name), ['HELLO']);
});

test('同じ応答が複数の入力ポートに届く機器には接続しない', async () => {
  const { clock, slink } = await setup((sim) => {
    const device = sim.addDevice({ name: 'Dup', channels: TEMP(1) });
    sim.addMirrorInput(device);
  });
  const devices = await settle(clock, slink.discover());
  assert.deepEqual(devices, []);
  assert.deepEqual(slink.lastReport, [{ output: 'Dup', reason: 'ambiguous' }]);
});

test('HELLO に応答がなければ再送する', async () => {
  const { clock, slink, made } = await setup((sim) => sim.addDevice({ channels: TEMP(1) }));
  made.silent = true;
  clock.setTimeout(() => { made.silent = false; }, 1500);
  const devices = await settle(clock, slink.discover());
  assert.equal(devices.length, 1);
  assert.equal(made.requests('HELLO').length, 3);
});

test('filter で探索するポートを絞れる', async () => {
  const { clock, slink, made } = await setup((sim) => [
    sim.addDevice({ name: 'Wanted', channels: TEMP(1) }),
    sim.addDevice({ name: 'Ignored', channels: TEMP(2) }),
  ], { filter: (port) => port.name === 'Wanted' });
  const devices = await settle(clock, slink.discover());
  assert.deepEqual(devices.map((d) => d.outputName), ['Wanted']);
  assert.equal(made[1].log.length, 0);
});

test('あとから挿した機器は自動で見つかり、抜くと切断になる', async () => {
  const { clock, sim, slink } = await setup(() => {});
  assert.deepEqual(await settle(clock, slink.discover()), []);
  const connected = record(slink, 'deviceconnected');
  const disconnected = record(slink, 'devicedisconnected');

  const simDevice = sim.addDevice({ deviceId: 'HOT', channels: TEMP(5) });
  await clock.advance(1500);
  assert.equal(connected.length, 1);
  const device = connected[0].device;
  assert.equal(await device.channel('TEMP').read(), 5);

  const reasons = record(device, 'disconnect');
  simDevice.setDelay('TEMP', 2, 500);
  const reading = device.channel('TEMP').read();
  reading.catch(() => {});
  await clock.advance(10);
  sim.unplug(simDevice);
  await assert.rejects(reading, { name: 'SLinkDisconnectedError', reason: 'unplugged' });
  assert.deepEqual(reasons, [{ reason: 'unplugged' }]);
  assert.equal(disconnected.length, 1);
  assert.deepEqual(slink.devices, []);

  // 挿し直すと新しい Device になる。同じ個体かは deviceId で分かる
  simDevice.setDelay('TEMP', 2, 0);
  sim.plug(simDevice);
  await clock.advance(1500);
  assert.equal(connected.length, 2);
  assert.notEqual(connected[1].device, device);
  assert.equal(connected[1].device.deviceId, 'HOT');
});

test('接続済みの機器は、もう一度 discover() しても対象にしない', async () => {
  const { clock, slink, made } = await setup((sim) => sim.addDevice({ channels: TEMP(1) }));
  const first = await settle(clock, slink.discover());
  const hellos = made.requests('HELLO').length;
  const second = await settle(clock, slink.discover());
  assert.equal(first.length, 1);
  assert.deepEqual(second, []);
  assert.equal(made.requests('HELLO').length, hellos);
  assert.equal(slink.devices.length, 1);
});

test('SLink.close() はすべての機器を閉じる', async () => {
  const { clock, slink, made } = await setup((sim) => sim.addDevice({ channels: [{ function: 'SERVO', port: 4 }] }));
  const [device] = await settle(clock, slink.discover());
  await device.channel('SERVO').write(10);
  await settle(clock, slink.close());
  assert.equal(made.portState(4), 'released');
  assert.equal(device.state, 'closed');
  await assert.rejects(slink.discover(), /closed/);
});
