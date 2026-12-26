const CACHE_NAME = "inventory-pr-" + self.registration.scope + "v131";
const APP_PATHS = [
  "./",
  "./index.html",
  "./inventory-storage.js?v=131",
  "./vendor/inventory-label-link.js?v=131",
  "./vendor/inventory-glyphs.js?v=131",
  "./vendor/inventory-burst.js?v=131",
  "./ocr-priority-patch.js?v=131",
  "./ocr-hard-rules.js?v=131",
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

// Keep each page and its scripts together until the next complete release is activated.
const OPTIONAL_FILES = [...APP_FILES].filter(url => /\/vendor\/(?:tesseract|eng\.)/.test(url));
const CORE_FILES = [...APP_FILES].filter(url => !OPTIONAL_FILES.includes(url));

async function cacheScanner(cache) {
  // One unavailable scanner asset must not block offline manual entry or file recovery.
  await Promise.allSettled(OPTIONAL_FILES.map(async url => {
    if (!(await cache.match(url))) await cache.add(new Request(url, { cache: "reload" }));
  }));
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE_FILES.map(url => new Request(url, { cache: "reload" })));
    await cacheScanner(cache);
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type === "APPLY_UPDATE") {
    event.waitUntil(self.skipWaiting());
  } else if (event.data?.type === "CHECK_OFFLINE") {
    event.waitUntil((async () => {
      const cache = await caches.open(CACHE_NAME);
      if (event.data.retry) await cacheScanner(cache);
      const cached = new Set((await cache.keys()).map(request => request.url));
      event.source?.postMessage({
        type: "OFFLINE_STATUS",
        core: CORE_FILES.every(url => cached.has(url)),
        scanner: OPTIONAL_FILES.every(url => cached.has(url))
      });
    })());
  }
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name === CACHE_NAME) continue;
      const sameProject = name.startsWith("inventory-pr-" + self.registration.scope + "v");
      const legacy = /^packrat-inventory-v5-runtime-\d+$/.test(name);
      if (sameProject || (legacy && await caches.match(INDEX_URL, { cacheName: name }))) {
        await caches.delete(name);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const isPage = request.mode === "navigate" && PAGE_PATHS.has(url.pathname);
  if (!isPage && !APP_FILES.has(request.url)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME).catch(() => null);
    if (cache) {
      const cached = isPage
        ? (await cache.match(INDEX_URL)) || (await cache.match(ROOT_URL))
        : await cache.match(request);
      if (cached) return cached;
    }
    const response = await fetch(request);
    if (!isPage && response.ok && cache) await cache.put(request, response.clone()).catch(() => {});
    return response;
  })());
});
