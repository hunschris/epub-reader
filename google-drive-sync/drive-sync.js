/* 電子書閱讀器 — Google Drive 備份同步（準備中，未啟用）
   用戶 2026-12-26 決定：Gmail（Google 帳戶）登入，備份去自己 Google Drive，
   唔用 Supabase。
   - Google Identity Services (GIS) token client，scope:
     https://www.googleapis.com/auth/drive.appdata + openid email profile
   - 檔案放 appDataFolder（app 專用隱藏資料夾，用戶喺 Drive 畫面睇唔到，
     佔用用戶自己 Drive 配額，免費 15GB）
   - 本地 IndexedDB 永遠係主副本，離線照用；雲端係備份+跨裝置同步。
   - 衝突：較新時間為準（每本書以 lastReadAt/addedAt/finishedAt 最大值計）。
   - 本地刪書唔即時刪雲端（防誤刪）。
   啟用：填 config.js 嘅 CLIENT_ID，並喺 index.html 加
     <script src="google-drive-sync/config.js"></script>
     <script src="google-drive-sync/drive-sync.js"></script>
   之後書架「備份與還原」面板或任何按鈕呼叫 EbookDriveSync.openPanel()。
   config 未填時本模組完全唔啟動，唔影響閱讀器。 */
(function(){
"use strict";
const CFG=window.EBOOK_DRIVE_CONFIG||{};
const CLIENT_ID=CFG.CLIENT_ID||"";
if(!CLIENT_ID||CLIENT_ID.indexOf("YOUR_")===0){
  window.EbookDriveSync={enabled:false,openPanel(){alert("Google Drive 備份未設定（欠 OAuth Client ID）");}};
  return;
}
const SCOPE="openid email profile https://www.googleapis.com/auth/drive.appdata";
const MANIFEST_NAME="ebook-reader-manifest.json";
const LS_AUTO="ebook-drive-auto-sync", LS_LAST="ebook-drive-last-sync", LS_EMAIL="ebook-drive-email";

/* ---------- IndexedDB（同 index.html 同一個 DB） ---------- */
function openDB(){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open("dian-zi-shu-yue-du-qi",2);
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
async function idb(store,mode,fn){
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(store,mode);const os=tx.objectStore(store);
    let result;const req=fn(os);
    if(req)req.onsuccess=()=>{result=req.result;};
    tx.oncomplete=()=>resolve(result);
    tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
  });
}
const dbGetAll=s=>idb(s,"readonly",os=>os.getAll());
const dbPut=(s,v)=>idb(s,"readwrite",os=>os.put(v));

/* ---------- GIS 登入 ---------- */
let tokenClient=null, accessToken=null, tokenExpiry=0, userEmail=localStorage.getItem(LS_EMAIL)||"";
function loadGIS(){
  return new Promise((resolve,reject)=>{
    if(window.google&&google.accounts&&google.accounts.oauth2)return resolve();
    const s=document.createElement("script");
    s.src="https://accounts.google.com/gsi/client";s.async=true;s.defer=true;
    s.onload=resolve;s.onerror=()=>reject(new Error("載入 Google 登入失敗（可能離線）"));
    document.head.appendChild(s);
  });
}
async function ensureToken(interactive){
  if(accessToken&&Date.now()<tokenExpiry-60000)return accessToken;
  await loadGIS();
  return new Promise((resolve,reject)=>{
    if(!tokenClient){
      tokenClient=google.accounts.oauth2.initTokenClient({
        client_id:CLIENT_ID,scope:SCOPE,
        callback:resp=>{
          if(resp.error)return reject(new Error(resp.error_description||resp.error));
          accessToken=resp.access_token;
          tokenExpiry=Date.now()+((resp.expires_in||3600)*1000);
          fetchUserEmail().finally(()=>resolve(accessToken));
        },
        error_callback:err=>reject(new Error((err&&err.message)||"Google 登入取消或失敗"))
      });
    }
    /* interactive=false 時用 prompt:"" 嘗試靜默拎 token（已授權先得） */
    tokenClient.requestAccessToken({prompt:interactive?"consent":""});
  });
}
async function fetchUserEmail(){
  try{
    const r=await fetch("https://openidconnect.googleapis.com/v1/userinfo",
      {headers:{Authorization:"Bearer "+accessToken}});
    if(r.ok){const u=await r.json();userEmail=u.email||userEmail;
      if(userEmail)localStorage.setItem(LS_EMAIL,userEmail);}
  }catch(e){}
}
function signOut(){
  if(accessToken&&window.google&&google.accounts)
    google.accounts.oauth2.revoke(accessToken,()=>{});
  accessToken=null;tokenExpiry=0;userEmail="";
  localStorage.removeItem(LS_EMAIL);
}

/* ---------- Drive API（appDataFolder） ---------- */
async function driveFetch(path,opts){
  opts=opts||{};
  const token=await ensureToken(false).catch(()=>ensureToken(true));
  const r=await fetch("https://www.googleapis.com/"+path,Object.assign({},opts,{
    headers:Object.assign({Authorization:"Bearer "+token},opts.headers||{})
  }));
  if(r.status===401){accessToken=null;throw new Error("Google 登入已過期，請重新登入");}
  if(!r.ok)throw new Error("Drive 請求失敗（"+r.status+"）");
  return r;
}
async function listAppFiles(){
  const q=encodeURIComponent("trashed=false");
  const r=await driveFetch("drive/v3/files?spaces=appDataFolder&q="+q+
    "&fields=files(id,name,size,modifiedTime,appProperties)&pageSize=1000");
  const data=await r.json();
  const map=new Map();
  for(const f of data.files||[])map.set(f.name,f);
  return map;
}
async function uploadFile(name,blob,mime,existingId,appProperties){
  const meta={name:name,mimeType:mime,appProperties:appProperties||{}};
  if(!existingId)meta.parents=["appDataFolder"];
  const boundary="ebook"+Math.random().toString(36).slice(2);
  const body=new Blob([
    "--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n",
    JSON.stringify(meta)+"\r\n--"+boundary+"\r\nContent-Type: "+mime+"\r\n\r\n",
    blob,"\r\n--"+boundary+"--"],{type:"multipart/related; boundary="+boundary});
  const url=existingId
    ?"upload/drive/v3/files/"+existingId+"?uploadType=multipart"
    :"upload/drive/v3/files?uploadType=multipart";
  const r=await driveFetch(url,{method:existingId?"PATCH":"POST",body:body});
  return r.json();
}
async function downloadFile(id){
  const r=await driveFetch("drive/v3/files/"+id+"?alt=media");
  return r.blob();
}
async function sha256(blob){
  try{
    const buf=await crypto.subtle.digest("SHA-256",await blob.arrayBuffer());
    return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,"0")).join("");
  }catch(e){return "";}
}
const bookTime=b=>Math.max(b.lastReadAt||0,b.addedAt||0,b.finishedAt||0);

