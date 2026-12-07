// 入力値の変化通知（規格書 5.17）。

import { CMD } from '../codec/messages.js';
import { encodeInt } from '../codec/integers.js';
import { SLinkEvent, callListener } from './events.js';
import { SLinkError, SLinkUsageError, SLinkDisconnectedError } from '../errors.js';

const U42_SPACE = 2 ** 42;
const U28_SPACE = 2 ** 28;

/** @type {number|null} */
let nextId = null;

/**
 * 通知登録の番号を割り当てる。
 * 読み込んだ時刻（ミリ秒）から始めて 1 ずつ増やすので、ページを読み込み直しても
 * 以前の登録の番号と重ならない。
 */
export function nextSubscriptionId() {
  if (nextId === null) nextId = Date.now() % U42_SPACE;
  const id = nextId;
  nextId = (nextId + 1) % U42_SPACE;
  return id;
}

/**
 * デバイス時刻の差（µs）。U42 の周回を補正する。
 * @param {number} later
 * @param {number} earlier
 */
export function deviceTimeDiff(later, earlier) {
  const d = later - earlier;
  return d < 0 ? d + U42_SPACE : d;
}

/**
 * @typedef {object} InputChange
 * @property {boolean} value 変化後の値
 * @property {number|null} deviceTime デバイス時刻（µs）。定期読み取りのときは null
 * @property {number|null} eventNumber 登録内の通し番号。定期読み取りのときは null
 * @property {number|null} elapsedUs 直前のイベントからの経過時間（µs）。求められないときは null
 * @property {boolean} resynced 欠落や再起動のあとで基準を取り直した直後か
 */

/**
 * `subscribe()` が返す、1 回の登録を表すオブジェクト。
 * 登録が利用者の解除以外の理由で終わると `end` イベントを出す。
 */
export class Subscription extends EventTarget {
  /**
   * @param {SharedSubscription} shared
   * @param {(change: InputChange) => void} listener
   */
  constructor(shared, listener) {
    super();
    this._shared = shared;
    this._listener = listener;
    /** 登録した時点の値と時刻。 */
    this.initial = { value: shared.last.value, deviceTime: shared.last.deviceTime };
    /** まだ通知を受け取れる状態か。 */
    this.active = true;
  }

  /** `'event'`（INPUT_EVENT）または `'poll'`（定期読み取り）。 */
  get mode() {
    return this._shared.mode;
  }

  /** 通知の受け取りをやめる。 */
  async unsubscribe() {
    if (!this.active) return;
    this.active = false;
    await this._shared.removeHandle(this);
  }
}

/**
 * 1 チャンネルにつき 1 つの、デバイスへの登録。複数の `Subscription` が共有する。
 */
export class SharedSubscription {
  /**
   * @param {import('./channel.js').Channel} channel
   * @param {{poll?: boolean, pollIntervalMs?: number}} [options]
   */
  constructor(channel, options = {}) {
    this.channel = channel;
    this.device = channel.device;
    /** @type {Set<Subscription>} */
    this.handles = new Set();
    /** @type {'event'|'poll'|null} */
    this.mode = null;
    /** @type {number|null} */
    this.subId = null;
    /** @type {{value: boolean, deviceTime: number|null, eventNumber: number|null}} */
    this.last = { value: false, deviceTime: null, eventNumber: null };
    this.ended = false;
    this._allowPoll = options.poll !== false;
    this._pollMs = options.pollIntervalMs ?? 50;
    /** @type {any} */
    this._pollTimer = null;
    /** @type {number|null} 応答を待っている登録の番号 */
    this._pendingId = null;
    /** @type {import('../codec/messages.js').Message[]} */
    this._queued = [];
    /** @type {Promise<void>|null} */
    this._resyncing = null;
    /** @type {Promise<void>|null} */
    this.ready = null;
  }

