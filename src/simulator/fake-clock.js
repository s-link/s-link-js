// 試験用の時計。時間を手で進められるので、秒単位の手順も待たずに試験できる。

const flush = () =>
  new Promise((resolve) => (typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0)));

/**
 * @param {number} [start] 開始時刻（ms）
 * @returns {import('../connection/clock.js').Clock & {advance: (ms: number) => Promise<void>}}
 */
export function createFakeClock(start = 1_700_000_000_000) {
  let now = start;
  let sequence = 0;
  /** @type {Map<number, {at: number, fn: () => void}>} */
  const timers = new Map();

  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++sequence;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /**
     * 時間を進める。期限の来たタイマーを順に実行し、その都度、待っている処理を先に進める。
     * @param {number} ms
     */
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        await flush();
        let nextId = null;
        let nextAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < nextAt) {
            nextId = id;
            nextAt = timer.at;
          }
        }
        if (nextId === null) break;
        const timer = /** @type {{at: number, fn: () => void}} */ (timers.get(nextId));
        timers.delete(nextId);
        now = Math.max(now, timer.at);
        timer.fn();
      }
      now = target;
      await flush();
    },
  };
}
