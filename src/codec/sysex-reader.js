// 受信したバイト列から S-LiNK のメッセージを取り出す（規格書 4.4、5.14.1）。
// 受信の単位（USB 転送や API のイベント）を SysEx の境界とみなさず、1 byte ずつ処理する。

import { MANUFACTURER_ID, PROTOCOL_ID, MAX_PAYLOAD, SYSEX_START, SYSEX_END } from './frame.js';

const IDLE = 0;
const COLLECT = 1;
const SKIP = 2;

// F0 を除いたヘッダー：Manufacturer ID 3 byte、Protocol ID、コマンド番号、payload_length
const HEADER = 6;

/**
 * @typedef {{command: number, payload: Uint8Array}} Frame
 */

export class SysexReader {
  /**
   * @param {(frame: Frame) => void} onFrame 長さの検証を通ったメッセージ
   * @param {(info: {command: number, payload: Uint8Array}) => void} [onInvalid]
   *   S-LiNK 2.0 宛で F7 まで届いたが、長さが不正だったメッセージ。
   *   `payload` は実際に受け取った分（上限超過のときは途中まで）
   */
  constructor(onFrame, onInvalid) {
    this._onFrame = onFrame;
    this._onInvalid = onInvalid ?? null;
    this._state = IDLE;
    /** @type {number[]} */
    this._buf = [];
    this._overflow = false;
    /** 診断用の件数。 */
    this.stats = { frames: 0, invalid: 0, foreign: 0, aborted: 0 };
  }

  /** 組み立て途中のデータを捨てる（切断時）。 */
  reset() {
    this._state = IDLE;
    this._buf = [];
    this._overflow = false;
  }

  /** @param {ArrayLike<number>} bytes */
  push(bytes) {
    for (let i = 0; i < bytes.length; i++) this._byte(bytes[i]);
  }

  /** @param {number} b */
  _byte(b) {
    // System Real Time は SysEx の途中でも現れる。長さに数えず読み飛ばす
    if (b >= 0xf8) return;

    if (b === SYSEX_START) {
      if (this._state !== IDLE) this.stats.aborted++;
      this._state = COLLECT;
      this._buf = [];
      this._overflow = false;
      return;
    }

    if (this._state === IDLE) return;

    if (b === SYSEX_END) {
      const state = this._state;
      const buf = this._buf;
      const overflow = this._overflow;
      this.reset();
      if (state === COLLECT) this._finish(buf, overflow);
      else this.stats.foreign++;
      return;
    }

    if (b >= 0x80) {
      // F7 より先に別のステータスが来た。途中の SysEx は破棄する
      this.stats.aborted++;
      this.reset();
      return;
    }

    if (this._state === SKIP) return;

    const n = this._buf.length;
    if (n < 4) {
      const expected = n < 3 ? MANUFACTURER_ID[n] : PROTOCOL_ID;
      if (b !== expected) {
        // S-LiNK 2.0 宛ではない。終端まで読み飛ばす
        this._state = SKIP;
        return;
      }
    }
    if (n >= HEADER + MAX_PAYLOAD) {
      // 上限を超えた分は蓄積しない
      this._overflow = true;
      return;
    }
    this._buf.push(b);
  }

  /**
   * @param {number[]} buf
   * @param {boolean} overflow
   */
  _finish(buf, overflow) {
    if (buf.length < 4) {
      this.stats.foreign++;
      return;
    }
    if (buf.length < HEADER) {
      // コマンド番号か長さフィールドがない
      this.stats.invalid++;
      if (this._onInvalid && buf.length >= 5) {
        this._onInvalid({ command: buf[4], payload: new Uint8Array(0) });
      }
      return;
    }
    const command = buf[4];
    const declared = buf[5];
    const payload = Uint8Array.from(buf.slice(HEADER));
    if (overflow || declared > MAX_PAYLOAD || declared !== payload.length) {
      this.stats.invalid++;
      if (this._onInvalid) this._onInvalid({ command, payload });
      return;
    }
    this.stats.frames++;
    this._onFrame({ command, payload });
  }
}
