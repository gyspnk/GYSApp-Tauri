import {
  collectPortableBackupSettings,
  isPortableBackupSetting,
  restorePortableBackupSettings,
} from "./backup-settings.js";
import { recordDiagnostic } from "./diagnostics.js";
import { readCachedEgysProfile, subscribeEgysProfile } from "./egys.js";

const CLOUD_SYNC_CONFIG_KEY = "gys-firebase-cloud-sync-v1";
const SYNC_COLLECTION_PATH = "gysapp-sync";

export type CloudSyncConfig = {
  enabled: boolean;
  databaseUrl: string;
  syncKey: string;
  authToken?: string;
  lastSyncedAt?: string;
  lastSyncedHash?: string;
};

export type CloudSyncStatus = "idle" | "syncing" | "synced" | "error";

export type CloudSyncSnapshot = {
  status: CloudSyncStatus;
  configured: boolean;
  enabled: boolean;
  lastSyncedAt?: string;
  error?: string;
};

type RemoteSyncRecord = {
  version: 3;
  updatedAt: string;
  settings: Record<string, string>;
};

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const listeners = new Set<() => void>();
let snapshot: CloudSyncSnapshot = {
  status: "idle",
  configured: false,
  enabled: true,
};
let syncInFlight: Promise<CloudSyncSnapshot> | undefined;

function emitSnapshot(next: Partial<CloudSyncSnapshot>): CloudSyncSnapshot {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
  return snapshot;
}

export function getCloudSyncSnapshot(): CloudSyncSnapshot {
  return snapshot;
}

export function subscribeCloudSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function defaultDatabaseUrl(): string {
  const envUrl = import.meta.env.VITE_FIREBASE_DATABASE_URL?.trim();
  return envUrl ? normalizeFirebaseDatabaseUrl(envUrl) : "";
}

export function normalizeFirebaseDatabaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid Firebase Realtime Database URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Firebase Realtime Database URL must use HTTPS");
  }
  const host = parsed.hostname.toLowerCase();
  const validHost =
    host.endsWith(".firebaseio.com") || host.endsWith(".firebasedatabase.app");
  if (!validHost) {
    throw new Error("URL must point to Firebase Realtime Database");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function sanitizeSyncKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "default";
}

function defaultSyncKey(): string {
  try {
    const profile = readCachedEgysProfile();
    if (profile?.id) return sanitizeSyncKey(`egys-${profile.id}`);
  } catch {
    // Ignore storage access failures during SSR/private mode.
  }
  return "default";
}

