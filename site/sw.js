// The service worker: the page without the internet, once it has been opened (installed as an app, or not), and the
// cross-origin isolation the receiver's WebAssembly threads need where the host cannot send it (GitHub Pages).
//
// Every file of the site is kept in a cache made for one build (scripts/build.sh writes VERSION and FILES into the
// copy in dist/). The page is served from it, with or without a network. A new build is fetched whole in the
// background; the page uses it once it asks (app.js: when no adapter is open, or at the next start).
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `fpv-receiver-${VERSION}`;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('fpv-receiver-') && k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'skip-waiting') self.skipWaiting();
});

// The headers that make the page cross-origin isolated (SharedArrayBuffer for the threads), on every response.
function isolated(r) {
  if (!r || r.status === 0 || r.type === 'opaque') return r;
  const h = new Headers(r.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      // the page itself (with ?debug or not) is kept as ./ (a host may send /index.html on to /)
      const hit = req.mode === 'navigate'
        ? await cache.match('./')
        : await cache.match(req, { ignoreSearch: true });
      if (hit) return isolated(hit);
      try {
        return isolated(await fetch(req));
      } catch (err) {
        if (req.mode === 'navigate') {
          const page = await cache.match('./');
          if (page) return isolated(page);
        }
        throw err;
      }
    })(),
  );
});
