// GitHub Pages answers unknown paths with 404.html, so a shared deep link such
// as /lainnya renders the app but carries a 404 status. Copy the shell to one
// directory per static route so those URLs answer 200; dynamic reader URLs keep
// falling back to 404.html, which still boots the app.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  injectBffHints,
  injectBffPreconnect,
  injectSuaraHints,
} from "./bff-hints.mjs";
import {
  injectBiblePackFetch,
  injectHymnMetadataPreload,
} from "./pack-hints.mjs";
import { fontPreloadTags } from "./font-preload.mjs";
import {
  ROUTE_DATA,
  ROUTE_ENTRIES,
  entryPreloadTag,
  injectRoutePreload,
  routeDataTags,
} from "./route-preload-tags.mjs";
import {
  hymnStubPaths,
  literatureStubPaths,
  suaraStubPaths,
} from "./hymn-stubs.mjs";

// Keep in sync with apps/web/src/static-routes.ts (a unit test enforces it).
const routes = [
  "sauh",
  "suara",
  "bible",
  "kidung",
  "iman",
  "literatur",
  "lainnya",
  "more",
  "alkitab",
];
const dist = join(process.cwd(), "dist");
const original = await readFile(join(dist, "index.html"), "utf8");
const base = original.match(/src="([^"]*?)assets\//)?.[1] ?? "/";
const assets = await readdir(join(dist, "assets"));
const shell = fontPreloadTags(original, assets, base);
// Home and /sauh start the live Sauh request from the document head so the
// hero image is not gated behind the entry chunk and the route chunk.
const bffBase = process.env.VITE_BFF_BASE_URL;
const hintedShell = injectBffHints(shell, bffBase);
// Every route paints BFF-proxied images; only the home and /sauh also preload
// the shelf JSON.
const stripSauhPreload = (html) =>
  html.replace(
    /[ \t]*<link\s+rel="preload"\s+href="[^"]*offline\/sauh\.json"[^>]*>\s*/gi,
    "\n    ",
  );
const nonHomeShell = stripSauhPreload(shell);
const preconnectShell = injectBffPreconnect(nonHomeShell, bffBase);
// The Suara library reads a live BFF feed; start it during parse too. The
// first cover is the LCP element, so preload it behind the same proxy the card
// uses — the feed itself only arrives after boot.
const suaraCover = await readFile(
  join(process.cwd(), "public", "offline", "suara-sejati.json"),
  "utf8",
)
  .then((raw) => {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : parsed?.items;
    const first = Array.isArray(items) ? items[0] : undefined;
    return typeof first?.imageUrl === "string" ? first.imageUrl : undefined;
  })
  .catch(() => undefined);
const suaraShell = injectSuaraHints(nonHomeShell, bffBase, base, suaraCover);
// The manifest is a build artefact: if a future config stops emitting it, the
// stubs stay valid, they just lose the parallel route fetch.
const manifest = await readFile(join(dist, ".vite", "manifest.json"), "utf8")
  .then((raw) => JSON.parse(raw))
  .catch((error) => {
    console.warn(`route preload skipped: ${error.message}`);
    return {};
  });
// Start the route chunk with the entry instead of after it.
const withRoute = (html, entry, dataRoute) =>
  injectRoutePreload(
    html,
    [
      entryPreloadTag(manifest, entry, base),
      dataRoute ? routeDataTags(manifest, dataRoute, base) : "",
    ]
      .filter(Boolean)
      .join("\n    "),
  );
if (hintedShell !== original)
  await writeFile(
    join(dist, "index.html"),
    withRoute(hintedShell, ROUTE_ENTRIES["/"]),
  );

const fastBuild =
  process.env.GYS_FAST_BUILD === "1" || Boolean(process.env.TAURI_ENV_PLATFORM);
const [hymnRoutes, literatureRoutes, suaraRoutes] = fastBuild
  ? [[], [], []]
  : await Promise.all([
      readFile(
        join(process.cwd(), "public/offline/hymn-catalog.json"),
        "utf8",
      ).then((raw) => hymnStubPaths(JSON.parse(raw))),
      readFile(
        join(process.cwd(), "public/offline/literature.json"),
        "utf8",
      ).then((raw) => literatureStubPaths(JSON.parse(raw))),
      readFile(
        join(process.cwd(), "public/offline/suara-sejati.json"),
        "utf8",
      ).then((raw) => suaraStubPaths(JSON.parse(raw))),
    ]);

// Precompute dynamic HTML shells once instead of recomputing them 997 times.
const hymnHtml = withRoute(preconnectShell, "src/kidung.tsx");
const literatureHtml = withRoute(
  preconnectShell,
  "src/literature.tsx",
  "/literatur",
);
const suaraHtml = withRoute(suaraShell, "src/online-content.tsx", "/suara");

const allTasks = [
  ...routes.map((route) => {
    const shellFor =
      route === "sauh"
        ? hintedShell
        : route === "suara"
          ? suaraShell
          : preconnectShell;
    const html = withRoute(
      shellFor,
      ROUTE_ENTRIES[`/${route}`],
      ROUTE_DATA[`/${route}`],
    );
    const withPack =
      route === "bible" || route === "alkitab"
        ? injectBiblePackFetch(html, base)
        : html;
    return [
      route,
      route === "kidung" ? injectHymnMetadataPreload(withPack, base) : withPack,
    ];
  }),
  ...hymnRoutes.map((route) => [route, hymnHtml]),
  ...literatureRoutes.map((route) => [route, literatureHtml]),
  ...suaraRoutes.map((route) => [route, suaraHtml]),
];

const BATCH_SIZE = 64;
const createdDirs = new Set();
for (let i = 0; i < allTasks.length; i += BATCH_SIZE) {
  const batch = allTasks.slice(i, i + BATCH_SIZE);
  const dirsToCreate = [];
  for (const [route] of batch) {
    const parent = dirname(join(dist, route, "index.html"));
    if (!createdDirs.has(parent)) {
      createdDirs.add(parent);
      dirsToCreate.push(mkdir(parent, { recursive: true }));
    }
  }
  await Promise.all(dirsToCreate);
  await Promise.all(
    batch.map(([route, content]) =>
      writeFile(join(dist, route, "index.html"), content),
    ),
  );
}

console.log(
  `route stubs: ${routes.length} static + ${hymnRoutes.length} hymns + ${literatureRoutes.length} articles + ${suaraRoutes.length} testimonies`,
);
