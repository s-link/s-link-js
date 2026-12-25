// メッセージの外枠（規格書 4.1）。
//   F0 00 40 08 02 <コマンド> <payload_length> <ペイロード...> F7

export const SYSEX_START = 0xf0;
export const SYSEX_END = 0xf7;
export const MANUFACTURER_ID = Object.freeze([0x00, 0x40, 0x08]);
export const PROTOCOL_ID = 0x02;
export const MAX_PAYLOAD = 66;

/**
 * メッセージを組み立てる。
 * @param {number} command コマンド番号（U7）
 * @param {ArrayLike<number>} payload 符号化後のペイロード（各 byte は 0–127）
 * @returns {Uint8Array}
 */
export function buildFrame(command, payload) {
  if (payload.length > MAX_PAYLOAD) {
    throw new RangeError(`payload too long: ${payload.length} > ${MAX_PAYLOAD}`);
  }
  const out = new Uint8Array(8 + payload.length);
  out[0] = SYSEX_START;
  out[1] = MANUFACTURER_ID[0];
  out[2] = MANUFACTURER_ID[1];
  out[3] = MANUFACTURER_ID[2];
  out[4] = PROTOCOL_ID;
  out[5] = command & 0x7f;
  out[6] = payload.length;
  for (let i = 0; i < payload.length; i++) {
    const b = payload[i];
    if (!Number.isInteger(b) || b < 0 || b > 0x7f) throw new RangeError(`payload byte out of range at ${i}`);
    out[7 + i] = b;
  }
  out[out.length - 1] = SYSEX_END;
  return out;
}
