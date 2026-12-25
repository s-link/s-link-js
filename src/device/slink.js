// 機器の探索と管理（規格書 5.4、附属書 A・B）。

import { buildFrame } from '../codec/frame.js';
import { encodeInt } from '../codec/integers.js';
import { SysexReader } from '../codec/sysex-reader.js';
import { CMD, decodeDeviceMessage } from '../codec/messages.js';
import { systemClock, sleep, clockTicker, workerTicker } from '../connection/clock.js';
import { TransactionIds } from '../connection/transaction-ids.js';
import { createWebMidiPorts } from '../transport/web-midi.js';
import { defineModel } from '../functions/models.js';
import { Device } from './device.js';
import { SLinkEvent } from './events.js';
import { SLinkUsageError } from '../errors.js';

/** このライブラリが対応する最小の `version_minor`（規格書 版 0.4 以降）。 */
export const MIN_VERSION_MINOR = 2;

/**
 * @typedef {object} SLinkOptions
 * @property {import('../transport/types.js').PortProvider} [ports] 搬送の口。省くと Web MIDI を使う
 * @property {import('../connection/clock.js').Clock} [clock]
 * @property {import('../connection/clock.js').Ticker} [ticker] 維持送信の合図を出す仕組み
 * @property {(port: {id: string, name: string, type: 'input'|'output'}) => boolean} [filter]
 *   探索の対象にするポートを絞る。省くとすべてのポートが対象
 * @property {boolean} [autoDiscover] ポートが増えたときに自動で探索するか（既定 true。最初の `discover()` の後から働く）
 * @property {number[]} [rediscoverDelaysMs] 応答しなかったポートと、抜かれていないのに接続が切れたポートを
 *   探し直すまでの待ち時間（既定 [3000, 6000, 12000]。ポートごとに、この回数だけ探し直す。空の配列で探し直さない）
 * @property {number} [helloTimeoutMs] `HELLO` の応答を待つ時間（既定 1000）
 * @property {number} [helloRetries] `HELLO` の再送回数（既定 2）
 * @property {number} [responseMarginMs] 応答期限に足す余裕（既定 150）
 * @property {number} [maxInFlight] 同時に応答を待つリクエストの上限（既定 4）
 * @property {number} [keepaliveMs] 出力や通知登録を維持する間の、送信間隔の上限（既定 500）
 * @property {number} [statusPollMs] 維持するものがないときの `CHANNEL_STATUS` の間隔（既定 1000、0 で送らない）
 * @property {boolean} [portNames] 接続時に `PORT_NAME` を取得するか（既定 true）
 */

const DEFAULTS = {
  autoDiscover: true,
  rediscoverDelaysMs: [3000, 6000, 12000],
  helloTimeoutMs: 1000,
  helloRetries: 2,
  responseMarginMs: 150,
  maxInFlight: 4,
  keepaliveMs: 500,
  statusPollMs: 1000,
  tickMs: 250,
  portNames: true,
};

/**
 * イベント:
 * - `deviceconnected` — 機器が見つかり、使える状態になった。`detail: { device }`
 * - `devicedisconnected` — 機器との接続が切れた。`detail: { device }`
 * - `discovery` — 探索が 1 回終わった（自動の探索も含む）。`detail: { found, report }`。
 *   `report` は `lastReport` と同じもの
 */
export class SLink extends EventTarget {
  /**
   * 利用を開始する。`options.ports` を省くと、Web MIDI（SysEx の許可つき）を取得する。
   * @param {SLinkOptions} [options]
   * @returns {Promise<SLink>}
   */
  static async open(options = {}) {
    let ports = options.ports;
    if (!ports) {
      const nav = /** @type {any} */ (globalThis).navigator;
      if (typeof nav?.requestMIDIAccess !== 'function') {
        throw new SLinkUsageError('Web MIDI is not available; pass options.ports');
      }
      ports = createWebMidiPorts(await nav.requestMIDIAccess({ sysex: true }));
    }
    return new SLink(ports, options);
  }

