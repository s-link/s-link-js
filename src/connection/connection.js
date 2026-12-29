// 1 台のデバイスとの通信。リクエストと応答の対応付け、期限、PENDING を扱う。

import { buildFrame } from '../codec/frame.js';
import { encodeInt } from '../codec/integers.js';
import { SysexReader } from '../codec/sysex-reader.js';
import { CMD, NO_FUNCTION, decodeDeviceMessage } from '../codec/messages.js';
import { TransactionIds } from './transaction-ids.js';
import {
  ERROR_CODES,
  SLinkError,
  SLinkTimeoutError,
  SLinkDisconnectedError,
} from '../errors.js';

/** デバイスが最初の応答を返すまでの上限（規格書 9 章の 31）。 */
const DEVICE_RESPONSE_MS = 100;

/**
 * @typedef {object} RequestMeta
 * @property {number} [functionId] リクエストに入れた機能番号（応答の照合に使う）
 * @property {number} [port] リクエストに入れた割り当て先
 * @property {() => void} [onPending] デバイスが PENDING を返した（リクエストを受け付けた）
 * @property {boolean} [urgent] 維持のためのリクエスト。送信待ちの先頭に入れ、応答待ちが上限に達していても送る
 */

/**
 * @typedef {object} Pending
 * @property {number} tid
 * @property {number} command
 * @property {RequestMeta} meta
 * @property {(m: import('../codec/messages.js').Message) => void} resolve
 * @property {(e: Error) => void} reject
 * @property {any} timer
 */

export class Connection {
  /**
   * @param {object} init
   * @param {import('../transport/types.js').InputPort} init.input
   * @param {import('../transport/types.js').OutputPort} init.output
   * @param {import('./clock.js').Clock} init.clock
   * @param {number} [init.responseMarginMs] 応答期限に足す余裕（転送とホスト側の処理の時間）
   * @param {number} [init.maxInFlight] 同時に応答を待つリクエストの上限（`urgent` のリクエストは数えない）
   * @param {(m: import('../codec/messages.js').Message) => void} [init.onEvent] INPUT_EVENT
   * @param {(e: Error) => void} [init.onSendError] 送信に失敗した
   */
  constructor({ input, output, clock, responseMarginMs = 150, maxInFlight = 4, onEvent, onSendError }) {
    this.input = input;
    this.output = output;
    this._clock = clock;
    this._margin = responseMarginMs;
    this._maxInFlight = maxInFlight;
    this._onEvent = onEvent ?? (() => {});
    this._onSendError = onSendError ?? (() => {});
    this._ids = new TransactionIds(clock);
    /** @type {Map<number, Pending>} */
    this._pending = new Map();
    /** @type {Array<{command: number, body: number[], meta: RequestMeta, resolve: Function, reject: Function}>} */
    this._queue = [];
    this._closed = false;
    /** 最後にリクエストを送った時刻。まだ送っていなければ null。 */
    this.lastSendAt = /** @type {number|null} */ (null);
    /** 応答なしが続いた回数。応答が届くと 0 に戻る。 */
    this.consecutiveTimeouts = 0;
    /** 診断用の件数。 */
    this.stats = { sent: 0, received: 0, discarded: 0, timeouts: 0 };

    this._reader = new SysexReader((frame) => this._onFrame(frame));
    input.ondata = (bytes) => this._reader.push(bytes);
  }

  /** 応答待ちと送信待ちの合計。 */
  get pendingCount() {
    return this._pending.size + this._queue.length;
  }

  get closed() {
    return this._closed;
  }

  /** 受信処理の診断用の件数。 */
  get readerStats() {
    return this._reader.stats;
  }

