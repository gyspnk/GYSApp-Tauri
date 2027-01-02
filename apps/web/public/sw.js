const CACHE = "gysapp-shell-v25";
const SHELL_STATE_CACHE = "gysapp-update-state-v1";
const CONTENT_CACHE = "gysapp-content-v1";
const REMOTE_MEDIA_CACHE = "gysapp-remote-media-v1";
const SW_DIAGNOSTICS_CACHE = "gysapp-sw-diagnostics-v1";
const APP_CACHE_PREFIXES = ["gys-", "gysapp-", "gys-midi-"];
const pendingCacheWrites = new Set();
const editorialRequests = new Map();
let cacheWritesPaused = false;
// Covers are useful offline, but the service worker must not turn a long
// browsing session into an unbounded disk cache. The verified asset manager
// remains the source for pinned downloads.
const MAX_REMOTE_MEDIA_ENTRIES = 96;
const BASE = self.location.pathname.replace(/sw\.js$/, "");
const withBase = (path) => `${BASE}${path}`;
const CORE = [
  "",
  "index.html",
  "startup.js",
  "manifest.webmanifest",
  // The reader inflates the gzip pack (1,7 MB). Precaching the plain 7,6 MB
  // JSON as well would triple the install size for no runtime benefit; the
  // loader falls back to that URL over the network when the API is missing.
  "offline/bible/tb-reader.json.gz",
  "offline/bible/manifest.json",
  "offline/hymn-catalog.json",
  "offline/hymn-metadata.json",
  "offline/distributed-assets.json",
  "offline/music-lock.json",
  "offline/faith.json",
  "offline/sauh.json",
  "offline/suara-sejati.json",
  "offline/literature.json",
  "offline/asset-manifest.json",
  "offline/pack-manifest.json",
  "offline/fork-hymnal-manifest.json",
].map(withBase);
// Warm the MIDI runtime and packaged bank after the shell is ready.
// GeneralUser-GS remains an optional verified asset-manager download.
const OPTIONAL = [
  "assets/soundfont/TimGM6mb.sf2",
  "vendor/midi-render-worker.js",
  "vendor/js-synthesizer/js-synthesizer.min.js",
  "vendor/js-synthesizer/libfluidsynth-2.4.6.js",
].map(withBase);
// Editorial snapshots paint from disk immediately and refresh in the
// background, independently of shell upgrades. Share concurrent refreshes.
const CONTENT_JSON = [
  "offline/sauh.json",
  "offline/suara-sejati.json",
  "offline/literature.json",
  "offline/faith.json",
].map(withBase);