  /** 非公式の機能番号（0x3E00–0x3EFF）の、機種別の定義を登録する。 */
  static defineModel = defineModel;

  /**
   * @param {import('../transport/types.js').PortProvider} ports
   * @param {SLinkOptions} [options]
   */
  constructor(ports, options = {}) {
    super();
    this._ports = ports;
    this._options = { ...DEFAULTS, ...options };
    this._clock = options.clock ?? systemClock;
    this._ticker =
      options.ticker ?? (options.clock ? null : workerTicker()) ?? clockTicker(this._clock);
    this._filter = options.filter ?? (() => true);
    /** @type {Device[]} */
    this._devices = [];
    this._discoveryIds = new TransactionIds(this._clock);
    /** @type {Promise<any>} */
    this._discovering = Promise.resolve();
    this._autoArmed = false;
    this._closed = false;
    /** @type {Set<string>} 探索済みで、まだ接続されているポート */
    this._probedInputs = new Set();
    /** @type {Set<string>} */
    this._probedOutputs = new Set();
    /** @type {Map<string, number>} 出力ポートの id → 探し直した回数 */
    this._rediscoverCounts = new Map();
    /** @type {any} 探し直しのタイマー。無ければ null */
    this._rediscoverTimer = null;
    /**
     * 直近の探索で接続しなかったポートとその理由。
     * `reason`: `'no-response'` / `'ambiguous'` / `'incompatible-version'` / `'send-failed'` / `'init-failed'`
     * @type {Array<{output: string, input?: string, reason: string, versionMinor?: number, error?: unknown}>}
     */
    this.lastReport = [];
    ports.onchange = () => this._onPortsChange();
  }

  /** 接続中のデバイス。 */
  get devices() {
    return [...this._devices];
  }

  /**
   * 機器を探す。まだ接続していないすべての MIDI 出力ポートから `HELLO` を送り、
   * 応答した機器を初期化して返す。応答のないポートがあると、最長で
   * `helloTimeoutMs × (helloRetries + 1)` かかる。
   * @returns {Promise<Device[]>} この呼び出しで新しく見つかったデバイス
   */
  discover() {
    if (this._closed) return Promise.reject(new SLinkUsageError('SLink is closed'));
    this._autoArmed = true;
    const run = this._discovering.then(() => this._discover());
    this._discovering = run.catch(() => {});
    return run;
  }

