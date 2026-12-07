// チャンネル一覧と利用状況の取得手順（規格書 5.8、5.9）。

import {
  CMD,
  DESCRIPTOR_BYTES,
  decodeDescriptor,
  decodeStatuses,
} from '../codec/messages.js';
import { sleep } from './clock.js';
import { SLinkError, SLinkProtocolError } from '../errors.js';

const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 100;

/** 1 回の応答で返せるディスクリプターの最大数（この版では 7）。 */
const MAX_PER_RESPONSE = Math.floor((66 - 5) / DESCRIPTOR_BYTES);

/**
 * @typedef {ReturnType<typeof decodeDescriptor>} Descriptor
 * @typedef {(command: number, body?: number[]) => Promise<import('../codec/messages.js').Message>} Requester
 */

/** 一覧が取得中に変わった（やり直す）ことを表す。 */
class Unstable extends Error {}

/**
 * `CAPABILITY` の応答 1 つを検証して、ディスクリプターを取り出す。
 * @param {import('../codec/messages.js').Message} m
 * @param {number} index 要求した位置
 * @returns {Descriptor[]}
 */
function descriptorsOf(m, index) {
  if (m.descriptorBytes !== DESCRIPTOR_BYTES) {
    throw new SLinkProtocolError(`unsupported descriptor_bytes: ${m.descriptorBytes}`);
  }
  const data = /** @type {Uint8Array} */ (m.data);
  const total = /** @type {number} */ (m.total);
  const n = data.length / DESCRIPTOR_BYTES;
  const valid =
    m.index === index &&
    Number.isInteger(n) &&
    (total === 0 ? n === 0 && index === 0 : n >= 1 && n <= Math.min(total - index, MAX_PER_RESPONSE));
  if (!valid) throw new SLinkProtocolError('invalid CAPABILITY response');
  const out = [];
  for (let i = 0; i < n; i++) out.push(decodeDescriptor(data, i * DESCRIPTOR_BYTES));
  return out;
}

/**
 * 一覧を先頭から最後まで読む。
 * @param {Requester} request
 * @param {import('../codec/messages.js').Message|null} first すでに受け取った `index = 0` の応答
 * @param {number|null} expectedTotal 途中で総数が変わったら Unstable
 * @returns {Promise<Descriptor[]>}
 */
async function readAll(request, first, expectedTotal) {
  /** @type {Descriptor[]} */
  const list = [];
  let total = expectedTotal;
  let index = 0;
  for (;;) {
    let m;
    if (index === 0 && first) {
      m = first;
    } else {
      try {
        m = await request(CMD.CAPABILITY, [index]);
      } catch (e) {
        // 一覧が短くなって index が範囲外になった
        if (e instanceof SLinkError && e.code === 'BAD_REQUEST' && index > 0) throw new Unstable();
        throw e;
      }
    }
    if (total === null) total = /** @type {number} */ (m.total);
    else if (m.total !== total) throw new Unstable();
    if (index >= total) {
      if (total === 0) descriptorsOf(m, 0);
      return list;
    }
    const part = descriptorsOf(m, index);
    list.push(...part);
    index += part.length;
    if (index >= total) return list;
  }
}

/**
 * チャンネル一覧と、機器が対応していれば利用状況を取得する。
 * @param {Requester} request
 * @param {import('./clock.js').Clock} clock
 * @returns {Promise<{descriptors: Descriptor[], statusSupported: boolean,
 *   revision: number|null, statuses: string[]|null}>}
 */
export async function loadCapabilities(request, clock) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(clock, RETRY_DELAY_MS * attempt);
    try {
      // 起動直後のデバイスは、これに正常レスポンスを返すまで DEVICE_RESET を返す
      const first = await request(CMD.CAPABILITY, [0]);
      descriptorsOf(first, 0);

      let before;
      try {
        before = await request(CMD.CHANNEL_STATUS);
      } catch (e) {
        if (e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND') {
          const descriptors = await readAll(request, first, null);
          return { descriptors, statusSupported: false, revision: null, statuses: null };
        }
        throw e;
      }

      // 更新番号と総数を控えてから一覧を読み直し、前後で変わっていないことを確かめる
      const total = /** @type {number} */ (before.total);
      const descriptors = await readAll(request, null, total);
      const after = await request(CMD.CHANNEL_STATUS);
      if (after.capabilityRevision !== before.capabilityRevision || after.total !== total) continue;
      const statuses = decodeStatuses(/** @type {Uint8Array} */ (after.data), total);
      if (statuses === null) throw new SLinkProtocolError('invalid CHANNEL_STATUS response');
      return {
        descriptors,
        statusSupported: true,
        revision: /** @type {number} */ (after.capabilityRevision),
        statuses,
      };
    } catch (e) {
      if (e instanceof Unstable) continue;
      throw e;
    }
  }
  throw new SLinkProtocolError('channel list kept changing while it was being read');
}
