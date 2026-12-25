// 応答の照合と番号の管理（規格書 5.1.1、9 章の 8・9・32）
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../src/connection/connection.js';
import { TransactionIds } from '../src/connection/transaction-ids.js';
import { buildFrame } from '../src/codec/frame.js';
import { encodeInt, decodeInt } from '../src/codec/integers.js';
import { CMD } from '../src/codec/messages.js';
import { SLinkError, SLinkTimeoutError } from '../src/s-link.js';
import { createFakeClock } from '../src/simulator/index.js';

function setup() {
  const clock = createFakeClock();
  const sent = [];
  const input = { id: 'in', name: 'in', open: async () => {}, close: async () => {}, ondata: null };
  const output = { id: 'out', name: 'out', open: async () => {}, close: async () => {}, send: (b) => sent.push(b) };
  const events = [];
  const conn = new Connection({ input, output, clock, onEvent: (m) => events.push(m) });
  const tidOf = (i) => decodeInt('U14', sent[i], 7);
  const receive = (command, payload) => input.ondata(buildFrame(command, payload));
  return { clock, conn, sent, events, tidOf, receive };
}

const TEMP = 0x0304;
const readBody = (fid, port) => [...encodeInt('U14', fid), port];

test('対応しない応答は破棄し、正しい応答を待ち続ける', async () => {
  const { conn, tidOf, receive } = setup();
  const reading = conn.request(CMD.READ, readBody(TEMP, 2), { functionId: TEMP, port: 2 });
  const tid = encodeInt('U14', tidOf(0));
  let settled = false;
  reading.then(() => { settled = true; }, () => { settled = true; });

  receive(CMD.READ, [...encodeInt('U14', tidOf(0) + 1), ...readBody(TEMP, 2), 1, 0, 0, 0]); // 番号が違う
  receive(CMD.READ, [...tid, ...readBody(0x0305, 2), 1, 0]);                                  // 機能番号が違う
  receive(CMD.READ, [...tid, ...readBody(TEMP, 3), 1, 0, 0, 0]);                              // port が違う
  receive(CMD.ACK, [...tid, CMD.READ, ...readBody(TEMP, 2)]);                                 // READ に ACK は返らない
  receive(CMD.ERROR, [...tid, CMD.WRITE, ...readBody(TEMP, 2), 0x01]);                        // 別のコマンドへのエラー
  receive(CMD.CAPABILITY, [...tid, 0, 0, 8]);                                                 // コマンドが違う
  receive(CMD.READ, [...tid, 4]);                                                             // 短すぎる
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(conn.stats.discarded, 7);

  receive(CMD.READ, [...tid, ...readBody(TEMP, 2), 0x2e, 0x12, 0, 0]);
  const m = await reading;
  assert.equal(decodeInt('S28', m.data), 2350);
});

test('ERROR は、欄が「該当なし」でも番号とコマンドで対応付ける', async () => {
  const { conn, tidOf, receive } = setup();
  const reading = conn.request(CMD.READ, readBody(TEMP, 2), { functionId: TEMP, port: 2 });
  receive(CMD.ERROR, [...encodeInt('U14', tidOf(0)), CMD.READ, 0x7f, 0x7f, 0x7f, 0x01]);
  await assert.rejects(reading, (e) => e instanceof SLinkError && e.code === 'BAD_REQUEST' && e.port === 2);
});

test('未知のエラーコードも例外にする', async () => {
  const { conn, tidOf, receive } = setup();
  const reading = conn.request(CMD.KEEPALIVE);
  receive(CMD.ERROR, [...encodeInt('U14', tidOf(0)), CMD.KEEPALIVE, 0x7f, 0x7f, 0x7f, 0x55]);
  await assert.rejects(reading, { code: 'UNKNOWN_0x55', codeNumber: 0x55 });
});

