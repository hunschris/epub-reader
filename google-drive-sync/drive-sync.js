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
const LS_AUTO="ebook-drive-auto-sync", LS_LAST="ebook-drive-last-sync", LS_EMAIL="ebook-drive-email",
  LS_DIRTY="ebook-drive-dirty", LS_ERR="ebook-drive-last-error", LS_COUNT="ebook-drive-last-count",
  LS_PENDING="ebook-drive-pending-auth";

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
let tokenWaiter=null; /* {resolve,reject,timer} 目前等緊 token 嘅呼叫 */
const tokenValid=()=>!!accessToken&&Date.now()<tokenExpiry-60000;
function settleToken(err,token){
  const w=tokenWaiter;tokenWaiter=null;
  if(!w)return;
  clearTimeout(w.timer);
  if(err)w.reject(err);else w.resolve(token);
}
function loadGIS(){
  return new Promise((resolve,reject)=>{
    if(window.google&&google.accounts&&google.accounts.oauth2)return resolve();
    const s=document.createElement("script");
    s.src="https://accounts.google.com/gsi/client";s.async=true;s.defer=true;
    s.onload=resolve;s.onerror=()=>reject(new Error("載入 Google 登入失敗（可能離線）"));
    document.head.appendChild(s);
  });
}
function friendlyAuthError(msg){
  if(/popup/i.test(msg))return "Google 登入已過期，自動同步無法自行彈出授權視窗";
  if(/cancel|closed|dismiss/i.test(msg))return "Google 登入已取消";
  return msg||"Google 登入失敗";
}
async function ensureToken(interactive){
  if(accessToken&&Date.now()<tokenExpiry-60000)return accessToken;
  await loadGIS();
  if(accessToken&&Date.now()<tokenExpiry-60000)return accessToken;
  if(tokenWaiter)return tokenWaiter.promise;
  const promise=new Promise((resolve,reject)=>{
    tokenWaiter={resolve:resolve,reject:reject,promise:null,
      timer:setTimeout(()=>settleToken(new Error(
        interactive?"Google 登入逾時，請再試":"Google 授權已過期，靜默續期失敗")),interactive?120000:15000)};
    if(!tokenClient){
      tokenClient=google.accounts.oauth2.initTokenClient({
        client_id:CLIENT_ID,scope:SCOPE,
        callback:resp=>{
          if(resp.error)return settleToken(new Error(resp.error_description||resp.error));
          accessToken=resp.access_token;
          tokenExpiry=Date.now()+((resp.expires_in||3600)*1000);
          fetchUserEmail().finally(()=>settleToken(null,accessToken));
        },
        error_callback:err=>settleToken(new Error(friendlyAuthError((err&&err.message)||"")))
      });
    }
    /* interactive=false 時用 prompt:"" 嘗試靜默拎 token（已授權先得，唔彈窗） */
    try{tokenClient.requestAccessToken({prompt:interactive?"consent":""});}
    catch(e){settleToken(new Error(friendlyAuthError(e.message||String(e))));}
  });
  if(tokenWaiter)tokenWaiter.promise=promise;
  return promise;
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
let authInteractive=true; /* 自動同步時 false：只准靜默續期，唔彈授權窗 */
async function getToken(){
  if(!authInteractive){
    if(!tokenValid()){localStorage.setItem(LS_PENDING,"1");
      throw new Error("PENDING_AUTH");}
    return accessToken;
  }
  try{return await ensureToken(false);}
  catch(e){return ensureToken(true);}
}
async function driveFetch(path,opts,retried){
  opts=opts||{};
  const token=await getToken();
  const r=await fetch("https://www.googleapis.com/"+path,Object.assign({},opts,{
    headers:Object.assign({Authorization:"Bearer "+token},opts.headers||{})
  }));
  if(r.status===401&&!retried&&authInteractive){
    accessToken=null;tokenExpiry=0;
    return driveFetch(path,opts,true);
  }
  if(r.status===401&&!authInteractive){
    accessToken=null;tokenExpiry=0;localStorage.setItem(LS_PENDING,"1");
    throw new Error("PENDING_AUTH");
  }
  if(r.status===401)throw new Error("Google 登入已過期，請點擊「立即備份至 Drive」重新授權");
  if(!r.ok)throw new Error("Drive 請求失敗（"+r.status+"）");
  return r;
}
async function listAppFiles(){
  const q=encodeURIComponent("trashed=false");
  const map=new Map();
  let pageToken="";
  do{
    const r=await driveFetch("drive/v3/files?spaces=appDataFolder&q="+q+
      "&fields=nextPageToken,files(id,name,size,modifiedTime,appProperties)&pageSize=1000"+
      (pageToken?"&pageToken="+encodeURIComponent(pageToken):""));
    const data=await r.json();
    for(const f of data.files||[]){
      /* 同名檔案可能有舊副本（例如 manifest）：用最新修改嗰個，唔好隨機揀到舊版 */
      const ex=map.get(f.name);
      if(!ex||String(f.modifiedTime||"")>String(ex.modifiedTime||""))map.set(f.name,f);
    }
    pageToken=data.nextPageToken||"";
  }while(pageToken);
  return map;
}
async function uploadFile(name,blob,mime,existingId,appProperties){
  const meta={name:name,mimeType:mime,appProperties:appProperties||{}};
  if(!existingId)meta.parents=["appDataFolder"];
  /* Drive multipart 上傳上限 5MB：大書要用 resumable，唔係成個備份會中途失敗、
     manifest 停留舊版（還原就少咗之後加嘅書） */
  if(blob.size>4.5*1024*1024)return uploadResumable(meta,blob,mime,existingId);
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
async function uploadResumable(meta,blob,mime,existingId){
  const token=await getToken();
  const initUrl="https://www.googleapis.com/upload/drive/v3/files"+
    (existingId?"/"+existingId:"")+"?uploadType=resumable";
  const init=await fetch(initUrl,{method:existingId?"PATCH":"POST",
    headers:{Authorization:"Bearer "+token,"Content-Type":"application/json; charset=UTF-8",
      "X-Upload-Content-Type":mime,"X-Upload-Content-Length":String(blob.size)},
    body:JSON.stringify(meta)});
  if(!init.ok)throw new Error("Drive 上載失敗（"+init.status+"）");
  const session=init.headers.get("Location");
  if(!session)throw new Error("Drive 上載失敗（無法取得上載連結）");
  const CHUNK=4*1024*1024; /* 256KB 倍數 */
  let offset=0;
  while(offset<blob.size){
    const end=Math.min(offset+CHUNK,blob.size);
    const r=await fetch(session,{method:"PUT",
      headers:{"Content-Range":"bytes "+offset+"-"+(end-1)+"/"+blob.size},
      body:blob.slice(offset,end)});
    if(r.status===308){ /* 繼續：跟 server 講嘅已收位置 */
      const range=r.headers.get("Range");
      const m=range&&range.match(/-(\d+)$/);
      offset=m?+m[1]+1:end;
      continue;
    }
    if(!r.ok)throw new Error("Drive 上載失敗（"+r.status+"）");
    return r.json().catch(()=>({}));
  }
  return {};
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
let backupInflight=null;
function backup(onProgress,interactive){
  if(backupInflight)return backupInflight;
  backupInflight=doBackup(onProgress,interactive!==false)
    .finally(()=>{backupInflight=null;});
  return backupInflight;
}
async function doBackup(onProgress,interactive){
  const say=onProgress||(()=>{});
  authInteractive=interactive;
  try{
  if(!interactive&&!tokenValid()){
    localStorage.setItem(LS_PENDING,"1");throw new Error("PENDING_AUTH");}
  await ensureToken(interactive);
  const [books,files,bookmarks,highlights,settingsRows]=await Promise.all([
    dbGetAll("books"),dbGetAll("files"),dbGetAll("bookmarks"),
    dbGetAll("highlights"),dbGetAll("settings")]);
  const filesById=new Map(files.map(f=>[f.id,f]));
  const remote=await listAppFiles();
  /* 拎舊 manifest：個別書上載失敗時保留舊記錄，唔好令佢喺雲端消失 */
  let oldById=new Map();
  const oldM=remote.get(MANIFEST_NAME);
  if(oldM){
    try{const om=JSON.parse(await (await downloadFile(oldM.id)).text());
      for(const b of om.books||[])oldById.set(b.id,b);}catch(e){}
  }
  const manifestBooks=[],failures=[];
  let done=0;
  for(const b of books){
    const f=filesById.get(b.id)||{};
    const entry=Object.assign({},b,{updatedAt:bookTime(b)});
    try{
      if(!f.epubBlob)throw new Error("本機找不到書籍檔案");
      const name=b.id+".epub", hash=await sha256(f.epubBlob);
      const ex=remote.get(name);
      if(!ex||!ex.appProperties||ex.appProperties.sha256!==hash||!(+ex.size>0)){
        say("上載《"+(b.title||"")+"》…");
        await uploadFile(name,f.epubBlob,"application/epub+zip",
          ex&&ex.id,{sha256:hash});
      }
      entry.epubFile=name;entry.epubSha256=hash;entry.epubSize=f.epubBlob.size;
      const cover=f.customCoverBlob||f.coverBlob;
      if(cover){
        const cname=b.id+".cover", chash=await sha256(cover);
        const cex=remote.get(cname);
        if(!cex||!cex.appProperties||cex.appProperties.sha256!==chash||!(+cex.size>0))
          await uploadFile(cname,cover,cover.type||"image/jpeg",cex&&cex.id,{sha256:chash});
        entry.coverFile=cname;entry.coverSha256=chash;
        entry.coverIsCustom=!!f.customCoverBlob;
      }
      manifestBooks.push(entry);
    }catch(e){
      if(e.message==="PENDING_AUTH")throw e;
      failures.push({title:b.title||b.id,reason:friendlyAuthError(e.message||String(e))});
      const old=oldById.get(b.id);
      manifestBooks.push(old||entry); /* 保留舊記錄／至少保留書目，唔靜默唔見 */
    }
    done++;say("備份中 "+done+"/"+books.length);
  }
  const settings={};for(const r of settingsRows)settings[r.key]=r.value;
  const manifest={format:"dian-zi-shu-yue-du-qi-drive-backup",version:1,
    exportedAt:new Date().toISOString(),exportedAtMs:Date.now(),
    books:manifestBooks,bookmarks:bookmarks,highlights:highlights,settings:settings};
  const mBlob=new Blob([JSON.stringify(manifest)],{type:"application/json"});
  const exM=remote.get(MANIFEST_NAME);
  await uploadFile(MANIFEST_NAME,mBlob,"application/json",exM&&exM.id,{});
  /* 核對：本地本數 vs manifest 本數，再確認每本 EPUB 真係喺 Drive */
  const after=await listAppFiles();
  const missing=manifestBooks.filter(b=>b.epubFile&&
    (!after.get(b.epubFile)||!(+after.get(b.epubFile).size>0)));
  for(const b of missing)
    if(!failures.some(x=>x.title===(b.title||b.id)))
      failures.push({title:b.title||b.id,reason:"上載後在 Drive 找不到書籍檔案"});
  if(manifestBooks.length!==books.length)
    failures.push({title:"（書目核對）",reason:"本機 "+books.length+" 本，雲端書目 "+
      manifestBooks.length+" 本"});
  if(!failures.length){
    localStorage.setItem(LS_LAST,String(Date.now()));
    localStorage.setItem(LS_COUNT,String(books.length));
    localStorage.removeItem(LS_DIRTY);localStorage.removeItem(LS_ERR);
    localStorage.removeItem(LS_PENDING);hideSyncPrompt();
  }else{
    /* 有失敗唔報成功、唔清 dirty，下次會再試 */
    localStorage.setItem(LS_ERR,JSON.stringify({at:Date.now(),
      message:"備份未完成："+failures.length+" 本失敗（"+
        failures.map(x=>"《"+x.title+"》").join("、")+"）"}));
  }
  return {books:books.length,cloudBooks:manifestBooks.length,
    failed:failures,exportedAt:manifest.exportedAt};
  }catch(e){
    /* 待授權唔係失敗，唔記錄警告，唔嚇用戶 */
    if(e.message!=="PENDING_AUTH")
      localStorage.setItem(LS_ERR,JSON.stringify({at:Date.now(),message:friendlyAuthError(e.message||String(e))}));
    throw e;
  }finally{authInteractive=true;}
}

/* ---------- 還原/同步（Drive → 本地，較新為準） ---------- */
async function restore(onProgress){
  const say=onProgress||(()=>{});
  authInteractive=true;
  await ensureToken(true);
  const remote=await listAppFiles();
  const mFile=remote.get(MANIFEST_NAME);
  if(!mFile)throw new Error("Drive 尚無備份，請先進行一次備份");
  const manifest=JSON.parse(await (await downloadFile(mFile.id)).text());
  if(manifest.format!=="dian-zi-shu-yue-du-qi-drive-backup")
    throw new Error("Drive 備份格式不正確");
  const [localBooks,localFiles]=await Promise.all([dbGetAll("books"),dbGetAll("files")]);
  const localById=new Map(localBooks.map(b=>[b.id,b]));
  const localFilesById=new Map(localFiles.map(f=>[f.id,f]));
  let restored=0,skipped=0;
  const failed=[];
  for(const mb of manifest.books||[]){
    try{
      const local=localById.get(mb.id);
      const remoteNewer=!local||(mb.updatedAt||0)>bookTime(local);
      const lf=localFilesById.get(mb.id)||{};
      const needEpub=mb.epubFile&&(!lf.epubBlob||remoteNewer);
      if(!remoteNewer&&!needEpub){skipped++;continue;}
      say("還原《"+(mb.title||"")+"》…");
      const {epubFile,epubSha256,epubSize,coverFile,coverSha256,coverIsCustom,updatedAt,...meta}=mb;
      let epubBlob=lf.epubBlob||null,coverBlob=lf.coverBlob||null,
          customCoverBlob=lf.customCoverBlob||null;
      if(needEpub){
        const rf=remote.get(epubFile);
        if(!rf)throw new Error("Drive 找不到書籍檔案（備份時可能未上載成功）");
        epubBlob=await downloadFile(rf.id);
        if(epubSize&&epubBlob.size!==epubSize)
          throw new Error("下載檔案大小不符（"+epubBlob.size+" / "+epubSize+"）");
      }
      if(coverFile&&remote.get(coverFile)&&(!coverBlob||remoteNewer)){
        try{const c=await downloadFile(remote.get(coverFile).id);
          if(coverIsCustom)customCoverBlob=c;else coverBlob=c;}catch(e){}
      }
      if(remoteNewer)await dbPut("books",meta);
      await dbPut("files",{id:mb.id,epubBlob:epubBlob,coverBlob:coverBlob,
        customCoverBlob:customCoverBlob});
      restored++;
    }catch(e){
      if(e.message==="PENDING_AUTH")throw e;
      failed.push({title:mb.title||mb.id,reason:friendlyAuthError(e.message||String(e))});
    }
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
  localStorage.removeItem(LS_ERR);
  return {restored:restored,skipped:skipped,failed:failed,
    total:(manifest.books||[]).length,exportedAt:manifest.exportedAt||"",
    email:userEmail};
}

/* ---------- UI 面板 ---------- */
function lastErrorText(){
  try{const e=JSON.parse(localStorage.getItem(LS_ERR)||"null");
    if(!e)return "";
    /* 啱啱同步成功／冇未同步變更，舊錯誤唔再顯示 */
    const last=+localStorage.getItem(LS_LAST)||0;
    if(last>=e.at||!localStorage.getItem(LS_DIRTY))return "";
    return friendlyAuthError(e.message)+"（"+new Date(e.at).toLocaleString("zh-Hant")+"）";}
  catch(err){return "";}
}
function pendingAuth(){
  return !!localStorage.getItem(LS_PENDING)&&!!localStorage.getItem(LS_DIRTY);
}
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
    "<p>以 Gmail 登入，書籍、封面、進度、劃線、書籤與設定備份至你的 "+
    "Google Drive 應用程式專用資料夾（Drive 畫面看不到檔案，佔用你的配額）。</p>"+
    '<p id="ds-status">'+(userEmail?"已登入："+esc(userEmail):"未登入")+
    (last?"<br>上次同步："+esc(new Date(last).toLocaleString("zh-Hant")):"")+
    (localStorage.getItem(LS_DIRTY)?"<br>有未同步變更":"")+
    (pendingAuth()?"<br>Google 登入已過期，自動同步無法自行彈出授權視窗。"+
      "點擊下方「立即備份至 Drive」授權一次即可同步。":"")+
    (!pendingAuth()&&lastErrorText()?"<br>上次同步未完成："+esc(lastErrorText())+
      "<br>可點擊「立即備份至 Drive」再試":"")+"</p>"+
    '<button class="menu-item" id="ds-backup">立即備份至 Drive</button>'+
    '<button class="menu-item" id="ds-restore">由 Drive 還原/同步</button>'+
    '<label style="display:block;padding:10px 4px"><input type="checkbox" id="ds-auto" '+
    (localStorage.getItem(LS_AUTO)==="1"?"checked":"")+
    "> 自動同步（開啟應用程式與切換至背景時備份）</label>"+
    '<button class="menu-item" id="ds-signout">登出 Google 帳戶</button>'+
    '<button class="menu-item" id="ds-close">關閉</button></div>';
  document.body.appendChild(wrap);
  const status=wrap.querySelector("#ds-status");
  const run=async(fn,label)=>{
    try{status.textContent=label+"中…";
      const r=await fn(t=>{status.textContent=t;});
      let msg;
      if(label==="備份"){
        msg=r.failed&&r.failed.length
          ?"備份未完成：本機 "+r.books+" 本，雲端書目 "+r.cloudBooks+" 本，"+
            r.failed.length+" 本失敗：\n"+r.failed.map(x=>"《"+x.title+"》"+x.reason).join("\n")+
            "\n修復後再點擊「立即備份至 Drive」會補齊。"
          :"備份完成："+r.books+" 本全部上載並核對無誤。";
      }else{
        msg="還原完成：雲端共 "+r.total+" 本（備份時間 "+
          (r.exportedAt?new Date(r.exportedAt).toLocaleString("zh-Hant"):"未知")+
          (r.email?"，帳戶 "+r.email:"")+"），還原 "+r.restored+" 本，跳過 "+
          r.skipped+" 本（本機較新）"+
          (r.failed&&r.failed.length?"，失敗 "+r.failed.length+" 本：\n"+
            r.failed.map(x=>"《"+x.title+"》"+x.reason).join("\n"):"")+"。";
      }
      status.style.whiteSpace="pre-line";status.textContent=msg;
    }catch(e){status.textContent=e.message==="PENDING_AUTH"?
        "Google 登入已過期，請點擊「立即備份至 Drive」授權一次。":
        label+"失敗："+friendlyAuthError(e.message)+"。可以再試一次。";}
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
let autoTimer=null, firstDirtyAt=0;
function autoEnabled(){
  return localStorage.getItem(LS_AUTO)==="1"&&!!userEmail&&navigator.onLine;
}
async function hasUnsynced(){
  if(localStorage.getItem(LS_DIRTY))return true;
  const last=+localStorage.getItem(LS_LAST)||0;
  if(!last)return false;
  try{
    const books=await dbGetAll("books");
    const lastCount=localStorage.getItem(LS_COUNT);
    if(lastCount!==null&&+lastCount!==books.length)return true;
    return books.some(b=>bookTime(b)>last);
  }catch(e){return false;}
}
async function autoBackup(force){
  if(!autoEnabled())return;
  if(!force&&!(await hasUnsynced()))return;
  if(!tokenValid()){
    /* 過期唔試彈 popup（iOS 會擋），標記待授權，等用戶手勢提示 */
    if(!localStorage.getItem(LS_DIRTY))
      localStorage.setItem(LS_DIRTY,String(Date.now()));
    localStorage.setItem(LS_PENDING,"1");armGesturePrompt();return;
  }
  try{await backup(null,false);}
  catch(e){if(e.message==="PENDING_AUTH")armGesturePrompt();}
}
/* 待授權提示：用戶下次手勢時出細提示，一撳授權同步；每 session 最多出一次 */
let promptArmed=false,promptShown=false;
function armGesturePrompt(){
  if(promptArmed||promptShown)return;promptArmed=true;
  const onGesture=()=>{
    document.removeEventListener("pointerdown",onGesture,true);
    promptArmed=false;
    if(pendingAuth())showSyncPrompt();
  };
  document.addEventListener("pointerdown",onGesture,true);
}
function showSyncPrompt(){
  if(promptShown||document.getElementById("drive-sync-prompt"))return;
  promptShown=true;
  const el=document.createElement("div");
  el.id="drive-sync-prompt";
  el.style.cssText="position:fixed;left:50%;transform:translateX(-50%);"+
    "bottom:calc(env(safe-area-inset-bottom,0px) + 76px);z-index:9998;"+
    "background:var(--surface,#222);color:var(--text,#fff);border-radius:999px;"+
    "padding:8px 8px 8px 16px;display:flex;align-items:center;gap:10px;"+
    "box-shadow:0 4px 20px rgba(0,0,0,.35);font-size:14px;max-width:92vw";
  el.innerHTML="<span>有變更未同步</span>"+
    '<button id="dsp-go" style="border:0;border-radius:999px;padding:7px 14px;'+
    'background:#2e7d5b;color:#fff;font-size:14px">授權同步</button>'+
    '<button id="dsp-x" aria-label="關閉" style="border:0;background:none;'+
    'color:inherit;font-size:16px;padding:4px 6px">✕</button>';
  document.body.appendChild(el);
  el.querySelector("#dsp-x").onclick=hideSyncPrompt;
  el.querySelector("#dsp-go").onclick=async()=>{
    const btn=el.querySelector("#dsp-go");btn.textContent="同步中…";btn.disabled=true;
    try{await backup(null,true);hideSyncPrompt();}
    catch(e){btn.textContent="再試一次";btn.disabled=false;}
  };
}
function hideSyncPrompt(){
  const el=document.getElementById("drive-sync-prompt");
  if(el)el.remove();
}
function scheduleAuto(){
  if(!autoEnabled())return;
  if(!firstDirtyAt)firstDirtyAt=Date.now();
  clearTimeout(autoTimer);
  /* 變更後 20 秒 debounce；連續閱讀最多拖 60 秒 */
  const delay=Math.min(20000,Math.max(1000,firstDirtyAt+60000-Date.now()));
  autoTimer=setTimeout(()=>{firstDirtyAt=0;autoBackup(true);},delay);
}
function markDirty(){
  localStorage.setItem(LS_DIRTY,String(Date.now()));
  if(autoEnabled()&&!tokenValid()){
    localStorage.setItem(LS_PENDING,"1");armGesturePrompt();}
  scheduleAuto();
}
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState==="hidden"){
    /* iOS 切背景隨時殺頁：token 仲有效先即刻備份，唔彈窗 */
    if(tokenValid())autoBackup();
  }else scheduleAuto();
});
window.addEventListener("pagehide",()=>{
  if(tokenValid())autoBackup();
});
window.addEventListener("online",()=>scheduleAuto());
window.addEventListener("load",()=>setTimeout(()=>autoBackup(),3000));

window.EbookDriveSync={enabled:true,openPanel:openPanel,backup:backup,
  restore:restore,signOut:signOut,getEmail:()=>userEmail,markDirty:markDirty};
})();
