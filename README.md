# 知識AI庫

丟照片就存檔，幾年後用關鍵字找回來的個人知識庫。拍下電視畫面、招牌、海報，AI（Google Gemini，免費）自動認字、分類、擷取重點、產生關鍵字；繁體或簡體都搜得到。支援深色 / 淺色模式（右上角按鈕切換）。

完整功能規格見 Claude Doc《知識情報記憶庫 App 第一版功能規格書》。

## 怎麼開始用

網址：`https://james-jj2.github.io/knowledge-vault/`（開啟 GitHub Pages 後生效）

| 裝置 | 安裝方式 |
|---|---|
| Android 手機 | Chrome 打開網址 → 右上角選單 →「安裝應用程式」。之後在相簿按「分享」就能直接丟給記憶庫 |
| iPhone | Safari 打開網址 → 分享按鈕 →「加入主畫面」 |
| 電腦 | Chrome 打開網址即可，可以拖放圖片或 Ctrl+V 貼上截圖 |

### 本機模式（馬上試用）

1. 申請免費的 Gemini API Key（不用信用卡）：
   1. 用電腦打開 [aistudio.google.com/apikey](https://aistudio.google.com/apikey)，用你的 Google 帳號登入
   2. 第一次進去會要你同意服務條款，勾選後按「繼續」
   3. 按「Create API key」（建立 API 金鑰），選預設專案或「Create project」
   4. 複製產生的金鑰（`AIza` 開頭的一串字）
2. 打開 App 網址 →「設定」→ 保持「本機模式」→ 貼到「Gemini API Key」
3. 到「＋ 收藏」拍一張照片

Google 搜尋 / 地圖補全每月有免費次數，超過要另外付費（詳見 Google 說明）。

免費額度每天有次數上限；用完會顯示「額度用完」，照片會先存著，隔天按「一鍵重新辨識」即可。也可以在「設定 → AI 模型」換成 Flash-Lite，每日額度較多。

> 注意：免費額度送出的內容，Google 可能用來改進模型。身分證、病歷這類私密照片請不要收藏。

資料只存在這台裝置的瀏覽器。iPhone 請務必「加入主畫面」，否則 Safari 可能清掉久沒開的網站資料。

### 雲端模式（手機和電腦同步、夫妻共用）

手機拍的照片要在電腦上看到、在電腦批次處理，就要開雲端模式。不用安裝任何程式，全部在網頁上點：

1. 到 [supabase.com](https://supabase.com) 用 GitHub 或 Google 帳號登入 →「New project」，名稱隨意，地區選 **Northeast Asia (Tokyo)**，設一組資料庫密碼（記下來），方案選 Free
2. 專案建好後，左邊選 **SQL Editor** → 貼上 [`supabase/schema.sql`](supabase/schema.sql) 全部內容 → 按 Run
3. 左邊選 **Authentication → Users → Add user → Create new user**：替你和老婆各建一個 Email + 密碼（勾「Auto Confirm User」）
4. 回到 **SQL Editor**，執行（換成你們的 Email）：
   ```sql
   insert into public.members (email, name) values
     ('你的Email', '本人'),
     ('老婆的Email', '老婆');
   ```
5. 左邊選 **Project Settings → API**，複製 **Project URL** 和 **anon public** key
6. 每台手機、電腦打開 App →「設定」→ 最下面「之後和老婆共用」→ 雲端模式 → 貼上兩個值 →「儲存並連線」→ 用自己的 Email 登入
7. 每台裝置的「設定」也要貼上 Gemini Key（辨識用）

本機模式的資料可以「設定 → 匯出 zip」，切到雲端模式後再「匯入 zip」，不用重來。

（選用）不想在每台裝置填 Gemini Key，可以把辨識放到伺服器：
```bash
npm install -g supabase
supabase login
supabase link --project-ref 你的專案代碼
supabase secrets set GEMINI_API_KEY=AIza...
supabase functions deploy recognize
```

## 功能

- 4 個畫面：記憶庫（搜尋、分類 / 狀態 / 標記篩選）、收藏、卡片詳情、設定
- 收藏：拍照、相簿多選、Android 分享、電腦拖放與貼上；照片自動壓縮到最長邊 1600 像素
- 備註可用麥克風說（Chrome / Android 支援；iPhone 可用鍵盤自帶的聽寫）
- AI 辨識（Google Gemini 免費額度）：標題、分類、摘要、重點欄位、照片文字、關鍵字、待補全項目，一律繁體中文
- AI 上網補全：卡片詳情按「✨ AI 上網補全」，Gemini 會用 Google 搜尋和 Google 地圖查店名、地址、營業時間等，寫進「補全資訊」並附上來源連結；查到標「已補全」，查不到標「需確認」
- 可選用不同 AI：卡片詳情的「用 AI 處理這張卡」可以選 Gemini（免費）或 Claude（付費，在「設定」填 Claude Key 才能用）來重新辨識照片或上網補全
- 深色 / 淺色模式：右上角按鈕一鍵切換，或在「設定 → 外觀」選跟隨系統
- **拍了一定存**：照片先存檔再辨識，沒網路、沒 Key、AI 失敗都不會遺失，標「待辨識」
- **自動辨識、自動換 AI**：依序試 Gemini 3.8 Flash → Gemini 3.5 Flash-Lite → Gemini 3.1 Flash-Lite →（有填 Key 時）Claude，第一個成功就存；網路或額度問題 1 分鐘、5 分鐘後自動再試；開 App、恢復網路、存好 Key 時，也會自動辨識之前沒成功的照片
- **電腦批次處理**：首頁上方可選 AI，一鍵「全部重新辨識」「全部上網補全」；雲端模式下手機重新整理就看到結果
- **最後備案**：卡片上「交給你的 Claude App」，分享照片給 Claude App，把回覆貼回來自動填好
- 雲端模式沒網路時，新收藏先存在手機，有網路後自動上傳
- 搜尋：同時比對所有文字欄位，繁簡互通，多個詞用空格分隔，依符合程度排序
- 卡片可編輯、標記「想去 / 去過 / 重要」、在地圖開啟、上網查
- 匯出 zip：`photos/` 照片、`cards.csv`（Excel 可開）、`cards.json`（完整資料，可再匯入）；匯入時重複的卡自動略過
- App 外殼快取在裝置上，沒網路也能打開

## 掃描機器人（PC 補全）

[`scanner-bot/enrich_example.py`](scanner-bot/enrich_example.py) 示範用機器人帳號抓出「初步辨識」的卡，補上資訊後寫回「補全資訊」欄（不覆蓋原始辨識和備註），補完標「已補全」，查不到標「需確認」。把 `enrich()` 換成你調好的查詢與文字清洗邏輯即可。

```bash
pip install requests
set KV_SUPABASE_URL=https://xxxx.supabase.co
set KV_SUPABASE_KEY=你的 anon key
set KV_BOT_EMAIL=bot@example.com
set KV_BOT_PASSWORD=機器人密碼
python scanner-bot/enrich_example.py          # 試跑，不寫回
python scanner-bot/enrich_example.py --write  # 寫回
```

## 程式結構

純前端網頁 App（PWA），不需要編譯，放在 GitHub Pages 就能跑。

```
index.html, manifest.webmanifest, sw.js   App 外殼、安裝設定、離線快取與 Android 分享接收
css/app.css                               樣式
js/app.js                                 畫面與流程
js/ai.js                                  AI 辨識與上網補全（Gemini 預設、Claude 選用）
js/search.js                              繁簡互通搜尋
js/store-local.js / store-cloud.js        本機（IndexedDB）與雲端（Supabase）資料存取
js/backup.js                              匯出 / 匯入 zip
js/image.js                               照片壓縮
lib/                                      打包好的套件：Claude SDK（選用）、Supabase、OpenCC 繁簡轉換、JSZip
supabase/schema.sql                       資料表、權限、照片空間
supabase/functions/recognize/index.ts     雲端模式的 Gemini 辨識函式（API Key 只放伺服器）
scanner-bot/enrich_example.py             掃描機器人範例
```

修改 AI 提示詞時，`js/ai.js` 和 `supabase/functions/recognize/index.ts` 兩邊要一起改。

`lib/` 的檔案由 npm 套件打包而成（`@anthropic-ai/sdk`、`@supabase/supabase-js`、`opencc-js`、`jszip`），各自依原授權條款使用。
