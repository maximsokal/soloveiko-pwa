/* Soloveiko Player service worker: app shell only. Never caches user books. */
const CACHE_PREFIX = 'soloveiko-pwa-shell-';
// Shell caches left behind by the worker published under the old product name.
const OLD_CACHE_PREFIX = 'soloviiko-pwa-shell-';
const VERSION = `${CACHE_PREFIX}v30`;
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/tokens.css',
  './css/ui.css',
  './css/onest.woff2',
  './css/app.css',
  './js/app.js',
  './js/locale.js',
  './js/i18n-en.js',
  './js/ask.js',
  './js/db.js',
  './js/opfs.js',
  './js/rename.js',
  './js/illustrations.js',
  './js/import.js',
  './js/solobook.js',
  './js/book-json.js',
  './js/hash.js',
  './js/m4b.js',
  './js/chapters.js',
  './js/player.js',
  './js/reader.js',
  './js/sync.js',
  './js/search.js',
  './js/bookmarks.js',
  './js/progress.js',
  './js/media-session.js',
  './vendor/sha256.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];
const SHELL_PATHS = new Set(SHELL.map((entry) => new URL(entry, self.location.href).pathname));

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // A changed worker with an unchanged cache version must not touch the
      // active worker's shell, even when this installation fails.
      if (self.registration.active && await caches.has(VERSION)) {
        throw new Error('Service worker update must use a new shell cache version');
      }
      try {
        const cache = await caches.open(VERSION);
        await cache.addAll(SHELL);
      } catch (error) {
        await caches.delete(VERSION).catch(() => {});
        throw error;
      }
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      // Only stale caches owned by Soloveiko PWA; other apps on the same origin
      // keep theirs.
      keys.filter((key) => (key.startsWith(CACHE_PREFIX) && key !== VERSION) || key.startsWith(OLD_CACHE_PREFIX)).map((key) => caches.delete(key))
    ))
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const scope = new URL('./', self.location).pathname;
  if (!url.pathname.startsWith(scope)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      caches.open(VERSION).then((cache) => cache.match('./index.html')).then((hit) => hit || fetch(request))
    );
    return;
  }

  // Cache only the declared shell. Books and anything else stay on the network
  // path (and books are never fetched by the SW anyway).
  if (!SHELL_PATHS.has(url.pathname)) return;

  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok) {
        try { await cache.put(request, response.clone()); } catch { /* cache quota or storage unavailable */ }
      }
      return response;
    })
  );
});
