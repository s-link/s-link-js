import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, record, settle } from './helpers.js';

const CHANNELS = [
  { function: 'SERVO', port: 4, exponent: -1 },
  { function: 'BUTTON', port: 0, value: false },
  { function: 'TEMP', port: 2, value: 20 },
];

/** リクエストの間隔の最大値（ms）。 */
function maxGap(simDevice, since) {
  const times = simDevice.log.filter((r) => r.at >= since).map((r) => r.at);
  let gap = 0;
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1]);
  return gap;
}

test('出力中は、何もしなくても出力が維持される', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS });
  await device.channel('SERVO').write(90);
  const since = clock.now();
  await clock.advance(10000);
  assert.equal(simDevice.portState(4), 'output');
  assert.ok(maxGap(simDevice, since) <= 750, `gap ${maxGap(simDevice, since)}`);
  assert.ok(simDevice.requests('CHANNEL_STATUS').length >= 13);
  assert.equal(simDevice.requests('KEEPALIVE').length, 0);
});

test('CHANNEL_STATUS に未対応の機器では KEEPALIVE を送る', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus: false });
  await device.channel('SERVO').write(90);
  await clock.advance(5000);
  assert.equal(simDevice.portState(4), 'output');
  assert.ok(simDevice.requests('KEEPALIVE').length >= 6);
});

test('通知登録中は、再起動を検出できる READ で維持する', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus: false });
  await device.channel('BUTTON').subscribe(() => {});
  const reads = simDevice.requests('READ').length;
  await clock.advance(5000);
  assert.equal(simDevice.subscriptionCount, 1);
  assert.ok(simDevice.requests('READ').length - reads >= 6);
  assert.equal(simDevice.requests('KEEPALIVE').length, 0);
});

test('利用者が頻繁に読み書きしている間は、追加の送信をしない', async () => {
  const { device, simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus: false });
  await device.channel('SERVO').write(90);
  for (let i = 0; i < 20; i++) {
    await device.channel('TEMP').read();
    await clock.advance(200);
  }
  assert.equal(simDevice.requests('KEEPALIVE').length, 0);
  assert.equal(simDevice.portState(4), 'output');
});

test('維持するものがなければ、未対応の機器には何も送らない', async () => {
  const { simDevice, clock } = await connect({ channels: CHANNELS, supportsStatus: false });
  const before = simDevice.log.length;
  await clock.advance(10000);
  assert.equal(simDevice.log.length, before);
});

test('維持するものがなくても、対応機器には 1 秒ごとに利用状況を問い合わせる', async () => {
  const { simDevice, clock } = await connect({ channels: CHANNELS });
  const before = simDevice.requests('CHANNEL_STATUS').length;
  await clock.advance(10000);
  const sent = simDevice.requests('CHANNEL_STATUS').length - before;
  assert.ok(sent >= 9 && sent <= 11, `sent ${sent}`);
});

test('statusPollMs: 0 なら、維持するものがないときは送らない', async () => {
  const { simDevice, clock } = await connect({ channels: CHANNELS }, { statusPollMs: 0 });
  const before = simDevice.log.length;
  await clock.advance(5000);
  assert.equal(simDevice.log.length, before);
});

test('合図が止まって送信が 2 秒空いたら、出力は失われたものとして扱う', async () => {
  // ブラウザーがタイマーを間引いた状況を、合図を手で出すことで再現する
  let tick = () => {};
  const ticker = (fn) => { tick = fn; return () => {}; };
  const { device, simDevice, clock } = await connect({ channels: CHANNELS }, { ticker });
  const lost = record(device, 'outputslost');
  const changes = [];
  await device.channel('SERVO').write(90);
  await device.channel('BUTTON').subscribe((c) => changes.push(c));
  await clock.advance(3000);
  assert.equal(simDevice.portState(4), 'released');
  assert.equal(simDevice.subscriptionCount, 0);
  simDevice.setValue('BUTTON', 0, true);

  tick();
  await clock.advance(10);
  assert.deepEqual(lost, [{ ports: [4] }]);
  assert.deepEqual(device.heldPorts, []);
  // 通知は登録し直され、現在値が届く
  assert.equal(simDevice.subscriptionCount, 1);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].value, true);
  assert.equal(changes[0].resynced, true);
});

