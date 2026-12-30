// Capture route screenshots for human review without running the test suite.
//
// The device that writes code must not carry the browser workload (owner
// decision, 2 Nov), so GitHub Actions runs this script against a preview build
// and uploads the PNGs as an artifact. Keep every page deterministic: freeze
// animations, hide the caret, wait for the route marker, and record the
// measured layout numbers next to each image.

import { chromium } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const baseUrl = process.env.PREVIEW_URL ?? "http://127.0.0.1:4173/GYSApp-Tauri";
const outDir = process.env.SHOT_DIR ?? "ui-screenshots";
const widths = (process.env.SHOT_WIDTHS ?? "390,768,1440")
  .split(",")
  .map((value) => Number(value.trim()));
const themes = (process.env.SHOT_THEMES ?? "light,dark")
  .split(",")
  .map((value) => value.trim());
const locale = process.env.SHOT_LOCALE ?? "id";
const settleMs = Number(process.env.SHOT_SETTLE_MS ?? "250");

const routes = [
  {
    slug: "beranda",
    path: "/",
    marker: ".home-page",
    steps: [
      {
        slug: "pencarian-global",
        click: ".search-trigger",
        wait: ".global-search",
      },
    ],
  },
  { slug: "sauh", path: "/sauh", marker: ".sauh-page, .online-content-page" },
  // The reader opens on Kejadian 1; there is no chapter deep link.
  { slug: "alkitab", path: "/bible", marker: ".verse-text" },
  { slug: "kidung", path: "/kidung", marker: ".hymn-page" },
  {
    slug: "kidung-reader",
    path: "/kidung/hymn-001",
    marker: ".hymn-detail-page",
    // The dock only mounts after the soundfont finishes loading, so the pass
    // that proves it is not a fixed sleep: it waits for the surface itself.
    steps: [
      {
        slug: "kidung-reader-midi",
        click: ".hymn-midi-toggle",
        wait: ".media-surface",
      },
      {
        slug: "kidung-reader-options",
        click: ".hymn-more-actions-summary",
        wait: ".hymn-more-actions-panel",
      },
    ],
  },
  {
    // The merged queue/playlist surface has no other screenshot coverage.
    slug: "kidung-antrean",
    path: "/kidung?section=playlist",
    marker: ".kidung-tool-page",
  },
  { slug: "iman", path: "/iman", marker: ".faith-statement" },
  { slug: "literatur", path: "/literatur", marker: ".literature-page" },
  { slug: "suara", path: "/suara", marker: ".suara-library-grid" },
  { slug: "lainnya", path: "/lainnya", marker: ".more-page" },
  {
    slug: "pengaturan-data",
    path: "/lainnya?section=data",
    marker: ".more-page",
  },
  {
    slug: "tampilan",
    path: "/lainnya?section=appearance",
    marker: ".more-page",
  },
];

await mkdir(outDir, { recursive: true });

// Captures are independent, and the hosted runner has four cores, so a pool
// keeps the job near its CPU budget instead of waiting on one navigation at a
// time. SHOT_CONCURRENCY=1 restores the old serial behaviour.
const concurrency = Math.max(
  1,
  Math.min(Number(process.env.SHOT_CONCURRENCY ?? "3"), 6),
);

const groups = [];
let totalShots = 0;
for (const theme of themes) {
  for (const width of widths) {
    const height = width < 600 ? 844 : width < 1000 ? 1024 : 900;
    const entries = routes.map((route) => ({
      index: totalShots++,
      route,
    }));
    groups.push({ theme, width, height, entries });
  }
}

const manifest = new Array(totalShots);
let failures = 0;
let nextGroup = 0;

