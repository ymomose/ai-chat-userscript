# AI Chat Overlay 会話保存 Worker

AI Chat Overlay（`ai-chat/ai-chat.user.js`）の会話履歴を保存する Cloudflare Worker です。

UserScript マネージャー（Tampermonkey など）のストレージは、スクリプトが動くすべてのページで毎回まるごと読み込まれます。そのため、会話履歴が増えるほどページの読み込みが遅くなります。この Worker を設定すると、会話の本文と添付ファイルは Cloudflare 側に保存されます。手元のストレージには設定などの小さな情報だけが残り、会話は開いたときにだけ読み込まれます。

- **D1**: ユーザー、会話の一覧（タイトル・ドメイン・日時・サイズ）、設定（1 項目 1 行）
- **R2**: 会話の本文（`u/<ユーザー>/c/<会話>/conv.json`）と添付ファイル（`.../a/<添付>`）
- **ユーザー**: 招待コードで各自が登録します。データはユーザーごとに分かれ、他のユーザーの会話は見えません。同じアクセストークンを使えば、複数のデバイスで同じ履歴を共有できます。
- **設定の同期**: 全体設定（API キーを含む）、ドメイン別設定（プロンプト上書き・テンプレート・抽出モード）、GitHub トークンも保存し、同じアカウントのデバイス間で同期します。項目ごとに新しいほうを採用するので、別のデバイスで違う項目を変えても上書きし合いません。FAB の位置・パネルの高さ・Worker の接続情報・Agents API の通信方式は、デバイスごとの設定として同期しません。

## デプロイ手順

Cloudflare アカウント（無料プランで動きます）と Node.js 22 以降が必要です。

```bash
cd worker
npm install
npx wrangler login
```

1. D1 データベースを作ります。

   ```bash
   npx wrangler d1 create aicx-storage
   ```

   出力された `database_id` を、`wrangler.jsonc` の `REPLACE_WITH_D1_DATABASE_ID` と置き換えます（Wrangler が自動で書き込むか尋ねてきた場合は、それに任せてもかまいません）。

2. R2 バケットを作ります。

   ```bash
   npx wrangler r2 bucket create aicx-storage
   ```

3. テーブルを作ります。

   ```bash
   npx wrangler d1 migrations apply aicx-storage --remote
   ```

4. 招待コードを設定します。推測されにくい長い文字列にしてください（例: `openssl rand -base64 24` の出力）。

   ```bash
   npx wrangler secret put INVITE_CODE
   ```

5. デプロイします。

   ```bash
   npx wrangler deploy
   ```

   表示された URL（`https://aicx-storage.<サブドメイン>.workers.dev`）を控えておきます。

## UserScript 側の設定

1. AI Chat Overlay の **設定 → クラウド保存** を開きます。
2. **Worker の URL**、**招待コード**、**表示名** を入力して「登録してこのデバイスで使う」を押します。
3. このデバイスに保存されていた既存の履歴は、自動で Worker に送信されます。送信が済んだ会話は、手元のストレージから削除されます。

他のデバイスで同じ履歴を使う場合は、登録済みのデバイスで「トークンをコピー」を押します。コピーしたトークンを、新しいデバイスの「トークンでログイン」に貼り付けてください。

ほかの人に使ってもらう場合は、Worker の URL と招待コードを伝えます。各自が登録すると、それぞれ専用の保存領域ができます。

## 更新するとき

Worker のコードを新しいバージョンにしたときは、テーブルの追加（`migrations/` の新しいファイル）を反映してからデプロイします。

```bash
npx wrangler d1 migrations apply aicx-storage --remote
npx wrangler deploy
```

## 運用

- **新規登録を止める**: `npx wrangler secret put INVITE_CODE` で招待コードを変更します。登録済みのユーザーには影響しません。
- **ユーザーのアクセスを取り消す**: 次のコマンドでユーザーを削除すると、そのトークンは使えなくなります。

  ```bash
  npx wrangler d1 execute aicx-storage --remote --command "SELECT id, name, created_at, last_seen_at FROM users"
  npx wrangler d1 execute aicx-storage --remote --command "DELETE FROM users WHERE id = '<ユーザー ID>'"
  ```

  そのユーザーの会話データは R2 の `u/<ユーザー ID>/` に残ります。不要であれば Cloudflare ダッシュボードの R2 から削除してください。ユーザー本人が API（`DELETE /v1/me`）でアカウントを削除した場合は、会話データも一緒に削除されます。
- **ログ**: Workers Logs が有効になっています。Cloudflare ダッシュボードの Worker の「Logs」で確認できます。

## セキュリティ

- アクセストークンは SHA-256 のハッシュだけを保存します。トークン自体は登録時に一度だけ返されます。
- UserScript は `GM_xmlhttpRequest` で通信します。そのため CORS ヘッダーは返しません。ページ側のスクリプトからブラウザ経由でこの API を呼ぶことはできません。
- 会話と設定は暗号化せずに保存します。設定には Gemini / Claude の API キーと GitHub トークンも含まれます。Cloudflare アカウントの管理者は、すべてのユーザーの R2 / D1 の内容（API キーを含む）を読めます。管理者を信頼できる範囲で使ってください。
- 招待コードを知っている人は誰でも登録できます。コードの共有範囲に注意してください。

## API

`Authorization: Bearer <トークン>` が必要です（`/v1/health` と `/v1/register` を除く）。

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/v1/health` | 稼働確認 |
| POST | `/v1/register` | `{ invite, name }` で登録し、`{ token, user }` を返す |
| GET / DELETE | `/v1/me` | 自分の情報 / アカウントと全データの削除 |
| GET | `/v1/stats` | 会話数・容量（ドメイン別） |
| GET | `/v1/conversations?host=&limit=&before=` | 会話の一覧（更新日時の新しい順） |
| GET / PUT / DELETE | `/v1/conversations/:id` | 会話の取得 / 保存 / 削除。PUT は保存済みのほうが新しい（`updatedAt` が大きい）と 409 を返す。PUT は一覧用の情報（`id`・`host`・`title`・`mode`・`pageUrl`・`pageTitle`・`createdAt`・`updatedAt`・`msgCount`）を URL エンコードした JSON として `X-Aicx-Meta` ヘッダーで受け取り、本文は解析せずに R2 へ保存する（無料プランの CPU 時間 10 ms に収めるため）。ヘッダーがない場合は本文の JSON から読み取る |
| POST | `/v1/conversations/sweep` | `{ updatedBefore, host?, keep? }` に当てはまる会話の一括削除（保持期限による削除など） |
| GET / PUT | `/v1/conversations/:id/attachments/:aid` | 添付ファイル |
| GET | `/v1/settings` | 保存されている設定（`{ entries: [{ key, value, updatedAt }] }`） |
| PUT | `/v1/settings` | `{ entries }` を保存し、保存後の全設定を返す。保存済みのほうが新しい項目は上書きしない |

## ローカルでの開発

```bash
cd worker
printf 'INVITE_CODE=test-invite\n' > .dev.vars
npm run migrate:local
npm run dev        # http://127.0.0.1:8787
```

UserScript の設定で Worker の URL に `http://127.0.0.1:8787` を入れると、ローカルの Worker で試せます。
