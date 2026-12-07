const CACHE_NAME = "packrat-inventory-v5-runtime-72";
const APP_PATHS = [
  "./",
  "./index.html",
  "./inventory-storage.js?v=72",
  "./ocr-priority-patch.js?v=71",
  "./ocr-hard-rules.js?v=68",
  "./xlsx-photo-embed.js?v=68",
  "./vendor/xlsx-import-0.20.3.min.js",
  "./vendor/xlsx.bundle.js",
  "./vendor/jszip.min.js",
  "./vendor/tesseract.min.js",
  "./vendor/tesseract-worker.min.js",
  "./vendor/tesseract-core.wasm.js",
  "./vendor/tesseract-core-simd.wasm.js",
  "./vendor/tesseract-core-lstm.wasm.js",
  "./vendor/tesseract-core-simd-lstm.wasm.js",
  "./vendor/eng.traineddata.gz"
];
const APP_FILES = new Set(APP_PATHS.map(path => new URL(path, self.location.href).href));
const INDEX_URL = new URL("./index.html", self.location.href).href;
const ROOT_URL = new URL("./", self.location.href).href;
const PAGE_PATHS = new Set([new URL(INDEX_URL).pathname, new URL(ROOT_URL).pathname]);

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll([...APP_FILES].map(url => new Request(url, { cache: "reload" })));
  })());
});

self.addEventListener("message", event => {
  if (event.data && event.data.type === "APPLY_UPDATE") self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith("packrat-inventory-") && name !== CACHE_NAME)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) return;

  if (event.request.mode === "navigate") {
    if (!PAGE_PATHS.has(requestUrl.pathname)) return;
    event.respondWith((async () => {
      let response;
      try {
        response = await fetch(event.request);
      } catch {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(INDEX_URL)) || (await cache.match(ROOT_URL)) || Response.error();
      }
      if (response.ok) {
        await caches.open(CACHE_NAME).then(cache => cache.put(INDEX_URL, response.clone())).catch(() => {});
      }
      return response;
    })());
    return;
  }

  if (!APP_FILES.has(requestUrl.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME).catch(() => null);
    const cached = await cache?.match(event.request).catch(() => null);
    if (cached) return cached;
    const response = await fetch(event.request);
    if (response.ok && cache) await cache.put(event.request, response.clone()).catch(() => {});
    return response;
  })());
});
