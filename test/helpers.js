import { SLink } from '../src/s-link.js';
import { createSimulator, createFakeClock } from '../src/simulator/index.js';
import { buildFrame } from '../src/codec/frame.js';
import { encodeInt } from '../src/codec/integers.js';
import { SysexReader } from '../src/codec/sysex-reader.js';
import { CMD, decodeDeviceMessage } from '../src/codec/messages.js';

/** 約束が決着するまで、試験用の時計を少しずつ進める。 */
export async function settle(clock, promise, stepMs = 25, maxMs = 60000) {
  let state = 'pending';
  let value;
  let error;
  promise.then(
    (v) => { state = 'ok'; value = v; },
    (e) => { state = 'error'; error = e; },
  );
  for (let t = 0; state === 'pending' && t < maxMs; t += stepMs) await clock.advance(stepMs);
  if (state === 'pending') throw new Error('promise did not settle');
  if (state === 'error') throw error;
  return value;
}

/** シミュレーターのデバイス 1 台に接続した状態を作る。 */
export async function connect(config = {}, options = {}) {
  const clock = createFakeClock();
  const sim = createSimulator({ clock });
  const simDevice = sim.addDevice(config);
  const slink = await SLink.open({ ports: sim.ports, clock, ...options });
  const devices = await settle(clock, slink.discover());
  return { clock, sim, simDevice, slink, device: devices[0] };
}

/** イベントを配列に記録する。 */
export function record(target, type) {
  const events = [];
  target.addEventListener(type, (e) => events.push(e.detail));
  return events;
}

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
export const unhex = (text) => Uint8Array.from(text.trim().split(/\s+/).map((b) => parseInt(b, 16)));

/**
 * ライブラリを通さず、シミュレーターのデバイスとバイト列で直接やりとりする。
 * デバイスの応答の順番や時刻を確かめる試験に使う。
 */
export async function rawDevice(config = {}) {
  const clock = createFakeClock();
  const sim = createSimulator({ clock });
  const simDevice = sim.addDevice(config);
  await simDevice.hostInput.open();
  await simDevice.hostOutput.open();
  /** デバイスから届いたメッセージ（復元したもの）と、届いた時刻。 */
  const received = [];
  const reader = new SysexReader((frame) => {
    received.push({ ...decodeDeviceMessage(frame.command, frame.payload), at: clock.now() });
  });
  simDevice.hostInput.ondata = (bytes) => reader.push(bytes);
  let tid = 0;
  /** リクエストを送り、付けた transaction_id を返す。 */
  const send = (command, body = []) => {
    tid += 1;
    simDevice.hostOutput.send(buildFrame(command, [...encodeInt('U14', tid), ...body]));
    return tid;
  };
  /** 途絶の監視にかからないよう、KEEPALIVE を送りながら時間を進める。 */
  const advance = async (ms) => {
    for (let t = 0; t < ms; t += 500) {
      await clock.advance(Math.min(500, ms - t));
      send(CMD.KEEPALIVE);
    }
    await clock.advance(0);
  };
  // 起動後、CAPABILITY(index=0) に応答するまでは DEVICE_RESET が返る
  send(CMD.CAPABILITY, [0]);
  await clock.advance(10);
  received.length = 0;
  return { clock, sim, simDevice, received, send, advance };
}