  /**
   * リクエストを送り、最終レスポンスを待つ。
   * 正常レスポンス（または ACK）で解決し、ERROR・期限切れ・切断で失敗する。
   * @param {number} command
   * @param {number[]} [body] `transaction_id` の後ろに続くバイト列
   * @param {RequestMeta} [meta]
   * @returns {Promise<import('../codec/messages.js').Message>}
   */
  request(command, body = [], meta = {}) {
    return new Promise((resolve, reject) => {
      if (this._closed) {
        reject(new SLinkDisconnectedError('closed'));
        return;
      }
      // 維持のためのリクエストは、前回の送信から 1 秒以内に送らなければならない（規格書 8 章、9 章の 30）。
      // 応答待ちが PENDING で長く埋まっていても送れるよう、列に並ばせず、上限にも数えない
      if (meta.urgent) this._queue.unshift({ command, body, meta, resolve, reject });
      else this._queue.push({ command, body, meta, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    while (
      !this._closed &&
      this._queue.length > 0 &&
      (this._pending.size < this._maxInFlight || this._queue[0].meta.urgent)
    ) {
      const item = /** @type {NonNullable<ReturnType<typeof this._queue.shift>>} */ (this._queue.shift());
      const tid = this._ids.allocate();
      /** @type {Pending} */
      const entry = {
        tid,
        command: item.command,
        meta: item.meta,
        resolve: /** @type {any} */ (item.resolve),
        reject: /** @type {any} */ (item.reject),
        timer: null,
      };
      let frame;
      try {
        frame = buildFrame(item.command, [...encodeInt('U14', tid), ...item.body]);
      } catch (e) {
        this._ids.release(tid);
        entry.reject(/** @type {Error} */ (e));
        continue;
      }
      this._pending.set(tid, entry);
      this._arm(entry, DEVICE_RESPONSE_MS + this._margin);
      try {
        this.output.send(frame);
      } catch (e) {
        this._settle(entry, false);
        const error = new SLinkDisconnectedError('send-failed');
        entry.reject(error);
        this._onSendError(/** @type {Error} */ (e));
        continue;
      }
      this.lastSendAt = this._clock.now();
      this.stats.sent++;
    }
  }

  /**
   * @param {Pending} entry
   * @param {number} ms
   */
  _arm(entry, ms) {
    if (entry.timer !== null) this._clock.clearTimeout(entry.timer);
    entry.timer = this._clock.setTimeout(() => {
      entry.timer = null;
      this._settle(entry, true);
      this.stats.timeouts++;
      this.consecutiveTimeouts++;
      entry.reject(new SLinkTimeoutError(entry.command));
      this._pump();
    }, ms);
  }

  /**
   * 応答待ちから外す。
   * @param {Pending} entry
   * @param {boolean} expired 応答がなかったか
   */
  _settle(entry, expired) {
    if (entry.timer !== null) {
      this._clock.clearTimeout(entry.timer);
      entry.timer = null;
    }
    this._pending.delete(entry.tid);
    if (expired) this._ids.expire(entry.tid);
    else this._ids.release(entry.tid);
  }

  /** @param {import('../codec/sysex-reader.js').Frame} frame */
  _onFrame(frame) {
    if (this._closed) return;
    const m = decodeDeviceMessage(frame.command, frame.payload);
    if (m === null) {
      this.stats.discarded++;
      return;
    }
    if (m.command === CMD.INPUT_EVENT) {
      this.stats.received++;
      this._onEvent(m);
      return;
    }
    const entry = this._pending.get(/** @type {number} */ (m.transactionId));
    if (!entry || !this._matches(entry, m)) {
      this.stats.discarded++;
      return;
    }
    this.stats.received++;
    this.consecutiveTimeouts = 0;

    if (m.command === CMD.PENDING) {
      // 受信時刻から wait ms 後まで待つ。受け取るたびに数え直す
      this._arm(entry, /** @type {number} */ (m.wait) + this._margin);
      entry.meta.onPending?.();
      return;
    }

    this._settle(entry, false);
    if (m.command === CMD.ERROR) {
      const number = /** @type {number} */ (m.errorCode);
      const code = ERROR_CODES[/** @type {keyof typeof ERROR_CODES} */ (number)]
        ?? `UNKNOWN_0x${number.toString(16).padStart(2, '0')}`;
      entry.reject(
        new SLinkError(code, {
          codeNumber: number,
          command: entry.command,
          functionId: entry.meta.functionId ?? null,
          port: entry.meta.port ?? null,
        }),
      );
    } else {
      entry.resolve(m);
    }
    this._pump();
  }

  /**
   * 応答がリクエストに対応するものかを確かめる。
   * @param {Pending} entry
   * @param {import('../codec/messages.js').Message} m
   */
  _matches(entry, m) {
    const common = m.command === CMD.ACK || m.command === CMD.ERROR || m.command === CMD.PENDING;
    if (common) {
      if (m.requestCommand !== entry.command) return false;
      // ACK を成功の応答とするのは WRITE と PORT_RELEASE だけ
      if (m.command === CMD.ACK && entry.command !== CMD.WRITE && entry.command !== CMD.PORT_RELEASE) {
        return false;
      }
      // ERROR は、欠けた欄に「該当なし」が入ることがあるので番号だけで対応付ける
      if (m.command === CMD.ERROR) return true;
    } else {
      if (m.command !== entry.command) return false;
      if (entry.command === CMD.WRITE || entry.command === CMD.PORT_RELEASE) return false;
    }
    const { functionId, port } = entry.meta;
    if (functionId !== undefined && m.functionId !== undefined && m.functionId !== NO_FUNCTION) {
      if (m.functionId !== functionId) return false;
    }
    if (port !== undefined && m.port !== undefined && m.port !== port) return false;
    return true;
  }

  /**
   * 応答待ちと送信待ちをすべて失敗させる。接続は保つ。
   * @param {Error} error
   */
  failAll(error) {
    const pending = [...this._pending.values()];
    const queued = this._queue.splice(0);
    for (const entry of pending) {
      // 応答が遅れて届いても取り違えないよう、番号はしばらく使わない
      this._settle(entry, true);
      entry.reject(error);
    }
    for (const item of queued) item.reject(error);
  }

  /**
   * 接続を閉じる。応答待ちはすべて失敗させる。
   * @param {Error} [error]
   */
  close(error = new SLinkDisconnectedError('closed')) {
    if (this._closed) return;
    this._closed = true;
    this.failAll(error);
    this.input.ondata = null;
    this._reader.reset();
  }
}
