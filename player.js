'use strict';

const envelope=["rHuihlpuDmBBgrWEun7MeQCi/Q5sjtQo","haOsYIf7iww=","6QZdWIfkB7DF1LgTJTMzXk9PPaDUGDseXYMsDqdUtm8sJyGUopxfnaHUpHKlUzay9uiWZ9eguqLqR5lGu80="];
const $=id=>document.getElementById(id);
const video=$('film'), input=$('pass'), connect=$('submit');
const utf8=new TextEncoder();
const decode=base64=>Uint8Array.from(atob(base64),ch=>ch.charCodeAt(0));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const workerURL=new URL('stream.js',location.href);
let session=null, runId=0;

async function decrypt(key,number,bytes) {
  const iv=new Uint8Array(12);
  iv.set(decode(envelope[1]));
  new DataView(iv.buffer).setUint32(8,number,false);
  const additionalData=utf8.encode('private-video/v1/'+number);
  return crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData,tagLength:128},key,bytes);
}

async function openVideo(password) {
  const material=await crypto.subtle.importKey('raw',utf8.encode(password),'PBKDF2',false,['deriveKey']);
  const key=await crypto.subtle.deriveKey({
    name:'PBKDF2', salt:decode(envelope[0]), iterations:600000, hash:'SHA-256'
  },material,{name:'AES-GCM',length:256},false,['decrypt']);
  const manifest=JSON.parse(new TextDecoder().decode(await decrypt(key,0,decode(envelope[2]))));
  const token=Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('');
  return {...manifest,key,token,jobs:new Map(),ports:new Set(),controllers:new Set(),mode:'',last:0};
}

async function download(s,i) {
  const path='./vault/'+String(i+1).padStart(3,'0')+'.bin';
  for (let tries=0;tries<3;tries++) {
    if (session!==s) throw new Error('Locked');
    const controller=new AbortController();
    s.controllers.add(controller);
    const timeout=setTimeout(()=>controller.abort(),35000);
    try {
      const response=await fetch(path,{
        signal:controller.signal,credentials:'omit',redirect:'error',
        cache:tries?'reload':'default'
      });
      if (!response.ok) throw new Error('Network');
      const encrypted=await response.arrayBuffer();
      if (encrypted.byteLength!==Math.min(s.total-i*s.block,s.block)+16) throw new Error('Incomplete');
      if (session!==s) throw new Error('Locked');
      return await decrypt(s.key,i+1,encrypted);
    } catch (e) {
      if (session!==s || tries===2) throw e;
      await pause((tries+1)*700);
    } finally {
      s.controllers.delete(controller);
      clearTimeout(timeout);
    }
  }
}

function part(s,i) {
  if (!Number.isInteger(i) || i<0 || i>=s.parts) throw new Error('Bad part');
  const cached=s.jobs.get(i);
  if (cached) {
    s.jobs.delete(i);
    s.jobs.set(i,cached);
    return cached;
  }
  const job=download(s,i).catch(e=>{
    if (s.jobs.get(i)===job) s.jobs.delete(i);
    throw e;
  });
  if (s.jobs.size>=5) s.jobs.delete(s.jobs.keys().next().value);
  s.jobs.set(i,job);
  return job;
}

function closePorts(s) {
  for (const port of s.ports) {
    port.postMessage({error:true});
    port.close();
  }
  s.ports.clear();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message',event=>{
    const s=session,port=event.ports[0];
    if (!port || event.source?.scriptURL!==workerURL.href || event.data?.type!=='range') return;
    if (!s || s.mode!=='stream' || event.data.token!==s.token) {
      port.postMessage({error:true});
      port.close();
      return;
    }
    s.ports.add(port);
    port.onmessage=async ({data})=>{
      if (data.done) {
        s.ports.delete(port);
        port.close();
        return;
      }
      try {
        const {start,limit}=data;
        const i=Math.floor(start/s.block);
        const bytes=await part(s,i);
        if (session!==s || !s.ports.has(port)) return;
        const slice=bytes.slice(start-i*s.block,limit-i*s.block);
        port.postMessage(slice,[slice]);
        if (limit===(i+1)*s.block && i+1<s.parts && !video.paused) {
          part(s,i+1).catch(()=>{});
        }
      } catch {
        if (!s.ports.has(port)) return;
        port.postMessage({error:true});
        port.close();
        s.ports.delete(port);
        if (session===s) failed();
      }
    };
    port.postMessage({total:s.total,block:s.block});
  });
}

// No passphrase or key is sent to the worker or saved in browser storage.
async function streamingReady() {
  if (!('serviceWorker' in navigator) || !window.ReadableStream || !Promise.any) return false;
  const sw=navigator.serviceWorker;
  const ownsPage=()=>sw.controller?.scriptURL===workerURL.href;
  const ready=async()=>{
    await sw.register(workerURL.href,{scope:'./',updateViaCache:'none'});
    if (ownsPage()) return true;
    return new Promise(resolve=>{
      const changed=()=>{
        if (ownsPage()) {
          sw.removeEventListener('controllerchange',changed);
          resolve(true);
        }
      };
      sw.addEventListener('controllerchange',changed);
      changed();
    });
  };
  return Promise.race([ready().catch(()=>false),pause(10000).then(()=>false)]);
}

