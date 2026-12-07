// 最新値を持ち続ける仕組み。同期的に値を返す必要がある利用者のためのもの。

import { sleep } from '../connection/clock.js';
import { SLinkEvent } from './events.js';
import { SLinkUsageError, SLinkDisconnectedError } from '../errors.js';

/**
 * `watch()` が返すオブジェクト。
 * イベント: `value`（読めた）、`error`（読めなかった）、`end`（止まった）。
 */
export class Watcher extends EventTarget {
  /**
   * @param {import('./channel.js').Channel} channel
   * @param {{intervalMs?: number}} [options]
   */
  constructor(channel, options = {}) {
    super();
    this.channel = channel;
    /** 直近に読めた値。まだ読めていなければ undefined。 */
    this.latest = /** @type {any} */ (undefined);
    /** 直近の読み取りが失敗していれば、その例外。 */
    this.error = /** @type {Error|null} */ (null);
    this.stopped = false;
    this._intervalMs = options.intervalMs ?? 100;
    /** @type {import('./subscription.js').Subscription|null} */
    this._subscription = null;
    channel.device._watchers.add(this);
    this._run();
  }

  async _run() {
    const channel = this.channel;
    if (channel.kind === 'boolean') {
      try {
        const subscription = await channel.subscribe((change) => this._set(change.value));
        if (this.stopped) {
          await subscription.unsubscribe();
          return;
        }
        this._subscription = subscription;
        subscription.addEventListener('end', (event) => {
          const { reason, error } = /** @type {SLinkEvent} */ (event).detail;
          this._stop(error ?? new SLinkUsageError(`subscription ended: ${reason}`));
        });
        this._set(subscription.initial.value);
        return;
      } catch {
        // 通知登録ができなければ、下の定期読み取りを使う
      }
    }
    const clock = channel.device._clock;
    while (!this.stopped) {
      try {
        const value = await channel.read();
        if (this.stopped) return;
        this._set(value);
      } catch (e) {
        if (this.stopped) return;
        this.error = /** @type {Error} */ (e);
        this.dispatchEvent(new SLinkEvent('error', { error: e }));
        if (e instanceof SLinkUsageError || e instanceof SLinkDisconnectedError) {
          this._stop(/** @type {Error} */ (e));
          return;
        }
      }
      await sleep(clock, this._intervalMs);
    }
  }

  /** @param {any} value */
  _set(value) {
    if (this.stopped) return;
    this.latest = value;
    this.error = null;
    this.dispatchEvent(new SLinkEvent('value', { value }));
  }

  /** @param {Error|null} error */
  _stop(error) {
    if (this.stopped) return;
    this.stopped = true;
    if (error) this.error = error;
    this.channel.device._watchers.delete(this);
    const subscription = this._subscription;
    this._subscription = null;
    if (subscription) subscription.unsubscribe().catch(() => {});
    this.dispatchEvent(new SLinkEvent('end', { error }));
  }

  /** 読み取りをやめる。 */
  stop() {
    this._stop(null);
  }
}
