# #578 WASM限定プレビュー

`/backgammon/?wasmPreview=1` でメイン画面とWorkerの両方をWASM必須にする。SIMD非対応・読込失敗時は既存ローダーでScalarを試す。読み込めない場合は開始を止める。手番・着手UI、ヒント、棋譜表示を通常画面で確認する。従来の `?backend=auto|wasm|js` はそのまま利用できる。プレビューでは従来のノイズ付きキューブ探索を避けるため難易度の評価ノイズと初心者のブロット補正を切り、UIの単手操作と棋譜生成は維持する。

## 初回レビュー対応

[Trainer #94 の既存 Cloudflare PR プレビュー](https://github.com/dj-kusuha/backgammon-trainer/pull/94)の `/wasm578-miniapp/backgammon/?wasmPreview=1` に検証用コピーを置く。コピーはこのPRの実装コミット `51062e5cdb437e4ae8e76d15bd4bf0e9ee0ce04c` に固定し、共通ポリシーを照合したうえで [Engine #637](https://github.com/dj-kusuha/backgammon_engine/pull/637) の固定成果物からSIMD・Scalarバイナリを配備する。既存のGitHub Pages配信に追加設定は不要。Trainerプレビューの `/wasm-preview-provenance.json` で配備コミットと各固定入力を確認できる。

`node tests/backgammon/app-wasm-preview-browser.mjs` はブラウザで着手・ヒント・MAT表示を通し、メイン画面とWorkerの稼働バックエンドを確認する。SIMDの配信失敗からScalarに切り替わるケース、両WASMまたはWorkerの取得失敗で開始を拒否するケース、`?backend=js` による切り戻しを含む。Playwrightの入口は `PLAYWRIGHT_MODULE`、ブラウザは `BROWSER_ENGINE=webkit` または既定のChromiumを使用できる。ビルド済みコピーには `MINIAPP_DOCS_ROOT`、HTTPS配信先にはクエリなし・末尾スラッシュ付きの `MINIAPP_BASE_URL` を指定する。

CloudのChromiumでいずれのバックエンドとエラー経路も確認した。CloudではPlaywrightのWebKit取得先と `workers.dev` への接続が403で拒否された。WebKitはPRのCI結果、iPhone実機は配信先での対局・ヒント・稼働バックエンドを別々に確認する。純JS経路は上記の切り戻し確認の範囲。
