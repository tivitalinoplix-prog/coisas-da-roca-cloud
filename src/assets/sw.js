const CACHE_NAME = 'acr-gestor-shell-v1';
const SHELL_ASSETS = [
  '/',
  '/assets/gestor-helpers.js',
  '/assets/gestor-manifest.json',
  '/assets/pwa-192x192.png',
  '/assets/pwa-512x512.png',
  '/assets/apple-touch-icon.png',
  '/assets/logo_coisas_da_roca.jpg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Nunca cacheia chamadas de API nem domínios externos
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }

  // Navegação e HTML: rede primeiro para sempre receber atualizações do painel
  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname.startsWith('/gestor')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // Assets estáticos: rede primeiro com fallback em cache (garante frescor no preview/prod)
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
  }
});
