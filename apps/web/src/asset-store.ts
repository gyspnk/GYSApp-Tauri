import type { AssetManifestItem } from "@gys/contracts";
import { recordDiagnostic } from "./diagnostics.js";

type StoredAsset = {
  id: string;
  version: string;
  cacheName: string;
  url: string;
  bytes: number;
  sha256?: string;
  storedAt: string;
};

const INDEX_KEY = "gys-asset-index-v1";
const CACHE_PREFIX = "gys-assets-v1-";

function hasCacheStorage(): boolean {
  return typeof window !== "undefined" && "caches" in window;
}

function waitForSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new Error("Asset download aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason ?? new Error("Asset download aborted"));
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function readIndex(): Record<string, StoredAsset> {
  if (typeof window === "undefined") return {};
  try {
    const value: unknown = JSON.parse(localStorage.getItem(INDEX_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, entry]) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
          return [];
        const item = entry as Partial<StoredAsset>;
        if (
          typeof item.id !== "string" ||
          typeof item.version !== "string" ||
          typeof item.cacheName !== "string" ||
          typeof item.url !== "string" ||
          typeof item.bytes !== "number"
        )
          return [];
        return [[key, item as StoredAsset]];
      }),
    );
  } catch {
    return {};
  }
}

function writeIndex(value: Record<string, StoredAsset>): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(value));
  } catch {
    // Storage quota must not turn a successfully verified download into a
    // broken app. The Cache Storage entry remains recoverable this session.
  }
}

