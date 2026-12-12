// 離線外殼快取 + Android 分享接收
const VERSION = 'kv-v1.2.4';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/ai.js',
  './js/backup.js',
  './js/constants.js',
  './js/image.js',
  './js/search.js',
  './js/settings.js',
  './js/store-cloud.js',
  './js/store-local.js',
  './lib/anthropic.js',
  './lib/jszip.js',
  './lib/opencc.js',
  './lib/supabase.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION && k !== 'kv-share') await caches.delete(k);
    await self.clients.claim();
  })());
});

async function handleShare(request) {
  const form = await request.formData();
  const cache = await caches.open('kv-share');
  let i = 0;
  for (const f of form.getAll('photos')) {
    if (!(f instanceof File)) continue;
    await cache.put(`./shared/${Date.now()}-${i++}`, new Response(f, {
      headers: { 'content-type': f.type || 'image/jpeg', 'x-name': encodeURIComponent(f.name || 'shared.jpg') },
    }));
  }
  const text = [form.get('title'), form.get('text')].filter(Boolean).join(' ');
  if (text) await cache.put('./shared-text', new Response(text));
  return Response.redirect('./#/add', 303);
}

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(handleShare(req));
    return;
  }
  if (req.method !== 'GET' || url.origin !== self.location.origin) return; // Supabase、Claude API 不經快取
  // 先用網路（拿到最新版），沒網路才用快取
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) {
        const c = await caches.open(VERSION);
        c.put(req, res.clone());
      }
      return res;
    } catch {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('./index.html');
      throw new Error('offline');
    }
  })());
});
