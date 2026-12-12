// Versão TRAVADA: o app fica guardado no aparelho e roda sempre desta cópia.
// Versão nova baixa em segundo plano, mas só entra quando a pessoa toca em "Atualizar"
// (ninguém, nem o dono do site, troca o código de um aparelho sem a pessoa aceitar).
const VERSION = '5';
const CACHE = 'vigia-v' + VERSION;
const SHELL = [
  '/', '/index.html', '/style.css', '/manifest.webmanifest', '/icon.svg', '/icons/apple-touch-icon.png',
  '/vendor/peerjs.min.js',
  '/js/main.js', '/js/common.js', '/js/camera.js', '/js/viewer.js', '/js/recorder.js', '/js/motion.js', '/js/db.js',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
  // sem skipWaiting: se já existe uma versão rodando, a nova espera a pessoa aceitar
});
self.addEventListener('message', (e) => { if (e.data === 'update') self.skipWaiting(); });
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
));
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' ? await c.match('/') : null);
    return hit || fetch(req);
  }));
});
