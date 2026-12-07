import test from 'node:test';
import assert from 'node:assert/strict';
import { SLink, createWebMidiPorts } from '../src/index.js';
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
 */
function fakeMidiAccess(sim) {
  const access = { inputs: new Map(), outputs: new Map(), onstatechange: null };
  const sync = (live, map, wrap) => {
    const ids = new Set(live.map((p) => p.id));
    for (const p of live) {
      const known = map.get(p.id);
      if (!known) map.set(p.id, wrap(p));
      else if (known.state !== 'connected') {
        known.rebind(p);
        known.state = 'connected';
      } else continue;
      access.onstatechange?.({ port: map.get(p.id) });
    }
    for (const [id, port] of map) {
      if (ids.has(id) || port.state === 'disconnected') continue;
      port.state = 'disconnected';
      access.onstatechange?.({ port });
    }
  };
  const wrapInput = (sp) => {
    const port = {
      id: sp.id, name: sp.name, state: 'connected', onmidimessage: null,
      open: () => sp.open(), close: async () => {},
      rebind(next) { sp = next; sp.ondata = (data) => port.onmidimessage?.({ data }); },
    };
    port.rebind(sp);
    return port;
  };
  const wrapOutput = (sp) => ({
    id: sp.id, name: sp.name, state: 'connected',
    open: () => sp.open(), close: async () => {},
    rebind(next) { sp = next; },
    send(bytes) {
      if (this.state !== 'connected') throw new Error('InvalidStateError');
      sp.send(bytes);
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

for (const transport of ['シミュレーターのポート', 'Web MIDI 風のポート']) {
  test(`測定中に抜くと一覧から消え、挿すとまた現れて測定が続く（${transport}）`, async (t) => {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const clock = createFakeClock();
    const sim = createSimulator({ clock });
    const simDevice = sim.addDevice({ deviceId: 'HOT', channels: CHANNELS });
    const ports = transport.startsWith('Web') ? createWebMidiPorts(fakeMidiAccess(sim)) : sim.ports;
    const slink = await SLink.open({ ports, clock });
    const state = measure(slink);
    const disconnected = record(slink, 'devicedisconnected');
    await settle(clock, slink.discover());
    await clock.advance(1000);
    assert.equal(state.listed.length, 1);
    assert.equal(state.values.get('TEMP'), 20);

    for (let round = 0; round < 3; round++) {
      sim.unplug(simDevice);
      await clock.advance(3000);
      assert.equal(state.listed.length, 0, `抜いたあと（${round + 1} 回目）`);
      assert.equal(disconnected.length, round + 1);
      assert.deepEqual(slink.devices, []);

      sim.plug(simDevice);
      simDevice.setValue('TEMP', 2, 30 + round);
      await clock.advance(3000);
      assert.equal(state.listed.length, 1, `挿したあと（${round + 1} 回目）`);
      assert.equal(state.listed[0].deviceId, 'HOT');
      assert.equal(state.values.get('TEMP'), 30 + round);
      simDevice.setValue('BUTTON', 0, true);
      await clock.advance(200);
      assert.equal(state.values.get('BUTTON'), true);
      simDevice.setValue('BUTTON', 0, false);
    }
    await slink.close();
    await clock.advance(100);
    assert.deepEqual(unhandled, []);
  });
}
