// Solo el shell de la app. Los audios y paquetes viven en IndexedDB, no en la red.
const CACHE = "wcsl-shell-0.5-r3";
const FILES = [
  "./",
  "./index.html",
  "./style.css",
  "./brand/wcs-levante-negro.png",
  "./fonts/SpaceGrotesk_400Regular.ttf",
  "./fonts/SpaceGrotesk_700Bold.ttf",
  "./app.js",
  "./library-core.js",
  "./database.js",
  "./playback.js",
  "./list-controls.js",
  "./share-core.js",
  "./pin-core.js",
  "./db-utils.js",
  "./team-controls.js",
  "./live-controls.js",
  "./offline.js",
  "./gap-controls.js",
  "./queue-core.js",
  "./cloud-core.js",
  "./cloud-sync.js",
  "./beat-grid.js",
  "./beat-worker.js",
  "./count-controls.js",
  "./tempo-core.js",
  "./tempo-worker.js",
];
const urls = FILES.map((file) => new URL(file, self.registration.scope).href);
self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const url of urls) {
        const response = await fetch(url, {
          cache: "reload",
          credentials: "same-origin",
        });
        if (
          !response.ok ||
          response.redirected ||
          (url.endsWith(".js") &&
            !/(javascript|ecmascript)/i.test(
              response.headers.get("Content-Type") || "",
            ))
        )
          throw new Error("El shell no está disponible con la sesión actual");
        await cache.put(url, response);
      }
      await self.skipWaiting();
    })(),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith("wcsl-shell-") && key !== CACHE)
          await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || !urls.includes(event.request.url))
    return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(event.request);
        if (response.ok && !response.redirected)
          await cache.put(event.request, response.clone());
        return response;
      } catch (error) {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
