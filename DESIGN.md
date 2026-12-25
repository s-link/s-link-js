# s-link.js 設計書

| 項目 | 内容 |
|---|---|
| 状態 | 実装済み（版 0.1.0。実機での確認の範囲は 11.1） |
| 作成日 | 2026-12-04 |
| 対象の仕様 | S-LiNK 2.0 規格書・機能表 版 0.5（Protocol ID `0x02`、`version_minor` 2、`function_table_revision` 1） |

s-link.js は、S-LiNK 2.0 の機器をブラウザーから読み書きするためのホスト側ライブラリです。
特定の機種に依存しない汎用の部品として公開し、akadako.js のような機種別ライブラリはこの上に載せます。

## 1 範囲

**扱うもの**

- S-LiNK 2.0 の全コマンド（規格書 5 章）と、ホストに課された要求事項・推奨事項（規格書 9 章）
- 機能表の 63 機能の値の換算
- 複数台の同時接続、抜き差し、デバイスの再起動からの復帰
- 実機なしで試験するためのデバイスシミュレーター

**扱わないもの**

- 旧方式（Firmata、S-LINK v1.0 / v1.1）。akadako.js が自分の中で持つ
- 機種ごとの端子名の対応表や互換 API。機種別ライブラリの役割
- 画面部品

## 2 方針

1. **仕様の考え方をそのまま API にする。** 利用者が扱うのは「デバイス」と、デバイスが宣言した「チャンネル」だけ。ピン番号や端子の設定は出てこない。
2. **すべて非同期。** 読み書きは Promise を返す。同期的に最新値が欲しい用途には `watch()` を別に用意する。
3. **黙って直さない。** 範囲外の値を丸めない。出力中の端子を勝手に解放しない。再起動後に出力を勝手に再開しない。
4. **仕様が課す義務はライブラリが果たす。** 維持送信、番号の採番、応答期限、再起動後の再登録は利用者に書かせない。
5. **実行時の依存はゼロ。** 通信の口は差し替え可能にし、試験は Node 上のシミュレーターで行う。

## 3 構成

```
src/
  s-link.js                 公開 API の出口
  errors.js                 例外クラス
  codec/
    integers.js             U7 / S7 / U14 / U28 / S28 / S35 / U42
    text.js                 ASCII / TEXT
    frame.js                メッセージの組み立てと検証
    sysex-reader.js         受信バイト列から SysEx を再構成
    messages.js             コマンドごとのフィールドの符号化・復元
  functions/
    table.generated.js      機能表から生成したデータ（手で編集しない）
    payload.js              値の符号化・復元と指数の適用
    models.js               非公式番号の機種別定義の登録
  transport/
    web-midi.js             Web MIDI を搬送の口に合わせる
  connection/
    connection.js           リクエストと応答の対応付け、期限、PENDING
    transaction-ids.js      transaction_id の採番
    capability.js           チャンネル一覧と利用状況の取得手順
    clock.js                時計とタイマーの口（試験で差し替える）
  device/
    slink.js                探索と機器の管理
    device.js               デバイス（維持送信、再起動からの復帰を含む）
    channel.js              チャンネル
    subscription.js         通知登録
    watcher.js              最新値の保持
    events.js               イベント
  simulator/                デバイスシミュレーター（別の入口として公開）
tools/
  build-function-table.mjs  機能表のマークダウン → table.generated.js
  function-overrides.json   マークダウンから機械的に読めない情報
test/
```

層の依存は上から下への一方向です。

| 層 | 知っていること | 知らないこと |
|---|---|---|
| `device/` | チャンネル、値の単位、通知登録 | バイト列 |
| `connection/` | 番号、期限、状態 | 機能表、Web MIDI |
| `functions/` | 機能ごとの型と単位 | 通信 |
| `codec/` | バイト列 | 状態、時刻 |
| `transport/` | Web MIDI | S-LiNK |

### 3.1 言語と配布