function isAppCache(name) {
  return APP_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function trackCacheWrite(task) {
  const tracked = Promise.resolve(task).finally(() =>
    pendingCacheWrites.delete(tracked),
  );
  pendingCacheWrites.add(tracked);
  return tracked;
}

function putCached(cache, request, response) {
  if (cacheWritesPaused) return Promise.resolve();
  return trackCacheWrite(cache.put(request, response));
}

function putNamedCached(cacheName, request, response) {
  if (cacheWritesPaused) return Promise.resolve();
  return trackCacheWrite(
    caches.open(cacheName).then((cache) => cache.put(request, response)),
  );
}

function isPdfResponse(requestUrl, response) {
  const contentType = response.headers.get("content-type") ?? "";
  return (
    requestUrl.pathname.toLowerCase().endsWith(".pdf") ||
    contentType.split(";", 1)[0].trim().toLowerCase() === "application/pdf"
  );
}

async function preserveEditorialContent(oldShellNames) {
  const contentCache = await caches.open(CONTENT_CACHE);
  // CacheStorage.keys() is insertion ordered, so copy from newest old shell
  // first and keep already migrated snapshots when multiple releases exist.
  for (const name of [...oldShellNames].reverse()) {
    const oldShell = await caches.open(name);
    for (const url of CONTENT_JSON) {
      if (await contentCache.match(url)) continue;
      const response = await oldShell.match(url);
      if (response) await putCached(contentCache, url, response);
    }
  }
}

async function waitForCacheWrites() {
  while (pendingCacheWrites.size) {
    await Promise.allSettled([...pendingCacheWrites]);
  }
}

async function clearApplicationCaches() {
  cacheWritesPaused = true;
  try {
    await waitForCacheWrites();
    const names = await caches.keys();
    await Promise.all(
      names.filter(isAppCache).map((name) => caches.delete(name)),
    );
    await waitForCacheWrites();
  } catch (error) {
    cacheWritesPaused = false;
    throw error;
  }
}

async function cacheOptional() {
  if (cacheWritesPaused) return;
  const cache = await caches.open(CACHE);
  await Promise.allSettled(
    OPTIONAL.map(async (url) => {
      if (await cache.match(url)) return;
      const response = await fetch(url, { cache: "no-cache" });
      if (response.ok) await putCached(cache, url, response.clone());
    }),
  );
}

async function sha256Base64(buffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return `sha256-${btoa(String.fromCharCode(...new Uint8Array(hash)))}`;
}

async function hasBuildIntegrity(response, expected) {
  if (!expected) return true;
  const rawBuffer = await response.clone().arrayBuffer();
  if ((await sha256Base64(rawBuffer)) === expected) return true;
  const bytes = new Uint8Array(rawBuffer);
  if (
    bytes.length >= 2 &&
    bytes[0] === 0x1f &&
    bytes[1] === 0x8b &&
    typeof DecompressionStream === "function"
  ) {
    try {
      const inflated = await new Response(
        new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
      ).arrayBuffer();
      if ((await sha256Base64(inflated)) === expected) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function findPriorShellAssets(url, expected, oldCacheNames) {
  for (const name of oldCacheNames) {
    try {
      const priorCache = await caches.open(name);
      const hit = await priorCache.match(url, { ignoreVary: true });
      if (hit && (await hasBuildIntegrity(hit, expected))) return hit;
    } catch {
      // Ignore unreadable prior shell caches and fall back to network.
    }
  }
  return undefined;
}

async function cacheBuildAssets(cache) {
  const response = await fetch(withBase("offline-shell-assets.json"), {
    cache: "no-cache",
  });
  if (!response.ok) throw new Error("Build manifest unavailable");
  const manifest = await response.json();
  if (manifest.version !== 1 || !Array.isArray(manifest.assets))
    throw new Error("Build manifest invalid");
  const ownedBuild = CACHE.match(/v25-([a-f0-9]{16})$/)?.[1];
  if (ownedBuild && manifest.buildId !== ownedBuild)
    throw new Error("Build manifest changed during installation");
  if (ownedBuild && !manifest.coreIntegrity)
    throw new Error("Core integrity missing");
  await Promise.all(
    Object.entries(manifest.coreIntegrity ?? {}).map(
      async ([path, expected]) => {
        const url = withBase(path);
        if (!CORE.includes(url)) throw new Error("Core integrity path invalid");
        const stored = await cache.match(url);
        if (!stored || !(await hasBuildIntegrity(stored, expected)))
          throw new Error(`Core integrity mismatch: ${path}`);
      },
    ),
  );
  const assets = [...new Set(manifest.assets)].filter(
    (path) =>
      typeof path === "string" &&
      /^assets\/[A-Za-z0-9_./-]+\.(?:js|mjs|css|wasm|woff2)$/.test(path) &&
      !path.split("/").some((segment) => segment === ".." || segment === "."),
  );
  const priorShells = (await caches.keys())
    .filter((name) => name.startsWith("gysapp-shell-") && name !== CACHE)
    .reverse();
  let nextIndex = 0;
  let failed = false;
  const workerCount = Math.min(6, assets.length || 1);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < assets.length && !failed) {
        const path = assets[nextIndex++];
        try {
          const url = withBase(path);
          const expected = manifest.integrity?.[path];
          if (manifest.buildId && !expected)
            throw new Error(`Build integrity missing: ${path}`);
          const cached = await cache.match(url);
          if (cached && (await hasBuildIntegrity(cached, expected))) continue;
          if (cached) await cache.delete(url);
          const reused = expected
            ? await findPriorShellAssets(url, expected, priorShells)
            : undefined;
          if (reused) {
            await putCached(cache, url, reused.clone());
            continue;
          }
          const asset = await fetch(url, { cache: "no-cache" });
          if (!asset.ok) throw new Error(`Build asset unavailable: ${path}`);
          if (!(await hasBuildIntegrity(asset, expected)))
            throw new Error(`Build asset integrity mismatch: ${path}`);
          await putCached(cache, url, asset.clone());
        } catch {
          failed = true;
        }
      }
    }),
  );
  if (failed) throw new Error("Build asset preparation interrupted");
}

