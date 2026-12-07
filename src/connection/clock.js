// 時計とタイマーの口。試験では差し替える。

/**
 * @typedef {object} Clock
 * @property {() => number} now ミリ秒
 * @property {(fn: () => void, ms: number) => any} setTimeout
 * @property {(id: any) => void} clearTimeout
 */

/** @type {Clock} */
export const systemClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

/**
 * @param {Clock} clock
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(clock, ms) {
  return new Promise((resolve) => clock.setTimeout(resolve, ms));
}

/**
 * 一定間隔で合図を出す仕組み。
 * @typedef {(fn: () => void, intervalMs: number) => (() => void)} Ticker 戻り値は停止用の関数
 */

/**
 * 時計のタイマーで合図を出す。
 * @param {Clock} clock
 * @returns {Ticker}
 */
export function clockTicker(clock) {
  return (fn, intervalMs) => {
    let stopped = false;
    /** @type {any} */
    let id = null;
    const tick = () => {
      if (stopped) return;
      id = clock.setTimeout(tick, intervalMs);
      fn();
    };
    id = clock.setTimeout(tick, intervalMs);
    return () => {
      stopped = true;
      clock.clearTimeout(id);
    };
  };
}

/**
 * Web Worker の中のタイマーで合図を出す。
 * ブラウザーは非表示のタブのタイマーを間引くことがあるため、メインスレッドのタイマーを避ける。
 * Worker を作れない環境では null を返す。
 * @returns {Ticker|null}
 */
export function workerTicker() {
  if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') {
    return null;
  }
  return (fn, intervalMs) => {
    const source = 'let t;onmessage=e=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}';
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    /** @type {Worker|null} */
    let worker = null;
    /** @type {any} */
    let fallback = null;
    try {
      worker = new Worker(url);
      worker.onmessage = () => fn();
      worker.onerror = () => {
        // Worker が動かなければ通常のタイマーに切り替える
        if (fallback === null) fallback = setInterval(fn, intervalMs);
      };
      worker.postMessage(intervalMs);
    } catch {
      fallback = setInterval(fn, intervalMs);
    }
    return () => {
      if (worker) worker.terminate();
      if (fallback !== null) clearInterval(fallback);
      URL.revokeObjectURL(url);
    };
  };
}