function assetUrl(item: AssetManifestItem): string {
  if (item.url) return item.url;
  if (typeof window === "undefined") return item.path;
  return new URL(
    item.path.replace(/^\//, ""),
    window.location.origin + import.meta.env.BASE_URL,
  ).toString();
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyAssetBytes(
  item: Pick<AssetManifestItem, "id" | "bytes" | "sha256">,
  bytes: Uint8Array,
): Promise<void> {
  if (item.bytes !== undefined && bytes.byteLength !== item.bytes)
    throw new Error(`Asset size mismatch for ${item.id}`);
  if (item.sha256 && (await sha256(bytes)).toLowerCase() !== item.sha256)
    throw new Error(`Asset checksum mismatch for ${item.id}`);
}

function cacheName(item: AssetManifestItem): string {
  const safe = `${item.id}-${item.version}`
    .replace(/[^a-z0-9_-]+/gi, "-")
    .slice(0, 90);
  return `${CACHE_PREFIX}${safe}`;
}

export class BrowserAssetStore {
  private readonly inFlightDownloads = new Map<
    string,
    {
      promise: Promise<Uint8Array>;
      controller: AbortController;
      consumers: number;
      settled: boolean;
    }
  >();
  private indexQueue: Promise<unknown> = Promise.resolve();

  private mutateIndex<T>(
    updater: (index: Record<string, StoredAsset>) => T,
  ): Promise<T> {
    const next = this.indexQueue.then(
      () => {
        const index = readIndex();
        const result = updater(index);
        writeIndex(index);
        return result;
      },
      () => {
        const index = readIndex();
        const result = updater(index);
        writeIndex(index);
        return result;
      },
    );
    this.indexQueue = next.catch(() => undefined);
    return next;
  }

  public async get(item: AssetManifestItem): Promise<Uint8Array | undefined> {
    if (!hasCacheStorage()) return undefined;
    const url = assetUrl(item);
    const index = readIndex();
    const stored = index[item.id];
    const candidates =
      stored?.version === item.version ? [stored.cacheName] : [cacheName(item)];
    for (const name of candidates) {
      const response = await caches
        .open(name)
        .then((cache) => cache.match(url));
      if (!response) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      try {
        await verifyAssetBytes(item, bytes);
        if (!stored || stored.version !== item.version) {
          await this.mutateIndex((fresh) => {
            fresh[item.id] = {
              id: item.id,
              version: item.version,
              cacheName: name,
              url,
              bytes: bytes.byteLength,
              ...(item.sha256 ? { sha256: item.sha256 } : {}),
              storedAt: new Date().toISOString(),
            };
          });
        }
        return bytes;
      } catch {
        await caches.open(name).then((cache) => cache.delete(url));
        await this.mutateIndex((fresh) => {
          delete fresh[item.id];
        });
      }
    }
    if (stored?.version === item.version) {
      // Cache Storage can be evicted independently from localStorage. Drop a
      // matching stale pointer so stats and future lookups reflect reality.
      await this.mutateIndex((fresh) => {
        if (fresh[item.id]?.version === item.version) delete fresh[item.id];
      });
    }
    return undefined;
  }

  public async put(
    item: AssetManifestItem,
    bytes: Uint8Array,
    contentType = "application/octet-stream",
  ): Promise<void> {
    await verifyAssetBytes(item, bytes);
    if (!hasCacheStorage()) throw new Error("Cache Storage unavailable");
    const url = assetUrl(item);
    const name = cacheName(item);
    const cache = await caches.open(name);
    await cache.put(
      url,
      new Response(bytes.slice().buffer as ArrayBuffer, {
        headers: { "content-type": contentType },
      }),
    );
    const stored: StoredAsset = {
      id: item.id,
      version: item.version,
      cacheName: name,
      url,
      bytes: bytes.byteLength,
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
      storedAt: new Date().toISOString(),
    };
    const previous = await this.mutateIndex((fresh) => {
      const prev = fresh[item.id];
      fresh[item.id] = stored;
      return prev;
    });
    if (previous && previous.cacheName !== name)
      await caches.delete(previous.cacheName);
  }

  public async download(
    item: AssetManifestItem,
    signal?: AbortSignal,
    validate?: (bytes: Uint8Array) => void,
  ): Promise<Uint8Array> {
    if (signal?.aborted)
      throw signal.reason ?? new Error("Asset download aborted");
    const key = `${item.id}:${item.version}:${item.url ?? item.path}`;
    let entry = this.inFlightDownloads.get(key);
    if (entry?.controller.signal.aborted) {
      this.inFlightDownloads.delete(key);
      entry = undefined;
    }
    const joined = Boolean(entry);
    if (!entry) {
      const controller = new AbortController();
      const created: {
        controller: AbortController;
        consumers: number;
        settled: boolean;
        promise: Promise<Uint8Array>;
      } = {
        controller,
        consumers: 0,
        settled: false,
        promise: Promise.resolve(new Uint8Array(0)),
      };
      created.promise = (async () => {
        const cached = await this.get(item);
        if (cached) {
          try {
            validate?.(cached);
            return cached;
          } catch {
            await this.remove(item);
          }
        }
        const response = await fetch(assetUrl(item), {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok)
          throw new Error(`Asset request failed: ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        validate?.(bytes);
        await this.put(
          item,
          bytes,
          response.headers.get("content-type") ?? undefined,
        );
        return bytes;
      })().finally(() => {
        created.settled = true;
        if (this.inFlightDownloads.get(key) === created)
          this.inFlightDownloads.delete(key);
      });
      this.inFlightDownloads.set(key, created);
      entry = created;
    }
    entry.consumers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.consumers -= 1;
    };
    const onAbort = () => {
      release();
      if (entry.consumers <= 0 && !entry.settled) {
        entry.controller.abort(signal?.reason);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const bytes = await waitForSignal(entry.promise, signal);
      if (joined && validate) {
        try {
          validate(bytes);
        } catch (error) {
          await this.remove(item);
          throw error;
        }
      }
      return bytes;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  /**
   * Fetch and verify a complete pack before moving its entries into the active
   * index. Existing active entries remain usable if any staged fetch fails.
   */
  public async installPack(
    items: AssetManifestItem[],
    signal?: AbortSignal,
    onProgress?: (completed: number, total: number) => void,
  ): Promise<void> {
    if (!hasCacheStorage()) throw new Error("Cache Storage unavailable");
    const staged: Array<{
      item: AssetManifestItem;
      bytes: Uint8Array;
      contentType: string | undefined;
    }> = [];
    try {
      for (const item of items) {
        if (item.source !== "local" && !item.url) continue;
        const response = await fetch(assetUrl(item), {
          cache: "reload",
          ...(signal ? { signal } : {}),
        });
        if (!response.ok)
          throw new Error(
            `Asset request failed: ${item.id} (${response.status})`,
          );
        const bytes = new Uint8Array(await response.arrayBuffer());
        await verifyAssetBytes(item, bytes);
        staged.push({
          item,
          bytes,
          contentType: response.headers.get("content-type") ?? undefined,
        });
        onProgress?.(staged.length, items.length);
      }
      const stagedEntries: Array<{
        item: AssetManifestItem;
        url: string;
        name: string;
        bytes: number;
      }> = [];
      for (const entry of staged) {
        const url = assetUrl(entry.item);
        const name = cacheName(entry.item);
        await caches.open(name).then((cache) =>
          cache.put(
            url,
            new Response(entry.bytes.slice().buffer as ArrayBuffer, {
              headers: {
                "content-type": entry.contentType ?? "application/octet-stream",
              },
            }),
          ),
        );
        stagedEntries.push({
          item: entry.item,
          url,
          name,
          bytes: entry.bytes.byteLength,
        });
      }
      // The index pointer is swapped only after every staged response has
      // passed checksum/size validation and has been written successfully.
      const toDelete = await this.mutateIndex((fresh) => {
        const staleCaches: string[] = [];
        for (const entry of stagedEntries) {
          const previousEntry = fresh[entry.item.id];
          if (previousEntry && previousEntry.cacheName !== entry.name) {
            staleCaches.push(previousEntry.cacheName);
          }
          fresh[entry.item.id] = {
            id: entry.item.id,
            version: entry.item.version,
            cacheName: entry.name,
            url: entry.url,
            bytes: entry.bytes,
            ...(entry.item.sha256 ? { sha256: entry.item.sha256 } : {}),
            storedAt: new Date().toISOString(),
          };
        }
        return staleCaches;
      });
      await Promise.all(toDelete.map((name) => caches.delete(name)));
    } catch (error) {
      // No active index entries are changed until all resources validate.
      recordDiagnostic("error", "assets.install", error);
      throw error;
    }
  }

  public async remove(item: Pick<AssetManifestItem, "id">): Promise<void> {
    const previous = await this.mutateIndex((fresh) => {
      const prev = fresh[item.id];
      delete fresh[item.id];
      return prev;
    });
    if (previous && hasCacheStorage()) await caches.delete(previous.cacheName);
  }

  public async clear(): Promise<void> {
    const index = readIndex();
    if (hasCacheStorage()) {
      const names = new Set(
        Object.values(index).map((entry) => entry.cacheName),
      );
      try {
        for (const name of await caches.keys()) {
          if (name.startsWith(CACHE_PREFIX)) names.add(name);
        }
      } catch {
        // Fallback to indexed names only when CacheStorage.keys() is unavailable.
      }
      await Promise.all([...names].map((name) => caches.delete(name)));
    }
    if (typeof window !== "undefined") localStorage.removeItem(INDEX_KEY);
  }

  public stats(): { entries: number; bytes: number } {
    const entries = Object.values(readIndex());
    return {
      entries: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    };
  }
}

export const assetStore = new BrowserAssetStore();