function computeSettingsHash(settings: Record<string, string>): string {
  const entries = Object.entries(settings).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const raw = JSON.stringify(entries);
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

export function readCloudSyncConfig(
  storage: Pick<Storage, "getItem"> = localStorage,
): CloudSyncConfig {
  const envDefault = defaultDatabaseUrl();
  const fallbackKey = defaultSyncKey();
  try {
    const raw = storage.getItem(CLOUD_SYNC_CONFIG_KEY);
    if (!raw) {
      return {
        enabled: true,
        databaseUrl: envDefault,
        syncKey: fallbackKey,
      };
    }
    const parsed = JSON.parse(raw) as Partial<CloudSyncConfig>;
    return {
      enabled: parsed.enabled !== false,
      databaseUrl:
        typeof parsed.databaseUrl === "string" && parsed.databaseUrl.trim()
          ? parsed.databaseUrl.trim()
          : envDefault,
      syncKey:
        typeof parsed.syncKey === "string" && parsed.syncKey.trim()
          ? sanitizeSyncKey(parsed.syncKey)
          : fallbackKey,
      ...(typeof parsed.authToken === "string" && parsed.authToken.trim()
        ? { authToken: parsed.authToken.trim() }
        : {}),
      ...(typeof parsed.lastSyncedAt === "string" && parsed.lastSyncedAt.trim()
        ? { lastSyncedAt: parsed.lastSyncedAt.trim() }
        : {}),
      ...(typeof parsed.lastSyncedHash === "string" &&
      parsed.lastSyncedHash.trim()
        ? { lastSyncedHash: parsed.lastSyncedHash.trim() }
        : {}),
    };
  } catch {
    return {
      enabled: true,
      databaseUrl: envDefault,
      syncKey: fallbackKey,
    };
  }
}

export function saveCloudSyncConfig(
  config: CloudSyncConfig,
  storage: StorageLike = localStorage,
): CloudSyncConfig {
  const normalized: CloudSyncConfig = {
    enabled: config.enabled !== false,
    databaseUrl: config.databaseUrl.trim()
      ? normalizeFirebaseDatabaseUrl(config.databaseUrl)
      : "",
    syncKey: sanitizeSyncKey(config.syncKey),
    ...(config.authToken?.trim() ? { authToken: config.authToken.trim() } : {}),
    ...(config.lastSyncedAt?.trim()
      ? { lastSyncedAt: config.lastSyncedAt.trim() }
      : {}),
    ...(config.lastSyncedHash?.trim()
      ? { lastSyncedHash: config.lastSyncedHash.trim() }
      : {}),
  };
  storage.setItem(CLOUD_SYNC_CONFIG_KEY, JSON.stringify(normalized));
  emitSnapshot({
    configured: Boolean(normalized.databaseUrl),
    enabled: normalized.enabled,
    ...(normalized.lastSyncedAt
      ? { lastSyncedAt: normalized.lastSyncedAt }
      : {}),
  });
  return normalized;
}

function syncEndpointUrl(config: CloudSyncConfig): string {
  const base = normalizeFirebaseDatabaseUrl(config.databaseUrl);
  if (!base) throw new Error("Firebase Realtime Database URL is required");
  const slot = encodeURIComponent(sanitizeSyncKey(config.syncKey));
  const auth = config.authToken?.trim()
    ? `?auth=${encodeURIComponent(config.authToken.trim())}`
    : "";
  return `${base}/${SYNC_COLLECTION_PATH}/${slot}.json${auth}`;
}

export async function syncCloudNow(
  options: {
    config?: CloudSyncConfig;
    fetcher?: typeof fetch;
    storage?: Storage;
    forcePush?: boolean;
  } = {},
): Promise<CloudSyncSnapshot> {
  if (syncInFlight && !options.config && !options.storage) {
    return syncInFlight;
  }

  const run = async (): Promise<CloudSyncSnapshot> => {
    const storage = options.storage ?? localStorage;
    const fetcher = options.fetcher ?? fetch;
    const config = options.config ?? readCloudSyncConfig(storage);
    const configured = Boolean(config.databaseUrl.trim());
    if (!configured || !config.enabled) {
      return emitSnapshot({
        status: "idle",
        configured,
        enabled: config.enabled,
        ...(config.lastSyncedAt ? { lastSyncedAt: config.lastSyncedAt } : {}),
      });
    }

    emitSnapshot({
      status: "syncing",
      configured: true,
      enabled: true,
      error: undefined,
    });

    try {
      const url = syncEndpointUrl(config);
      const localSettings = collectPortableBackupSettings(storage);
      const localHash = computeSettingsHash(localSettings);
      const localChanged =
        options.forcePush === true || localHash !== config.lastSyncedHash;

      let remote: RemoteSyncRecord | null = null;
      const getResponse = await fetcher(url, {
        method: "GET",
        headers: { accept: "application/json" },
        cache: "no-store",
      });
      if (!getResponse.ok) {
        throw new Error(`Firebase cloud sync read failed (${getResponse.status})`);
      }
      const parsed = (await getResponse.json()) as Partial<RemoteSyncRecord> | null;
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.settings &&
        typeof parsed.settings === "object" &&
        typeof parsed.updatedAt === "string"
      ) {
        remote = {
          version: 3,
          updatedAt: parsed.updatedAt,
          settings: parsed.settings,
        };
      }

      const remoteHash = remote ? computeSettingsHash(remote.settings) : "";
      const remoteNewer =
        Boolean(remote) &&
        (!config.lastSyncedAt ||
          Date.parse(remote!.updatedAt) > Date.parse(config.lastSyncedAt));

      if (remote && remoteNewer && !localChanged && remoteHash !== localHash) {
        restorePortableBackupSettings(remote.settings, storage);
        saveCloudSyncConfig(
          {
            ...config,
            lastSyncedAt: remote.updatedAt,
            lastSyncedHash: remoteHash,
          },
          storage,
        );
        return emitSnapshot({
          status: "synced",
          configured: true,
          enabled: true,
          lastSyncedAt: remote.updatedAt,
        });
      }

      if (localChanged || !remote || remoteHash !== localHash) {
        const updatedAt = new Date().toISOString();
        const payload: RemoteSyncRecord = {
          version: 3,
          updatedAt,
          settings: localSettings,
        };
        const putResponse = await fetcher(url, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!putResponse.ok) {
          throw new Error(
            `Firebase cloud sync write failed (${putResponse.status})`,
          );
        }
        saveCloudSyncConfig(
          {
            ...config,
            lastSyncedAt: updatedAt,
            lastSyncedHash: localHash,
          },
          storage,
        );
        return emitSnapshot({
          status: "synced",
          configured: true,
          enabled: true,
          lastSyncedAt: updatedAt,
        });
      }

      return emitSnapshot({
        status: "synced",
        configured: true,
        enabled: true,
        ...(config.lastSyncedAt ? { lastSyncedAt: config.lastSyncedAt } : {}),
      });
    } catch (error) {
      recordDiagnostic("warn", "cloud-sync.firebase", error);
      return emitSnapshot({
        status: "error",
        configured: true,
        enabled: true,
        error: error instanceof Error ? error.message : "Cloud sync failed",
      });
    }
  };

  if (options.config || options.storage) return run();
  syncInFlight = run().finally(() => {
    syncInFlight = undefined;
  });
  return syncInFlight;
}

export function startAutoCloudSync(): () => void {
  if (typeof window === "undefined") return () => {};

  let debounceTimer: number | undefined;
  const scheduleSync = (delayMs = 2_500) => {
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      if (navigator.onLine !== false) void syncCloudNow();
    }, delayMs);
  };

  // Initial startup sync
  scheduleSync(600);

  // Sync automatically whenever another tab updates portable settings
  const onStorage = (event: StorageEvent) => {
    if (!event.key || isPortableBackupSetting(event.key)) {
      scheduleSync(1_500);
    }
  };
  const onOnline = () => scheduleSync(400);
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      if (navigator.onLine !== false) void syncCloudNow();
    } else if (document.visibilityState === "visible") {
      scheduleSync(1_000);
    }
  };

  const unsubscribeEgys = subscribeEgysProfile(() => {
    const profile = readCachedEgysProfile();
    if (profile?.id) {
      const current = readCloudSyncConfig();
      if (current.syncKey === "default") {
        saveCloudSyncConfig({
          ...current,
          syncKey: sanitizeSyncKey(`egys-${profile.id}`),
        });
      }
      scheduleSync(500);
    }
  });

  // Periodic background check while tab is active so edits stay synced
  const intervalId = window.setInterval(() => {
    if (document.visibilityState === "visible" && navigator.onLine !== false) {
      void syncCloudNow();
    }
  }, 30_000);

  window.addEventListener("storage", onStorage);
  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    window.clearTimeout(debounceTimer);
    window.clearInterval(intervalId);
    unsubscribeEgys();
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
