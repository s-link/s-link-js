/** デバイスが返すエラーコード（規格書 5.14）。 */
export const ERROR_CODES = Object.freeze({
  0x01: 'BAD_REQUEST',
  0x02: 'UNSUPPORTED_FUNCTION_ID',
  0x03: 'BAD_PORT',
  0x04: 'NOT_PRESENT',
  0x05: 'MEASURE_FAILED',
  0x06: 'ROLE_CONFLICT',
  0x07: 'BUSY',
  0x08: 'DEVICE_RESET',
  0x09: 'UNSUPPORTED_COMMAND',
  0x0a: 'CANCELLED',
  0x0b: 'CHANNEL_DISABLED',
});

/** エラー名から番号を引く表。 */
export const ERROR_NUMBERS = Object.freeze(
  Object.fromEntries(Object.entries(ERROR_CODES).map(([n, name]) => [name, Number(n)])),
);

/** デバイスが `ERROR` を返したときの例外。 */
export class SLinkError extends Error {
  /**
   * @param {string} code エラー名（`'BAD_REQUEST'` など）。未知の番号は `'UNKNOWN_0x..'`
   * @param {{codeNumber?: number, command?: number, functionId?: number|null, port?: number|null}} [info]
   */
  constructor(code, info = {}) {
    super(`S-LiNK device error: ${code}`);
    this.name = 'SLinkError';
    this.code = code;
    this.codeNumber = info.codeNumber ?? ERROR_NUMBERS[code] ?? null;
    this.command = info.command ?? null;
    this.functionId = info.functionId ?? null;
    this.port = info.port ?? null;
    /** 時間を置いて送り直せば成功しうるか。 */
    this.retryable = code === 'BUSY';
  }
}

/** 期限までに応答がなかったときの例外。 */
export class SLinkTimeoutError extends Error {
  /** @param {number} command */
  constructor(command) {
    super(`S-LiNK request timed out (command 0x${command.toString(16).padStart(2, '0')})`);
    this.name = 'SLinkTimeoutError';
    this.command = command;
  }
}

/** 接続が切れた、または閉じたあとの操作で起きる例外。 */
export class SLinkDisconnectedError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(`S-LiNK device disconnected: ${reason}`);
    this.name = 'SLinkDisconnectedError';
    this.reason = reason;
  }
}

/** 送信前の検査で分かる、呼び出し側の誤り。 */
export class SLinkUsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'SLinkUsageError';
  }
}

/** デバイスの応答が仕様に合わず、処理を続けられないときの例外。 */
export class SLinkProtocolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'SLinkProtocolError';
  }
}
