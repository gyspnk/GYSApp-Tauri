import type { BibleReaderPack } from "@gys/contracts";

export type InstalledBibleSource = {
  getBytes(code: string): Promise<Uint8Array | undefined>;
  getRecord?(code: string): Promise<{ releaseTag?: string } | undefined>;
};

export function bibleTranslationCode(code: string): string {
  switch (code.toLowerCase()) {
    case "b_tb":
      return "TB";
    case "b_kjv":
      return "KJV";
    case "b_cuv":
      return "CUV";
    default:
      return code.toUpperCase();
  }
}

const readerPackCache = new Map<string, Promise<BibleReaderPack>>();
const MAX_CACHED_PACKS = 2;
let invalidationBound = false;

function ensureInvalidationListener(): void {
  if (invalidationBound || typeof window === "undefined") return;
  invalidationBound = true;
  window.addEventListener("gys-distributed-assets-change", () => {
    readerPackCache.clear();
  });
}

export async function loadBibleReaderPack(
  code: string,
  source: InstalledBibleSource,
): Promise<BibleReaderPack> {
  ensureInvalidationListener();
  const record = await source.getRecord?.(code);
  const releaseTag = record?.releaseTag ?? "unknown";
  const cacheKey = `${code}@${releaseTag}`;
  const existing = readerPackCache.get(cacheKey);
  if (existing) {
    readerPackCache.delete(cacheKey);
    readerPackCache.set(cacheKey, existing);
    return existing;
  }
  const promise = (async () => {
    const bytes = await source.getBytes(code);
    if (!bytes) throw new Error(`Bible asset is not installed: ${code}`);
    const { projectSqliteBibleAsync } = await import("./bible-sql-runtime.js");
    return projectSqliteBibleAsync(
      code,
      bytes,
      `ThenGB/GYSApp-Data@${releaseTag}`,
    );
  })().catch((error: unknown) => {
    if (readerPackCache.get(cacheKey) === promise)
      readerPackCache.delete(cacheKey);
    throw error;
  });
  readerPackCache.set(cacheKey, promise);
  while (readerPackCache.size > MAX_CACHED_PACKS) {
    const oldest = readerPackCache.keys().next().value;
    if (oldest === undefined) break;
    readerPackCache.delete(oldest);
  }
  return promise;
}
