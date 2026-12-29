// 1 台のデバイス。チャンネル一覧、維持送信、再起動からの復帰を受け持つ。

import { CMD, NO_PORT } from '../codec/messages.js';
import { encodeInt } from '../codec/integers.js';
import { decodeStatuses } from '../codec/messages.js';
import { Connection } from '../connection/connection.js';
import { loadCapabilities } from '../connection/capability.js';
import { findOfficialByName, findFunction } from '../functions/models.js';
import { Channel } from './channel.js';
import { SLinkEvent } from './events.js';
import {
  SLinkError,
  SLinkTimeoutError,
  SLinkDisconnectedError,
  SLinkUsageError,
} from '../errors.js';

/** デバイスが出力と通知登録を手放すまでの時間（規格書 9 章の 29）。 */
const DEVICE_WATCHDOG_MS = 2000;
const RECOVERY_ATTEMPTS = 3;
const TIMEOUTS_BEFORE_DISCONNECT = 3;

/**
 * @typedef {object} DeviceOptions
 * @property {number} responseMarginMs
 * @property {number} maxInFlight
 * @property {number} keepaliveMs 維持が必要な間の、送信間隔の上限
 * @property {number} statusPollMs 何も維持していないときの `CHANNEL_STATUS` の間隔。0 で送らない
 * @property {number} tickMs
 * @property {boolean} portNames 接続時に `PORT_NAME` を取得するか
 */

/**
 * イベント:
 * - `channelschange` — 一覧が変わった。`detail: { added, removed }`
 * - `statuschange` — 利用状況が変わった。`detail: { channels }`
 * - `reset` — デバイスが再起動し、復帰した。`detail: { lostOutputs }`（解放された port の一覧）
 * - `outputslost` — 維持送信が間に合わず、出力が解放されたとみなした。`detail: { ports }`
 * - `disconnect` — 接続が切れた。`detail: { reason }`
 */
export class Device extends EventTarget {
  /**
   * @param {object} init
   * @param {import('../transport/types.js').InputPort} init.input
   * @param {import('../transport/types.js').OutputPort} init.output
   * @param {{versionMinor: number, functionTableRevision: number}} init.hello
   * @param {import('../connection/clock.js').Clock} init.clock
   * @param {import('../connection/clock.js').Ticker} init.ticker
   * @param {DeviceOptions} init.options
   * @param {(device: Device, reason: string) => void} init.onClosed
   */
  constructor({ input, output, hello, clock, ticker, options, onClosed }) {
    super();
    this._input = input;
    this._output = output;
    this._clock = clock;
    this._ticker = ticker;
    this._options = options;
    this._onClosed = onClosed;

    /** `HELLO` の応答の値。 */
    this.versionMinor = hello.versionMinor;
    this.functionTableRevision = hello.functionTableRevision;
    /** 機種の識別子。機器が未対応なら null。 */
    this.modelId = /** @type {string|null} */ (null);
    /** 個体の識別子。機器が未対応なら null。 */
    this.deviceId = /** @type {string|null} */ (null);
    /** ファームウェアの版。機器が未対応なら null。 */
    this.firmwareVersion = /** @type {string|null} */ (null);
    /** @type {'connecting'|'ready'|'recovering'|'closed'} */
    this.state = 'connecting';

    /** @type {Channel[]} */
    this._channels = [];
    /** @type {Map<string, Channel>} */
    this._byKey = new Map();
    this._statusSupported = false;
    /** @type {number|null} */
    this._revision = null;
    /** @type {Map<number, string|null>} */
    this._portNames = new Map();
    /** @type {boolean|null} */
    this._portNameSupported = options.portNames ? null : false;

    /** @type {Set<number>} 出力状態の割り当て先 */
    this._held = new Set();
    /** @type {Map<number, import('./subscription.js').SharedSubscription>} 登録番号 → 登録 */
    this._subs = new Map();
    /** @type {Set<import('./subscription.js').SharedSubscription>} */
    this._shared = new Set();
    /** @type {Set<import('./watcher.js').Watcher>} */
    this._watchers = new Set();

    this._lastStatusAt = 0;
    this._probing = false;
    /** @type {Promise<void>|null} */
    this._reloading = null;
    /** @type {Promise<void>|null} */
    this._recovery = null;
    /** @type {(() => void)|null} */
    this._stopTicker = null;

    this._conn = new Connection({
      input,
      output,
      clock,
      responseMarginMs: options.responseMarginMs,
      maxInFlight: options.maxInFlight,
      onEvent: (m) => this._subs.get(/** @type {number} */ (m.subscriptionId))?._onEvent(m),
      onSendError: () => this._disconnect('send-failed'),
    });
  }

