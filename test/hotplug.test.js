import test from 'node:test';
import assert from 'node:assert/strict';
import { SLink, createWebMidiPorts } from '../src/s-link.js';
import { createSimulator, createFakeClock } from '../src/simulator/index.js';
import { record, settle } from './helpers.js';

const CHANNELS = [
  { function: 'BUTTON', port: 0, value: false },
  { function: 'TEMP', port: 2, value: 20 },
];

/**
 * シミュレーターのポートを、Chrome の Web MIDI に似せた MIDIAccess に包む。
 * - 抜いたポートは一覧に残り、`state` が `'disconnected'` になる
 * - 挿し直すと同じ id の同じポートが `'connected'` に戻る
 * - `statechange` は入力ポート、出力ポートの順に 1 件ずつ届く
 * - `lazy` を付けると、開閉も Chrome に似せる。`close()` は少し後で効き、開いているポートへの
 *   `open()` はすぐに解決し、閉じた入力ポートには何も届かない。状態の変化と `statechange` は 1 件ずつ間を空けて起きる
 */
function fakeMidiAccess(sim, { lazy = false } = {}) {
  const later = () => new Promise((resolve) => setImmediate(resolve));
  /** 開閉の状態を持たせる。`lazy` でなければ、いつも開いている扱い。 */
  const connection = (port) => {
    port.connection = lazy ? 'closed' : 'open';
    port.open = async () => {
      await port.source.open();
      if (port.connection === 'open') return;
      await later();
      port.connection = 'open';
    };
    port.close = async () => {
      if (!lazy) return;
      await later();
      port.connection = 'closed';
    };
    return port;
  };
  const access = { inputs: new Map(), outputs: new Map(), onstatechange: null };
  // Chrome は、ポートの状態の変化と `statechange` を 1 件ずつ別々の処理として届ける。
  // その間に利用者の処理（入力ポートだけを見た探索など）が進む
  let queue = Promise.resolve();
  const change = (apply, port) => {
    const run = () => { apply(); access.onstatechange?.({ port: port() }); };
    if (!lazy) run();
    else queue = queue.then(async () => { await later(); run(); });
  };
  const sync = (live, map, wrap) => {
    const ids = new Set(live.map((p) => p.id));
    for (const p of live) {
      const known = map.get(p.id);
      if (!known) {
        // 最初からあるポートは、すぐに一覧に入れる
        map.set(p.id, wrap(p));
        access.onstatechange?.({ port: map.get(p.id) });
      } else if (known.state !== 'connected') {
        change(() => { known.rebind(p); known.state = 'connected'; }, () => known);
      }
    }
    for (const [id, port] of map) {
      if (ids.has(id) || port.state === 'disconnected') continue;
      change(() => { port.state = 'disconnected'; }, () => port);
    }
  };
  const wrapInput = (sp) => {
    const port = connection({
      id: sp.id, name: sp.name, state: 'connected', onmidimessage: null, source: sp,
      rebind(next) {
        port.source = next;
        next.ondata = (data) => { if (port.connection === 'open') port.onmidimessage?.({ data }); };
      },
    });
    port.rebind(sp);
    return port;
  };
  const wrapOutput = (sp) => connection({
    id: sp.id, name: sp.name, state: 'connected', source: sp,
    rebind(next) { this.source = next; },
    send(bytes) {
      if (this.state !== 'connected') throw new Error('InvalidStateError');
      this.connection = 'open'; // 閉じたポートに送ると、ポートは開く
      this.source.send(bytes);
    },
  });
  const update = () => {
    sync(sim.ports.inputs(), access.inputs, wrapInput);
    sync(sim.ports.outputs(), access.outputs, wrapOutput);
  };
  sim.ports.onchange = update;
  update();
  return access;
}

/** 確認用ページと同じ使い方: 接続のたびに全チャンネルを watch し、切断で止める。 */
function measure(slink) {
  const state = { listed: [], values: new Map() };
  slink.addEventListener('deviceconnected', (e) => {
    const { device } = e.detail;
    const watchers = device.channels.map((channel) => {
      const watcher = channel.watch({ intervalMs: 500 });
      watcher.addEventListener('value', (ev) => state.values.set(channel.name, ev.detail.value));
      return watcher;
    });
    state.listed.push(device);
    device.addEventListener('disconnect', () => {
      watchers.forEach((w) => w.stop());
      state.listed.splice(state.listed.indexOf(device), 1);
      state.values.clear();
    });
  });
  return state;
}

for (const transport of ['シミュレーターのポート', 'Web MIDI 風のポート', 'Web MIDI 風のポート（開閉も模す）']) {
  test(`測定中に抜くと一覧から消え、挿すとまた現れて測定が続く（${transport}）`, async (t) => {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const clock = createFakeClock();
    const sim = createSimulator({ clock });
    const simDevice = sim.addDevice({ deviceId: 'HOT', channels: CHANNELS });
    const ports = transport.startsWith('Web')
      ? createWebMidiPorts(fakeMidiAccess(sim, { lazy: transport.includes('開閉') }))
      : sim.ports;
    const slink = await SLink.open({ ports, clock });
    const state = measure(slink);
    // 開閉が少し後で効くポートでは、タイマーの登録が遅れる。小刻みに進めて取りこぼさない
    const run = async (ms) => { for (let t = 0; t < ms; t += 25) await clock.advance(25); };
    const disconnected = record(slink, 'devicedisconnected');
    const discoveries = record(slink, 'discovery');
    await settle(clock, slink.discover());
    await run(1000);
    assert.equal(state.listed.length, 1);
    assert.equal(state.values.get('TEMP'), 20);

    for (let round = 0; round < 3; round++) {
      sim.unplug(simDevice);
      await run(3000);
      assert.equal(state.listed.length, 0, `抜いたあと（${round + 1} 回目）`);
      assert.equal(disconnected.length, round + 1);
      assert.deepEqual(slink.devices, []);

      sim.plug(simDevice);
      simDevice.setValue('TEMP', 2, 30 + round);
      await run(3000);
      assert.equal(state.listed.length, 1, `挿したあと（${round + 1} 回目）`);
      assert.equal(state.listed[0].deviceId, 'HOT');
      assert.equal(state.values.get('TEMP'), 30 + round);
      simDevice.setValue('BUTTON', 0, true);
      await run(200);
      assert.equal(state.values.get('BUTTON'), true);
      simDevice.setValue('BUTTON', 0, false);
    }
    // 自動の探索の結果も `discovery` で届く。挿し直した機器は、どれか 1 回で見つかっている
    assert.ok(discoveries.length >= 4);
    assert.equal(discoveries.filter((d) => d.found.length === 1).length, 4);
    await slink.close();
    await run(100);
    assert.deepEqual(unhandled, []);
  });
}