async function captureGroup(browser) {
  while (nextGroup < groups.length) {
    const { theme, width, height, entries } = groups[nextGroup++];
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      hasTouch: width < 1000,
      reducedMotion: "reduce",
      colorScheme: theme === "dark" || theme === "amoled" ? "dark" : "light",
    });
    await context.route(/^https:\/\//, (route) => {
      if (
        route
          .request()
          .url()
          .startsWith("https://raw.githubusercontent.com/gyspnk/")
      ) {
        return route.continue();
      }
      return route.abort();
    });
    await context.addInitScript(
      ([storedTheme, storedLocale]) => {
        try {
          localStorage.setItem(
            "gys-shell-settings-v1",
            JSON.stringify({
              version: 1,
              locale: storedLocale,
              theme: storedTheme,
            }),
          );
        } catch {
          // A blocked store is fine: the shell falls back to its defaults.
        }
      },
      [theme, locale],
    );
    const page = await context.newPage();
    try {
      for (const { index, route } of entries) {
        const file = `${route.slug}-${width}-${theme}.png`;
        try {
          await page.goto(`${baseUrl}${route.path}`, {
            waitUntil: "domcontentloaded",
            timeout: 45_000,
          });
          if (route.marker) {
            await page
              .locator(route.marker.split(",")[0].trim())
              .first()
              .waitFor({ state: "visible", timeout: 20_000 });
          }
          // Wait briefly for in-flight local fetches without blocking on aborted
          // external origins.
          const settled = await page
            .waitForLoadState("networkidle", { timeout: 6_000 })
            .then(() => true)
            .catch(() => false);
          await page.evaluate(async () => {
            await document.fonts.ready;
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          });
          if (settleMs > 0) await page.waitForTimeout(settleMs);
          const metrics = await page.evaluate(() => {
            const root = document.documentElement;
            const frame = document.querySelector(".app-frame");
            return {
              theme: root.dataset.theme ?? null,
              scrollWidth: root.scrollWidth,
              clientWidth: root.clientWidth,
              scrollHeight: root.scrollHeight,
              frameWidth: frame
                ? Math.round(frame.getBoundingClientRect().width)
                : null,
            };
          });
          const shot = async (name) =>
            page.screenshot({
              path: path.join(outDir, name),
              animations: "disabled",
              caret: "hide",
            });
          await shot(file);
          const stepShots = [];
          for (const step of route.steps ?? []) {
            await page.locator(step.click).first().click({ timeout: 15_000 });
            await page
              .locator(step.wait)
              .first()
              .waitFor({ state: "visible", timeout: 30_000 });
            await page.evaluate(async () => {
              await document.fonts.ready;
              await new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              );
            });
            if (settleMs > 0) await page.waitForTimeout(settleMs);
            const name = `${step.slug}-${width}-${theme}.png`;
            await shot(name);
            const stepOverflow = await page.evaluate(
              () =>
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            );
            if (stepOverflow > 0) failures += 1;
            stepShots.push({ file: name, overflow: stepOverflow });
          }
          const overflow = metrics.scrollWidth - metrics.clientWidth;
          if (overflow > 0) failures += 1;
          manifest[index] = {
            file,
            route: route.path,
            width,
            height,
            theme,
            overflow,
            settled,
            ...metrics,
            ...(stepShots.length ? { steps: stepShots } : {}),
          };
        } catch (error) {
          failures += 1;
          manifest[index] = {
            file,
            route: route.path,
            width,
            height,
            theme,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    } finally {
      await page.close();
      await context.close();
    }
  }
}

const browser = await chromium.launch();
try {
  await Promise.all(
    Array.from({ length: Math.min(concurrency, groups.length) }, () =>
      captureGroup(browser),
    ),
  );
} finally {
  await browser.close();
}

await writeFile(
  path.join(outDir, "manifest.json"),
  `${JSON.stringify({ baseUrl, themes, widths, shots: manifest }, null, 2)}\n`,
);
const shots = manifest.filter((entry) => !entry.error).length;
console.log(
  `${shots}/${manifest.length} screenshots, ${failures} problems → ${outDir}`,
);
process.exit(failures > 0 ? 1 : 0);
