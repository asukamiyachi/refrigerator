# 運用手順（もんすたーれいぞうこ）

## 環境変数

| 名前 | 必須 | 内容 |
|---|---|---|
| `TURSO_DATABASE_URL` | 本番で必須 | Turso の DB URL（`libsql://…`） |
| `TURSO_AUTH_TOKEN` | 本番で必須 | Turso のトークン（管理者が Vercel に直接設定。コード・ログに書かない） |
| `APP_PASSWORD` | 推奨 | 合言葉。設定するとログインが必要になる。未設定なら従来どおり誰でも使える |
| `SESSION_SECRET` | 推奨 | ログイン Cookie の署名鍵（32文字以上のランダムな文字列）。未設定なら `APP_PASSWORD` から作る |

## ログイン（合言葉）を有効にする

1. 長くて推測されにくい合言葉を決める（例：単語4つ以上）。
2. Vercel の Project Settings → Environment Variables に `APP_PASSWORD` と `SESSION_SECRET` を Production 用に追加する。
   - `SESSION_SECRET` の作り方の例：`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
3. 再デプロイする（環境変数は再デプロイ後に反映）。
4. スマホでアプリを開き、合言葉を入れる。ログインは30日有効（Cookie：HttpOnly・Secure・SameSite=Lax）。

- 既存の食材・履歴・設定・学習済み商品名はそのまま使える（データの持ち主は変えない。全員で1つの冷蔵庫を共有する方式）。
- 全員をログアウトさせたいときは `SESSION_SECRET` を変えて再デプロイする。
- 合言葉の総当たり対策：同じIPから10回間違えると10分待ち（サーバー1台の中だけで数える簡易なもの）。強い合言葉を使うこと。
- 書き込み（GET以外）は、Origin / Referer がアプリ自身のときだけ受け付ける（CSRF対策）。合言葉を設定すると、Origin の無いリクエストも拒否する。
- ログアウトすると、端末に残した表示用データ（localStorage）と撮影中の内容（sessionStorage）を消す。
- Service Worker は v9 から API の応答を保存しない（旧版の保存分は更新時に削除）。

## 未設定のままにする場合の注意

`APP_PASSWORD` が未設定だと、URL を知っている人は誰でも食材の閲覧・登録・削除ができる。Vercel 側のアクセス制限（Deployment Protection）で守っているかどうかは、このリポジトリからは確認できない（未確認）。

## ロールバック

- アプリ：Vercel の Deployments から前のデプロイを Promote する。
- ログインだけ止めたい：`APP_PASSWORD` を削除して再デプロイ（データは消えない）。
