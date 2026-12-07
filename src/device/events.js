/** 付加情報を `detail` に持つイベント。 */
export class SLinkEvent extends Event {
  /**
   * @param {string} type
   * @param {Record<string, any>} [detail]
   */
  constructor(type, detail = {}) {
    super(type);
    this.detail = detail;
  }
}

/**
 * 利用者の関数を呼ぶ。例外が出ても、ライブラリの処理は止めない。
 * @param {Function} fn
 * @param {any[]} args
 */
export function callListener(fn, ...args) {
  try {
    fn(...args);
  } catch (e) {
    console.error('s-link: listener threw', e);
  }
}