  /** MIDI ポートの名前。 */
  get inputName() {
    return this._input.name;
  }

  get outputName() {
    return this._output.name;
  }

  /** チャンネルの一覧（`CAPABILITY` の順）。 */
  get channels() {
    return [...this._channels];
  }

  /** 機器が `CHANNEL_STATUS` に対応しているか。 */
  get statusSupported() {
    return this._statusSupported;
  }

  /** 出力状態として記録している割り当て先。 */
  get heldPorts() {
    return [...this._held];
  }

  /** 通信の診断用の件数。 */
  get stats() {
    return { ...this._conn.stats, reader: { ...this._conn.readerStats } };
  }

  // ---- チャンネルの取得 -------------------------------------------------

  /**
   * 該当するチャンネルをすべて返す。
   * @param {string|number} nameOrId 機能の識別子（`'TEMP'`）または機能番号
   * @returns {Channel[]}
   */
  channelsOf(nameOrId) {
    if (typeof nameOrId === 'number') {
      return this._channels.filter((c) => c.functionId === nameOrId);
    }
    return this._channels.filter((c) => c.name === nameOrId);
  }

  /**
   * チャンネルを 1 つ返す。該当がないとき、`port` を省いて複数該当するときは例外。
   * @param {string|number} nameOrId
   * @param {number} [port]
   * @returns {Channel}
   */
  channel(nameOrId, port) {
    let found = this.channelsOf(nameOrId);
    if (port !== undefined) found = found.filter((c) => c.port === port);
    const label = port === undefined ? `${nameOrId}` : `${nameOrId} on port ${port}`;
    if (found.length === 0) {
      const known = typeof nameOrId === 'number'
        ? findFunction(nameOrId, this.modelId)
        : findOfficialByName(nameOrId) ?? this._channels.find((c) => c.name === nameOrId);
      throw new SLinkUsageError(
        known ? `this device has no channel ${label}` : `unknown function: ${nameOrId}`,
      );
    }
    if (found.length > 1) {
      throw new SLinkUsageError(
        `${label} matches ${found.length} channels (ports ${found.map((c) => c.port).join(', ')}); specify the port`,
      );
    }
    return found[0];
  }

  // ---- 割り当て先の操作 ---------------------------------------------------

  /**
   * 割り当て先の駆動を止め、解放状態に戻す（`PORT_RELEASE`）。
   * @param {number} port
   */
  async release(port) {
    if (!Number.isInteger(port) || port < 0 || port >= NO_PORT) {
      throw new SLinkUsageError(`port must be an integer from 0 to ${NO_PORT - 1}: ${port}`);
    }
    await this._request(CMD.PORT_RELEASE, [port], { port });
    this._portReleased(port);
  }

  /** 出力状態として記録している割り当て先をすべて解放する。 */
  async releaseAll() {
    for (const port of [...this._held]) await this.release(port);
  }

  /** @param {number} port */
  _portBecameOutput(port) {
    this._held.add(port);
    // デバイスは、同じ割り当て先の通知登録を解除する
    this._endSubscriptionsOnPort(port, 'write');
  }

  /** @param {number} port */
  _portReleased(port) {
    this._held.delete(port);
    this._endSubscriptionsOnPort(port, 'release');
  }

  /**
   * @param {number} port
   * @param {string} reason
   */
  _endSubscriptionsOnPort(port, reason) {
    for (const shared of [...this._shared]) {
      if (shared.channel.port === port) shared._end(reason);
    }
  }

  // ---- リクエスト -----------------------------------------------------------