- ソースは JavaScript（ES モジュール）。型は JSDoc で書き、`tsc` で検査して型定義（`.d.ts`）を出力する。akadako.js と同じく JavaScript にそろえ、利用者には型定義を渡す
- 配布物は ES モジュールと、`<script>` で読める 1 ファイル版の 2 つ。まとめるのは rollup（開発時だけの依存）
- 試験は Node 標準の `node:test`
- 動作環境は Web MIDI に対応したブラウザーと、試験用の Node 20 以降

## 4 公開 API

### 4.1 全体像

```js
import { SLink } from 's-link';

const slink = await SLink.open();                 // Web MIDI（SysEx 許可）を取得
const devices = await slink.discover();           // 全ポートへ HELLO
const device = devices[0];

const temp = device.channel('TEMP');
console.log(await temp.read(), temp.unit);        // 23.5 'degC'

const button = device.channel('BUTTON', 0);
const sub = await button.subscribe(e => console.log(e.value));

const servo = device.channel('SERVO', 4);
await servo.write(90);
await servo.release();

await device.close();
```

### 4.2 `SLink`

| メンバー | 内容 |
|---|---|
| `SLink.open(options?)` | Web MIDI の利用を開始して `SLink` を返す。`options.ports` に別の搬送（シミュレーターなど）を渡せる |
| `slink.discover(options?)` | 機器を探し、見つかった `Device` の配列を返す（6 章） |
| `slink.devices` | 接続中の `Device` の一覧 |
| `slink.close()` | 全デバイスを閉じる |
| イベント `deviceconnected` | 機器が見つかった。探索中でも 1 台ずつ届く |
| イベント `devicedisconnected` | 機器が外れた |
| イベント `discovery` | 探索が 1 回終わった（抜き差しで始まる自動の探索も含む）。`detail.found` は見つかった機器、`detail.report` は接続しなかったポートと理由（`slink.lastReport` と同じ） |
| `SLink.defineModel(modelId, 定義)` | 非公式番号の機種別定義を登録する（4.8） |

イベントは標準の `EventTarget`（`addEventListener`）で受け取ります。

### 4.3 `Device`

| メンバー | 内容 |
|---|---|
| `modelId` / `deviceId` / `firmwareVersion` | 文字列。機器が未対応なら `null` |
| `versionMinor` / `functionTableRevision` | `HELLO` の応答の値 |
| `channels` | チャンネルの配列（`CAPABILITY` の順） |
| `channel(name, port?)` | チャンネルを 1 つ返す。`name` は機能の識別子（`'TEMP'`）か機能番号。該当なし、または `port` を省いて複数該当するときは例外 |
| `channelsOf(name)` | 該当するチャンネルをすべて返す |
| `release(port)` / `releaseAll()` | `PORT_RELEASE` を送る。`port` が 0〜126 の整数でなければ、何も送らず `SLinkUsageError` |
| `refresh()` | チャンネル一覧と利用状況を取り直す。その前に再起動を確かめ、再起動していれば復帰（7.4）を済ませてから返る |
| `close()` | 出力中の割り当て先を解放し、通知登録を解除して接続を閉じる |
| `state` | `'ready'` / `'recovering'` / `'closed'` |
| イベント `channelschange` | 一覧が変わった（追加と削除の一覧つき） |
| イベント `statuschange` | 利用状況が変わった |
| イベント `reset` | デバイスが再起動した。解放された出力の `port` 一覧つき |
| イベント `outputslost` | 維持送信が間に合わず、出力が解放されたとみなした（7.3） |
| イベント `disconnect` | 接続が切れた（理由つき） |

### 4.4 `Channel`