  async _discover() {
    const { helloTimeoutMs, helloRetries } = this._options;
    const usedInputs = new Set(this._devices.map((d) => d._input.id));
    const usedOutputs = new Set(this._devices.map((d) => d._output.id));
    let inputs = this._ports
      .inputs()
      .filter((p) => !usedInputs.has(p.id) && this._filter({ id: p.id, name: p.name, type: 'input' }));
    let outputs = this._ports
      .outputs()
      .filter((p) => !usedOutputs.has(p.id) && this._filter({ id: p.id, name: p.name, type: 'output' }));
    for (const p of inputs) this._probedInputs.add(p.id);
    for (const p of outputs) this._probedOutputs.add(p.id);

    /** @type {typeof this.lastReport} */
    const report = [];
    this.lastReport = report;
    /** @type {Device[]} */
    const found = [];

    /** @param {Array<{open: () => Promise<void>}>} ports */
    const openAll = async (ports) => {
      const results = await Promise.allSettled(ports.map((p) => p.open()));
      return ports.filter((_, i) => results[i].status === 'fulfilled');
    };
    inputs = /** @type {typeof inputs} */ (await openAll(inputs));
    outputs = /** @type {typeof outputs} */ (await openAll(outputs));

    /** @type {Map<number, import('../transport/types.js').OutputPort>} */
    const tidToOutput = new Map();
    /** @type {Map<number, Map<import('../transport/types.js').InputPort, import('../codec/messages.js').Message>>} */
    const responses = new Map();
    for (const input of inputs) {
      const reader = new SysexReader((frame) => {
        if (frame.command !== CMD.HELLO) return;
        const m = decodeDeviceMessage(frame.command, frame.payload);
        if (!m || !tidToOutput.has(/** @type {number} */ (m.transactionId))) return;
        const tid = /** @type {number} */ (m.transactionId);
        let byInput = responses.get(tid);
        if (!byInput) responses.set(tid, (byInput = new Map()));
        byInput.set(input, m);
      });
      input.ondata = (bytes) => reader.push(bytes);
    }

    const unresolved = new Set(outputs);
    /** @type {Set<import('../transport/types.js').InputPort>} */
    const pairedInputs = new Set();
    /** @type {Promise<void>[]} */
    const initializing = [];
    /** @type {string[]} あとで探し直す出力ポートの id */
    const retry = [];

    for (let round = 0; round <= helloRetries && unresolved.size > 0 && inputs.length > 0; round++) {
      for (const output of [...unresolved]) {
        // 探索全体で重ならない番号を使い、どの出力ポートへの応答かを見分ける
        const tid = this._discoveryIds.allocate();
        tidToOutput.set(tid, output);
        try {
          output.send(buildFrame(CMD.HELLO, encodeInt('U14', tid)));
        } catch (error) {
          unresolved.delete(output);
          retry.push(output.id);
          report.push({ output: output.name, reason: 'send-failed', error });
        }
      }
      await sleep(this._clock, helloTimeoutMs);

      // 出力ポートごとに、応答を受け取った入力ポートを集める
      /** @type {Map<import('../transport/types.js').OutputPort, Map<import('../transport/types.js').InputPort, import('../codec/messages.js').Message>>} */
      const byOutput = new Map();
      for (const [tid, byInput] of responses) {
        const output = /** @type {import('../transport/types.js').OutputPort} */ (tidToOutput.get(tid));
        if (!unresolved.has(output)) continue;
        let merged = byOutput.get(output);
        if (!merged) byOutput.set(output, (merged = new Map()));
        for (const [input, m] of byInput) merged.set(input, m);
      }
      /** @type {Map<import('../transport/types.js').InputPort, number>} */
      const inputUse = new Map();
      for (const merged of byOutput.values()) {
        for (const input of merged.keys()) inputUse.set(input, (inputUse.get(input) ?? 0) + 1);
      }
      for (const [output, merged] of byOutput) {
        unresolved.delete(output);
        const [[input, hello]] = [...merged];
        // 応答が複数の入力ポートに届いた、または 1 つの入力ポートに複数の出力ポートへの応答が
        // 届いた場合は、組を決められないので接続しない
        if (merged.size > 1 || (inputUse.get(input) ?? 0) > 1 || pairedInputs.has(input)) {
          report.push({ output: output.name, reason: 'ambiguous' });
          output.close().catch(() => {});
          continue;
        }
        pairedInputs.add(input);
        const versionMinor = /** @type {number} */ (hello.versionMinor);
        if (versionMinor < MIN_VERSION_MINOR) {
          // 対応していない旧版の機器には、それ以上リクエストを送らない
          report.push({ output: output.name, input: input.name, reason: 'incompatible-version', versionMinor });
          input.ondata = null;
          input.close().catch(() => {});
          output.close().catch(() => {});
          continue;
        }
        initializing.push(this._attach(input, output, hello, report, found, retry));
      }
    }

    for (const tid of tidToOutput.keys()) this._discoveryIds.expire(tid);
    for (const output of unresolved) {
      // `HELLO` を送って応答がなかったポートは、起動が遅いだけかもしれない
      if (inputs.length > 0) retry.push(output.id);
      report.push({ output: output.name, reason: 'no-response' });
      output.close().catch(() => {});
    }
    for (const input of inputs) {
      if (pairedInputs.has(input)) continue;
      input.ondata = null;
      input.close().catch(() => {});
    }
    await Promise.all(initializing);
    for (const device of found) this._rediscoverCounts.delete(device._output.id);
    this._scheduleRediscovery(retry);
    this.dispatchEvent(new SLinkEvent('discovery', { found: [...found], report: [...report] }));
    return found;
  }

