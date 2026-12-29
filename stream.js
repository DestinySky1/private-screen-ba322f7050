'use strict';

// Intercept only the private video path inside this project's scope.
// The tab owns the key. The worker only relays the requested byte ranges.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

const root = self.registration.scope;
self.addEventListener('fetch', event => {
  const url = event.request.url;
  if (!url.startsWith(root)) return;
  const match = /^play\/([a-f0-9]{32})\.mp4$/.exec(url.slice(root.length));
  if (!match) return;
  event.respondWith(readVideo(event, match[1]).catch(() => new Response('', {status: 503})));
});

function reply(port, timeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      port.close();
      reject(new Error('Response timed out'));
    }, timeout);
    port.onmessage = ({data}) => {
      clearTimeout(timer);
      if (data?.error) {
        port.close();
        reject(new Error('Playback unavailable'));
      } else resolve(data);
    };
  });
}

async function channel(event, token) {
  const current = event.clientId && await self.clients.get(event.clientId);
  const tabs = current ? [current] : await self.clients.matchAll({type:'window'});
  const owners = tabs.filter(tab => tab.url.startsWith(root));
  return Promise.any(owners.map(async tab => {
    const {port1,port2} = new MessageChannel();
    const ready = reply(port1, 6500);
    tab.postMessage({type:'range',token},[port2]);
    const {total,block} = await ready;
    return {port:port1, total, block};
  }));
}

async function readVideo(event, token) {
  const {request} = event;
  if (!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405});
  const {port,total,block} = await channel(event,token);
  const header = request.headers.get('Range');
  const range = header && /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  let start=0, end=total-1;
  if (range) {
    if (range[1]) {
      start=Number(range[1]);
      if (range[2]) end=Math.min(end,Number(range[2]));
    } else start=Math.max(0,total-Number(range[2]));
  }
  const finish=()=>{
    port.postMessage({done:true});
    port.close();
  };
  if ((header && !range) || start>end) {
    finish();
    return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+total}});
  }
  const headers = {
    'Content-Type':'video/mp4',
    'Content-Length':String(end-start+1),
    'Cache-Control':'private, no-store',
    'Cross-Origin-Resource-Policy':'same-origin',
    'Accept-Ranges':'bytes'
  };
  if (range) headers['Content-Range']='bytes '+start+'-'+end+'/'+total;
  const info={headers,status:range ? 206 : 200};
  if (request.method==='HEAD') {finish();return new Response(null,info)}
  let cursor=start, stopped=false;
  const stream=new ReadableStream({
    async pull(controller) {
      if (stopped) return;
      const limit=Math.min(end+1,(Math.floor(cursor/block)+1)*block);
      try {
        const next=reply(port,125000);
        port.postMessage({start:cursor,limit});
        const bytes=await next;
        if (stopped) return;
        if (bytes.byteLength!==limit-cursor) throw new Error('Incomplete media');
        controller.enqueue(new Uint8Array(bytes));
        cursor=limit;
        if (cursor>end) {
          stopped=true;
          controller.close();
          finish();
        }
      } catch (e) {
        if (!stopped) {
          stopped=true;
          controller.error(e);
          finish();
        }
      }
    },
    cancel() {
      if (!stopped) {
        stopped=true;
        finish();
      }
    }
  });
  return new Response(stream,info);
}