| メンバー | 内容 |
|---|---|
| `functionId` / `name` / `displayName` | 機能番号、識別子、表示名（日本語と英語）。機能表にない番号では `name` は `null` |
| `port` / `portName` | 割り当て先の番号と名前（`PORT_NAME`。取得できなければ `null`） |
| `access` / `kind` / `unit` | `'read'`・`'write'`、値の種別、単位 |
| `exponent` / `bits` / `referenceMv` | ディスクリプターの値 |
| `placement` | `'builtin'` / `'external'` / `'unknown'`（`flags` bit4–3） |
| `onOffOnly` / `nonNegativeOnly` | `flags` の bit2 / bit5 |
| `status` | `'unknown'` / `'available'` / `'absent'` / `'disabled'`。機器が `CHANNEL_STATUS` 未対応なら `null` |
| `read()` | 値を 1 つ読む（4.5） |
| `readRaw()` | 換算前の整数を欄ごとに返す |
| `write(value)` | 値を書き込み、`ACK` で完了 |
| `release()` | このチャンネルの割り当て先に `PORT_RELEASE` を送る |
| `subscribe(listener, options?)` | 変化の通知を受け取る（4.6） |
| `watch(options?)` | 最新値を持ち続ける（4.7） |
| `electrical()` | `CHANNEL_ELECTRICAL` の結果。機器が未対応なら `null` |
| `toMillivolts(count)` | A/D 値を電圧に直す。`bits` か `referenceMv` が 0 なら `null` |

同じ `(機能番号, port)` のチャンネルは、一覧を取り直しても同じオブジェクトのままです。一覧から消えたチャンネルは `removed` が `true` になり、読み書きは例外になります。

### 4.5 値の形

| `kind` | `read()` が返す値 / `write()` に渡す値 | 例 |
|---|---|---|
| `quantity`（欄が 1 つ） | 単位つきの数値 | `TEMP` → `23.5` |
| `quantity`（欄が複数） | 欄の名前をキーにしたオブジェクト | `ACCEL` → `{ x: 1, y: -2, z: 3 }` |
| `adc` | A/D 値（整数） | `ANALOG_IN` → `2048` |
| `boolean` | `true` / `false`（書き込みは `1` / `0` も可） | `BUTTON` → `true` |
| `color` | 欄ごとの整数 | `RGB` ← `{ index: 0, r: 127, g: 0, b: 0 }` |
| 定義のない番号 | `Uint8Array`（7 bit のデータバイト列） | — |

- 指数は、単位が機能表の「単位」列と同じ欄にだけ適用する。`GATE_TIME` の `count` と `STEPPER` の `speed` は整数のまま
- 誤差を避けるため、換算は 10 の正の整数乗との掛け算・割り算で行う（指数 −2 なら、読むときは `÷ 100`、書くときは `× 100` して四捨五入）
- `S35` と `U42` はビット演算を使わず、掛け算と割り算で扱う。どちらも JavaScript の数値で正確に表せる範囲に収まる
- `RGB` の成分は仕様どおり 0〜127。0〜255 からの変換は呼び出す側の役割

**書き込み前の検査**

送る前に例外にするのは、次の 3 つだけです。

- 入力チャンネルへの `write()`、出力チャンネルへの `read()`
- 型で表せない値（`U14` に負の値など）
- `nonNegativeOnly` のチャンネルへの負の値

機能ごとの有効範囲（`SERVO` の 0〜180 度など）はデバイスが判定し、`BAD_REQUEST` を返します。ライブラリが二重に判定すると、機器と食い違ったときに原因が分かりにくくなるためです。

### 4.6 通知登録

```js
const sub = await button.subscribe(e => {
  e.value;        // 変化後の値
  e.deviceTime;   // デバイス時刻（µs）。定期読み取りのときは null
  e.elapsedUs;    // 直前のイベントからの経過時間。周回を補正済み
  e.resynced;     // 欠落や再起動のあとで基準を取り直した直後なら true
});
sub.initial;      // 登録時の値と時刻
sub.mode;         // 'event'（INPUT_EVENT）または 'poll'（定期読み取り）
await sub.unsubscribe();
```

