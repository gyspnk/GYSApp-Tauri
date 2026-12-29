import { createHash } from "node:crypto";
import { readFile, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, type Page } from "@playwright/test";

// Reuse real, immutable assets across browser contexts. UI tests still exercise
// the application's integrity checks and PDF/chord rendering, without repeatedly
// downloading a 4.7 MB book or depending on browser-to-CDN CORS behavior.
const pending = new Map<string, Promise<Buffer>>();
const MAX_ATTEMPTS = 4;

function retryDelayMs(attempt: number): number {
  return 250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
}

async function pinnedBytes(url: string, sha256: string, size: number) {
  const existing = pending.get(sha256);
  if (existing) return existing;
  const loading = (async () => {
    const cache = join(tmpdir(), "gysapp-pinned-reader-fixtures");
    const file = join(cache, sha256);
    const valid = (bytes: Buffer) =>
      bytes.byteLength === size &&
      createHash("sha256").update(bytes).digest("hex") === sha256;
    try {
      const bytes = await readFile(file);
      if (valid(bytes)) return bytes;
    } catch {
      // A missing cache entry is downloaded once below.
    }
    const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy;
    const proxy = proxyUrl ? new URL(proxyUrl) : undefined;
    const client = await request.newContext({
      ...(proxy
        ? {
            proxy: {
              server: proxy.origin,
              ...(proxy.username
                ? { username: decodeURIComponent(proxy.username) }
                : {}),
              ...(proxy.password
                ? { password: decodeURIComponent(proxy.password) }
                : {}),
            },
          }
        : {}),
    });
    try {
      let lastError: unknown;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          const response = await client.get(url, {
            timeout: 30_000,
          });
          if (!response.ok()) {
            const status = response.status();
            lastError = new Error(`Pinned reader asset HTTP ${status}`);
            if ((status === 429 || status >= 500) && attempt < MAX_ATTEMPTS) {
              await new Promise((resolve) =>
                setTimeout(resolve, retryDelayMs(attempt)),
              );
              continue;
            }
            throw lastError;
          }
          const bytes = await response.body();
          if (!valid(bytes)) {
            throw new Error("Pinned reader fixture integrity mismatch");
          }
          await mkdir(cache, { recursive: true });
          const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
          try {
            await writeFile(tmp, bytes);
            await rename(tmp, file);
          } catch (error) {
            await unlink(tmp).catch(() => undefined);
            throw error;
          }
          return bytes;
        } catch (error) {
          lastError = error;
          const message =
            error instanceof Error ? error.message : String(error);
          const nonRetryable =
            message.includes("integrity mismatch") ||
            /HTTP (?!429|5\d\d)\d{3}/.test(message);
          if (nonRetryable || attempt >= MAX_ATTEMPTS) throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, retryDelayMs(attempt)),
          );
        }
      }
      throw lastError ?? new Error("Pinned reader asset download failed");
    } finally {
      await client.dispose();
    }
  })();
  pending.set(sha256, loading);
  loading.catch(() => {
    if (pending.get(sha256) === loading) pending.delete(sha256);
  });
  return loading;
}

export async function preparePinnedReaderAssets(page: Page) {
  const lock = JSON.parse(
    await readFile(
      new URL("../public/offline/music-lock.json", import.meta.url),
      "utf8",
    ),
  ) as {
    sourceCommit: string;
    items: Array<{ kind: string; path: string; sha256: string; size: number }>;
  };
  const chord = lock.items.find(
    (item) => item.kind === "chord" && /\/001_/.test(item.path),
  );
  if (!chord)
    throw new Error(
      "Canonical hymn 001 chord fixture is missing from the music lock",
    );
  const manifest = JSON.parse(
    await readFile(
      new URL("../public/offline/fork-hymnal-manifest.json", import.meta.url),
      "utf8",
    ),
  ) as {
    sourceRepo: string;
    sourceCommit: string;
    masterPath: string;
    sha256: string;
    sizeBytes: number;
  };
  const chordUrl = `https://raw.githubusercontent.com/gyspnk/gyschordweb/${lock.sourceCommit}/docs/${chord.path
    .replace(/^docs\//, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const masterUrl = `https://raw.githubusercontent.com/${manifest.sourceRepo}/${manifest.sourceCommit}/${manifest.masterPath}`;
  const [chordBytes, pdfBytes] = await Promise.all([
    pinnedBytes(chordUrl, chord.sha256, chord.size),
    pinnedBytes(masterUrl, manifest.sha256, manifest.sizeBytes),
  ]);
  const manifestPayload = {
    schemaVersion: 1,
    sourceCommit: lock.sourceCommit,
    files: [
      {
        bookCode: "KR",
        path: `docs/${chord.path}`,
        size: chord.size,
        sha256: chord.sha256,
      },
    ],
  };
  // The app asks the same-origin proxy first and the raw host second; answer
  // both so a preview built with VITE_BFF_BASE_URL behaves like CI.
  await page.route(
    "https://raw.githubusercontent.com/gyspnk/gyschordweb/main/docs/assets-chord-manifest.json",
    (route) => route.fulfill({ json: manifestPayload }),
  );
  await page.route("**/api/v1/content/chord-manifest", (route) =>
    route.fulfill({ json: manifestPayload }),
  );
  await page.route(chordUrl, (route) =>
    route.fulfill({ body: chordBytes, contentType: "application/json" }),
  );
  await page.route(masterUrl, (route) =>
    route.fulfill({ body: pdfBytes, contentType: "application/pdf" }),
  );
}

/** MIDI-only tests should not download an entire hymnal or depend on CDN CORS. */
export async function preparePinnedMidiAsset(page: Page) {
  const lock = JSON.parse(
    await readFile(
      new URL("../public/offline/music-lock.json", import.meta.url),
      "utf8",
    ),
  ) as {
    sourceCommit: string;
    items: Array<{ kind: string; path: string; sha256: string; size: number }>;
  };
  const midi = lock.items.find(
    (item) => item.kind === "midi" && /\/001_/.test(item.path),
  );
  if (!midi)
    throw new Error(
      "Canonical hymn 001 MIDI fixture is missing from the music lock",
    );
  const url = `https://raw.githubusercontent.com/gyspnk/gyschordweb/${lock.sourceCommit}/docs/${midi.path.split("/").map(encodeURIComponent).join("/")}`;
  const bytes = await pinnedBytes(url, midi.sha256, midi.size);
  await page.route(url, (route) =>
    route.fulfill({ body: bytes, contentType: "audio/midi" }),
  );
}