/* ---------- 備份（本地 → Drive） ---------- */
async function backup(onProgress){
  const say=onProgress||(()=>{});
  await ensureToken(true);
  const [books,files,bookmarks,highlights,settingsRows]=await Promise.all([
    dbGetAll("books"),dbGetAll("files"),dbGetAll("bookmarks"),
    dbGetAll("highlights"),dbGetAll("settings")]);
  const filesById=new Map(files.map(f=>[f.id,f]));
  const remote=await listAppFiles();
  const manifestBooks=[];
  let done=0;
  for(const b of books){
    const f=filesById.get(b.id)||{};
    const entry=Object.assign({},b,{updatedAt:bookTime(b)});
    if(f.epubBlob){
      const name=b.id+".epub", hash=await sha256(f.epubBlob);
      const ex=remote.get(name);
      if(!ex||!ex.appProperties||ex.appProperties.sha256!==hash){
        say("上載《"+(b.title||"")+"》…");
        await uploadFile(name,f.epubBlob,"application/epub+zip",
          ex&&ex.id,{sha256:hash});
      }
      entry.epubFile=name;entry.epubSha256=hash;entry.epubSize=f.epubBlob.size;
    }
    const cover=f.customCoverBlob||f.coverBlob;
    if(cover){
      const name=b.id+".cover", hash=await sha256(cover);
      const ex=remote.get(name);
      if(!ex||!ex.appProperties||ex.appProperties.sha256!==hash)
        await uploadFile(name,cover,cover.type||"image/jpeg",ex&&ex.id,{sha256:hash});
      entry.coverFile=name;entry.coverSha256=hash;
      entry.coverIsCustom=!!f.customCoverBlob;
    }
    manifestBooks.push(entry);
    done++;say("備份中 "+done+"/"+books.length);
  }
  const settings={};for(const r of settingsRows)settings[r.key]=r.value;
  const manifest={format:"dian-zi-shu-yue-du-qi-drive-backup",version:1,
    exportedAt:new Date().toISOString(),exportedAtMs:Date.now(),
    books:manifestBooks,bookmarks:bookmarks,highlights:highlights,settings:settings};
  const mBlob=new Blob([JSON.stringify(manifest)],{type:"application/json"});
  const exM=remote.get(MANIFEST_NAME);
  await uploadFile(MANIFEST_NAME,mBlob,"application/json",exM&&exM.id,{});
  localStorage.setItem(LS_LAST,String(Date.now()));
  return {books:books.length,exportedAt:manifest.exportedAt};
}