function waiting(message='') {
  $('progress').textContent=message;
  $('progress').hidden=!message;
}

function failed() {
  if (!session) return;
  waiting();
  $('status').textContent=session.mode==='stream'?'加载中断，请重试或使用兼容播放。':'加载失败，请检查网络后重试。';
  $('retry').hidden=false;
}

function releaseMedia(s) {
  s.mode='';
  closePorts(s);
  video.pause();
  video.removeAttribute('src');
  video.load();
  if (s.src) URL.revokeObjectURL(s.src);
  s.src=null;
}

async function play(s,mode) {
  if (session!==s) return;
  const run=++runId;
  const current=()=>session===s && run===runId;
  const at=s.last;
  releaseMedia(s);
  s.mode=mode;
  $('retry').hidden=true;
  $('compat').hidden=mode==='full';
  $('status').textContent='';
  waiting('正在加载视频…');
  try {
    if (mode==='stream') {
      await part(s,0);
      if (!current()) return;
      s.src=new URL('play/'+s.token+'.mp4',location.href).href;
    } else {
      const chunks=new Array(s.parts);
      let i=0,done=0;
      waiting('兼容模式 · 正在解密 0%');
      async function next() {
        while (i<s.parts && current()) {
          const index=i++;
          chunks[index]=new Blob([await part(s,index)]);
          if (current()) waiting('兼容模式 · 正在解密 '+Math.floor(++done/s.parts*100)+'%');
        }
      }
      await Promise.all([next(),next(),next()]);
      if (!current()) return;
      s.src=URL.createObjectURL(new Blob(chunks,{type:'video/mp4'}));
      s.jobs.clear();
    }
    video.src=s.src;
    if (at>0) video.currentTime=at;
    try {
      await video.play();
    } catch (err) {
      if (current() && err.name==='NotAllowedError') {
        waiting();
        $('status').textContent='请点视频上的播放键开始观看。';
      } else if (err.name!=='AbortError') throw err;
    }
  } catch {
    if (current()) {
      ++runId;
      failed();
    }
  }
}

function hidePass() {
  input.type='password';
  $('reveal').setAttribute('aria-label','显示密码');
  $('reveal').setAttribute('aria-pressed','false');
}

function lock() {
  ++runId;
  const s=session;
  session=null;
  if (s) {
    releaseMedia(s);
    for (const ctrl of s.controllers) ctrl.abort();
    s.jobs.clear();
    s.key=null;
  }
  hidingReset();
  $('theater').hidden=true;
  $('gate').hidden=false;
  input.value='';
  hidePass();
}
function hidingReset() {
  $('notice').textContent='';
  $('status').textContent='';
  $('caption').textContent='解锁播放';
  connect.disabled=false;
  input.disabled=false;
  input.removeAttribute('aria-invalid');
  waiting();
}

$('relock').onclick=()=>{lock();input.focus()};
window.addEventListener('pagehide',lock);
$('compat').onclick=()=>{if (session) play(session,'full')};
$('retry').onclick=()=>{if (session) play(session,session.mode)};
$('reveal').onclick=()=>{
  if (input.type==='password') {
    input.type='text';
    $('reveal').setAttribute('aria-label','隐藏密码');
    $('reveal').setAttribute('aria-pressed','true');
  } else hidePass();
};
input.addEventListener('input',()=>{
  input.removeAttribute('aria-invalid');
  $('notice').textContent='';
});
video.addEventListener('error',()=>{if (session?.mode && video.hasAttribute('src')) failed()});
video.addEventListener('timeupdate',()=>{
  if (session && video.currentTime>0 && !video.ended) session.last=video.currentTime;
});
video.addEventListener('playing',()=>{
  waiting();
  $('status').textContent='';
  $('retry').hidden=true;
});
video.addEventListener('waiting',()=>{
  if (session && video.hasAttribute('src') && $('retry').hidden) waiting('正在缓冲…');
});
video.addEventListener('canplay',()=>{if (session && video.hasAttribute('src')) waiting()});

$('unlock').addEventListener('submit',async event=>{
  event.preventDefault();
  if (connect.disabled || session) return;
  const attempt=++runId;
  const code=input.value.toUpperCase().replace(/[\s\-–—]/gu,'');
  hidePass();
  connect.disabled=true;
  input.disabled=true;
  $('notice').textContent='';
  $('caption').textContent='正在解锁…';
  let opened;
  try {
    opened=await openVideo(code);
  } catch {
    if (attempt!==runId) return;
    hidingReset();
    input.setAttribute('aria-invalid','true');
    $('notice').textContent='密码不正确，请检查后重试。';
    input.focus();
    input.select();
    return;
  }
  if (attempt!==runId) return;
  input.value='';
  session=opened;
  $('gate').hidden=true;
  $('theater').hidden=false;
  $('retry').hidden=true;
  $('compat').hidden=true;
  waiting('正在准备播放…');
  part(opened,0).catch(()=>{});
  const supported=await streamingReady();
  if (session===opened) play(opened,supported?'stream':'full');
});

if (!window.isSecureContext || !window.crypto?.subtle || location.protocol==='file:') {
  $('notice').textContent='请在系统浏览器中打开 HTTPS 观看链接。';
  input.disabled=true;
} else connect.disabled=false;
