import { decryptBackupV2, encryptBackupV2 } from "@gys/domain";
import {
  collectPortableBackupSettings,
  restorePortableBackupSettings,
} from "./backup-settings.js";

const FIREBASE_CONFIG_KEY = "gys-firebase-backup-config-v1";
const BACKUP_COLLECTION_PATH = "gysapp-backups";

export type FirebaseBackupConfig = {
  databaseUrl: string;
  backupKey: string;
  authToken?: string;
  lastSyncedAt?: string;
};

type FirebaseBackupRecord = {
  version: 2;
  updatedAt: string;
  envelope: Parameters<typeof decryptBackupV2>[0];
};

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultDatabaseUrl(): string {
  const envUrl = (
    import.meta as ImportMeta & {
      env?: Record<string, string | undefined>;
    }
  ).env?.VITE_FIREBASE_DATABASE_URL?.trim();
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

export function sanitizeBackupKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "default";
}

export function readFirebaseBackupConfig(
  storage: Pick<Storage, "getItem"> = localStorage,
): FirebaseBackupConfig {
  const envDefault = defaultDatabaseUrl();
  try {
    const raw = storage.getItem(FIREBASE_CONFIG_KEY);
    if (!raw) {
      return { databaseUrl: envDefault, backupKey: "default" };
    }
    const parsed = JSON.parse(raw) as Partial<FirebaseBackupConfig>;
    return {
      databaseUrl:
        typeof parsed.databaseUrl === "string" && parsed.databaseUrl.trim()
          ? parsed.databaseUrl.trim()
          : envDefault,
      backupKey:
        typeof parsed.backupKey === "string"
          ? sanitizeBackupKey(parsed.backupKey)
          : "default",
      ...(typeof parsed.authToken === "string" && parsed.authToken.trim()
        ? { authToken: parsed.authToken.trim() }
        : {}),
      ...(typeof parsed.lastSyncedAt === "string" && parsed.lastSyncedAt.trim()
        ? { lastSyncedAt: parsed.lastSyncedAt.trim() }
        : {}),
    };
  } catch {
    return { databaseUrl: envDefault, backupKey: "default" };
  }
}

export function saveFirebaseBackupConfig(
  config: FirebaseBackupConfig,
  storage: StorageLike = localStorage,
): FirebaseBackupConfig {
  const normalized: FirebaseBackupConfig = {
    databaseUrl: config.databaseUrl.trim()
      ? normalizeFirebaseDatabaseUrl(config.databaseUrl)
      : "",
    backupKey: sanitizeBackupKey(config.backupKey),
    ...(config.authToken?.trim() ? { authToken: config.authToken.trim() } : {}),
    ...(config.lastSyncedAt?.trim()
      ? { lastSyncedAt: config.lastSyncedAt.trim() }
      : {}),
  };
  storage.setItem(FIREBASE_CONFIG_KEY, JSON.stringify(normalized));
  return normalized;
}

function endpointUrl(config: FirebaseBackupConfig, subpath = ""): string {
  const base = normalizeFirebaseDatabaseUrl(config.databaseUrl);
  if (!base) throw new Error("Firebase Realtime Database URL is required");
  const slot = encodeURIComponent(sanitizeBackupKey(config.backupKey));
  const suffix = subpath ? `/${subpath}.json` : ".json";
  const auth = config.authToken?.trim()
    ? `?auth=${encodeURIComponent(config.authToken.trim())}`
    : "";
  return `${base}/${BACKUP_COLLECTION_PATH}/${slot}${suffix}${auth}`;
}

export async function uploadFirebaseBackup(
  config: FirebaseBackupConfig,
  password: string,
  options: {
    fetcher?: typeof fetch;
    storage?: Storage;
  } = {},
): Promise<{ updatedAt: string; bytes: number }> {
  if (password.length < 8) {
    throw new Error("Backup password must be at least 8 characters");
  }
  const storage = options.storage ?? localStorage;
  const fetcher = options.fetcher ?? fetch;
  const envelope = await encryptBackupV2(
    { settings: collectPortableBackupSettings(storage) },
    password,
    { appVersion: "0.1.0", domains: ["settings"] },
  );
  const updatedAt = new Date().toISOString();
  const payload = JSON.stringify({
    version: 2,
    updatedAt,
    envelope,
  } satisfies FirebaseBackupRecord);

  const response = await fetcher(endpointUrl(config), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: payload,
  });
  if (!response.ok) {
    throw new Error(`Firebase backup upload failed (${response.status})`);
  }
  saveFirebaseBackupConfig({ ...config, lastSyncedAt: updatedAt }, storage);
  return { updatedAt, bytes: new TextEncoder().encode(payload).byteLength };
}

export async function restoreFirebaseBackup(
  config: FirebaseBackupConfig,
  password: string,
  options: {
    fetcher?: typeof fetch;
    storage?: Storage;
  } = {},
): Promise<{ restoredCount: number; updatedAt?: string }> {
  if (password.length < 8) {
    throw new Error("Backup password must be at least 8 characters");
  }
  const storage = options.storage ?? localStorage;
  const fetcher = options.fetcher ?? fetch;
  const response = await fetcher(endpointUrl(config), {
    method: "GET",
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Firebase backup download failed (${response.status})`);
  }
  const record = (await response.json()) as FirebaseBackupRecord | null;
  if (!record || !record.envelope || typeof record.envelope !== "object") {
    throw new Error("No Firebase backup found for this slot");
  }
  const decrypted = await decryptBackupV2(record.envelope, password);
  const restoredCount = restorePortableBackupSettings(
    decrypted.settings,
    storage,
  );
  if (typeof record.updatedAt === "string") {
    saveFirebaseBackupConfig(
      { ...config, lastSyncedAt: record.updatedAt },
      storage,
    );
  }
  return {
    restoredCount,
    ...(typeof record.updatedAt === "string"
      ? { updatedAt: record.updatedAt }
      : {}),
  };
}

export async function checkFirebaseBackupStatus(
  config: FirebaseBackupConfig,
  fetcher: typeof fetch = fetch,
): Promise<{ exists: boolean; updatedAt?: string }> {
  const response = await fetcher(endpointUrl(config, "updatedAt"), {
    method: "GET",
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Firebase backup check failed (${response.status})`);
  }
  const value = (await response.json()) as unknown;
  if (typeof value === "string" && value.trim()) {
    return { exists: true, updatedAt: value.trim() };
  }
  return { exists: false };
}
