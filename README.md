# s-link.js

S-LiNK 2.0 の機器を、ブラウザーから Web MIDI で読み書きするためのライブラリです。
特定の機種に依存しません。機器が宣言した「チャンネル」（機能と割り当て先の組）を読み書きします。

| 項目 | 内容 |
|---|---|
| 版 | 0.1.0（npm には未公開） |
| 対象の仕様 | S-LiNK 2.0 規格書・機能表 版 0.6（`version_minor` 2、`function_table_revision` 1）。公開元は https://github.com/s-link/s-link-spec |
| 実行時の依存 | なし |
| 状態 | シミュレーター相手の試験は通過。Chrome と実機（micro:bit）で、接続・読み取り・USB の抜き差しを確認済み。非表示のタブでの維持送信、複数台の同時接続、Chromebook・iPad は未確認 |

くわしい使い方は [s-link.js マニュアル](MANUAL.md) にあります。
設計の考え方と内部の構成、ライブラリ自体を直すときの手順は [DESIGN.md](DESIGN.md) にあります。

## 使い方

### 読みこみ方

ビルド済みのファイルを GitHub Pages で配信しています。インストールは要りません。

| ファイル | URL | 読みこみ方 |
|---|---|---|
| `s-link.js` | https://s-link.github.io/s-link-js/s-link.js | `<script>` で読む。グローバルの `SLinkJS` から使う |
| `s-link.mjs` | https://s-link.github.io/s-link-js/s-link.mjs | ES モジュールとして `import` する |
| `s-link-simulator.mjs` | https://s-link.github.io/s-link-js/s-link-simulator.mjs | シミュレーター（下の「シミュレーター」） |

```html
<!-- <script> で読む場合 -->
<script src="https://s-link.github.io/s-link-js/s-link.js"></script>
<script>
  const { SLink } = SLinkJS;
</script>

<!-- モジュールとして読む場合 -->
<script type="module">
  import { SLink } from 'https://s-link.github.io/s-link-js/s-link.mjs';
</script>
```

- 動作を試せる確認用のページが https://s-link.github.io/s-link-js/examples/ にあります。実機が無くても、シミュレーターで試せます
- Web MIDI に対応したブラウザー（Chrome、Edge など）で、`https://` か `localhost` のページから使います
- 学校などのフィルタリングで `github.io` が止められる環境では、上のファイルを自分のサイトに置いて読みこみます。ほかのファイルは読みこまないので、1 ファイルだけで動きます

### 基本

```js
import { SLink } from 'https://s-link.github.io/s-link-js/s-link.mjs';

const slink = await SLink.open();          // Web MIDI（SysEx の許可）を取得
const [device] = await slink.discover();   // すべての MIDI ポートへ HELLO を送って探す

// 読む
const temp = device.channel('TEMP');
console.log(await temp.read(), temp.unit); // 23.5 'degC'

// 変化の通知を受ける（boolean の入力チャンネル）
const sub = await device.channel('BUTTON').subscribe((change) => {
  console.log(change.value, change.elapsedUs);
});

// 書く。出力は、ライブラリが定期的にリクエストを送って維持する
const servo = device.channel('SERVO');
await servo.write(90);
await servo.release();                     // 駆動を止める

await device.close();
```

- `discover()` は、応答しない MIDI 機器がつながっていると最長 3 秒かかります。見つかった機器は `deviceconnected` イベントで先に届きます
- あとから挿した機器は自動で探します（最初の `discover()` のあとから働きます）。抜くと `disconnect` イベントが出ます
- 応答しなかったポートと、抜かれていないのに接続が切れた機器（`disconnect` の理由が `timeout` など）は、3 秒後・6 秒後・12 秒後に探し直します。それでも見つからなければ、挿し直すか `discover()` を呼び直します。待ち時間と回数は `SLink.open({ rediscoverDelaysMs: [...] })` で変えられます（空の配列で探し直さない）
- 探索が終わるたびに `discovery` イベントが出ます。`detail.report` に、接続しなかったポートと理由（`no-response` など）が入ります
- 同じ機能が複数の割り当て先にある場合は、`device.channel('TEMP', 2)` のように `port` を指定します

### 値の形