/* ---------- 還原/同步（Drive → 本地，較新為準） ---------- */
async function restore(onProgress){
  const say=onProgress||(()=>{});
  await ensureToken(true);
  const remote=await listAppFiles();
  const mFile=remote.get(MANIFEST_NAME);
  if(!mFile)throw new Error("Drive 未有備份，請先做一次備份");
  const manifest=JSON.parse(await (await downloadFile(mFile.id)).text());
  if(manifest.format!=="dian-zi-shu-yue-du-qi-drive-backup")
    throw new Error("Drive 備份格式不正確");
  const [localBooks,localFiles]=await Promise.all([dbGetAll("books"),dbGetAll("files")]);
  const localById=new Map(localBooks.map(b=>[b.id,b]));
  const localFilesById=new Map(localFiles.map(f=>[f.id,f]));
  let restored=0,skipped=0;
  for(const mb of manifest.books||[]){
    const local=localById.get(mb.id);
    const remoteNewer=!local||(mb.updatedAt||0)>bookTime(local);
    const lf=localFilesById.get(mb.id)||{};
    const needEpub=mb.epubFile&&(!lf.epubBlob||remoteNewer);
    if(!remoteNewer&&!needEpub){skipped++;continue;}
    say("還原《"+(mb.title||"")+"》…");
    const {epubFile,epubSha256,epubSize,coverFile,coverSha256,coverIsCustom,updatedAt,...meta}=mb;
    if(remoteNewer)await dbPut("books",meta);
    let epubBlob=lf.epubBlob||null,coverBlob=lf.coverBlob||null,
        customCoverBlob=lf.customCoverBlob||null;
    if(needEpub&&remote.get(epubFile))
      epubBlob=await downloadFile(remote.get(epubFile).id);
    if(coverFile&&remote.get(coverFile)&&(!coverBlob||remoteNewer)){
      const c=await downloadFile(remote.get(coverFile).id);
      if(coverIsCustom)customCoverBlob=c;else coverBlob=c;
    }
    await dbPut("files",{id:mb.id,epubBlob:epubBlob,coverBlob:coverBlob,
      customCoverBlob:customCoverBlob});
    restored++;
  }
  /* 書籤/劃線：以 id 合併（union），唔刪本地已有 */
  for(const store of ["bookmarks","highlights"]){
    const existing=new Set((await dbGetAll(store)).map(x=>x.id));
    for(const item of manifest[store]||[])
      if(!existing.has(item.id))await dbPut(store,item);
  }
  /* 設定：雲端備份新過本地上次同步先覆蓋 */
  const lastSync=+localStorage.getItem(LS_LAST)||0;
  if((manifest.exportedAtMs||0)>lastSync&&manifest.settings)
    for(const k of Object.keys(manifest.settings))
      await dbPut("settings",{key:k,value:manifest.settings[k]});
  localStorage.setItem(LS_LAST,String(Date.now()));
  return {restored:restored,skipped:skipped,total:(manifest.books||[]).length};
}