test('PENDING のたびに期限を数え直す', async () => {
  const { clock, conn, tidOf, receive } = setup();
  const writing = conn.request(CMD.WRITE, [...readBody(0x1001, 4), 0, 0], { functionId: 0x1001, port: 4 });
  writing.catch(() => {});
  const tid = encodeInt('U14', tidOf(0));
  const pending = (wait) => receive(CMD.PENDING, [...tid, CMD.WRITE, ...readBody(0x1001, 4), ...encodeInt('U14', wait)]);
  await clock.advance(90);
  pending(1000);
  await clock.advance(1000);
  pending(1000);
  await clock.advance(1100); // 2 回目の PENDING から 1000 + 余裕 150 ms 以内
  receive(CMD.ACK, [...tid, CMD.WRITE, ...readBody(0x1001, 4)]);
  assert.equal((await writing).command, CMD.ACK);

  const second = conn.request(CMD.WRITE, [...readBody(0x1001, 4), 0, 0], { functionId: 0x1001, port: 4 });
  second.catch(() => {});
  receive(CMD.PENDING, [...encodeInt('U14', tidOf(1)), CMD.WRITE, ...readBody(0x1001, 4), ...encodeInt('U14', 300)]);
  await clock.advance(460);
  await assert.rejects(second, SLinkTimeoutError);
});

test('期限切れの番号は 1 秒間使わず、遅れて届いた応答は破棄する', async () => {
  const { clock, conn, tidOf, receive } = setup();
  const first = conn.request(CMD.KEEPALIVE);
  first.catch(() => {});
  await clock.advance(300);
  await assert.rejects(first, SLinkTimeoutError);
  const late = tidOf(0);

  const second = conn.request(CMD.KEEPALIVE);
  assert.notEqual(tidOf(1), late);
  receive(CMD.KEEPALIVE, encodeInt('U14', late)); // 遅れて届いた、前のリクエストへの応答
  assert.equal(conn.stats.discarded, 1);
  receive(CMD.KEEPALIVE, encodeInt('U14', tidOf(1)));
  await second;
});

test('番号は前回の次から割り当て、応答待ちと再利用待ちを飛ばす', async () => {
  const clock = createFakeClock();
  const ids = new TransactionIds(clock);
  assert.deepEqual([ids.allocate(), ids.allocate(), ids.allocate()], [0, 1, 2]);
  ids.release(1);
  ids.expire(2);
  assert.equal(ids.allocate(), 3); // 返した番号にすぐ戻らず、前回の次から探す
  // 一周しても、応答待ちの 0・3 と再利用待ちの 2 は飛ばす
  for (let i = 4; i < 16384; i++) ids.release(ids.allocate());
  assert.equal(ids.allocate(), 1);
  ids.release(1);
  for (let i = 4; i < 16384; i++) ids.release(ids.allocate());
  await clock.advance(1000);
  assert.equal(ids.allocate(), 1);
  assert.equal(ids.allocate(), 2); // 1 秒経ったので再利用できる
  assert.equal(ids.allocate(), 4);
});

test('同時に応答を待つ数を超えた分は、順番を保って待たせる', async () => {
  const { conn, sent, tidOf, receive } = setup();
  const requests = [];
  for (let i = 0; i < 6; i++) requests.push(conn.request(CMD.PORT_NAME, [i], { port: i }));
  assert.equal(sent.length, 4);
  assert.equal(conn.pendingCount, 6);
  receive(CMD.PORT_NAME, [...encodeInt('U14', tidOf(0)), 0]);
  await requests[0];
  assert.equal(sent.length, 5);
  assert.deepEqual(sent.map((frame) => frame[9]), [0, 1, 2, 3, 4]);
});

test('INPUT_EVENT はリクエストと関係なく届く', () => {
  const { events, receive } = setup();
  receive(CMD.INPUT_EVENT, [
    ...encodeInt('U42', 123456789012), ...encodeInt('U28', 7), ...encodeInt('U14', 0x0500), 3,
    ...encodeInt('U42', 2 ** 41 + 5), 1,
  ]);
  assert.deepEqual(events, [{
    command: CMD.INPUT_EVENT, subscriptionId: 123456789012, eventNumber: 7,
    functionId: 0x0500, port: 3, deviceTime: 2 ** 41 + 5, value: 1,
  }]);
});
