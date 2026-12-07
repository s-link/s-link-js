// transaction_id の採番（規格書 9 章の 8、9、32）。

const SPACE = 16384; // U14

/** 期限切れの番号を再利用するまで空ける時間（ms）。 */
export const REUSE_DELAY_MS = 1000;

export class TransactionIds {
  /** @param {import('./clock.js').Clock} clock */
  constructor(clock) {
    this._clock = clock;
    this._last = -1;
    /** @type {Set<number>} */
    this._inUse = new Set();
    /** @type {Map<number, number>} 番号 → 再利用できる時刻 */
    this._quarantine = new Map();
  }

  /**
   * 前回の次から探し、応答待ちと再利用待ちの番号を飛ばして割り当てる。
   * @returns {number}
   */
  allocate() {
    const now = this._clock.now();
    for (let i = 1; i <= SPACE; i++) {
      const id = (this._last + i) % SPACE;
      if (this._inUse.has(id)) continue;
      const until = this._quarantine.get(id);
      if (until !== undefined) {
        if (until > now) continue;
        this._quarantine.delete(id);
      }
      this._last = id;
      this._inUse.add(id);
      return id;
    }
    throw new Error('no transaction_id available');
  }

  /** 応答を受け取った番号を返す。 @param {number} id */
  release(id) {
    this._inUse.delete(id);
  }

  /** 応答がなかった番号を返す。しばらく再利用しない。 @param {number} id */
  expire(id) {
    this._inUse.delete(id);
    this._quarantine.set(id, this._clock.now() + REUSE_DELAY_MS);
  }
}
