# AnkiAt

AT Protocol 上の暗記学習アプリ。デッキと回答履歴はすべて自分の PDS に保存され、AnkiAt のユーザー同士でデッキを共有できます。AnkiConnect 経由で Anki のデッキを取り込み、学習結果を双方向に同期します。独自のバックエンドサーバーや DB はありません（静的 SPA）。デッキの URL の OGP だけは Cloudflare Pages Functions で返します（`functions/`、状態は持たない）。

- 仕様書: [docs/SPEC.md](docs/SPEC.md)
- Lexicon: [lexicons/com/suibari/ankiat/](lexicons/com/suibari/ankiat/)
- 公開 URL: https://ankiat.suibari.com

## 開発

```sh
pnpm install
pnpm dev        # http://127.0.0.1:5173 （localhost ではなく 127.0.0.1 で開く）
pnpm test       # ユニットテスト・結合テスト（vitest。デッキの OGP を workerd の上で動かすテストを含む）
pnpm check      # 型チェック（Functions も含む）
pnpm pages:dev  # ビルドして Pages Functions つきで動かす（http://127.0.0.1:8788、OGP の確認用）
```

開発中は OAuth のループバッククライアントとして動作します（`PUBLIC_APP_URL` が未設定のとき）。

## ビルドとデプロイ

```sh
pnpm build      # build/ に静的ファイルを出力
```

- `.env.production` の `PUBLIC_APP_URL` から `build/client-metadata.json` が生成されます。
- Cloudflare Pages にデプロイします。ビルド出力は `build/`、`functions/` は Pages が自動で Functions としてデプロイします（デッキの OGP 用。docs/SPEC.md 3.8）。
- 存在しないパスは `index.html` を返します（SPA のフォールバック。Pages は `404.html` がなければ自動でそうなります）。
- Functions の互換日付は Pages のダッシュボードで決まっています（2026-11-20、互換フラグなし）。変えたら `test/workerd/runtime.ts` と `pages:dev` もそろえます。

### デッキの OGP（リンクのカード）を変えたとき
- **workerd のテスト**（`test/workerd/og-functions.test.ts`）: `wrangler pages functions build` でまとめた Functions を、本番と同じ互換日付の Miniflare で動かします。Node と Workers では fetch などの振る舞いがちがうので、Node だけのテストにしないでください。外への通信はにせの返事で、ネットには出ません。miniflare は wrangler が使う版と同じにします（ずれるとテストで知らせます）。
- **失敗はログに出ます**: 共通の OGP（`og.png`）に戻したときは `[ankiat] og page|image fallback: パス: 理由` を `console.warn`（デッキがない）か `console.error`（取得・描画の失敗）で出します。Cloudflare の Functions のログ（リアルタイムログ / `wrangler pages deployment tail`）で見えます。失敗時の応答は `no-store` で、デッキの情報も取れたものだけをキャッシュします。
- **本番の点検**: `node scripts/check-cards.mjs [サイトの URL] [ハンドル]` が、持ち主の公開デッキ（`listed: false` でないもの）のカードを、クローラーと同じく取得して確かめます。GitHub Actions の「デッキのリンクのカードの監視」（`.github/workflows/card-health.yml`）が毎日 9:41 (JST) に本番へ実行し、共通の画像に落ちていたら失敗します。デプロイのあとは Actions から手動で実行してください。

| 環境変数 | 説明 |
|---|---|
| `PUBLIC_APP_URL` | 本番の公開 URL（末尾スラッシュなし）。OAuth の `client_id` に使う |
| `PUBLIC_HANDLE_RESOLVER` | ハンドル解決に使う XRPC サービス（既定: `https://bsky.social`） |

## 技術メモ

- SvelteKit 3（adapter-static）。`$lib` ではなく `#lib/...`（package.json の subpath imports）を使い、`.ts` は `.js` 拡張子で import する。
- 環境変数は `src/env.ts` の `defineEnvVars` で定義し、`$app/env/public` から読む。
- FSRS は ts-fsrs v6（FSRS-7、fuzz なし）。学習状態は回答履歴を再生して求める。
- AnkiConnect は旧 API（version 6）。Chrome の Local Network Access のため fetch に `targetAddressSpace: 'loopback'` を指定している。