  /**
   * @param {number} command
   * @param {number[]} [body]
   * @param {import('../connection/connection.js').RequestMeta} [meta]
   * @param {{internal?: boolean}} [how] `internal`: 初期化・復帰の手順の中から送る
   * @returns {Promise<import('../codec/messages.js').Message>}
   */
  async _request(command, body = [], meta = {}, { internal = false } = {}) {
    if (!internal) {
      // 復帰中は、終わるまで待ってから送る
      while (this._recovery) await this._recovery.catch(() => {});
    }
    if (this.state === 'closed') throw new SLinkDisconnectedError('closed');
    try {
      return await this._conn.request(command, body, meta);
    } catch (e) {
      if (!internal && e instanceof SLinkError && e.code === 'DEVICE_RESET') this._beginRecovery();
      throw e;
    }
  }

  // ---- 初期化 ---------------------------------------------------------------

  async _initialize() {
    await this._loadInfo();
    await this._reloadChannels(true);
    this.state = 'ready';
    this._stopTicker = this._ticker(() => this._tick(), this._options.tickMs);
  }

  async _loadInfo() {
    /** @param {number} command */
    const text = async (command) => {
      try {
        return (await this._request(command, [], {}, { internal: true })).text ?? null;
      } catch (e) {
        // 任意コマンド。未対応でも接続手順は続ける
        if (e instanceof SLinkError && e.code === 'UNSUPPORTED_COMMAND') return null;
        throw e;
      }
    };
    this.modelId = await text(CMD.MODEL_ID);
    this.deviceId = await text(CMD.DEVICE_ID);
    this.firmwareVersion = await text(CMD.FIRMWARE_VERSION);
  }

  /**
   * チャンネル一覧と利用状況を取り直す。
   * @param {boolean} [initial] 接続時の最初の取得か（イベントを出さない）
   * @returns {Promise<void>}
   */
  _reloadChannels(initial = false) {
    if (this._reloading) return this._reloading;
    this._reloading = this._doReload(initial).finally(() => {
      this._reloading = null;
    });
    return this._reloading;
  }

  /** @param {boolean} initial */
  async _doReload(initial) {
    const result = await loadCapabilities(
      (command, body) => this._request(command, body, {}, { internal: true }),
      this._clock,
    );
    this._statusSupported = result.statusSupported;
    this._revision = result.revision;
    this._lastStatusAt = this._clock.now();

    /** @type {Channel[]} */
    const list = [];
    /** @type {Channel[]} */
    const added = [];
    /** @type {Channel[]} */
    const statusChanged = [];
    const seen = new Set();
    result.descriptors.forEach((d, i) => {
      const key = `${d.functionId}:${d.port}`;
      if (seen.has(key)) return;
      seen.add(key);
      const status = result.statuses ? result.statuses[i] : null;
      let channel = this._byKey.get(key);
      if (channel) {
        if (channel.status !== status) statusChanged.push(channel);
        channel._update(d, status);
      } else {
        channel = new Channel(this, d, status);
        this._byKey.set(key, channel);
        added.push(channel);
      }
      list.push(channel);
    });
    const removed = this._channels.filter((c) => !seen.has(`${c.functionId}:${c.port}`));
    for (const channel of removed) {
      channel.removed = true;
      this._byKey.delete(`${channel.functionId}:${channel.port}`);
      channel._shared?._end('removed');
    }
    this._channels = list;

    await this._loadPortNames();

    if (!initial) {
      if (added.length > 0 || removed.length > 0) {
        this.dispatchEvent(new SLinkEvent('channelschange', { added, removed }));
      }
      if (statusChanged.length > 0) {
        this.dispatchEvent(new SLinkEvent('statuschange', { channels: statusChanged }));
      }
    }
  }

  /** まだ名前を取得していない割り当て先について `PORT_NAME` を送る。 */
  async _loadPortNames() {
    if (this._portNameSupported === false) return;
    const ports = [...new Set(this._channels.map((c) => c.port))].filter((p) => !this._portNames.has(p));
    for (const port of ports) {
      try {
        const m = await this._request(CMD.PORT_NAME, [port], { port }, { internal: true });
        this._portNameSupported = true;
        this._portNames.set(port, m.text ? m.text : null);
      } catch (e) {
        if (!(e instanceof SLinkError)) throw e;
        if (e.code === 'UNSUPPORTED_COMMAND') {
          this._portNameSupported = false;
          return;
        }
        if (e.code === 'DEVICE_RESET') throw e;
        this._portNames.set(port, null);
      }
    }
  }

