// チャンネル：機能番号と割り当て先の組（規格書 3 章）。

import { CMD, decodeElectrical } from '../codec/messages.js';
import { encodeInt } from '../codec/integers.js';
import { decodeValue, decodeRaw, encodeValue } from '../functions/payload.js';
import { findFunction, MAX_VALUE_BYTES } from '../functions/models.js';
import { SharedSubscription } from './subscription.js';
import { Watcher } from './watcher.js';
import { SLinkError, SLinkUsageError } from '../errors.js';

export class Channel {
  /**
   * @param {import('./device.js').Device} device
   * @param {import('../connection/capability.js').Descriptor} descriptor
   * @param {string|null} status
   */
  constructor(device, descriptor, status) {
    this.device = device;
    /** 機能番号。 */
    this.functionId = descriptor.functionId;
    /** 割り当て先の番号。 */
    this.port = descriptor.port;
    /** 一覧から消えたチャンネルか。 */
    this.removed = false;
    /** @type {SharedSubscription|null} */
    this._shared = null;
    /** @type {import('../functions/table.generated.js').FunctionDef|null} */
    this._def = null;
    this._descriptor = descriptor;
    /**
     * `'unknown'` / `'available'` / `'absent'` / `'disabled'`。機器が未対応なら null。
     * @type {string|null}
     */
    this.status = status;
    this._update(descriptor, status);
  }

  /**
   * @param {import('../connection/capability.js').Descriptor} descriptor
   * @param {string|null} status
   */
  _update(descriptor, status) {
    this._def = findFunction(this.functionId, this.device.modelId);
    this._descriptor = descriptor;
    this.status = status;
  }

  /** 機能の識別子（`'TEMP'` など）。定義のない番号では null。 */
  get name() {
    return this._def?.name ?? null;
  }

  /** 表示名。定義のない番号では null。 */
  get displayName() {
    return this._def ? { ja: this._def.ja ?? this._def.name, en: this._def.en ?? this._def.name } : null;
  }

  /** 割り当て先の名前（`PORT_NAME`）。取得できなければ null。 */
  get portName() {
    return this.device._portNames.get(this.port) ?? null;
  }

  /** `'read'`（入力機能）または `'write'`（出力機能）。機能表と食い違うときは機能表を正とする。 */
  get access() {
    return this._def?.access ?? (this._descriptor.output ? 'write' : 'read');
  }

  /** 値の種別。定義のない番号では null。 */
  get kind() {
    return this._def?.kind ?? null;
  }

  /** 単位。`quantity` 以外と、定義のない番号では null。 */
  get unit() {
    return this._def?.unit ?? null;
  }

  /** 値 × 10^exponent が物理量。 */
  get exponent() {
    return this._descriptor.exponent;
  }

  /** A/D 変換の分解能。該当しなければ 0。 */
  get bits() {
    return this._descriptor.bits;
  }

  /** A/D 変換の基準電圧（mV）。該当しなければ 0。 */
  get referenceMv() {
    return this._descriptor.referenceMv;
  }

  /** `'builtin'`（内蔵）/ `'external'`（外付け）/ `'unknown'`。 */
  get placement() {
    return this._descriptor.placement;
  }

  /** 0 と最大値だけを受け付けるか。 */
  get onOffOnly() {
    return this._descriptor.onOffOnly;
  }

  /** 符号付きの欄に 0 以上だけを受け付けるか。 */
  get nonNegativeOnly() {
    return this._descriptor.nonNegativeOnly;
  }

  /** @param {'read'|'write'} access */
  _check(access) {
    if (this.removed) throw new SLinkUsageError('channel is no longer in the capability list');
    if (this.access !== access) {
      throw new SLinkUsageError(
        `${this.name ?? this.functionId} is ${this.access === 'read' ? 'an input' : 'an output'} channel`,
      );
    }
  }

  async _readBytes() {
    this._check('read');
    const { functionId, port } = this;
    const m = await this.device._request(CMD.READ, [...encodeInt('U14', functionId), port], {
      functionId,
      port,
    });
    return /** @type {Uint8Array} */ (m.data);
  }

  /**
   * 値を 1 つ読む。物理量は指数を適用した数値、`boolean` は true / false、
   * 欄が複数ある機能は欄の名前をキーにしたオブジェクトで返す。
   * 定義のない番号では `Uint8Array`（7 bit のデータバイト列）。
   * @returns {Promise<number|boolean|Record<string, number>|Uint8Array>}
   */
  async read() {
    const data = await this._readBytes();
    return this._def ? decodeValue(this._def, this.exponent, data) : Uint8Array.from(data);
  }