test('維持中に応答がなくなったら、切断として扱う', async () => {
  const { device, simDevice, slink, clock } = await connect({ channels: CHANNELS });
  const disconnects = record(device, 'disconnect');
  await device.channel('SERVO').write(90);
  simDevice.silent = true;
  await clock.advance(4000);
  assert.deepEqual(disconnects, [{ reason: 'timeout' }]);
  assert.equal(device.state, 'closed');
  assert.deepEqual(slink.devices, []);
});

test('応答がなくて切断した機器が戻ったら、探し直して接続する', async () => {
  const { device, simDevice, slink, clock } = await connect({ deviceId: 'BACK', channels: CHANNELS });
  const connected = record(slink, 'deviceconnected');
  await device.channel('SERVO').write(90);
  simDevice.silent = true;
  await clock.advance(4000);
  assert.equal(device.state, 'closed');
  assert.deepEqual(slink.devices, []);
  simDevice.silent = false;
  await clock.advance(5000);
  assert.equal(connected.length, 1);
  const again = slink.devices[0];
  assert.notEqual(again, device);
  assert.equal(again.deviceId, 'BACK');
  // 新しい接続として扱う。前の出力は引き継がない
  assert.deepEqual(again.heldPorts, []);
  assert.equal(simDevice.writesTo('SERVO', 4).length, 1);
  await slink.close();
});

test('自分で閉じた機器は、探し直さない', async () => {
  const { device, slink, clock } = await connect({ channels: CHANNELS });
  const discoveries = record(slink, 'discovery');
  await settle(clock, device.close());
  await clock.advance(60000);
  assert.equal(discoveries.length, 0);
  assert.deepEqual(slink.devices, []);
});

// ---- 規格書 8 章、9 章の 30: PENDING で待つ間も、1 秒以内に次を送る ----------

const SLOW = [
  { function: 'SERVO', port: 4, exponent: -1 },
  { function: 'BUTTON', port: 0, value: false },
  ...[10, 11, 12, 13, 14].map((port) => ({ function: 'TEMP', port, value: 20, delayMs: 5000 })),
];

for (const supportsStatus of [true, false]) {
  const kind = supportsStatus ? 'CHANNEL_STATUS 対応' : 'CHANNEL_STATUS 未対応';
  test(`規格書 9 章の 30: 応答待ちが上限（4）に達していても、維持のリクエストは 1 秒以内に送られる（${kind}）`, async () => {
    const { device, simDevice, clock } = await connect({ channels: SLOW, supportsStatus });
    await device.channel('SERVO').write(90);
    const since = clock.now();
    // PENDING で 5 秒待つ READ を、同時に応答を待つ数の上限まで送る
    const reads = [10, 11, 12, 13].map((port) => device.channel('TEMP', port).read());
    for (const read of reads) read.catch(() => {});
    await clock.advance(4900);
    assert.ok(maxGap(simDevice, since) <= 1000, `gap ${maxGap(simDevice, since)}`);
    assert.equal(simDevice.portState(4), 'output');
    await clock.advance(200);
    // 途絶とみなされず、READ は取り消されない
    assert.deepEqual(await Promise.all(reads), [20, 20, 20, 20]);
    assert.deepEqual(device.heldPorts, [4]);
  });
}

test('規格書 9 章の 30: 前の維持用リクエストが PENDING で待っている間も、1 秒以内に次を送る', async () => {
  // CHANNEL_STATUS に未対応の機器では、通知登録中のチャンネルの READ で維持する
  const { device, simDevice, clock } = await connect({ channels: SLOW, supportsStatus: false });
  const lost = record(device, 'outputslost');
  await device.channel('BUTTON').subscribe(() => {});
  simDevice.setDelay('BUTTON', 0, 3000);
  const since = clock.now();
  await clock.advance(10000);
  assert.ok(maxGap(simDevice, since) <= 1000, `gap ${maxGap(simDevice, since)}`);
  assert.equal(simDevice.subscriptionCount, 1);
  assert.deepEqual(lost, []);
  // 維持用の READ（再起動の検出）も続いている
  assert.ok(simDevice.requests('READ').length >= 3);
});