- 対象は `kind` が `boolean` の入力チャンネルだけ。それ以外は送信前に例外
- 同じチャンネルに複数回 `subscribe()` しても、デバイスへの登録は 1 つ。最後の 1 つを解除したときに `INPUT_UNSUBSCRIBE` を送る
- `subscription_id` は、ページを開いた時刻（ミリ秒）から始めて登録のたびに 1 増やす。読み込み直しても以前の番号と重ならず、古い登録の通知を読み飛ばせる
- イベント番号が飛んだら、新しい番号で登録し直し、応答の現在値を `resynced: true` のイベントとして渡す（規格書 9 章の 37）
- 機器が通知に未対応（`UNSUPPORTED_COMMAND`）なら、定期的な `READ`（既定 50 ms）に切り替え、値が変わったときだけ呼ぶ。`options.poll: false` で切り替えを止められ、その場合は例外になる
- 同じ割り当て先への `write()` や `release()` で登録は解除される。そのときは `sub` に `end` イベントを出す

### 4.7 最新値の保持

```js
const w = temp.watch({ intervalMs: 100 });
w.latest;         // 直近の値。まだ読めていなければ undefined
w.error;          // 直近の読み取りが失敗していればその例外
w.addEventListener('value', …);
w.stop();
```

同期的に値を返す必要がある利用者（akadako.js の `analog()`、Scratch のブロックなど）のための仕組みです。`boolean` のチャンネルでは通知登録を使い、それ以外は指定の間隔で `READ` を繰り返します。前の読み取りが終わるまで次は送りません。

### 4.8 非公式の機能番号

```js
SLink.defineModel('com.example.board', {
  functions: [{
    id: 0x3E00, name: 'IR_CODE', access: 'read', kind: 'quantity', unit: '1',
    fields: [{ name: 'value', type: 'U28', scaled: false }],
  }],
});
```

- 定義は、その接続で得た `model_id` が完全に一致したときだけ使う（規格書 9 章の 17）
- 定義のない非公式番号と、機能表にない正式番号は、一覧には載せ、値は `Uint8Array` のまま読み書きする

### 4.9 例外

| クラス | 起きる場面 | 主な属性 |
|---|---|---|
| `SLinkError` | デバイスが `ERROR` を返した | `code`（`'BAD_REQUEST'` など 11 種）、`command`、`functionId`、`port`、`retryable`（`BUSY` のとき `true`） |
| `SLinkTimeoutError` | 期限までに応答がなかった | `command` |
| `SLinkDisconnectedError` | 接続が切れた、または閉じた | `reason` |
| `SLinkProtocolError` | 機器の応答が規格に合わない（値の長さが足りない、一覧が読み取り中に変わり続ける、など） | — |
| `SLinkUsageError` | 送信前の検査で分かる誤り | — |

`BUSY` を受けても自動では再送しません。`WRITE` を自動で再送すると書き込みの順序が入れ替わりうるためです。

## 5 メッセージ層

### 5.1 受信

`sysex-reader.js` は、入力ポートから届いたバイト列を接続ごとに 1 byte ずつ処理します（規格書 4.4、5.14.1）。

- Web MIDI の受信単位を SysEx の境界とみなさない
- `0xF8`–`0xFF` は長さに数えず読み飛ばす
- Manufacturer ID が `00 40 08`、Protocol ID が `0x02` でなければ `F7` まで読み捨てる
- ペイロードが 66 byte を超えたら蓄積をやめて読み捨てる
- `F7` の前に別のステータスが来たら、組み立て途中のものを破棄する
- `payload_length` と実際の長さが一致したものだけを上の層へ渡す

不正なメッセージは破棄するだけで、エラーは返しません。診断のために件数だけ数えます。

### 5.2 応答の照合

応答は次のすべてを確かめてからリクエストに対応付けます。合わないものは破棄します。

- `transaction_id` が応答待ちの番号である
- コマンド番号がリクエストと同じか、`ACK` / `ERROR` / `PENDING` で `request_command` がリクエストと同じである
- 応答に入っている `function_id` と `port` がリクエストと同じである
- 長さが、知っている欄をすべて含む長さ以上である（末尾に増えた欄は読み飛ばす）