  /** 登録を始める。通知に未対応の機器では、定期読み取りに切り替える。 */
  async start() {
    try {
      await this._register(false);
      this.mode = 'event';
      this._drain();
    } catch (e) {
      if (!(e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND' && this._allowPoll)) throw e;
      const value = /** @type {boolean} */ (await this.channel.read());
      this.mode = 'poll';
      this.last = { value, deviceTime: null, eventNumber: null };
      this._schedulePoll();
    }
    this.device._shared.add(this);
  }

  /**
   * `INPUT_SUBSCRIBE` を新しい番号で送る。
   * @param {boolean} internal 復帰中の再登録か
   */
  async _register(internal) {
    const device = this.device;
    const { functionId, port } = this.channel;
    const id = nextSubscriptionId();
    // 応答の直後に届く通知を取りこぼさないよう、送る前に番号を登録しておく
    this._pendingId = id;
    this._queued = [];
    device._subs.set(id, this);
    let m;
    try {
      m = await device._request(
        CMD.INPUT_SUBSCRIBE,
        [...encodeInt('U14', functionId), port, ...encodeInt('U42', id)],
        { functionId, port },
        { internal },
      );
    } catch (e) {
      device._subs.delete(id);
      if (this._pendingId === id) this._pendingId = null;
      throw e;
    }
    if (this.subId !== null) device._subs.delete(this.subId);
    this.subId = id;
    this._pendingId = null;
    this.last = {
      value: m.value !== 0,
      deviceTime: /** @type {number} */ (m.deviceTime),
      eventNumber: /** @type {number} */ (m.eventNumber),
    };
  }

  /** 応答を待つ間に届いていた通知を処理する。 */
  _drain() {
    const queued = this._queued;
    this._queued = [];
    for (const m of queued) this._onEvent(m);
  }

  /** @param {import('../codec/messages.js').Message} m `INPUT_EVENT` */
  _onEvent(m) {
    if (this.ended) return;
    if (m.subscriptionId === this._pendingId) {
      this._queued.push(m);
      return;
    }
    if (m.subscriptionId !== this.subId || this.last.eventNumber === null) return;
    const expected = (this.last.eventNumber + 1) % U28_SPACE;
    if (m.eventNumber !== expected) {
      // 途中の通知が欠落した。登録し直して、応答の現在値を新しい基準にする
      this.resync(true, false);
      return;
    }
    const deviceTime = /** @type {number} */ (m.deviceTime);
    const elapsedUs = this.last.deviceTime === null ? null : deviceTimeDiff(deviceTime, this.last.deviceTime);
    this.last = { value: m.value !== 0, deviceTime, eventNumber: expected };
    this._emit({ value: this.last.value, deviceTime, eventNumber: expected, elapsedUs, resynced: false });
  }

  /**
   * 新しい番号で登録し直す。
   * @param {boolean} sameBoot デバイスが再起動していないか（経過時間を求められるか）
   * @param {boolean} internal 復帰中の再登録か
   * @returns {Promise<void>}
   */
  resync(sameBoot, internal) {
    if (this.ended || this.mode !== 'event') return Promise.resolve();
    if (this._resyncing) return this._resyncing;
    const previousTime = sameBoot ? this.last.deviceTime : null;
    // 古い番号の通知は、この時点から読み飛ばす
    if (this.subId !== null) {
      this.device._subs.delete(this.subId);
      this.subId = null;
    }
    this._resyncing = (async () => {
      try {
        await this._register(internal);
      } catch (e) {
        // 再起動が分かった場合は、復帰の手順が登録し直す
        if (!internal && e instanceof SLinkError && e.code === 'DEVICE_RESET') return;
        this._end('error', /** @type {Error} */ (e));
        return;
      }
      if (this.ended) return;
      const { value, deviceTime, eventNumber } = this.last;
      const elapsedUs =
        previousTime === null || deviceTime === null ? null : deviceTimeDiff(deviceTime, previousTime);
      this._emit({ value, deviceTime, eventNumber, elapsedUs, resynced: true });
      this._drain();
    })().finally(() => {
      this._resyncing = null;
    });
    return this._resyncing;
  }

  _schedulePoll() {
    const clock = this.device._clock;
    this._pollTimer = clock.setTimeout(async () => {
      this._pollTimer = null;
      if (this.ended) return;
      try {
        const value = /** @type {boolean} */ (await this.channel.read());
        if (this.ended) return;
        if (value !== this.last.value) {
          this.last = { value, deviceTime: null, eventNumber: null };
          this._emit({ value, deviceTime: null, eventNumber: null, elapsedUs: null, resynced: false });
        }
      } catch (e) {
        const fatal =
          e instanceof SLinkUsageError ||
          e instanceof SLinkDisconnectedError ||
          (e instanceof SLinkError &&
            ['ROLE_CONFLICT', 'BAD_PORT', 'UNSUPPORTED_FUNCTION_ID', 'CHANNEL_DISABLED'].includes(e.code));
        if (fatal) {
          this._end('error', /** @type {Error} */ (e));
          return;
        }
      }
      if (!this.ended) this._schedulePoll();
    }, this._pollMs);
  }

  /** @param {InputChange} change */
  _emit(change) {
    for (const handle of [...this.handles]) {
      if (handle.active) callListener(handle._listener, change);
    }
  }

  /**
   * @param {(change: InputChange) => void} listener
   * @returns {Subscription}
   */
  addHandle(listener) {
    const handle = new Subscription(this, listener);
    this.handles.add(handle);
    return handle;
  }

  /** @param {Subscription} handle */
  async removeHandle(handle) {
    this.handles.delete(handle);
    if (this.handles.size > 0 || this.ended) return;
    const { mode, subId } = this;
    this._end('unsubscribed');
    if (mode === 'event' && subId !== null) {
      const { functionId, port } = this.channel;
      try {
        await this.device._request(
          CMD.INPUT_UNSUBSCRIBE,
          [...encodeInt('U14', functionId), port, ...encodeInt('U42', subId)],
          { functionId, port },
        );
      } catch {
        // 解除に失敗しても、通信が途絶えればデバイス側で解除される
      }
    }
  }

  /**
   * 登録を終わらせる（デバイスには何も送らない）。
   * @param {string} reason `'unsubscribed'` / `'write'` / `'release'` / `'removed'` / `'disconnect'` / `'error'`
   * @param {Error} [error]
   */
  _end(reason, error) {
    if (this.ended) return;
    this.ended = true;
    if (this._pollTimer !== null) {
      this.device._clock.clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    if (this.subId !== null) this.device._subs.delete(this.subId);
    if (this._pendingId !== null) this.device._subs.delete(this._pendingId);
    this.device._shared.delete(this);
    if (this.channel._shared === this) this.channel._shared = null;
    const handles = [...this.handles];
    this.handles.clear();
    for (const handle of handles) {
      const wasActive = handle.active;
      handle.active = false;
      if (wasActive && reason !== 'unsubscribed') {
        handle.dispatchEvent(new SLinkEvent('end', { reason, error: error ?? null }));
      }
    }
  }
}
