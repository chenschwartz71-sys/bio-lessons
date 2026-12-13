/* Service worker: keeps the shell's own five files so the site opens with no network.
   Network first (a new version arrives as soon as there is a connection), the cached copy when offline.
   It never touches requests to Supabase and never stores lesson files (app.js keeps those, only after sign-in). */
var CACHE = 'site-shell-v9';
var FILES = ['./', 'index.html', 'app.js', 'app.css', 'cards.js', 'cards.css', 'config.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); }));   /* not from the HTTP cache (R-007) */ }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k.indexOf('site-shell-') === 0 && k !== CACHE; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;           /* Supabase and anything else: not ours */
  var scope = new URL(self.registration.scope);
  if (url.pathname.indexOf(scope.pathname) !== 0) return;
  var rel = url.pathname.slice(scope.pathname.length);
  var key = req.mode === 'navigate' ? './' : (FILES.indexOf(rel) >= 0 ? rel : null);
  if (key === null) return;
  e.respondWith(fetch(req, { cache: 'no-store' }).then(function (res) {
    if (res && res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(key, copy); }); }
    return res;
  }).catch(function () {
    return caches.open(CACHE).then(function (c) { return c.match(key); }).then(function (hit) {
      return hit || new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    });
  }));
});