  /** チャンネル一覧と利用状況を取り直す。 */
  async refresh() {
    while (this._recovery) await this._recovery.catch(() => {});
    if (this.state === 'closed') throw new SLinkDisconnectedError('closed');
    try {
      await this._detectReset();
      await this._reloadChannels();
    } catch (e) {
      if (e instanceof SLinkError && e.code === 'DEVICE_RESET') {
        this._beginRecovery();
        if (this._recovery) await this._recovery;
        return;
      }
      throw e;
    }
  }

  /**
   * 再起動していれば `DEVICE_RESET` の例外にする。
   * 一覧の取り直しは `CAPABILITY`（index 0）から始まり、デバイスはこれに正常に応答した時点で
   * `DEVICE_RESET` を返さなくなる（規格書 5.14.2）。その前に、再起動を検出できるリクエストを送る。
   */
  async _detectReset() {
    const internal = { internal: true };
    if (this._statusSupported) {
      await this._request(CMD.CHANNEL_STATUS, [], {}, internal);
      return;
    }
    // `CHANNEL_STATUS` のない機器では、出力中でない入力チャンネルを 1 つ読む
    const channel = this._channels.find((c) => c.access === 'read' && !c.removed && !this._held.has(c.port));
    if (!channel) return;
    try {
      const { functionId, port } = channel;
      await this._request(CMD.READ, [...encodeInt('U14', functionId), port], { functionId, port }, internal);
    } catch (e) {
      // 読めない理由がほかにあっても、取り直しは続ける
      if (!(e instanceof SLinkError) || e.code === 'DEVICE_RESET') throw e;
    }
  }

  // ---- 定期問い合わせ（維持送信） ----------------------------------------

  /** 通知登録（`INPUT_EVENT` を使うもの）があるか。 */
  _hasEventSubscriptions() {
    for (const shared of this._shared) if (shared.mode === 'event') return true;
    return false;
  }

  _tick() {
    if (this.state !== 'ready') return;
    const now = this._clock.now();
    const since = now - (this._conn.lastSendAt ?? now);
    const maintaining = this._held.size > 0 || this._hasEventSubscriptions();

    if (maintaining && since >= DEVICE_WATCHDOG_MS) {
      // 送信の間隔が空きすぎた。デバイスは出力を解放し、通知登録を解除している
      this._handleOutputsLost();
      return;
    }
    if (maintaining || this._conn.pendingCount > 0) {
      if (since >= this._options.keepaliveMs) this._probe();
      return;
    }
    if (
      this._statusSupported &&
      this._options.statusPollMs > 0 &&
      now - this._lastStatusAt >= this._options.statusPollMs
    ) {
      this._probe();
    }
  }

  /**
   * 維持のためのリクエストを 1 つ送る。
   * 再起動を検出できるものを優先する（`KEEPALIVE` は再起動後も正常に応答するため）。
   *
   * 呼ばれたら、必ず何か 1 つ送る（規格書 8 章、9 章の 30。`PENDING` で待つ間も同じ）。
   * - 維持のためのリクエストは `urgent` で送り、応答待ちの数の上限（`maxInFlight`）で止められないようにする
   * - 前の維持用リクエストの応答をまだ待っている間（`PENDING` で待たされている、など）は、`KEEPALIVE` を送る
   */
  async _probe() {
    const urgent = { urgent: true };
    try {
      if (this._probing) {
        await this._request(CMD.KEEPALIVE, [], urgent);
        return;
      }
      this._probing = true;
      try {
        if (this._statusSupported) {
          this._lastStatusAt = this._clock.now();
          const m = await this._request(CMD.CHANNEL_STATUS, [], urgent);
          await this._applyStatus(m);
        } else {
          const subscribed = [...this._shared].find((s) => s.mode === 'event');
          if (subscribed) {
            const { functionId, port } = subscribed.channel;
            await this._request(CMD.READ, [...encodeInt('U14', functionId), port], { functionId, port, ...urgent });
          } else {
            await this._request(CMD.KEEPALIVE, [], urgent);
          }
        }
      } finally {
        this._probing = false;
      }
    } catch (e) {
      if (e instanceof SLinkTimeoutError && this._conn.consecutiveTimeouts >= TIMEOUTS_BEFORE_DISCONNECT) {
        this._disconnect('timeout');
      }
      // ほかの失敗は次の回に任せる（DEVICE_RESET は _request が復帰を始めている）
    }
  }

