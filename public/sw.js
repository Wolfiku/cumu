/**
 * public/sw.js
 * Service Worker for Cumu Web - App Shell & Offline Caching
 */

const CACHE_NAME = 'cumu-app-shell-v23';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/css/style.css',
  '/css/style.additions.css',
  '/css/mobile.css',
  '/js/api-client.js',
  '/js/offline-store.js',
  '/js/app.js',
  '/js/genres.js',
  '/js/settings.js',
  '/js/icons.js',
  '/js/scan-status.js',
  '/js/path-check.js',
  '/js/covers.js',
  '/js/admin-matching.js',
  '/js/admin.js',
  '/js/mobile.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE).catch((err) => {
        console.warn('[SW] Cache addAll error:', err);
      });
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Skip stream, socket, oauth, api and admin routes from service worker HTTP cache
  // (admin status answers must be fresh, e.g. the one-time cover notice)
  if (
    url.pathname.startsWith('/stream/') ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/admin/') ||
    url.pathname.startsWith('/oauth/') ||
    url.pathname.startsWith('/ws')
  ) {
    return;
  }

  // Cache-first strategy for static assets
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        // Fetch fresh in background
        fetch(event.request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, networkResponse));
          }
        }).catch(() => {});
        return cachedResponse;
      }

      return fetch(event.request).catch(() => {
        // Return index.html if navigating page while offline
        if (event.request.mode === 'navigate') {
          return caches.match('/index.html');
        }
      });
    })
  );
});
