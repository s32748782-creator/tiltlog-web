// Offline cache. Every file the app needs is stored on install; requests are answered from the cache
// first, so the app opens without a network connection. Change VERSION on every release: the browser
// then installs the new files as one set and removes the old cache.
const VERSION = 'tiltlog-1.3.0';

const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'src/app.js',
  'src/ble.js',
  'src/codec.js',
  'src/dates.js',
  'src/formula.js',
  'src/model.js',
  'src/protocol.js',
  'src/reports.js',
  'src/xlsx.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      // Page loads (any path inside the app) are answered with the cached index.html.
      const key = req.mode === 'navigate' ? new URL('index.html', self.registration.scope).href : req;
      const cached = await cache.match(key, { ignoreSearch: true });
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(key, res.clone());
        return res;
      } catch {
        return new Response('目前離線，這個檔案沒有快取。', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })(),
  );
});
