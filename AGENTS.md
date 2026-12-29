# AGENTS.md — s-link.js

このリポジトリで作業する AI エージェント向けの案内です。

s-link.js は、S-LiNK 2.0 の機器をブラウザーから Web MIDI で読み書きするためのライブラリです。機種に依存せず、機器が宣言した「チャンネル」（機能と割り当て先の組）を読み書きします。

- 使い方は `README.md`、設計の考え方と内部の構成は `DESIGN.md` にあります。**作業の前に両方を読みます。API や動作を変えたら、両方を直します。**
- 実装している仕様: S-LiNK 2.0 規格書・機能表 版 0.6（`version_minor` 2、`function_table_revision` 1）。公開元は https://github.com/s-link/s-link-spec
- 文書、コメント、コミットメッセージは日本語で書きます。

## コマンド

```bash
npm install
npm test             # 試験（Node 標準の node:test。シミュレーター相手で、実機は要らない）
npm run typecheck    # 型の検査（tsc）
npm run check        # typecheck と test をまとめて実行
npm run build        # dist/ に s-link.js・s-link.mjs・s-link-simulator.mjs と型定義を出力
npm run build:table -- <機能表のマークダウンの場所>   # 機能表のデータを作り直す（DESIGN.md の 12 章）
```

Node 20 以上が要ります。

## 構成

- ソースは JavaScript（ES モジュール）。型は JSDoc で書き、`tsc` で検査して型定義を出力します。TypeScript のファイルにしません。
- `src/s-link.js` … 公開 API の出口。`src/simulator/index.js` … シミュレーターの出口（別の入口）
- `src/device/` … 利用者が触る層（`slink.js` 探索と探し直し、`device.js` 維持送信と再起動からの復帰、`channel.js`、`subscription.js`、`watcher.js`）
- `src/connection/` … リクエストと応答の対応付け、期限、番号の採番
- `src/functions/` … 機能ごとの型と単位。`table.generated.js` は生成物（手で直さない）
- `src/codec/` … バイト列の符号化と復元。`src/transport/web-midi.js` … Web MIDI との口
- `tools/function-overrides.json` … 機能表のマークダウンから機械的に読めない情報
- `examples/index.html` … 確認用のページ（`src/` を直接読みこむ。ビルドは要らない）
- `test/` … 試験。`test/helpers.js` に、シミュレーターへの接続などの共通の処理があります。`test/spec/test-vectors.json` は仕様リポジトリのテストベクタの複製（手で直さない。仕様が改訂されたら入れ替える）
- `dist/` … 生成物。`main` にはコミットしません（`.gitignore` で除外）

層の依存は `device` → `connection` → `functions` → `codec` の一方向です。逆向きの参照を足しません。

## 決まり

- **S-LiNK 2.0 専用の汎用ライブラリです。** 特定の機種やほかのライブラリの API に合わせません。旧方式（Firmata、S-LiNK 1.0 / 1.1）は入れません。
- **実行時の依存はゼロです。** `dependencies` を足しません。rollup のプラグインも使いません。
- **外部のホストを増やしません。** 学校のフィルタリングの内側で使われます。CDN や外部の書体などを読みこむ処理を足しません。
- **黙って直しません。** 範囲外の値を丸めない。出力中の割り当て先を勝手に解放しない。再起動や再接続のあと、出力を勝手に再開しない。
- 仕様が課す義務（維持送信、番号の採番、応答期限、再起動後の通知の再登録）は、ライブラリが果たします。利用者に書かせません。
- 機器の認定は、MIDI ポートの名前ではなく `HELLO` への応答で決めます。名前で絞りこむ処理を足しません。
- 名称の表記は「S-LiNK」（i だけ小文字）。旧方式を指すときも「S-LiNK 1.1」と書きます。
- 機能表が改訂されたら `npm run build:table` で作り直します。生成が失敗したら、`table.generated.js` ではなく `tools/function-overrides.json` を直します。
- 仕様の不備に気付いたら、ライブラリの側で独自に補わず、`DESIGN.md` の 10 章に書きます。
- パッケージ名、版の番号、ライセンス（Apache License 2.0）を勝手に変えません。npm には公開していません（`package.json` は `private: true`）。

## 確認のしかた

- コードを変えたら `npm run check` を通します。
- 新しい動作には `test/` に試験を足します。試験は、シミュレーター（`createSimulator`）と手で進められる時計（`createFakeClock`）で動かします。直した不具合は、修正を外すと落ちる試験で押さえます。
- 画面は、このフォルダーを HTTP で配信して `examples/` を開きます（例: `python3 -m http.server` のあと `http://localhost:8000/examples/`）。ファイルを直接開いても動きません。
- 実機でしか確かめられないものがあります: Web MIDI での接続（SysEx の許可）、USB の抜き差し、非表示のタブでの維持送信、応答期限の余裕、複数台の同時接続。試していないものは、報告に「未確認」と書きます。
- Chrome の Web MIDI では、`close()` が少し遅れて効き、`statechange` はポートごとに届きます。`test/hotplug.test.js` の偽の MIDIAccess がこの動作を模しています。抜き差しまわりを変えたら、この試験を見ます。

## コミットと配信

- コミットや push は、頼まれてから行います。
- コミットに AI の帰属表示（`Co-Authored-By` など）を付けません。
- 配信しているのは `gh-pages` ブランチ（`main` とは独立した履歴）の `s-link.js`・`s-link.mjs`・`s-link-simulator.mjs`・`examples/index.html` です。`main` に `dist/` を足したり、`gh-pages` を `main` から作り直したりしません。配信の更新はメンテナーが行います。