### 5.3 番号と期限

| 項目 | 動作 | 既定値 |
|---|---|---|
| `transaction_id` | 前回の次から探し、応答待ちと再利用待ちを飛ばす | — |
| 最初の応答の期限 | 送信から 100 ms ＋ 余裕 | 余裕 150 ms |
| `PENDING` 後の期限 | 受信時刻から `wait` ms ＋ 余裕。受け取るたびに数え直す | 同上 |
| 期限切れ | `SLinkTimeoutError`。番号は 1 秒間使わない | — |
| 同時に応答を待つ数 | 上限を超えた分は送信待ちに並べる | 4 |

余裕は、USB の転送とブラウザーの処理の時間を見込むためのものです。値は実機で測って決め直します。

## 6 接続

### 6.1 探索

1. すべての MIDI 入力ポートと出力ポートを開く。ポート名では絞らない（`options.filter` で利用者が絞ることはできる）
2. 各出力ポートから、探索全体で重ならない `transaction_id` を付けて `HELLO` を送る
3. すべての入力ポートで 1 秒待つ。応答がなければ再送する（最大 2 回）。送信の間隔は 1 秒になる
4. 応答の `transaction_id` から出力ポートを特定し、受け取った入力ポートと組にする
5. 同じ `HELLO` への応答が複数の入力ポートに届いたら、その機器は接続しない（理由を報告に載せる）
6. `version_minor` が 2 未満の機器には、それ以上送らない（「旧版」として報告に載せる）
7. 応答のない出力ポートは閉じる

見つかった機器は 1 台ずつ `deviceconnected` で知らせ、`discover()` はすべてのポートの結果が出そろった時点で解決します。接続済みのポートは探索の対象から外します。

### 6.2 初期化

機器ごとに次の順で行います。任意コマンドの `UNSUPPORTED_COMMAND` は失敗として扱いません。

1. `MODEL_ID`、`DEVICE_ID`、`FIRMWARE_VERSION`
2. チャンネル一覧と利用状況（規格書 5.9 の手順）
   - `CAPABILITY(index=0)` → `CHANNEL_STATUS`
   - 未対応なら、`CAPABILITY` を最後まで読んで終わり
   - 対応していれば、更新番号と総数を控えて一覧を読み直し、もう一度 `CHANNEL_STATUS` で一致を確かめる。食い違ったら間隔を空けてやり直す（最大 5 回）
   - `descriptor_bytes` が 8 でなければ、その機器には接続しない（探索の報告に `init-failed` として載せる）
3. 一覧に出てきた `port` ごとに `PORT_NAME`

### 6.3 抜き差し

Web MIDI の `statechange` で検出します。外れた機器は応答待ちをすべて `SLinkDisconnectedError` で終わらせ、`disconnect` を出します。挿し直された機器は新しい `Device` として探索からやり直します。同じ個体かどうかは、利用者が `deviceId` を比べて判断します。

ポートの `open()` と `close()` は、ポートごとに呼ばれた順に 1 つずつ行います（`transport/web-midi.js`）。挿し直しのときは、入力ポートだけが見えた時点の探索がそのポートを閉じ、直後に出力ポートが現れて次の探索が同じポートを開きます。Chrome の `close()` は少し後で効くので、順に行わないと、開いたはずの入力ポートが閉じて `HELLO` の応答を受け取れません。

### 6.4 探し直し

ポートが残っているのに機器が使えないままになる場合が 2 つあります。どちらも `statechange` が来ないので、時間を置いて探索をやり直します。

- 挿した直後の機器が、探索の 3 秒間に応答しなかった（報告の理由が `no-response`・`send-failed`・`init-failed`）。USB の認識がファームウェアの起動より先に終わる機器で起きる
- 抜かれていないのに接続が切れた（`disconnect` の理由が `timeout`・`send-failed`・`recovery-failed`）。機器のリセットや、端末の一時停止からの復帰で起きる