/* ---------- UI 面板 ---------- */
function esc(s){return String(s||"").replace(/[&<>"']/g,
  c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function openPanel(){
  closePanel();
  const wrap=document.createElement("div");
  wrap.id="drive-sync-panel";
  wrap.style.cssText="position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;"+
    "display:flex;align-items:flex-end;justify-content:center";
  const last=+localStorage.getItem(LS_LAST)||0;
  wrap.innerHTML='<div style="background:var(--bg,#fff);color:var(--text,#111);'+
    'width:100%;max-width:520px;border-radius:16px 16px 0 0;padding:20px;'+
    'max-height:85vh;overflow:auto;font-size:15px;line-height:1.6">'+
    "<h2 style='margin:0 0 8px'>Google Drive 備份</h2>"+
    "<p>用 Gmail 登入，書、封面、進度、劃線、書籤同設定備份去你自己 "+
    "Google Drive 嘅 app 專用資料夾（Drive 畫面睇唔到檔案，佔用你自己配額）。</p>"+
    '<p id="ds-status">'+(userEmail?"已登入："+esc(userEmail):"未登入")+
    (last?"<br>上次同步："+esc(new Date(last).toLocaleString("zh-Hant")):"")+"</p>"+
    '<button class="menu-item" id="ds-backup">立即備份去 Drive</button>'+
    '<button class="menu-item" id="ds-restore">由 Drive 還原/同步</button>'+
    '<label style="display:block;padding:10px 4px"><input type="checkbox" id="ds-auto" '+
    (localStorage.getItem(LS_AUTO)==="1"?"checked":"")+
    "> 自動同步（開 app 同切去背景時備份）</label>"+
    '<button class="menu-item" id="ds-signout">登出 Google 帳戶</button>'+
    '<button class="menu-item" id="ds-close">關閉</button></div>';
  document.body.appendChild(wrap);
  const status=wrap.querySelector("#ds-status");
  const run=async(fn,label)=>{
    try{status.textContent=label+"中…";
      const r=await fn(t=>{status.textContent=t;});
      status.textContent=label+"完成："+JSON.stringify(r);
    }catch(e){status.textContent=label+"失敗："+e.message;}
  };
  wrap.querySelector("#ds-backup").onclick=()=>run(backup,"備份");
  wrap.querySelector("#ds-restore").onclick=async()=>{
    await run(restore,"還原");
    /* 還原寫咗 IndexedDB，要先 reload 書目/設定再 render，唔係書架會用舊陣列 */
    if(typeof window.ebookRefreshAfterRestore==="function"){
      try{await window.ebookRefreshAfterRestore();}catch(e){}
    }else if(typeof window.renderShelf==="function")window.renderShelf();
  };
  wrap.querySelector("#ds-auto").onchange=e=>{
    localStorage.setItem(LS_AUTO,e.target.checked?"1":"0");};
  wrap.querySelector("#ds-signout").onclick=()=>{signOut();openPanel();};
  wrap.querySelector("#ds-close").onclick=closePanel;
  wrap.onclick=e=>{if(e.target===wrap)closePanel();};
}
function closePanel(){
  const el=document.getElementById("drive-sync-panel");
  if(el)el.remove();
}

/* ---------- 自動同步（可選，預設關） ---------- */
async function autoBackup(){
  if(localStorage.getItem(LS_AUTO)!=="1"||!navigator.onLine)return;
  try{await ensureToken(false);await backup();}catch(e){/* 靜默，本地照用 */}
}
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState==="hidden")autoBackup();
});
window.addEventListener("load",()=>setTimeout(autoBackup,3000));

window.EbookDriveSync={enabled:true,openPanel:openPanel,backup:backup,
  restore:restore,signOut:signOut,getEmail:()=>userEmail};
})();