| 値の種別 | `read()` が返す値 / `write()` に渡す値 |
|---|---|
| 物理量（欄が 1 つ） | 単位つきの数値。`TEMP` → `23.5` |
| 物理量（欄が複数） | オブジェクト。`ACCEL` → `{ x, y, z }` |
| A/D 値 | 整数。`channel.toMillivolts(count)` で電圧に直せる |
| 2 値 | `true` / `false` |
| 色 | `RGB` ← `{ index, r, g, b }`（各成分 0〜127） |
| 機能表にない番号 | `Uint8Array`（7 bit のデータバイト列） |

### 同期的に最新値が欲しいとき

```js
const watcher = device.channel('TEMP').watch({ intervalMs: 100 });
watcher.latest;   // 直近の値（まだ読めていなければ undefined）
watcher.stop();
```

### 例外

| クラス | 起きる場面 |
|---|---|
| `SLinkError` | デバイスが `ERROR` を返した。`code` に `'BAD_REQUEST'` `'ROLE_CONFLICT'` などが入る |
| `SLinkTimeoutError` | 期限までに応答がなかった |
| `SLinkDisconnectedError` | 接続が切れた、または閉じた |
| `SLinkProtocolError` | 機器の応答が規格に合わない（値の長さが足りない、一覧が読み取り中に変わり続ける、など） |
| `SLinkUsageError` | 送る前に分かる誤り（入力チャンネルへの書き込みなど） |

### 知っておくこと

- **範囲外の値は丸めません。** `SERVO` に 200 度を書くと、例外になります（デバイスが断れば `SLinkError` の `BAD_REQUEST`、型で表せない大きさなら送信前に `SLinkUsageError`）
- **出力中の割り当て先は読めません。** `ROLE_CONFLICT` の例外になります。`release()` してから読みます
- **再起動後、出力は自動では再開しません。** `reset` イベントの `detail.lostOutputs` を見て、利用者が書き直します。通知登録は自動で登録し直します
- **非表示のタブ** では、ブラウザーがタイマーを間引いて維持送信が遅れることがあります。2 秒を超えたら `outputslost` イベントを出します
- **前のホストが始めた出力は、接続しただけでは止まりません。** デバイスは `HELLO` を受けても出力や通知登録を変えないので、ページを読みこみ直した直後などは、前の出力が続いていることがあります。ライブラリは勝手に解放しません。止めてから使い始めたいときは、出力チャンネルの `release()` を呼びます
- **1 台の機器を使うホストは 1 つ** です。同じ機器を複数のタブから同時に使うと、応答を取り違えます

### 非公式の機能番号

`0x3E00`–`0x3EFF` の機能は、機種ごとの定義を登録すると換算されます。

```js
SLink.defineModel('com.example.board', {
  functions: [{
    id: 0x3E00, name: 'IR_CODE', access: 'read', kind: 'quantity', unit: '1',
    fields: [{ name: 'value', type: 'U28', scaled: false }],
  }],
});
```

## シミュレーター

実機なしで試験するためのデバイスシミュレーターを同梱しています。

```js
import { SLink } from 'https://s-link.github.io/s-link-js/s-link.mjs';
import { createSimulator, createFakeClock } from 'https://s-link.github.io/s-link-js/s-link-simulator.mjs';

const clock = createFakeClock();            // 時間を手で進められる時計（省くと実時間）
const sim = createSimulator({ clock });
const board = sim.addDevice({
  channels: [
    { function: 'TEMP', port: 2, value: 23.5 },
    { function: 'SERVO', port: 4, exponent: -1 },
  ],
});
const slink = await SLink.open({ ports: sim.ports, clock });

board.setValue('TEMP', 2, 30);              // センサーの値を変える
board.getValue('SERVO', 4);                 // 書き込まれた値を見る
board.reset();                              // 再起動させる
```

応答の欠落、通知の欠落、応答の分割、抜き差し、拡張モジュールの着脱も再現できます。使い方の例は `test/` にあります。

シミュレーターは、規格のデバイス側の決まりに合わせて動きます。設定で気をつける点:

- `GATE_TIME` と `GEO_POSITION` は、`value` を省くと「まだ測定が完了していない」状態で始まり、`board.setValue()` で値を与えるまで `read()` が `MEASURE_FAILED` になります（機能表の決まり）。ほかの入力は、省くと 0 で始まります
- `onOffOnly: true`（`flags` bit2）のチャンネルは、0 と、機能表が定める最大値（percent の機能は 100、`SERVO` は 180、`RGB` は各成分 127）だけを受け付けます。最大値の決まらない出力機能（`VOLT_OUT`、`STEPPER` など）には指定できません（例外になります）

## ライセンス

Apache License 2.0 です。全文は `LICENSE` にあります。