async function pruneRemoteMediaCache(cache) {
  const keys = await cache.keys();
  const stale = keys.slice(
    0,
    Math.max(0, keys.length - MAX_REMOTE_MEDIA_ENTRIES),
  );
  await Promise.allSettled(stale.map((request) => cache.delete(request)));
}

async function installCore() {
  const cache = await caches.open(CACHE);
  const rootUrl = withBase("");
  const indexUrl = withBase("index.html");
  // Fetch index.html once and store it under both "" and "index.html".
  const coreUrls = CORE.filter((url) => url !== rootUrl);
  let indexHtml = "";
  // Do not publish an incomplete offline core over a working release.
  await Promise.all(
    coreUrls.map(async (url) => {
      const response = await fetch(url, { cache: "no-cache" });
      if (!response.ok) throw new Error(`Core asset unavailable: ${url}`);
      if (url === indexUrl) {
        indexHtml = await response.clone().text();
        await Promise.all([
          putCached(cache, indexUrl, response.clone()),
          putCached(cache, rootUrl, response.clone()),
        ]);
        return;
      }
      await putCached(cache, url, response.clone());
    }),
  );
  if (indexHtml) {
    const assets = [
      ...indexHtml.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g),
    ].map((match) => new URL(match[1], self.location.origin).href);
    await Promise.allSettled(
      assets.map(async (url) => {
        if (await cache.match(url)) return;
        const response = await fetch(url, { cache: "no-cache" });
        if (response.ok) await putCached(cache, url, response.clone());
      }),
    );
  }
  // Installation completes after the hashed lazy code is prepared, so an
  // unvisited core view can open offline. This never executes its modules
  // or blocks the page's first render. Every asset must pass integrity
  // verification before this build can activate.
  await cacheBuildAssets(cache);
}

