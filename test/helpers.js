import { SLink } from '../src/s-link.js';
import { createSimulator, createFakeClock } from '../src/simulator/index.js';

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