待ち時間は `options.rediscoverDelaysMs`（既定 3 秒、6 秒、12 秒）で、ポートごとにこの回数だけ探し直します。回数に上限があるのは、S-LiNK でない MIDI 機器に `HELLO` を送り続けないためです。ポートが消えるか、接続できると、回数は数え直します。利用者が `close()` した機器と、`ambiguous`・`incompatible-version` のポートは探し直しません。戻ってきた機器は新しい `Device` になり、前の出力や通知登録は引き継ぎません。

## 7 接続中の管理

### 7.1 定期問い合わせ

接続ごとにタイマーを 1 本持ち、次のように送ります。

| 状況 | 送るもの | 間隔 |
|---|---|---|
| 出力中の割り当て先、通知登録、応答待ちのいずれかがある | 前回の送信から 500 ms 経っていたら 1 つ送る | 最長 約 750 ms（判定が 250 ms ごとのため） |
| 上のいずれもなく、機器が `CHANNEL_STATUS` に対応 | `CHANNEL_STATUS` | 1 秒 |
| 上のいずれもなく、未対応 | 何も送らない | — |

送るものは次の順で選びます。

1. 機器が対応していれば `CHANNEL_STATUS`（維持、再起動の検出、利用状況の更新を兼ねる）
2. 通知登録があれば、登録中のチャンネルの `READ`（再起動を検出できる）
3. どちらでもなければ `KEEPALIVE`

利用者の `read()` や `write()` も送信として数えるので、頻繁に読み書きしている間は追加の送信は起きません。

### 7.2 一覧と利用状況の更新

`CHANNEL_STATUS` の応答ごとに、手元の更新番号・総数と比べます。

- 一致すれば利用状況だけ更新し、変化があれば `statuschange` を出す
- 食い違えば一覧を取り直し、追加と削除を `channelschange` で知らせる。消えたチャンネルの通知登録は終了させる

### 7.3 維持送信が間に合わなかった場合

ブラウザーは非表示のタブのタイマーを間引くことがあり、送信の間隔が 2 秒を超えると、デバイスは出力を解放して通知登録を解除します。対策は 2 段です。

- **防ぐ**: タイマーは Web Worker の中で回し、メインスレッドへ合図を送る。Worker が使えなければ通常のタイマーを使う
- **気付く**: 前回の送信から 2 秒を超えていたら、出力は解放されたものとして扱う。出力中の記録を消し、通知を登録し直し、`outputslost` を出す

Worker で間引きを避けられるかは、ブラウザーと OS ごとに実機で確かめる必要があります（10 章）。

### 7.4 再起動からの復帰

`ERROR(DEVICE_RESET)` を受けたら、次の順で復帰します。

1. `state` を `'recovering'` にし、応答待ちのリクエストを `SLinkError(DEVICE_RESET)` で終わらせる
2. `HELLO` からやり直し、6.2 の初期化を行う
3. 通知登録を新しい `subscription_id` で登録し直す
4. `state` を `'ready'` に戻し、`reset` を出す

復帰中に呼ばれた読み書きは、復帰が終わるまで待ってから送ります。出力は自動では再開しません。再起動の原因が分からないままモーターなどを動かし直すのは危険なためで、再開するかどうかは `reset` を受けた利用者が決めます。

### 7.5 割り当て先の状態

ライブラリは、`WRITE` が受け付けられた `port` を「出力中」として記録します。用途は維持送信の要否の判断と、`close()` での解放だけです。

記録するのは、この接続で書いたものだけです。デバイスは `HELLO` を受けても出力や通知登録を変えないので（規格書 5.4）、ページを読みこみ直した直後などは、前のホストが始めた出力が続いていることがあります。接続中のリクエストが監視時間を更新するので、その出力は止まりません。ライブラリはこれを知る手段がなく、勝手に解放もしません（2 章の方針）。止めてから使い始めたい利用者は、出力チャンネルの `port` に `release()` を呼びます。