  /** @param {import('../codec/messages.js').Message} m `CHANNEL_STATUS` の応答 */
  async _applyStatus(m) {
    if (m.capabilityRevision !== this._revision || m.total !== this._channels.length) {
      await this._reloadChannels();
      return;
    }
    const statuses = decodeStatuses(/** @type {Uint8Array} */ (m.data), this._channels.length);
    if (statuses === null) return;
    /** @type {Channel[]} */
    const changed = [];
    this._channels.forEach((channel, i) => {
      if (channel.status !== statuses[i]) {
        channel.status = statuses[i];
        changed.push(channel);
      }
    });
    if (changed.length > 0) {
      this.dispatchEvent(new SLinkEvent('statuschange', { channels: changed }));
    }
  }

  _handleOutputsLost() {
    const ports = [...this._held];
    this._held.clear();
    for (const shared of [...this._shared]) shared.resync(true, false);
    if (this._shared.size === 0 && ports.length === 0) return;
    // 次の合図でまた「空きすぎ」と判定しないよう、何か 1 つ送っておく
    this._probe();
    this.dispatchEvent(new SLinkEvent('outputslost', { ports }));
  }

  // ---- 再起動からの復帰 -----------------------------------------------------

  _beginRecovery() {
    if (this._recovery || this.state === 'closed') return;
    this.state = 'recovering';
    this._recovery = this._recover().finally(() => {
      this._recovery = null;
    });
    this._recovery.catch(() => {});
  }

  async _recover() {
    // 再起動前のリクエストに応答は来ない
    this._conn.failAll(new SLinkError('DEVICE_RESET'));
    /** @type {unknown} */
    let failure = null;
    for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt++) {
      try {
        const hello = await this._request(CMD.HELLO, [], {}, { internal: true });
        this.versionMinor = /** @type {number} */ (hello.versionMinor);
        this.functionTableRevision = /** @type {number} */ (hello.functionTableRevision);
        await this._loadInfo();
        await this._reloadChannels();
        failure = null;
        break;
      } catch (e) {
        failure = e;
        if (this.state === 'closed') throw e;
      }
    }
    if (failure) {
      this._disconnect('recovery-failed');
      throw failure;
    }
    const lostOutputs = [...this._held];
    this._held.clear();
    await Promise.all([...this._shared].map((shared) => shared.resync(false, true)));
    if (/** @type {string} */ (this.state) === 'closed') return;
    this.state = 'ready';
    this.dispatchEvent(new SLinkEvent('reset', { lostOutputs }));
  }

  // ---- 終了 -----------------------------------------------------------------

  /**
   * 接続が切れたときの後始末。デバイスには何も送らない。
   * @param {string} reason
   */
  _disconnect(reason) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this._stopTicker?.();
    this._stopTicker = null;
    const error = new SLinkDisconnectedError(reason);
    this._conn.close(error);
    for (const shared of [...this._shared]) shared._end('disconnect', error);
    for (const watcher of [...this._watchers]) watcher._stop(error);
    this._held.clear();
    this._subs.clear();
    this._onClosed(this, reason);
    this._input.close().catch(() => {});
    this._output.close().catch(() => {});
    this.dispatchEvent(new SLinkEvent('disconnect', { reason }));
  }

  /**
   * 出力中の割り当て先を解放し、通知登録を解除して接続を閉じる。
   */
  async close() {
    if (this.state === 'closed') return;
    if (this.state === 'ready') {
      for (const watcher of [...this._watchers]) watcher._stop(null);
      const tasks = [];
      for (const shared of [...this._shared]) {
        for (const handle of [...shared.handles]) tasks.push(handle.unsubscribe());
      }
      for (const port of [...this._held]) tasks.push(this.release(port));
      await Promise.allSettled(tasks);
    }
    this._disconnect('closed');
  }
}
