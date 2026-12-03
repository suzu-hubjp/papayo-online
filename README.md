# パパヨー オンライン (外部URL版)

身内だけで遊ぶための非公式ファン版です。公式ロゴ・アートは使わず、色と数字だけで表現しています。
公開・ストア公開はしない前提で使ってください。

Muse のスペース版と違い、これは Muse の外で動く普通の Web アプリです。
デプロイした URL を渡せば、誰でもスマホ/PC のブラウザで開いて、ルームコードで対戦できます。

## 遊び方

1. URL を開き、名前を入力
2. ホストが「ルームを作る」→ 4文字のルームコードが発行される
3. 他の人は「部屋に入る」でコードを入力して参加
4. ロビーでホストが CPU席の追加・ラウンド数・CPUレベル (Lv1〜Lv5、標準はLv3) を設定してスタート
5. 配布 → 左隣へパス → ダイスでパパヨー決定 → トリック → 自動集計 → 次ラウンド/最終結果
6. 手札はサーバー管理で、本人の画面にしか送られません。切断しても、同じ端末から開き直せば自動で再接続します

ルール: 3〜8人 / 5スート60枚 (7-8人は56枚) / パヨーは数字通り失点、パパヨー (ダイスで決まったスートの7) は40点失点、1ラウンド合計250点 / マストフォロー・切り札なし / 失点が少ない人が勝ち。

## ローカルで動かす

```bash
npm install
npm start        # http://localhost:3000
```

ポートは環境変数 `PORT` で変えられます。

## テスト

```bash
npm test
```

サーバーを自動起動し、WebSocket で4人 (+CPU混在ルーム) を模擬して1ラウンド通しプレイします。
失点合計250点・手札が他人に見えないこと・再接続できることを確認します。

## Render にデプロイする手順 (無料枠)

1. このフォルダを GitHub リポジトリに push する
2. https://render.com でアカウント作成 → 「New」→「Web Service」→ リポジトリを選択
3. 設定:
   - Runtime: Node
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: Free
4. 「Create Web Service」を押すと `https://xxxx.onrender.com` の URL が発行される
5. その URL を遊ぶ人だけに渡す (無料枠は一定時間アクセスがないとスリープし、初回アクセスに少し時間がかかります)

※ ルーム情報はサーバーのメモリ上にだけ保持されます。再起動/スリープ復帰で進行中のルームは消えます。

## Railway にデプロイする手順

1. このフォルダを GitHub リポジトリに push する
2. https://railway.app でアカウント作成 → 「New Project」→「Deploy from GitHub repo」
3. Start Command は `npm start` (自動検出されます)。環境変数 `PORT` は Railway が自動で渡します
4. 「Settings」→「Networking」で公開ドメインを発行し、その URL を遊ぶ人に渡す

## 構成

- `server.js` — HTTP (静的配信) + WebSocket サーバー本体、ルーム管理
- `lib/game.js` — デッキ/得点/CPU (パス・プレイ、Lv1〜Lv5) のロジック
- `public/` — ビルド不要のクライアント (index.html / style.css / app.js)
- `test/test.js` — 自動テスト
