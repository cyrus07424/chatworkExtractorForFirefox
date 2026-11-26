# Chatwork Room Backup (Crawler) — Firefox アドオン

API ではなく、**開いている Chatwork タブをクローリング**してトークルームを
バックアップする Firefox 用アドオンです。
収集方式は既存の Playwright 版 `mains.DownloadAllChatLogs` を参考にしています。

## ダウンロード / リリース

- `main` ブランチへ push されるたびに GitHub Actions
  (`.github/workflows/release.yml`) が `.xpi` をビルドし、
  Releases の **Latest** を作り直します。バージョン別のリリースは作らず、
  常に最新版が1個だけ置かれます
- 成果物: `chatwork-extractor-for-firefox.xpi`
  （Releases ページの Latest からダウンロードできます）
- この xpi は未署名です。通常の Firefox では `about:debugging` からの
  一時読み込み、または Developer Edition / Nightly での利用を想定しています

リポジトリ直下がそのままアドオンのルートです（`manifest.json` がルートにあります）。

## Playwright 版との対応

| Playwright 版 | アドオン版 |
|---|---|
| `page.navigate("https://www.chatwork.com/#!rid…-1")` | コンテンツスクリプトが `location.hash = "#!rid<rid>-1"` で遷移 |
| 別スレッドで `_timeLine.children[0]` を上→下へスクロールし続ける | 収集ループごとに上→下へスクロールし、新規 `data-mid` が増えたか判定 |
| `#_mainContent #_timeLine [data-mid][data-index]` を全件取得 | 同じセレクタで収集し、`mid` で重複排除 |
| `data-mid / data-index / data-deleted / data-bookmarked` | 同じ属性をそのまま記録 |
| 投稿者 `[data-testid='timeline_user-name']`、時刻 `[data-tm]` | 同じ |
| 本文は `pre` 直下の要素群（`data-cwtag` / `data-cwopen` / `class`）を解釈 | 同じ解釈をプレーンテキスト化（下記の差分参照） |
| ルーム名は `#_roomTitle` | 同じ |
| 出力は Excel (リッチテキスト装飾付き) | 出力は ZIP 内の CSV + JSON（装飾は再現しない） |

差分・割り切り:
- Excel のフォント色付け等のリッチテキスト装飾は再現しません。
  `[TO ALL]` / `[TO]` / `[RE <mid>]` / 引用の `> ` / `[info]` / `[code]` といった
  マーカーはプレーンテキストとして本文に残します
- 添付ファイルは Playwright 版には無い処理です。メッセージ内の
  ダウンロードらしきリンク (`download` / `file` を含む URL) を候補として拾い、
  ページのログイン済みセッションで取得を試みます。拾えなかったものも
  `files.csv` に候補として記録します（実ファイルの完全取得は保証しません）


## 実タブ調査で確認したこと (2026-11-26、Chrome の Chatwork タブ)

- ルームはサイドバーに `role="tab"` で29件並ぶ（この範囲では仮想化なし）。
  名前は取れるが rid はタブの属性からは分からないため、名前しか分からない
  ルームは開始時にタブをクリックして開き、URLハッシュから rid を確定させる
- 履歴の読み込み: 「もっと読み込む」ボタンは無く、最上部の
  「メッセージを読み込んでいます...」表示と、上スクロールでの追加読み込みのみ。
  初期表示40件 → 上スクロールで80件（最古まで）を確認
- 添付ファイル: リンク形式は `gateway/download_file.php?bin=1&file_id=<数値>&preview=0`、
  テキストは「<ファイル名> (<サイズ>)」。`file_id` を抽出して記録する
- 注意: この調査環境では DevTools / JS評価が使えず、`data-mid` 等の属性と
  `#_timeLine` 等のレガシーIDの有無は直接確認できていない。
  Firefox 側で実DOMを確認するため、ポップアップに「DOM診断」ボタンを付けた
  （各セレクタの存在と件数、スクローラーの scrollHeight 等を返す）

## 開始時オプションダイアログ

収集を開始すると、Chatwork のタブ内に設定ダイアログが表示される。

- 対象ルームの複数選択（名前で絞り込み、全選択／全解除／表示中のみ選択）
- 添付ファイルをダウンロードするか
- メッセージの JSON も出力するか
- 終了後に元のルームへ戻るか
- スクロール後の待機時間、新規が増えない回数（完了判定）、最大ループ回数

ページ右下の「CWバックアップ」ボタンからも同じダイアログを開ける
（ポップアップを開かなくても開始できる）。

## 使い方

1. Firefox で Chatwork (https://www.chatwork.com/) を開いてログインする
2. `about:debugging#/runtime/this-firefox` →「一時的なアドオンを読み込む」で
   このフォルダの `manifest.json`（または xpi）を選ぶ
3. Chatwork タブでアドオンのポップアップを開く
4. 「このタブからルーム一覧を取得」→ 対象にチェック（拾えない場合は
   ルームIDを直接指定欄に1行1件で入力）
5. 「選択したルームのバックアップを開始」
   - 実行はページ側（コンテンツスクリプト）で進むので、ポップアップは閉じてよい
   - 進捗と停止ボタンはページ右下のオーバーレイに出る
   - タブ自体は閉じないこと。そのタブが作業場になります
6. 完了すると `chatwork-crawl-backup-<日時>.zip` のダウンロードが始まる

## 出力 ZIP の構成

```
rooms.csv / manifest.json
<room_id>_<ルーム名>/
  messages.csv   … 列: mid / index / 投稿者 / 本文 / 投稿時間 / deleted / bookmarked
  messages.json  … 同内容の JSON
  files.csv      … 添付候補の一覧 (message_id / ラベル / URL / ローカル保存先 / 状態)
  files/         … 取得できた添付ファイル本体
```

## ルーム一覧が拾えない場合

サイドバーの DOM は Chatwork の画面仕様に依存します。アドオンは
`#!rid` を含むリンク、`data-rid` 等の属性、ルームリスト領域らしき要素、
現在開いているルームのハッシュ、の順に複数の手がかりで探しますが、
画面構成によっては拾えないことがあります。その場合はルームIDの直接指定を
使ってください（ID はルームを開いたときの URL の `#!rid` の後ろの数字です）。

## Chrome について

コンテンツスクリプト方式なので Chrome への移植は容易な想定です。
差分は主に Manifest V3 化（`browser_action` → `action`、`browser.*` → `chrome.*`
もしくは `browser` ポリフィル、ホスト権限の分離）です。
Chrome のタブと繋ぐタイミングで合わせて対応します。

## 既知の制限

- 作業タブでルームを次々に開くため、収集中はそのタブを操作しないでください
- スクロールで読み込ませる方式のため、非常に長い履歴では時間がかかります。
  「新規なしで終了する連続回数」「最大ループ回数」で打ち切りを調整できます
- 未署名アドオンのため、通常の Firefox では一時読み込みのみ（再起動で消えます）
- バックアップ ZIP には個人情報が含まれるため、保存場所は利用者側で管理してください

## ライセンス

MIT License（詳細は [LICENSE](LICENSE) を参照）