出力中の割り当て先への `read()` は、そのまま送ってデバイスの `ROLE_CONFLICT` を例外として返します。入力に戻すには、利用者が `release()` を呼びます。

## 8 機能表のデータ

`tools/build-function-table.mjs` が、仕様リポジトリの `S-LiNK2.0-機能表.md` から `table.generated.js` を作ります。

- 読み取る列: 機能番号、識別子、表示名（日本語・英語）、`access`、`kind`、単位、`payload`
- `payload` 列は、規格書 6.3 の書き方（`x / y / z S28`、`duration U28 / count U14` など）に従って欄の並びに直す
- 指数をどの欄に適用するかは説明文にしか書かれていないため、欄が複数ある `quantity` の機能（現在 8 件）は `function-overrides.json` に明記する。記載のない該当機能が見つかったら、生成を失敗させる
- 件数が冒頭の「63 件（入力 50 / 出力 13）」と合わなければ、生成を失敗させる
- 生成物には、元にした文書の版と `function_table_revision` を記録する

機器の `function_table_revision` が手元より新しい場合、知らない機能番号は 4.8 の「定義のない番号」として扱います。

## 9 シミュレーターと試験

### 9.1 シミュレーター

`s-link/simulator` として公開し、akadako.js やアプリケーションの試験でも使えるようにします。

- チャンネルの構成、値、応答の遅れを指定してデバイスを作り、`SLink.open({ ports })` に渡す
- 割り当て先の状態遷移、2 秒の途絶監視、通知登録、`PENDING`、取り消し、一覧の変更を仕様どおりに再現する
- 故障を起こせる: 応答の欠落・遅延、通知の欠落、受信の分割、`F8` の混入、再起動、抜き差し
- 時計を差し替えられ、時間のかかる手順も待たずに試験できる

シミュレーターとライブラリは同じ理解で書くため、仕様の読み違いは両方に入りえます。規格書に載っているバイト列の例をすべて試験に入れることと、実機での確認で補います。

仕様リポジトリのテストベクタ（`S-LiNK2.0/test-vectors.json`）を `test/spec/test-vectors.json` に複製してあり、`test/vectors.test.js` が照合します。符号化の例、受信の例に加えて、例の機器とのやりとり 17 件について、シミュレーターの応答がバイト単位で一致することを確かめます。仕様が改訂されたら、この複製も入れ替えます（手で直さない）。

### 9.2 試験の範囲

| 対象 | 確かめること |
|---|---|
| 符号化 | 規格書の例（`S28` の ±5000、`S35` の ±5,000,000,000、`U42` の 1500、TEXT の「明」など）と境界値 |
| 受信 | 分割、`F8` の混入、長さの不一致、上限超過、途中での中断、他社の SysEx |
| 応答管理 | 期限切れ、`PENDING` の延長、`CANCELLED`、番号の再利用待ち、照合に合わない応答の破棄 |
| 接続 | 複数台、応答の重複、旧版の機器、再送、抜き差し |
| 一覧 | 分割取得、取得中の変更、利用状況の対応付け |
| 維持 | 送信間隔、送るものの選び方、間に合わなかったときの処理 |
| 復帰 | 再起動後の再登録、復帰中のリクエスト |
| 通知 | 登録の共有、欠落の検出と再登録、定期読み取りへの切り替え、時刻の周回 |

## 10 未確定の点

**決めていただきたいこと**

| # | 内容 | 仮の前提 |
|---|---|---|
| 1 | npm のパッケージ名 | 仮の名前 `s-link`。npm に公開するときに決める（ライセンスは Apache License 2.0 に決定） |
| 2 | 機能表の取り込み方（生成時に仕様リポジトリのパスを指定するか、サブモジュールにするか） | パスを指定 |

**実機がないと確かめられないこと**