  /**
   * @param {import('../transport/types.js').InputPort} input
   * @param {import('../transport/types.js').OutputPort} output
   * @param {import('../codec/messages.js').Message} hello
   * @param {typeof this.lastReport} report
   * @param {Device[]} found
   * @param {string[]} retry
   */
  async _attach(input, output, hello, report, found, retry) {
    const device = new Device({
      input,
      output,
      hello: {
        versionMinor: /** @type {number} */ (hello.versionMinor),
        functionTableRevision: /** @type {number} */ (hello.functionTableRevision),
      },
      clock: this._clock,
      ticker: this._ticker,
      options: this._options,
      onClosed: (d, reason) => this._forget(d, reason),
    });
    try {
      await device._initialize();
    } catch (error) {
      device._disconnect('init-failed');
      retry.push(output.id);
      report.push({ output: output.name, input: input.name, reason: 'init-failed', error });
      return;
    }
    if (this._closed) {
      await device.close();
      return;
    }
    this._devices.push(device);
    found.push(device);
    this.dispatchEvent(new SLinkEvent('deviceconnected', { device }));
  }

  /**
   * 応答しなかったポートを、しばらく待ってから探し直す。回数はポートごとに
   * `rediscoverDelaysMs` の長さまで。S-LiNK でない MIDI 機器に送り続けないための上限。
   * @param {string[]} outputIds
   */
  _scheduleRediscovery(outputIds) {
    if (this._closed || !this._autoArmed || !this._options.autoDiscover) return;
    if (this._rediscoverTimer !== null) return;
    const delays = this._options.rediscoverDelaysMs;
    let delay = Infinity;
    for (const id of new Set(outputIds)) {
      const count = this._rediscoverCounts.get(id) ?? 0;
      if (count >= delays.length) continue;
      delay = Math.min(delay, delays[count]);
      this._rediscoverCounts.set(id, count + 1);
    }
    if (delay === Infinity) return;
    this._rediscoverTimer = this._clock.setTimeout(() => {
      this._rediscoverTimer = null;
      if (!this._closed) this.discover().catch(() => {});
    }, delay);
  }

  /**
   * @param {Device} device
   * @param {string} reason
   */
  _forget(device, reason) {
    const i = this._devices.indexOf(device);
    if (i < 0) return;
    this._devices.splice(i, 1);
    if (reason !== 'unplugged' && reason !== 'closed') {
      // ポートは残っている。機器が戻ってくるかもしれないので、探し直す
      this._rediscoverCounts.delete(device._output.id);
      this._scheduleRediscovery([device._output.id]);
    }
    this.dispatchEvent(new SLinkEvent('devicedisconnected', { device }));
  }

  _onPortsChange() {
    if (this._closed) return;
    const inputs = new Set(this._ports.inputs().map((p) => p.id));
    const outputs = new Set(this._ports.outputs().map((p) => p.id));
    for (const device of [...this._devices]) {
      if (!inputs.has(device._input.id) || !outputs.has(device._output.id)) {
        device._disconnect('unplugged');
      }
    }
    for (const id of [...this._probedInputs]) if (!inputs.has(id)) this._probedInputs.delete(id);
    for (const id of [...this._probedOutputs]) if (!outputs.has(id)) this._probedOutputs.delete(id);
    for (const id of [...this._rediscoverCounts.keys()]) if (!outputs.has(id)) this._rediscoverCounts.delete(id);
    const fresh =
      [...inputs].some((id) => !this._probedInputs.has(id)) ||
      [...outputs].some((id) => !this._probedOutputs.has(id));
    if (fresh && this._autoArmed && this._options.autoDiscover) {
      this.discover().catch(() => {});
    }
  }

  /** すべてのデバイスを閉じる。 */
  async close() {
    if (this._closed) return;
    this._closed = true;
    this._ports.onchange = null;
    if (this._rediscoverTimer !== null) this._clock.clearTimeout(this._rediscoverTimer);
    this._rediscoverTimer = null;
    await this._discovering;
    await Promise.allSettled(this._devices.map((d) => d.close()));
  }
}
