/* 複製做 config.js 再填。CLIENT_ID 係公開識別碼，唔係密碼，
   靠 Google Cloud 嘅 Authorized JavaScript origins 鎖來源網站。
   唔好填 client secret（Web GIS token flow 唔需要，亦唔可以放前端）。 */
window.EBOOK_DRIVE_CONFIG = {
  CLIENT_ID: "YOUR_GOOGLE_OAUTH_CLIENT_ID.apps.googleusercontent.com"
};