async function recordInstallFailure(error) {
  // A discarded registration leaves no trace in the page, so keep the reason
  // where the diagnostics card can read it.
  try {
    const store = await caches.open(SW_DIAGNOSTICS_CACHE);
    await store.put(
      withBase("__install-error__"),
      new Response(
        JSON.stringify({
          message: String((error && error.message) || error),
          at: new Date().toISOString(),
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
  } catch {
    // Diagnostics must never mask the real failure.
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    installCore().catch(async (error) => {
      await recordInstallFailure(error);
      throw error;
    }),
  );
  // Existing clients activate updates explicitly after finishing their work.
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then(async (keys) => {
        const oldShells = keys.filter(
          (key) => key.startsWith("gysapp-shell-") && key !== CACHE,
        );
        // Failed installations can leave partial caches. Retain the previous
        // activated build, never whichever partial cache happened to be newest.
        const state = await caches.open(SHELL_STATE_CACHE);
        const markerUrl = withBase("__active-shell__");
        const marker = await state.match(markerUrl);
        const saved = await marker?.json().catch(() => undefined);
        const previous =
          saved?.active === CACHE ? saved.previous : saved?.active;
        const retained =
          typeof previous === "string" && previous.startsWith("gysapp-shell-")
            ? previous
            : oldShells
                .filter((key) => !key.startsWith("gysapp-shell-v25-"))
                .at(-1);
        const contentCache = await caches.open(CONTENT_CACHE);
        const activeShell = await caches.open(CACHE);
        for (const url of CONTENT_JSON) {
          const staged = await activeShell.match(url);
          if (staged) {
            await putCached(contentCache, url, staged.clone());
            await activeShell.delete(url);
          }
        }
        await preserveEditorialContent(oldShells);
        await putCached(
          state,
          markerUrl,
          new Response(JSON.stringify({ active: CACHE, previous: retained }), {
            headers: { "Content-Type": "application/json" },
          }),
        );
        await Promise.all(
          oldShells
            .filter((key) => key !== retained)
            .map((key) => caches.delete(key)),
        );
      })
      .then(() =>
        caches
          .open(REMOTE_MEDIA_CACHE)
          .then((cache) => pruneRemoteMediaCache(cache)),
      )
      .then(() => self.clients.claim()),
  );
});
self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
  if (event.data?.type === "gys-cache-optional")
    event.waitUntil(cacheOptional());
  if (event.data?.type === "gys-clear-cache") {
    const reply = event.ports?.[0];
    event.waitUntil(
      clearApplicationCaches().finally(() =>
        reply?.postMessage({ type: "gys-clear-cache-done" }),
      ),
    );
  }
  // gyschordweb PURGE_URLS parity: delete cached entries whose URL contains
  // any of the given needles. Used for self-healing when a cached PDF.js
  // worker/source chunk is corrupted and PDF loading fails repeatedly.
  if (event.data?.type === "gys-purge-urls") {
    const needles = Array.isArray(event.data.urls)
      ? event.data.urls.filter(
          (needle) => typeof needle === "string" && needle.length > 0,
        )
      : [];
    const reply = event.ports?.[0];
    event.waitUntil(
      (async () => {
        if (!needles.length) {
          reply?.postMessage({ type: "gys-purge-urls-done" });
          return;
        }
        const names = await caches.keys();
        await Promise.allSettled(
          names.filter(isAppCache).map(async (name) => {
            const cache = await caches.open(name);
            const requests = await cache.keys();
            await Promise.allSettled(
              requests.map((request) => {
                const url = request.url || "";
                if (needles.some((needle) => url.indexOf(needle) !== -1)) {
                  return cache.delete(request);
                }
                return Promise.resolve(false);
              }),
            );
          }),
        );
        reply?.postMessage({ type: "gys-purge-urls-done" });
      })(),
    );
  }
});

function timeoutSignal(ms) {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  controller.signal.addEventListener("abort", () => clearTimeout(timer), {
    once: true,
  });
  return controller.signal;
}

async function fetchAndCacheShell(request, waitUntil) {
  const response = await fetch(request, {
    cache: "no-cache",
    signal: timeoutSignal(4500),
  });
  if (response.ok) {
    // Do not overwrite the active offline shell with HTML from a deployment
    // whose modules belong to a worker that has not finished installing.
    const ownedBuild = CACHE.match(/v25-([a-f0-9]{16})$/)?.[1];
    if (ownedBuild) {
      const html = await response.clone().text();
      if (!html.includes(`name="gys-build-id" content="${ownedBuild}"`))
        return response;
    }
    const copy = response.clone();
    const write = putNamedCached(CACHE, request, copy);
    waitUntil?.(write.catch(() => undefined));
  }
  return response;
}

