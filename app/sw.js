/* ============================================================
 * المترجم الفوري — Service Worker مع تحديث تلقائي فوري
 * Old version stops, new version takes over, without leaving the app.
 * Copyright (c) 2026 Abdalla Abbadi <a.abbadi@edcad.ae>
 * __BUILD__ يُستبدل تلقائياً برقم الإصدار عند كل نشر في GitHub
 * ==========================================================*/
"use strict";

const BUILD = "__BUILD__";
const CACHE = "glt-" + (BUILD === "__BUILD__" ? "dev" : BUILD);
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

/* عند تثبيت الإصدار الجديد: تفعيله فوراً بدل انتظار إغلاق التطبيق */
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

/* عند التفعيل: حذف كل كاش الإصدارات القديمة + السيطرة على الصفحة فوراً */
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith("glt-") && k !== CACHE).map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

/* استراتيجيات الجلب */
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (req.mode === "navigate") {
      event.respondWith(networkFirst(req, "./index.html"));
    } else {
      event.respondWith(staleWhileRevalidate(req));
    }
    return;
  }
  if (/esm\.run$|jsdelivr\.net$/.test(url.hostname)) {
    event.respondWith(networkFirst(req));
  }
});

async function staleWhileRevalidate(req) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req);
  const fresh = fetch(req).then((res) => {
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  }).catch(() => cached);
  return cached || fresh;
}

async function networkFirst(req, fallback) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (_) {
    const cached = await cache.match(req);
    if (cached) return cached;
    if (fallback) {
      const fb = await cache.match(fallback);
      if (fb) return fb;
    }
    return new Response("Offline", { status: 503, statusText: "Offline" });
  }
}
