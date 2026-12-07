// 搬送の口。Web MIDI とシミュレーターがこの形に合わせる。
// 「入力」「出力」はホスト側の MIDI ポートから見た向き（出力から送り、入力で受け取る）。

/**
 * @typedef {object} InputPort
 * @property {string} id
 * @property {string} name
 * @property {() => Promise<void>} open
 * @property {() => Promise<void>} close
 * @property {((bytes: Uint8Array) => void)|null} ondata 受信したバイト列。区切りは SysEx の境界とは限らない
 */

/**
 * @typedef {object} OutputPort
 * @property {string} id
 * @property {string} name
 * @property {() => Promise<void>} open
 * @property {() => Promise<void>} close
 * @property {(bytes: Uint8Array) => void} send
 */

/**
 * @typedef {object} PortProvider
 * @property {() => InputPort[]} inputs いま接続されている入力ポート
 * @property {() => OutputPort[]} outputs いま接続されている出力ポート
 * @property {(() => void)|null} onchange ポートが増減した
 */

export {};