function refreshEditorial(request, cache, cacheKey = request) {
  const key = typeof cacheKey === "string" ? cacheKey : cacheKey.url;
  const existing = editorialRequests.get(key);
  if (existing) return existing;
  const task = fetch(request, {
    cache: "no-cache",
    signal: timeoutSignal(8000),
  })
    .then(async (response) => {
      if (!response.ok) throw new Error(String(response.status));
      await putCached(cache, cacheKey, response.clone());
      return response;
    })
    .finally(() => editorialRequests.delete(key));
  editorialRequests.set(key, task);
  return task;
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const requestUrl = new URL(event.request.url);
  if (requestUrl.origin !== self.location.origin) {
    // Only cache media from the verified TJC source (site + its official S3
    // upload mirror). This keeps real literature/Sauh/Suara covers available
    // after the first online visit without turning the service worker into an
    // arbitrary cross-origin proxy.
    const isTjcMedia =
      requestUrl.protocol === "https:" &&
      requestUrl.port === "" &&
      (requestUrl.hostname === "tjc.org" ||
        requestUrl.hostname === "www.tjc.org" ||
        requestUrl.hostname === "tjcorguploads.s3.amazonaws.com") &&
      /\.(?:avif|gif|jpe?g|png|webp)(?:$|\?)/i.test(requestUrl.pathname);
    if (!isTjcMedia) return;
    if (cacheWritesPaused) return;
    let finishWrite = () => {};
    const writeDone = new Promise((resolve) => {
      finishWrite = resolve;
    });
    if (typeof event.waitUntil === "function") event.waitUntil(writeDone);
    event.respondWith(
      caches
        .open(REMOTE_MEDIA_CACHE)
        .then((cache) =>
          cache.match(event.request).then(async (cached) => {
            if (cached) {
              finishWrite();
              return cached;
            }
            const response = await fetch(event.request);
            if (response.ok && response.type !== "opaque") {
              const copy = response.clone();
              void putCached(cache, event.request, copy)
                .then(() => pruneRemoteMediaCache(cache))
                .catch(() => {
                  // Storage quota or cache errors must not drop a live image.
                })
                .finally(finishWrite);
            } else {
              finishWrite();
            }
            return response;
          }),
        )
        .catch((error) => {
          finishWrite();
          throw error;
        }),
    );
    return;
  }

  // Public shell storage must not intercept authenticated or ranged API reads.
  if (/\/api\//.test(requestUrl.pathname)) return;

  const isNavigation =
    event.request.mode === "navigate" ||
    requestUrl.pathname.endsWith("/index.html");
  if (isNavigation) {
    event.respondWith(
      fetchAndCacheShell(event.request, (promise) =>
        event.waitUntil(promise),
      ).catch(
        async () =>
          (await (await caches.open(CACHE)).match(withBase("index.html"))) ??
          (await (await caches.open(CACHE)).match(withBase(""))) ??
          Response.error(),
      ),
    );
    return;
  }

  if (CONTENT_JSON.includes(requestUrl.pathname)) {
    const contentKey = requestUrl.pathname;
    event.respondWith(
      (async () => {
        const cache = await caches.open(CONTENT_CACHE);
        const cached = await cache.match(contentKey);
        const refresh = refreshEditorial(event.request, cache, contentKey);
        if (cached) {
          event.waitUntil(refresh.catch(() => undefined));
          return cached;
        }
        try {
          return (await refresh).clone();
        } catch {
          return Response.error();
        }
      })(),
    );
    return;
  }

  const isBuildAsset =
    requestUrl.pathname.startsWith(withBase("assets/")) &&
    /\.(?:js|mjs|css|wasm|woff2)$/.test(requestUrl.pathname);
  event.respondWith(
    // Vite preview varies on Origin: a worker's prefetch and a module import
    // carry different request headers. Same-origin build bytes are immutable
    // and shared by both requests; editorial/provider responses keep Vary.
    caches
      .open(CACHE)
      .then(
        async (cache) =>
          (await cache.match(event.request, { ignoreVary: isBuildAsset })) ??
          (isBuildAsset
            ? await caches.match(event.request, { ignoreVary: true })
            : undefined),
      )
      .then(
        (cached) =>
          cached ??
          fetch(event.request)
            .then((response) => {
              if (
                !response.ok ||
                isPdfResponse(requestUrl, response) ||
                /(?:private|no-store)/i.test(
                  response.headers.get("cache-control") ?? "",
                )
              )
                return response;
              const copy = response.clone();
              event.waitUntil(
                putNamedCached(CACHE, event.request, copy).catch(
                  () => undefined,
                ),
              );
              return response;
            })
            .catch(() => Response.error()),
      ),
  );
});