  /**
   * 換算前の整数を欄ごとに返す。定義のない番号では `Uint8Array`。
   * @returns {Promise<Record<string, number>|Uint8Array>}
   */
  async readRaw() {
    const data = await this._readBytes();
    return this._def ? decodeRaw(this._def, data) : Uint8Array.from(data);
  }

  /**
   * 値を書き込む。デバイスが `ACK` を返すと完了する。
   * @param {number|boolean|Record<string, number>|ArrayLike<number>} value
   */
  async write(value) {
    this._check('write');
    const { functionId, port } = this;
    let bytes;
    if (this._def) {
      bytes = encodeValue(this._def, this.exponent, value, { nonNegativeOnly: this.nonNegativeOnly });
    } else {
      const raw = /** @type {ArrayLike<number>} */ (value);
      if (raw === null || typeof raw !== 'object' || typeof raw.length !== 'number') {
        throw new SLinkUsageError('value for an undefined function must be an array of 7-bit bytes');
      }
      bytes = Array.from(raw);
      if (bytes.length > MAX_VALUE_BYTES || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 0x7f)) {
        throw new SLinkUsageError(`value must be at most ${MAX_VALUE_BYTES} bytes of 0–127`);
      }
    }
    // デバイスがリクエストを受け付けた時点（PENDING または ACK）で、割り当て先は出力状態になる
    let accepted = false;
    const accept = () => {
      if (accepted) return;
      accepted = true;
      this.device._portBecameOutput(port);
    };
    await this.device._request(CMD.WRITE, [...encodeInt('U14', functionId), port, ...bytes], {
      functionId,
      port,
      onPending: accept,
    });
    accept();
  }

  /** このチャンネルの割り当て先の駆動を止め、解放状態に戻す。 */
  release() {
    return this.device.release(this.port);
  }

  /**
   * 値の変化の通知を受け取る。対象は `boolean` の入力チャンネル。
   * 通知に未対応の機器では、定期的な読み取りに切り替える（`options.poll: false` で例外にする）。
   * @param {(change: import('./subscription.js').InputChange) => void} listener
   * @param {{poll?: boolean, pollIntervalMs?: number}} [options]
   * @returns {Promise<import('./subscription.js').Subscription>}
   */
  async subscribe(listener, options) {
    this._check('read');
    if (this.kind !== 'boolean') {
      throw new SLinkUsageError('only boolean input channels can be subscribed');
    }
    if (typeof listener !== 'function') throw new SLinkUsageError('listener must be a function');
    if (!this._shared) {
      const shared = new SharedSubscription(this, options);
      this._shared = shared;
      shared.ready = shared.start().catch((e) => {
        if (this._shared === shared) this._shared = null;
        throw e;
      });
    }
    const shared = this._shared;
    await shared.ready;
    if (shared.ended) throw new SLinkUsageError('subscription ended before it was ready');
    return shared.addHandle(listener);
  }

  /**
   * 最新値を持ち続ける。`boolean` では通知登録を、それ以外では定期的な読み取りを使う。
   * @param {{intervalMs?: number}} [options]
   * @returns {Watcher}
   */
  watch(options) {
    this._check('read');
    return new Watcher(this, options);
  }

  /**
   * 信号端子の電気特性（`CHANNEL_ELECTRICAL`）。機器が未対応なら null。
   * 返すキー: `inputMinMv` `inputMaxMv` `outputMinMv` `outputMaxMv` `sourceMaxMa` `sinkMaxMa`
   * `pullMv` `pullOhm`（機器が返した項目だけ）。
   * @returns {Promise<Record<string, number>|null>}
   */
  async electrical() {
    if (this.removed) throw new SLinkUsageError('channel is no longer in the capability list');
    const { functionId, port } = this;
    let m;
    try {
      m = await this.device._request(CMD.CHANNEL_ELECTRICAL, [...encodeInt('U14', functionId), port], {
        functionId,
        port,
      });
    } catch (e) {
      if (e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND') return null;
      throw e;
    }
    return decodeElectrical(/** @type {number} */ (m.fieldMask), /** @type {Uint8Array} */ (m.data)) ?? {};
  }

  /**
   * A/D 値を ADC 入力の電圧（mV）に直す。`bits` か `referenceMv` が 0 なら null。
   * @param {number} count
   */
  toMillivolts(count) {
    if (!this.bits || !this.referenceMv) return null;
    return (count * this.referenceMv) / (2 ** this.bits - 1);
  }
}
