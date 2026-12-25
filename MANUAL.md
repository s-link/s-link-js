# s-link.js 利用者マニュアル

s-link.js を使って、S-LiNK 2.0 の機器を読み書きする Web ページを作る人のための手引きです。
ライブラリ自体を直す人は [DESIGN.md](DESIGN.md) を読んでください。

| 項目 | 内容 |
|---|---|
| 対象の版 | s-link.js 0.1.0 |
| 対象の仕様 | S-LiNK 2.0 規格書・機能表 版 0.5（https://github.com/s-link/s-link-spec ） |

## 目次

1. [s-link.js でできること](#1-s-linkjs-でできること)
2. [準備](#2-準備)
3. [はじめてのページ](#3-はじめてのページ)
4. [機器を探してつなぐ](#4-機器を探してつなぐ)
5. [チャンネルを調べる](#5-チャンネルを調べる)
6. [値を読む](#6-値を読む)
7. [変化の通知を受け取る](#7-変化の通知を受け取る)
8. [最新値を持ち続ける](#8-最新値を持ち続ける)
9. [値を書く](#9-値を書く)
10. [接続中に起きること](#10-接続中に起きること)
11. [例外](#11-例外)
12. [実機なしで試す（シミュレーター）](#12-実機なしで試すシミュレーター)
13. [困ったとき](#13-困ったとき)
14. [付録 A: 機能の一覧](#付録-a-機能の一覧)
15. [付録 B: オプションの一覧](#付録-b-オプションの一覧)
16. [付録 C: 機能表にない機能を使う](#付録-c-機能表にない機能を使う)

## 1 s-link.js でできること

S-LiNK 2.0 の機器（センサーやモーターを持つ基板）を USB でつなぎ、ブラウザーの Web MIDI を通して読み書きします。

- 機器を自動で見つけ、何が使えるかを機器に問い合わせます。機種ごとの設定は要りません
- センサーの値を、単位のついた数値で読めます（温度なら ℃）
- ボタンなどの変化を、通知として受け取れます
- サーボモーターや LED などに値を書けます
- USB の抜き差し、機器の再起動、複数台の同時接続に対応しています

### 用語

| 用語 | 意味 |
|---|---|
| 機器（デバイス） | USB でつないだ S-LiNK 2.0 の基板 1 台 |
| 機能 | 「温度」「ボタン」「サーボモーター」のような、値の種類。`TEMP`、`BUTTON`、`SERVO` などの識別子がある（[付録 A](#付録-a-機能の一覧)） |
| 割り当て先（`port`） | 機器の中の端子や内蔵部品を指す番号（0〜126）。番号の意味は機器ごとに違う |
| チャンネル | 機能と割り当て先の組。「端子 2 の温度」が 1 つのチャンネル。読み書きはチャンネルに対して行う |
| 入力チャンネル / 出力チャンネル | 読むためのチャンネル / 書くためのチャンネル |

## 2 準備

### 動く環境

- Web MIDI に対応したブラウザー（Chrome、Edge など）
- ページは `https://` か `localhost` で開く（ファイルを直接開いたページでは Web MIDI を使えません）
- 最初に使うとき、ブラウザーが MIDI 機器の使用の許可を求めます。許可してください

### 読みこみ方

ビルド済みのファイルを配信しています。インストールは要りません。

| ファイル | URL | 使い方 |
|---|---|---|
| `s-link.js` | https://s-link.github.io/s-link-js/s-link.js | `<script>` で読む。グローバルの `SLinkJS` から使う |
| `s-link.mjs` | https://s-link.github.io/s-link-js/s-link.mjs | ES モジュールとして `import` する |
| `s-link-simulator.mjs` | https://s-link.github.io/s-link-js/s-link-simulator.mjs | シミュレーター（[12 章](#12-実機なしで試すシミュレーター)） |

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

学校などのフィルタリングで `github.io` が止められる環境では、ファイルをダウンロードして自分のサイトに置き、そこから読みこみます。ほかのファイルは読みこまないので、1 ファイルだけで動きます。

### まず動かしてみる

確認用のページが https://s-link.github.io/s-link-js/examples/ にあります。機器をつないで開くと、チャンネルの一覧と値が表示されます。機器が無くても、ページの中のシミュレーターで試せます。

## 3 はじめてのページ

ボタンを押すと機器につながり、温度を 1 秒ごとに表示するページです。このまま 1 つの HTML ファイルとして保存し、`https://` か `localhost` で開くと動きます。

```html
<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<title>温度をはかる</title>

<button id="connect">つなぐ</button>
<p id="message">機器を USB でつないで、「つなぐ」を押してください。</p>
<p id="value" style="font-size: 3em"></p>

<script src="https://s-link.github.io/s-link-js/s-link.js"></script>
<script>
  const { SLink } = SLinkJS;
  const message = document.getElementById('message');
  const value = document.getElementById('value');

  document.getElementById('connect').onclick = async () => {
    try {
      const slink = await SLink.open();          // MIDI の使用の許可を求める
      message.textContent = '探しています…';
      const devices = await slink.discover();    // 機器を探す
      if (devices.length === 0) {
        message.textContent = '機器が見つかりませんでした。';
        return;
      }
      const device = devices[0];
      const temp = device.channel('TEMP');       // 温度のチャンネル
      message.textContent = 'つながりました。';

      const timer = setInterval(async () => {
        try {
          value.textContent = (await temp.read()) + ' ℃';
        } catch (e) {
          value.textContent = '読めませんでした（' + e.message + '）';
        }
      }, 1000);

      device.addEventListener('disconnect', () => {
        clearInterval(timer);
        message.textContent = '機器が外れました。';
      });
    } catch (e) {
      message.textContent = 'エラー: ' + e.message;
    }
  };
</script>
</html>
```

以下の章の例では、`slink` と `device` はこのページと同じものを指します。

## 4 機器を探してつなぐ

### 始める

```js
const slink = await SLink.open();
const devices = await slink.discover();
```

- `SLink.open()` は Web MIDI の使用を始めます。ブラウザーが許可を求めるので、ボタンを押したときに呼ぶのが確実です
- `slink.discover()` は、つながっている機器を探して、見つかった機器の配列を返します。1 台も無ければ空の配列です
- S-LiNK でない MIDI 機器（電子ピアノなど）がつながっていると、応答を待つため `discover()` は最長 3 秒かかります。見つかった機器は、下の `deviceconnected` イベントで先に届きます

### 機器の情報

| プロパティ | 内容 |
|---|---|
| `device.modelId` | 機種の識別子。機器が持っていなければ `null` |
| `device.deviceId` | 個体の識別子。同じ機種を見分けるのに使う。機器が持っていなければ `null` |
| `device.firmwareVersion` | ファームウェアの版。機器が持っていなければ `null` |
| `device.outputName` / `device.inputName` | OS が付けた MIDI ポートの名前 |
| `device.state` | `'ready'`（使える）/ `'recovering'`（再起動から復帰中）/ `'closed'`（切れた） |

### あとから挿した機器、抜いた機器

最初の `discover()` のあとは、抜き差しをライブラリが自動で追いかけます。ページ側は、イベントを受け取って表示を変えるだけです。

```js
slink.addEventListener('deviceconnected', (e) => {
  const device = e.detail.device;
  console.log('つながった', device.deviceId);
  device.addEventListener('disconnect', (ev) => {
    console.log('外れた', ev.detail.reason);
  });
});
slink.addEventListener('devicedisconnected', (e) => {
  console.log('一覧から消えた', e.detail.device.deviceId);
});
await slink.discover();
```

- `slink.devices` は、いまつながっている機器の配列です
- 挿し直した機器は、**新しい `device`** として届きます。前の `device` と、そこから取ったチャンネルは使えません。`deviceconnected` の中でチャンネルを取り直してください
- イベントの受け取りは、`discover()` を呼ぶ前に登録します

### 探し直し

次の場合、ライブラリは 3 秒後・6 秒後・12 秒後に自動で探し直します。

- 挿した直後の機器が、まだ起動中で応答しなかった
- USB はつながったままなのに、機器が応答しなくなって接続が切れた（機器のリセットなど）

それでも見つからないときは、USB を挿し直すか、`slink.discover()` をもう一度呼びます。

### 複数台

機器は何台でも同時に使えます。`slink.devices` を回して、`deviceId` で見分けます。

```js
for (const device of slink.devices) {
  console.log(device.deviceId, await device.channel('TEMP').read());
}
```

### 終わる

```js
await device.close();   // この 1 台を閉じる。出力を止め、通知登録を解除する
await slink.close();    // すべての機器を閉じる
```

## 5 チャンネルを調べる

### 一覧

```js
for (const channel of device.channels) {
  console.log(channel.name, channel.port, channel.access, channel.unit);
}
// TEMP 2 read degC
// BUTTON 0 read null
// SERVO 4 write deg
```

### 1 つ取り出す

```js
const temp = device.channel('TEMP');        // 温度のチャンネルが 1 つだけのとき
const temp2 = device.channel('TEMP', 2);    // 割り当て先 2 の温度
const all = device.channelsOf('TEMP');      // 温度のチャンネルをすべて（配列）
```

- `device.channel('TEMP')` は、該当が無いときと、複数あるのに `port` を省いたときに例外（`SLinkUsageError`）になります。機器が何を持っているか分からないときは、`channelsOf()` で数を確かめます
- 名前の代わりに機能番号（`0x0304`）も使えます

### チャンネルの情報

| プロパティ | 内容 |
|---|---|
| `name` | 機能の識別子（`'TEMP'`）。機能表にない番号では `null` |
| `displayName` | 表示名。`{ ja: '温度', en: … }` |
| `functionId` | 機能番号 |
| `port` / `portName` | 割り当て先の番号と、機器が付けた名前（無ければ `null`） |
| `access` | `'read'`（入力）/ `'write'`（出力） |
| `kind` | 値の種別。`'quantity'`（物理量）/ `'adc'`（A/D 値）/ `'boolean'`（オン・オフ）/ `'color'`（色） |
| `unit` | 単位（`'degC'`、`'V'` など）。物理量でなければ `null` |
| `placement` | `'builtin'`（内蔵）/ `'external'`（外付け）/ `'unknown'` |
| `status` | 利用状況。下の表 |
| `onOffOnly` | 出力で、0 と最大値だけを受け付けるか |
| `nonNegativeOnly` | 出力で、0 以上だけを受け付けるか |
| `bits` / `referenceMv` | A/D 変換の分解能と基準電圧。該当しなければ 0 |

`status` の値:

| 値 | 意味 |
|---|---|
| `'available'` | 使える |
| `'absent'` | センサーなどがつながっていない |
| `'disabled'` | 機器の側で無効になっている |
| `'unknown'` | 機器にも分からない |
| `null` | 機器が利用状況の問い合わせに対応していない |

外付けのセンサーをつないだり外したりすると、`device` に `statuschange` イベントが届きます（[10 章](#10-接続中に起きること)）。

## 6 値を読む

```js
const value = await device.channel('TEMP').read();   // 23.5
```

`read()` は、機器に問い合わせて値を 1 つ返します。返す値の形は、チャンネルの `kind` で決まります。

| `kind` | 返す値 | 例 |
|---|---|---|
| `quantity`（値が 1 つ） | 単位に合わせた数値 | `TEMP` → `23.5`（℃） |
| `quantity`（値が複数） | 名前つきのオブジェクト | `ACCEL` → `{ x: 0.12, y: -0.05, z: 9.81 }`（m/s²） |
| `adc` | A/D 値（整数） | `ANALOG_IN` → `2048` |
| `boolean` | `true` / `false` | `BUTTON` → `true` |
| 機能表にない番号 | `Uint8Array` | [付録 C](#付録-c-機能表にない機能を使う) |

- 単位は `channel.unit` で分かります。値は、その単位の数値に換算済みです
- どの機能がどの形かは、[付録 A](#付録-a-機能の一覧) にあります

### A/D 値を電圧に直す

```js
const analog = device.channel('ANALOG_IN');
const count = await analog.read();          // 2048
const mv = analog.toMillivolts(count);      // 約 1650.4（mV）。機器が分解能と基準電圧を示していなければ null
```

### 換算前の値

```js
await device.channel('TEMP').readRaw();     // { value: 2350 }（機器が送った整数のまま）
```

### 端子の電気特性

```js
await device.channel('ANALOG_IN').electrical();
// { pullMv: 2500, pullOhm: 235000 } など。機器が対応していなければ null
```

返すキーは `inputMinMv` `inputMaxMv` `outputMinMv` `outputMaxMv` `sourceMaxMa` `sinkMaxMa` `pullMv` `pullOhm` のうち、機器が返したものだけです。

### くり返し読むとき

`setInterval` で `read()` をくり返してもかまいませんが、[8 章](#8-最新値を持ち続ける)の `watch()` を使うと、読み取りの重なりや後始末をライブラリに任せられます。

## 7 変化の通知を受け取る

ボタンのようなオン・オフの入力（`kind` が `'boolean'`）は、変わった瞬間に通知を受け取れます。

```js
const sub = await device.channel('BUTTON').subscribe((change) => {
  console.log(change.value);       // 変化後の値（true / false）
  console.log(change.elapsedUs);   // 直前の変化からの経過時間（マイクロ秒）
});

console.log(sub.initial.value);    // 登録したときの値
await sub.unsubscribe();           // やめる
```

通知で渡される `change` の中身:

| プロパティ | 内容 |
|---|---|
| `value` | 変化後の値 |
| `deviceTime` | 機器の時計での時刻（マイクロ秒）。定期読み取りのときは `null` |
| `elapsedUs` | 直前の変化からの経過時間（マイクロ秒）。求められないときは `null` |
| `resynced` | 通知の取りこぼしや再起動のあとで、値を取り直した直後なら `true`。このときの `elapsedUs` は `null` |

- `elapsedUs` は機器の時計で測るので、ブラウザーの都合による遅れを含みません。振り子の周期や通過時間の測定に使えます
- 通知に対応していない機器では、ライブラリが自動で定期読み取り（50 ms ごと）に切り替え、値が変わったときだけ呼びます。どちらで動いているかは `sub.mode`（`'event'` / `'poll'`）で分かります。定期読み取りでは `deviceTime` と `elapsedUs` は `null` です
- 機器が再起動しても、通知は自動で登録し直されます
- オン・オフ以外のチャンネル（温度など）には使えません。`watch()` を使います

登録が終わったことを知るには、`end` イベントを受け取ります。

```js
sub.addEventListener('end', (e) => console.log(e.detail.reason));
```

| `reason` | 意味 |
|---|---|
| `'write'` / `'release'` | 同じ割り当て先に書きこんだ、または解放した |
| `'removed'` | チャンネルが一覧から消えた |
| `'disconnect'` | 機器との接続が切れた |
| `'error'` | 登録し直しに失敗した |

## 8 最新値を持ち続ける

`watch()` は、裏で読み取りを続けて、いちばん新しい値を持っておく仕組みです。「いまの値」をすぐに返したい画面や、グラフの描画に向いています。

```js
const watcher = device.channel('TEMP').watch({ intervalMs: 100 });

watcher.latest;    // 直近の値。まだ読めていなければ undefined
watcher.error;     // 直近の読み取りが失敗していれば、その例外。成功していれば null

watcher.addEventListener('value', (e) => console.log(e.detail.value));
watcher.stop();    // やめる
```

- `intervalMs` は読み取りの間隔です（省くと 100 ms）。前の読み取りが終わるまで、次は送りません
- オン・オフのチャンネルでは、通知（7 章）を使って値を追いかけます
- 機器との接続が切れると止まり、`end` イベントが出ます。挿し直したあとは、新しい `device` で `watch()` し直します
- 読み取りの失敗は `error` イベントで届きます

## 9 値を書く

```js
const servo = device.channel('SERVO');
await servo.write(90);       // 90 度へ
await servo.release();       // 駆動を止める
```

`write()` は、機器が受け付けると完了します。渡す値の形は、読むときと同じです。

| 機能の例 | 渡す値 |
|---|---|
| `SERVO`（度） | `90` |
| `LEVEL`、`MOTOR`（％） | `50`、`-50`（`MOTOR` は負で逆転） |
| `RELAY`（オン・オフ） | `true` / `false`（`1` / `0` も可） |
| `STEPPER` | `{ angle: 90, speed: 30 }` |
| `RGB` | `{ index: 0, r: 127, g: 0, b: 0 }`（成分は 0〜127） |

### 出力は、つないでいる間だけ続く

機器は、ホスト（ページ）からの通信が 2 秒とだえると、安全のために出力を止めます。ライブラリは、出力中は自動で機器に問い合わせを送り続けて、出力を保ちます。ページ側は何もしなくてかまいません。

次のときは、出力が止まります。

| 場面 | どうなるか |
|---|---|
| `release()` を呼んだ | その割り当て先の出力が止まる |
| `device.close()`、`slink.close()` を呼んだ | ライブラリが出力をすべて止めてから閉じる |
| ページを閉じた、USB を抜いた | 2 秒以内に機器が自分で止める |
| 機器が再起動した | 止まる。**自動では再開しない**（[10 章](#10-接続中に起きること)の `reset`） |
| タブを裏に回して、通信が 2 秒以上とだえた | 止まる。`outputslost` イベントが出る |

### 知っておくこと

- **範囲外の値は丸めません。** `SERVO` に 200 度を書くと、例外になります。機器が断った場合は `SLinkError`（`code` は `'BAD_REQUEST'`）、機器に送れる大きさを超えていた場合は `SLinkUsageError` です。どちらになるかは、機器が決めている値の細かさによります
- **出力中の割り当て先は読めません。** 同じ端子を入力として読むと、例外（`code` は `'ROLE_CONFLICT'`）になります。`release()` してから読みます
- **ページを読みこみ直しても、前の出力は止まりません。** 新しいページが通信を始めると、機器は出力を保ち続けます。止めてから始めたいときは、出力チャンネルの `release()` を呼びます

```js
// つないだ直後に、出力をすべて止めておく
for (const channel of device.channels) {
  if (channel.access === 'write') await channel.release();
}
```

## 10 接続中に起きること

`device` に届くイベントです。`device.addEventListener('名前', (e) => …)` で受け取り、内容は `e.detail` に入っています。

| イベント | いつ | `e.detail` |
|---|---|---|
| `disconnect` | 接続が切れた | `reason`（下の表） |
| `reset` | 機器が再起動し、ライブラリが復帰を終えた | `lostOutputs`（止まった出力の `port` の配列） |
| `outputslost` | 通信がとだえて、出力が止まったとみなした | `ports`（止まった出力の `port` の配列） |
| `statuschange` | チャンネルの利用状況が変わった（センサーの着脱など） | `channels`（変わったチャンネルの配列） |
| `channelschange` | チャンネルの一覧が変わった（拡張モジュールの着脱など） | `added`、`removed`（チャンネルの配列） |

`disconnect` の `reason`:

| 値 | 意味 | そのあと |
|---|---|---|
| `'unplugged'` | USB が抜かれた | 挿せば、新しい `device` として届く |
| `'closed'` | `close()` を呼んだ | 自動では戻らない |
| `'timeout'` | 機器が応答しなくなった | 自動で探し直す（4 章） |
| `'send-failed'` | 送信に失敗した | 自動で探し直す |
| `'recovery-failed'` | 再起動からの復帰に失敗した | 自動で探し直す |

### 機器が再起動したとき

機器のリセットボタンを押したときなどです。ライブラリが気付いて、接続をやり直します。

- 通知（`subscribe()`）と `watch()` は、そのまま続きます
- **出力は止まったままです。** 勝手に動き出すと危ないので、ライブラリは再開しません。必要なら、ページの側で書き直します

```js
device.addEventListener('reset', async (e) => {
  if (e.detail.lostOutputs.includes(servo.port)) {
    await servo.write(90);   // 続けてよい場合だけ、書き直す
  }
});
```

## 11 例外

読み書きの関数は、失敗すると例外を投げます。`try` 〜 `catch` で受け取ります。

```js
try {
  await device.channel('SERVO').write(200);
} catch (e) {
  if (e.name === 'SLinkError') console.log('機器が断った:', e.code);               // BAD_REQUEST
  else if (e.name === 'SLinkUsageError') console.log('送れない値:', e.message);  // 機器には送っていない
  else throw e;
}
```

| `e.name` | 起きる場面 | 見るところ |
|---|---|---|
| `SLinkError` | 機器がエラーを返した | `e.code`（下の表） |
| `SLinkTimeoutError` | 期限までに応答がなかった | — |
| `SLinkDisconnectedError` | 接続が切れている、または閉じた | `e.reason` |
| `SLinkUsageError` | 呼び方の誤り（入力チャンネルに書こうとした、機器に送れる大きさを超えた値、など）。機器には何も送らない | `e.message` |
| `SLinkProtocolError` | 機器の応答が規格に合わない | `e.message` |

`SLinkError` の `code`:

| `code` | 意味 | よくある原因 |
|---|---|---|
| `'BAD_REQUEST'` | 値や形が受け付けられない | 範囲外の値を書いた |
| `'NOT_PRESENT'` | センサーなどがつながっていない | 外付けのセンサーが外れている |
| `'MEASURE_FAILED'` | 測定に失敗した | センサーの一時的な不調 |
| `'ROLE_CONFLICT'` | その割り当て先は別の使い方をしている | 出力中の端子を読もうとした |
| `'BUSY'` | いまは処理できない | 少し待って、やり直す（`e.retryable` が `true`） |
| `'CHANNEL_DISABLED'` | そのチャンネルは無効になっている | 機器の設定 |
| `'DEVICE_RESET'` | 機器が再起動していた | ライブラリが復帰するので、少し待って、やり直す |
| `'CANCELLED'` | 処理が取り消された | 途中で `release()` した |
| `'UNSUPPORTED_FUNCTION_ID'` / `'BAD_PORT'` | 機器にその機能・割り当て先がない | — |
| `'UNSUPPORTED_COMMAND'` | 機器がその操作に対応していない | — |

`BUSY` を受けても、ライブラリは自動ではやり直しません。書きこみの順番が入れ替わるのを避けるためです。

## 12 実機なしで試す（シミュレーター）

機器が手元に無くても、シミュレーターでページを作って試せます。`SLink.open()` にシミュレーターを渡すだけで、あとの書き方は実機と同じです。

```html
<script type="module">
  import { SLink } from 'https://s-link.github.io/s-link-js/s-link.mjs';
  import { createSimulator } from 'https://s-link.github.io/s-link-js/s-link-simulator.mjs';

  const sim = createSimulator();
  const board = sim.addDevice({
    deviceId: 'SIM-1',
    channels: [
      { function: 'TEMP', port: 2, value: 23.5 },
      { function: 'BUTTON', port: 0, value: false },
      { function: 'SERVO', port: 4 },
    ],
  });

  const slink = await SLink.open({ ports: sim.ports });
  const [device] = await slink.discover();
  console.log(await device.channel('TEMP').read());   // 23.5

  board.setValue('TEMP', 2, 30);         // センサーの値を変える
  board.setValue('BUTTON', 0, true);     // ボタンを押す
  await device.channel('SERVO').write(90);
  console.log(board.getValue('SERVO', 4));            // 90（書きこまれた値）
</script>
```

シミュレーターの機器（上の `board`）でできること:

| 操作 | 内容 |
|---|---|
| `board.setValue(機能, port, 値)` | 入力の値を変える |
| `board.getValue(機能, port)` | 書きこまれた値を見る |
| `board.setStatus(機能, port, 状況)` | 利用状況を変える（`'absent'` でセンサーを外した状態） |
| `board.reset()` | 再起動させる |
| `sim.unplug(board)` / `sim.plug(board)` | USB を抜く / 挿す |
| `board.addChannel(設定)` / `board.removeChannel(機能, port)` | 拡張モジュールの着脱 |

自動の試験では、`createFakeClock()` で作った時計を `createSimulator({ clock })` と `SLink.open({ ports, clock })` の両方に渡すと、時間を手で進められます。例はリポジトリの `test/` にあります。

## 13 困ったとき

| 症状 | 確かめること |
|---|---|
| 「MIDI を使えません」になる | ブラウザーが Web MIDI に対応しているか。ページが `https://` か `localhost` か。MIDI の使用を「ブロック」にしていないか（アドレスバーのサイトの設定で直せます） |
| 機器が見つからない | USB ケーブルが通信に対応しているか（充電専用のケーブルでは見つかりません）。機器のファームウェアが S-LiNK 2.0 か。[確認用のページ](https://s-link.github.io/s-link-js/examples/)の「記録」に、接続しなかった理由が出ます（下の表） |
| 見つかるまで数秒かかる | S-LiNK でない MIDI 機器がつながっていると、応答を待つため最長 3 秒かかります |
| 抜き差ししたら動かなくなった | 挿し直した機器は、新しい `device` として届きます。`deviceconnected` の中でチャンネルを取り直しているか |
| 値が途中から変わらない | タブを裏に回していないか。裏のタブでは、ブラウザーがタイマーを約 1 秒に間引きます |
| 出力が勝手に止まる | タブを裏に回していないか（`outputslost`）。機器が再起動していないか（`reset`） |
| 2 つのタブで開くとおかしくなる | 1 台の機器を使えるページは 1 つです。同時に開くと、応答を取り違えます |
| 学校のネットワークで読みこめない | `github.io` が止められていることがあります。ファイルを自分のサイトに置いてください（2 章） |

機器に接続しなかった理由（`discovery` イベントの `e.detail.report`、または `slink.lastReport`）:

| `reason` | 意味 |
|---|---|
| `'no-response'` | 応答がなかった。S-LiNK 2.0 の機器ではないか、まだ起動中 |
| `'incompatible-version'` | 古い版の S-LiNK 2.0 の機器。ファームウェアの更新が必要 |
| `'init-failed'` | 応答はあったが、初期化の途中で失敗した |
| `'ambiguous'` | 入力と出力のポートの組を決められなかった |
| `'send-failed'` | 送信に失敗した |

```js
slink.addEventListener('discovery', (e) => {
  for (const r of e.detail.report) console.log(r.output, r.reason);
});
```

## 付録 A: 機能の一覧

S-LiNK 2.0 機能表（版 0.5）の 63 件です。機器が持っているのは、このうちの一部です。

- 「値」が 1 つのものは、`read()` が数値（オン・オフは `true` / `false`）を返し、`write()` に数値を渡します
- 「値」が複数のものは、その名前をキーにしたオブジェクトで読み書きします

### 入力（読む）

| 識別子 | 名前 | 単位 | 値 |
|---|---|---|---|
| `DIGITAL_IN` | デジタル入力 | — | オン・オフ |
| `DIGITAL_IN_PU` | デジタル入力（プルアップ） | — | オン・オフ |
| `ANALOG_IN` | アナログ入力 | — | 整数（A/D 値） |
| `VOLT` | 電圧 | `V` | 数値 |
| `VOLT_RMS` | 電圧（実効値） | `V` | 数値 |
| `CURRENT` | 電流 | `A` | 数値 |
| `CURRENT_RMS` | 電流（実効値） | `A` | 数値 |
| `RESIST` | 抵抗 | `ohm` | 数値 |
| `CAP` | 静電容量 | `F` | 数値 |
| `IND` | インダクタンス | `H` | 数値 |
| `POWER` | 電力 | `W` | 数値 |
| `ENERGY` | 電力量 | `J` | 数値 |
| `EFIELD` | 電界 | `V/m` | 数値 |
| `MAG` | 磁束密度 | `T` | `x` `y` `z` |
| `FREQ` | 周波数 | `Hz` | 数値 |
| `GATE_TIME` | 通過時間 | `s` | `duration` `count` |
| `ILLUM` | 明るさ | `lx` | 数値 |
| `UV` | 紫外線 | `1` | 数値 |
| `WAVELENGTH` | 波長 | `nm` | 数値 |
| `REFRACT` | 屈折率 | `1` | 数値 |
| `TEMP` | 温度 | `degC` | 数値 |
| `HUMID` | 湿度 | `percentRH` | 数値 |
| `PRESS` | 気圧 | `hPa` | 数値 |
| `DIFF_PRESS` | 差圧 | `hPa` | 数値 |
| `CO2` | 二酸化炭素 | `ppm` | 数値 |
| `O2` | 酸素 | `percent` | 数値 |
| `PH` | pH | `1` | 数値 |
| `ORP` | 酸化還元電位 | `V` | 数値 |
| `DO` | 溶存酸素 | `mg/L` | 数値 |
| `TURB` | 濁度 | `FNU` | 数値 |
| `EC` | 導電率 | `S/m` | 数値 |
| `DIST` | 距離 | `mm` | 数値 |
| `DISP` | 変位 | `mm` | 数値 |
| `SPEED` | 速度 | `m/s` | 数値 |
| `ACCEL` | 加速度 | `m/s2` | `x` `y` `z` |
| `GYRO` | 角速度 | `deg/s` | `x` `y` `z` |
| `ANG_ACCEL` | 角加速度 | `deg/s2` | `x` `y` `z` |
| `FORCE` | 力 | `N` | 数値 |
| `TORQUE` | トルク | `N·m` | 数値 |
| `STRAIN` | ひずみ | `1` | 数値 |
| `MASS` | 質量 | `kg` | 数値 |
| `ENCODER` | 回転量 | `deg` | 数値 |
| `POSITION` | 位置 | `mm` | `x` `y` `z` |
| `GEO_POSITION` | 緯度・経度 | `deg` | `latitude` `longitude` |
| `BUTTON` | ボタン | — | オン・オフ |
| `POT` | つまみの位置 | `percent` | 数値 |
| `PIR` | 人の検知 | — | オン・オフ |
| `PROXIMITY` | 近接 | — | オン・オフ |
| `MAGNET_NEAR` | 磁気近接 | — | オン・オフ |
| `HEART` | 心拍 | `bpm` | 数値 |

### 出力（書く）

| 識別子 | 名前 | 単位 | 値 |
|---|---|---|---|
| `LEVEL` | 出力の強さ | `percent` | 数値 |
| `SERVO` | サーボモーター | `deg` | 数値 |
| `VOLT_OUT` | 電圧を出す | `V` | 数値 |
| `RELAY` | 制御スイッチ（リレー） | — | オン・オフ |
| `MOTOR` | モーター | `percent` | 数値 |
| `PUMP` | ポンプ | `percent` | 数値 |
| `FAN` | 送風 | `percent` | 数値 |
| `VIBRATOR` | 振動 | `percent` | 数値 |
| `ELECTROMAG` | 電磁石 | `percent` | 数値 |
| `SOLENOID` | 押し出し | — | オン・オフ |
| `STEPPER` | ステッピングモーター | `deg` | `angle` `speed` |
| `RGB` | フルカラー LED | — | `index` `r` `g` `b` |
| `HEATER` | 加熱・冷却 | `percent` | 数値 |

- `GATE_TIME` の `count` と `STEPPER` の `speed` は、単位の換算をしない整数です
- `RGB` の `index` は LED の番号、`r` `g` `b` は 0〜127 です

## 付録 B: オプションの一覧

### `SLink.open(options)`

ふつうは何も渡さなくてかまいません。

| オプション | 既定 | 内容 |
|---|---|---|
| `ports` | Web MIDI | 通信の口。シミュレーターを使うときに `sim.ports` を渡す |
| `filter` | すべて | 探す対象の MIDI ポートを絞る関数。`(port) => port.name.includes('micro:bit')` のように書く。`port` は `{ id, name, type }` |
| `autoDiscover` | `true` | あとから挿した機器を自動で探すか |
| `rediscoverDelaysMs` | `[3000, 6000, 12000]` | 探し直すまでの待ち時間。空の配列で探し直さない |
| `helloTimeoutMs` / `helloRetries` | `1000` / `2` | 探すときに応答を待つ時間と、送り直す回数 |
| `keepaliveMs` | `500` | 出力や通知を保つための、送信の間隔の上限 |
| `statusPollMs` | `1000` | 利用状況を確かめる間隔。`0` で確かめない |
| `responseMarginMs` | `150` | 応答の期限に足す余裕 |
| `portNames` | `true` | つないだときに、割り当て先の名前を取得するか |

### `channel.subscribe(listener, options)`

| オプション | 既定 | 内容 |
|---|---|---|
| `poll` | `true` | 通知に対応していない機器で、定期読み取りに切り替えるか。`false` にすると例外になる |
| `pollIntervalMs` | `50` | 定期読み取りの間隔 |

### `channel.watch(options)`

| オプション | 既定 | 内容 |
|---|---|---|
| `intervalMs` | `100` | 読み取りの間隔 |

## 付録 C: 機能表にない機能を使う

機能表にない機能番号のチャンネルも、一覧には出ます。`name` は `null` で、値は `Uint8Array`（7 bit のバイト列）のまま読み書きします。

機種ごとの独自の機能（`0x3E00`〜`0x3EFF`）は、定義を登録すると、ほかの機能と同じように名前と数値で扱えます。登録は、機器を探す前に行います。

```js
SLink.defineModel('com.example.board', {
  functions: [{
    id: 0x3E00, name: 'IR_CODE', access: 'read', kind: 'quantity', unit: '1',
    fields: [{ name: 'value', type: 'U28', scaled: false }],
  }],
});
```

定義は、機器の `modelId` が、登録した名前と完全に一致したときだけ使われます。
