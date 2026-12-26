# 電子書閱讀器 — Google Drive 備份（已啟用）

用戶 2026-12-26 23:46 HKT 改決定：Gmail（Google 帳戶）登入，
備份去用戶自己 Google Drive，**唔用 Supabase**（supabase-sync/ 資料夾保留作紀錄，
唔啟用）。現況：2026-12-27 已填 OAuth Client ID（config.js）、index.html 已加 script 同「雲端備份」入口、已 push GitHub。Google Cloud project ebook-reader-518916，Drive API 已啟用，consent External Testing，test user hunschrischan@gmail.com，origin https://hunschris.github.io。

## 現有儲存（已核實 index.html）
- IndexedDB `dian-zi-shu-yue-du-qi` v2，stores：`books`（meta+progress）、
  `files`（epubBlob/coverBlob/customCoverBlob）、`bookmarks`、`highlights`、`settings`。
- 進度喺 book.progress{chapterIndex,scrollRatio,percent}，
  時間 lastReadAt/addedAt/finishedAt。

## 設計
- Google Identity Services (GIS) token client 登入，scope：
  `openid email profile https://www.googleapis.com/auth/drive.appdata`。
- 檔案放 Drive **appDataFolder**（app 專用隱藏資料夾）：
  - `ebook-reader-manifest.json`：書架 meta、進度、書籤、劃線、設定
  - `<book_id>.epub`、`<book_id>.cover`：每本書檔案（appProperties 存 SHA-256，
    無變唔重傳）
- 本地 IndexedDB 永遠係主副本，離線照用；雲端係備份+跨裝置同步。
- 衝突：較新時間為準（每本書 lastReadAt/addedAt/finishedAt 最大值）。
  書籤/劃線以 id 合併（union），唔刪本地已有。
  設定：雲端備份新過本地上次同步先覆蓋。
- 本地刪書唔即時刪雲端（防誤刪）；雲端刪除 UI 未做。
- UI：`EbookDriveSync.openPanel()` 開面板——立即備份、由 Drive 還原/同步、
  自動同步開關（預設關；開 app 同切去背景時備份，靜默失敗）、登出。
  還原後如 index.html 有 `window.renderShelf` 會自動刷新書架
  （現有 render 函數名啟用時要核對/接駁）。

## Google Cloud 設定步驟（用戶帳戶，免費）
1. console.cloud.google.com → New Project（例如 `ebook-reader`）。
2. APIs & Services → Library → 啟用 **Google Drive API**。
3. APIs & Services → OAuth consent screen：
   - User type: External；App name: 電子書閱讀器；填支援 email。
   - Scopes 加 `.../auth/drive.appdata`、`openid`、`email`、`profile`。
   - Publishing status 可先留 **Testing**，Test users 加用戶自己 Gmail
     （Testing 模式 refresh token 7 日過期，但 GIS token flow 每次拎
     短期 access token，影響細；要長期俾其他人用先需要正式發布+驗證，
     drive.appdata 屬 non-sensitive scope，驗證較簡單）。
4. APIs & Services → Credentials → Create Credentials → OAuth client ID：
   - Application type: **Web application**
   - **Authorized JavaScript origins** 加：`https://hunschris.github.io`
     （注意：GitHub 改名未定，改咗帳戶名要加新 origin
     `https://<新名>.github.io`，舊 origin 可保留過渡）
   - 本地測試另加 `http://localhost:<port>`（GIS 唔接受 file://）
   - Redirect URI 唔需要（GIS token flow 用 popup/postMessage）。
5. 複製 Client ID，填入 `config.js`（由 config.example.js 複製）。
   **唔好填 client secret，唔好貼 secret 喺 chat。**
6. 批准改 index.html 加兩行 script + 備份面板入口按鈕，先 push GitHub：
   ```html
   <script src="google-drive-sync/config.js"></script>
   <script src="google-drive-sync/drive-sync.js"></script>
   ```

## 限制（要知）
- 配額係**用戶自己 Drive**（免費 15GB，同 Gmail/相片共用），
  每個登入用戶備份去自己 Drive，唔佔用其他人空間。
- appDataFolder 檔案**喺 Drive 畫面睇唔到**，唔可以手動下載/刪除；
  要清走要去 Drive 設定 → 管理應用程式 → 刪除 app 資料，
  或喺閱讀器加雲端刪除功能（未做）。
- Access token 約 1 小時過期；自動同步用靜默拎 token，
  授權被撤銷/過期會靜默失敗，本地照用，手動備份時會再彈登入。
- iOS Safari / 主畫面 web app：GIS popup 可能被攔截或跳去 Safari，
  啟用後要喺 iPhone 實測登入流程；唔得先考慮 redirect flow。
- 單檔上載用 multipart（閱讀器本身限 EPUB 20MB，足夠）；
  Drive API 每日配額對個人使用綽綽有餘。
- 無版本歷史保證：manifest 每次覆蓋同一檔案，Drive 會留修訂版
  一段時間，但唔好當正式版本備份；現有 ZIP 備份習慣建議保留。

## 測試方法（填好 config 後，push 前本地）
1. 本地 server 開 index.html（加咗 script 嗰版，origin 已加 localhost）
   → 開 Drive 面板 → 立即備份 → 用 Gmail 登入授權。
2. Google Drive → 設定 → 管理應用程式，確認「電子書閱讀器」有佔用空間。
3. 另一瀏覽器/無痕視窗開閱讀器 → 登入同一 Gmail → 由 Drive 還原
   → 書架、進度、劃線、封面應該出現，書開得到。
4. 斷網開書閱讀正常；恢復網絡再備份無報錯。
5. 用第二個 Gmail 登入，確認還原唔到第一個帳戶嘅書（各自 Drive）。
6. iPhone 主畫面版實測登入 popup 同還原。
