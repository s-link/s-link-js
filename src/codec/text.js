// 文字列型の符号化と復元（規格書 4.3）。

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/**
 * ASCII：表示可能な文字（0x20–0x7E）を 1 文字 1 byte で送る。
 * @param {string} text
 * @returns {number[]}
 */
export function encodeAscii(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {
      throw new RangeError(`not a printable ASCII character at ${i}`);
    }
    out.push(c);
  }
  return out;
}

/**
 * @param {ArrayLike<number>} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {string|null} 表示可能な ASCII 以外を含むときは null
 */
export function decodeAscii(bytes, start = 0, end = bytes.length) {
  let s = '';
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    if (c < 0x20 || c > 0x7e) return null;
    s += String.fromCharCode(c);
  }
  return s;
}

/**
 * TEXT：UTF-8 の各 byte を下位 4 bit、上位 4 bit の順に 2 byte で送る。
 * @param {string} text
 * @returns {number[]}
 */
export function encodeText(text) {
  const out = [];
  for (const b of utf8Encoder.encode(text)) {
    out.push(b & 0x0f, (b >> 4) & 0x0f);
  }
  return out;
}

/**
 * @param {ArrayLike<number>} bytes
 * @param {number} [start]
 * @param {number} [end]
 * @returns {string|null} 長さが奇数、または 4 bit を超える値を含むときは null
 */
export function decodeText(bytes, start = 0, end = bytes.length) {
  const n = end - start;
  if (n % 2 !== 0) return null;
  const raw = new Uint8Array(n / 2);
  for (let i = 0; i < raw.length; i++) {
    const lo = bytes[start + 2 * i];
    const hi = bytes[start + 2 * i + 1];
    if (lo > 0x0f || hi > 0x0f) return null;
    raw[i] = lo | (hi << 4);
  }
  return utf8Decoder.decode(raw);
}