| # | 内容 |
|---|---|
| 3 | 応答期限の余裕（150 ms）と、同時に応答を待つ数（4）が妥当か |
| 4 | 非表示のタブで、Worker のタイマーにより 1 秒以内の送信を保てるか |
| 5 | Web MIDI が SysEx をどの単位で渡してくるか（受信処理はどの単位でも動くが、性能に関わる） |

**仕様について気付いた点**

| # | 内容 |
|---|---|
| 6 | `KEEPALIVE` は再起動後も正常に応答するため、出力だけを維持していて `CHANNEL_STATUS` に未対応の機器では、ホストが再起動に気付けない。次の `WRITE` まで、出力が止まったことが分からない。同じ理由で、`CHANNEL_STATUS` に未対応で入力チャンネルもない機器では、`refresh()` の前に再起動を確かめる手段がない（`CAPABILITY(index=0)` に応答した時点で `DEVICE_RESET` が返らなくなる） |
| 7 | 指数を適用する欄が説明文でしか分からず、機械的に読み取れない |
| 8 | `RGB` の LED の個数をホストが知る方法がない（範囲外の `index` を送って `BAD_REQUEST` を受けるしかない） |

## 11 実装の順序

| 段階 | 内容 | 完了の目安 |
|---|---|---|
| 1 | 符号化、受信処理、機能表データの生成 | 規格書の例がすべて試験で通る |
| 2 | シミュレーターの基本部分、接続、`read()` / `write()` | シミュレーター相手に読み書きできる |
| 3 | 探索、Web MIDI、確認用のページ | ブラウザーでシミュレーター（実機があれば実機）に接続できる |
| 4 | 維持送信、解放、再起動からの復帰 | 2 秒の途絶と再起動を含む試験が通る |
| 5 | 通知登録、`watch()` | 欠落と切り替えを含む試験が通る |
| 6 | 一覧の変更、`CHANNEL_ELECTRICAL`、非公式番号 | 拡張モジュールの着脱を模した試験が通る |
| 7 | 配布物、型定義、利用者向けの説明 | 公開できる状態 |

### 11.1 実装の状況（2026-12-26）

段階 1〜7 を実装した。シミュレーターを相手にした試験 106 件と、型の検査が通っている。仕様の版 0.5 のテストベクタとも一致している。

実機で確かめたこと（Chrome、micro:bit）:

- Web MIDI での接続（`HELLO` による認定）、チャンネル一覧の表示、値の読み取り
- 測定中に USB を抜くと一覧から消え、挿すと再開すること（6.3 の修正後）

まだ確かめていないこと:

- 10 章の 3〜5（応答期限の余裕、非表示のタブでの維持送信、SysEx の受け渡しの単位）
- 複数台の同時接続、6.4 の探し直し（シミュレーターでだけ確認）
- Chromebook、iPad、学校のフィルタリングの内側での動作
- パッケージ名が未定のため、`package.json` は `private: true` にしてある（ライセンスは Apache License 2.0）

## 12 開発

ライブラリ自体を直すときの手順です。使うだけなら要りません。

```bash
npm install
npm test                 # 試験（Node の標準の試験機能）
npm run typecheck        # 型の検査
npm run check            # 型の検査と試験をまとめて実行
npm run build            # dist/ に 1 ファイル版と型定義を出力
```

機能表が改訂されたら、仕様リポジトリ（https://github.com/s-link/s-link-spec ）の `S-LiNK2.0/S-LiNK2.0-機能表.md` からデータを作り直します。
仕様リポジトリを手元に複製し、機能表のファイルの場所を渡します。

```bash
git clone https://github.com/s-link/s-link-spec.git ../s-link-spec
npm run build:table -- ../s-link-spec/S-LiNK2.0/S-LiNK2.0-機能表.md
```

確認用のページは `examples/index.html` です。`src/` のモジュールを直接読みこむので、ビルドは要りません。ファイルを直接開かず、
このフォルダーを HTTP で配信して開きます（例: `python3 -m http.server` のあと `http://localhost:8000/examples/`）。
