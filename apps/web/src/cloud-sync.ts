import {
  collectPortableBackupSettings,
  isPortableBackupSetting,
  restorePortableBackupSettings,
} from "./backup-settings.js";
import { recordDiagnostic } from "./diagnostics.js";
import { translate, type Locale } from "./i18n.js";

const CLOUD_SYNC_META_KEY = "gys-cloud-sync-meta-v2";
const LEGACY_CLOUD_SYNC_CONFIG_KEY = "gys-firebase-cloud-sync-v1";
const CLOUD_SYNC_DEVICE_ID_KEY = "gys-cloud-sync-device-id-v1";
const CLOUD_SYNC_COLLECTION = "cloudSync";
const CLOUD_SYNC_SCHEMA_VERSION = 4;
const MAX_SETTINGS_BYTES = 262_144;
const MAX_SETTINGS_KEYS = 200;
const LOCAL_POLL_INTERVAL_MS = 10_000;
const LOCAL_PUSH_DEBOUNCE_MS = 1_500;
const RETRY_BACKOFF_STEPS_MS = [5_000, 15_000, 60_000, 300_000] as const;
const TERMINAL_AUTO_RETRY_CODES = new Set([
  "permission-denied",
  "unauthenticated",
]);

export type CloudSyncStatus =
  "signed-out" | "idle" | "syncing" | "live" | "error";

export type CloudSyncUser = {
  uid: string;
  email: string | null;
  displayName: string | null;
};

export type CloudSyncSnapshot = {
  status: CloudSyncStatus;
  enabled: boolean;
  user: CloudSyncUser | null;
  lastSyncedAt?: string;
  error?: string;
  needsBrowserSignIn?: boolean;
};

export type CloudSyncMeta = {
  enabled: boolean;
  uid?: string;
  lastSyncedAt?: string;
  lastSyncedHash?: string;
  localModifiedAtMs?: number;
};

export type RemoteCloudSyncDoc = {
  settings: Record<string, string>;
  settingsHash: string;
  updatedAtMs: number;
  deviceId?: string;
};

export type ReconcileAction =
  | { kind: "noop" }
  | {
      kind: "push";
      mode: "create" | "update";
      settings: Record<string, string>;
      settingsHash: string;
    }
  | {
      kind: "pull";
      settings: Record<string, string>;
      settingsHash: string;
    }
  | {
      kind: "pull-and-push";
      settings: Record<string, string>;
      settingsHash: string;
    };

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type FirebaseBundle = typeof import("./firebase.js");

const POPUP_FALLBACK_CODES = new Set([
  "auth/popup-blocked",
  "auth/popup-closed-by-user",
  "auth/cancelled-popup-request",
  "auth/unauthorized-domain",
]);

const utf8Encoder = new TextEncoder();

const listeners = new Set<() => void>();
let snapshot: CloudSyncSnapshot = {
  status: "signed-out",
  enabled: true,
  user: null,
};

let firebaseBundlePromise: Promise<FirebaseBundle> | undefined;
let authListenerAttached = false;
let sessionGeneration = 0;
let docListenerGeneration = 0;
let activeUid: string | null = null;
let activeDocExists = false;
let lastKnownLocalHash = "";
let cachedRemoteDoc: RemoteCloudSyncDoc | null = null;
let unsubAuth: (() => void) | undefined;
let unsubDoc: (() => void) | undefined;
let syncInFlight: Promise<CloudSyncSnapshot> | undefined;
let pendingForcePush = false;
let pendingSync = false;
let reconcileQueue: Promise<unknown> = Promise.resolve();
let pushDebounceTimer: number | undefined;
let pollTimer: number | undefined;
let retryBackoffMs = 0;
let retryStepIndex = 0;
let nextRetryAtMs = 0;
let autoRetryHalted = false;
let applyingRemote = false;

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function getActiveLocale(): Locale {
  try {
    const raw = localStorage.getItem("gys-locale");
    if (raw === "en" || raw === "zh") return raw;
  } catch {
    // Default to Indonesian when storage is inaccessible.
  }
  return "id";
}

function extractErrorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "").trim()
    : "";
}

function resetRetryBackoff(): void {
  retryBackoffMs = 0;
  retryStepIndex = 0;
  nextRetryAtMs = 0;
  autoRetryHalted = false;
}

function recordAutoRetryFailure(error: unknown): void {
  const code = extractErrorCode(error);
  if (TERMINAL_AUTO_RETRY_CODES.has(code)) {
    autoRetryHalted = true;
    retryBackoffMs = 0;
    nextRetryAtMs = Number.POSITIVE_INFINITY;
    return;
  }
  const delay =
    RETRY_BACKOFF_STEPS_MS[
      Math.min(retryStepIndex, RETRY_BACKOFF_STEPS_MS.length - 1)
    ]!;
  retryStepIndex = Math.min(
    retryStepIndex + 1,
    RETRY_BACKOFF_STEPS_MS.length - 1,
  );
  retryBackoffMs = delay;
  nextRetryAtMs = Date.now() + delay;
}

function stopPolling(): void {
  if (typeof window !== "undefined" && pollTimer !== undefined) {
    window.clearInterval(pollTimer);
  }
  pollTimer = undefined;
}

let pollCallback: (() => void) | undefined;

function ensurePollingState(): void {
  if (typeof window === "undefined" || !pollCallback) {
    stopPolling();
    return;
  }
  const meta = readCloudSyncMeta();
  if (activeUid && meta.enabled) {
    if (pollTimer === undefined) {
      pollTimer = window.setInterval(pollCallback, LOCAL_POLL_INTERVAL_MS);
    }
  } else {
    stopPolling();
  }
}

async function loadFirebaseBundle(): Promise<FirebaseBundle> {
  if (!firebaseBundlePromise) {
    firebaseBundlePromise = import("./firebase.js").catch((error: unknown) => {
      firebaseBundlePromise = undefined;
      throw error;
    });
  }
  return firebaseBundlePromise;
}

function setSnapshot(next: CloudSyncSnapshot): CloudSyncSnapshot {
  snapshot = next;
  for (const listener of listeners) listener();
  return snapshot;
}

function patchSnapshot(
  patch: Partial<CloudSyncSnapshot>,
  clearKeys: Array<"lastSyncedAt" | "error" | "needsBrowserSignIn"> = [],
): CloudSyncSnapshot {
  const next: CloudSyncSnapshot = { ...snapshot, ...patch };
  for (const key of clearKeys) {
    if (!(key in patch)) delete next[key];
  }
  return setSnapshot(next);
}

export function getCloudSyncSnapshot(): CloudSyncSnapshot {
  return snapshot;
}

export function subscribeCloudSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getStandaloneSignInUrl(href?: string): string {
  const source =
    href ?? (typeof window !== "undefined" ? window.location.href : "");
  const url = new URL(source);
  if (url.hostname === "127.0.0.1") {
    url.hostname = "localhost";
  }
  return url.toString();
}

export function isEmbeddedPreview(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function computeSettingsHash(settings: Record<string, string>): string {
  const entries = Object.entries(settings).sort(([left], [right]) =>
    compareKeys(left, right),
  );
  const raw = JSON.stringify(entries);
  let hash = 2166136261;
  for (let index = 0; index < raw.length; index += 1) {
    hash ^= raw.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

export function sanitizeSettingsForCloud(settings: Record<string, string>): {
  settings: Record<string, string>;
  settingsJson: string;
  settingsHash: string;
  settingsCount: number;
} {
  const sortedEntries = Object.entries(settings)
    .filter(
      (entry): entry is [string, string] =>
        isPortableBackupSetting(entry[0]) && typeof entry[1] === "string",
    )
    .sort(([left], [right]) => compareKeys(left, right));

  const kept: Record<string, string> = {};
  let count = 0;
  // Account for JSON object braces `{}` (2 bytes), key/value quotes & colon,
  // and separating commas incrementally to avoid O(N^2) re-serialization.
  let byteLength = 2;
  for (const [key, value] of sortedEntries) {
    if (count >= MAX_SETTINGS_KEYS) break;
    const entryBytes =
      (count > 0 ? 1 : 0) +
      utf8Encoder.encode(JSON.stringify(key)).byteLength +
      1 +
      utf8Encoder.encode(JSON.stringify(value)).byteLength;
    if (byteLength + entryBytes > MAX_SETTINGS_BYTES) {
      continue;
    }
    kept[key] = value;
    byteLength += entryBytes;
    count += 1;
  }

  const settingsJson = JSON.stringify(kept);
  const settingsHash = computeSettingsHash(kept);
  return {
    settings: kept,
    settingsJson,
    settingsHash,
    settingsCount: count,
  };
}

type LiteratureLoc =
  | { kind: "page"; page: number; totalPages: number }
  | { kind: "scroll"; ratio: number };

function literatureLocRatio(loc: unknown): number {
  if (!loc || typeof loc !== "object" || Array.isArray(loc)) return -1;
  const record = loc as Partial<LiteratureLoc>;
  if (
    record.kind === "scroll" &&
    typeof record.ratio === "number" &&
    Number.isFinite(record.ratio)
  ) {
    return record.ratio;
  }
  if (
    record.kind === "page" &&
    typeof record.page === "number" &&
    typeof record.totalPages === "number" &&
    record.totalPages > 0
  ) {
    return record.page / record.totalPages;
  }
  return -1;
}

function mergeCollectionValue(
  key: string,
  loserRaw: string,
  winnerRaw: string,
): string {
  try {
    const loser: unknown = JSON.parse(loserRaw);
    const winner: unknown = JSON.parse(winnerRaw);
    if (key === "gys-bible-bookmarks") {
      if (Array.isArray(loser) && Array.isArray(winner)) {
        const merged = [
          ...new Set(
            [...loser, ...winner].filter(
              (entry): entry is string => typeof entry === "string",
            ),
          ),
        ];
        return JSON.stringify(merged);
      }
      return winnerRaw;
    }
    if (key === "gys-bible-highlights-v1") {
      if (
        loser &&
        winner &&
        typeof loser === "object" &&
        typeof winner === "object" &&
        !Array.isArray(loser) &&
        !Array.isArray(winner)
      ) {
        return JSON.stringify({
          ...(loser as Record<string, unknown>),
          ...(winner as Record<string, unknown>),
        });
      }
      return winnerRaw;
    }
    if (key === "gys-bible-notes-v1") {
      if (
        loser &&
        winner &&
        typeof loser === "object" &&
        typeof winner === "object" &&
        !Array.isArray(loser) &&
        !Array.isArray(winner)
      ) {
        const left = loser as Record<string, unknown>;
        const right = winner as Record<string, unknown>;
        const merged: Record<string, unknown> = {};
        const verses = new Set([...Object.keys(left), ...Object.keys(right)]);
        for (const verseId of verses) {
          const leftVal = left[verseId];
          const rightVal = right[verseId];
          if (Array.isArray(leftVal) && Array.isArray(rightVal)) {
            const byId = new Map<string, unknown>();
            const extras: unknown[] = [];
            for (const entry of [...leftVal, ...rightVal]) {
              if (
                entry &&
                typeof entry === "object" &&
                typeof (entry as { id?: unknown }).id === "string"
              ) {
                byId.set((entry as { id: string }).id, entry);
              } else {
                extras.push(entry);
              }
            }
            merged[verseId] = [...byId.values(), ...extras];
          } else {
            merged[verseId] = rightVal !== undefined ? rightVal : leftVal;
          }
        }
        return JSON.stringify(merged);
      }
      return winnerRaw;
    }
    if (key === "gys-favorites-v1") {
      const leftItems = (loser as { items?: unknown } | null)?.items;
      const rightItems = (winner as { items?: unknown } | null)?.items;
      if (Array.isArray(leftItems) && Array.isArray(rightItems)) {
        const byKey = new Map<string, Record<string, unknown>>();
        for (const item of [...leftItems, ...rightItems]) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec.kind !== "string" || typeof rec.id !== "string") {
            continue;
          }
          const mapKey = `${rec.kind}:${rec.id}`;
          const prev = byKey.get(mapKey);
          if (!prev) {
            byKey.set(mapKey, rec);
            continue;
          }
          const prevMs =
            typeof prev.updatedAt === "string" ? Date.parse(prev.updatedAt) : 0;
          const nextMs =
            typeof rec.updatedAt === "string" ? Date.parse(rec.updatedAt) : 0;
          if (
            (Number.isNaN(nextMs) ? 0 : nextMs) >=
            (Number.isNaN(prevMs) ? 0 : prevMs)
          ) {
            byKey.set(mapKey, rec);
          }
        }
        return JSON.stringify({ version: 1, items: [...byKey.values()] });
      }
      return winnerRaw;
    }
    if (key === "gys-kidung-playlists-v1") {
      if (Array.isArray(loser) && Array.isArray(winner)) {
        const byId = new Map<string, Record<string, unknown>>();
        for (const item of [...loser, ...winner]) {
          if (
            item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            typeof (item as { id?: unknown }).id === "string"
          ) {
            byId.set(
              (item as { id: string }).id,
              item as Record<string, unknown>,
            );
          }
        }
        return JSON.stringify([...byId.values()]);
      }
      return winnerRaw;
    }
    if (key === "gys-literature-progress-v2") {
      if (
        loser &&
        winner &&
        typeof loser === "object" &&
        typeof winner === "object" &&
        !Array.isArray(loser) &&
        !Array.isArray(winner)
      ) {
        const left = loser as Record<string, unknown>;
        const right = winner as Record<string, unknown>;
        const merged: Record<string, unknown> = {};
        const ids = new Set([...Object.keys(left), ...Object.keys(right)]);
        for (const id of ids) {
          const a = left[id] as Record<string, unknown> | undefined;
          const b = right[id] as Record<string, unknown> | undefined;
          if (!a || typeof a !== "object") {
            if (b !== undefined) merged[id] = b;
            continue;
          }
          if (!b || typeof b !== "object") {
            merged[id] = a;
            continue;
          }
          const aMs =
            typeof a.updatedAt === "string" ? Date.parse(a.updatedAt) : 0;
          const bMs =
            typeof b.updatedAt === "string" ? Date.parse(b.updatedAt) : 0;
          const newer =
            (Number.isNaN(bMs) ? 0 : bMs) >= (Number.isNaN(aMs) ? 0 : aMs)
              ? b
              : a;
          if (a.resourceVersion === b.resourceVersion) {
            const aPct = typeof a.percent === "number" ? a.percent : 0;
            const bPct = typeof b.percent === "number" ? b.percent : 0;
            const aFurthest = a.furthestLocation ?? a.location;
            const bFurthest = b.furthestLocation ?? b.location;
            const furthest =
              literatureLocRatio(bFurthest) >= literatureLocRatio(aFurthest)
                ? bFurthest
                : aFurthest;
            merged[id] = {
              ...newer,
              percent: Math.max(aPct, bPct),
              ...(furthest !== undefined ? { furthestLocation: furthest } : {}),
              ...(a.completed === true || b.completed === true
                ? { completed: true }
                : {}),
            };
          } else {
            merged[id] = newer;
          }
        }
        return JSON.stringify(merged);
      }
      return winnerRaw;
    }
  } catch {
    return winnerRaw;
  }
  return winnerRaw;
}

const MERGED_COLLECTION_KEYS = new Set([
  "gys-bible-bookmarks",
  "gys-bible-highlights-v1",
  "gys-bible-notes-v1",
  "gys-favorites-v1",
  "gys-kidung-playlists-v1",
  "gys-literature-progress-v2",
]);

function mergeSettingMaps(
  loser: Record<string, string>,
  winner: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...loser, ...winner };
  for (const key of MERGED_COLLECTION_KEYS) {
    const leftVal = loser[key];
    const rightVal = winner[key];
    if (
      typeof leftVal === "string" &&
      typeof rightVal === "string" &&
      leftVal !== rightVal
    ) {
      merged[key] = mergeCollectionValue(key, leftVal, rightVal);
    }
  }
  return merged;
}

export function reconcileCloudSync(params: {
  localSettings: Record<string, string>;
  remote: RemoteCloudSyncDoc | null;
  lastSyncedHash?: string | undefined;
  lastSyncedAtMs?: number | undefined;
  localModifiedAtMs?: number | undefined;
  forcePush?: boolean | undefined;
}): ReconcileAction {
  const local = sanitizeSettingsForCloud(params.localSettings);
  const localEmpty = local.settingsCount === 0;
  const remote = params.remote;

  if (!remote) {
    if (!localEmpty || params.forcePush) {
      return {
        kind: "push",
        mode: "create",
        settings: local.settings,
        settingsHash: local.settingsHash,
      };
    }
    return { kind: "noop" };
  }

  if (params.forcePush) {
    return {
      kind: "push",
      mode: "update",
      settings: local.settings,
      settingsHash: local.settingsHash,
    };
  }

  if (remote.settingsHash === local.settingsHash) {
    return { kind: "noop" };
  }

  const hasEverSynced = Boolean(params.lastSyncedHash);
  if (!hasEverSynced) {
    if (localEmpty) {
      return {
        kind: "pull",
        settings: remote.settings,
        settingsHash: remote.settingsHash,
      };
    }
    const merged = sanitizeSettingsForCloud(
      mergeSettingMaps(local.settings, remote.settings),
    );
    if (merged.settingsHash === remote.settingsHash) {
      return {
        kind: "pull",
        settings: merged.settings,
        settingsHash: merged.settingsHash,
      };
    }
    return {
      kind: "pull-and-push",
      settings: merged.settings,
      settingsHash: merged.settingsHash,
    };
  }

  const localChanged = local.settingsHash !== params.lastSyncedHash;
  const remoteChanged = remote.settingsHash !== params.lastSyncedHash;

  if (remoteChanged && !localChanged) {
    return {
      kind: "pull",
      settings: remote.settings,
      settingsHash: remote.settingsHash,
    };
  }
  if (localChanged && !remoteChanged) {
    return {
      kind: "push",
      mode: "update",
      settings: local.settings,
      settingsHash: local.settingsHash,
    };
  }
  if (remoteChanged && localChanged) {
    const localTimestamp =
      params.localModifiedAtMs ?? params.lastSyncedAtMs ?? 0;
    const remoteWins = remote.updatedAtMs >= localTimestamp;
    const merged = sanitizeSettingsForCloud(
      remoteWins
        ? mergeSettingMaps(local.settings, remote.settings)
        : mergeSettingMaps(remote.settings, local.settings),
    );
    if (merged.settingsHash === remote.settingsHash) {
      return {
        kind: "pull",
        settings: merged.settings,
        settingsHash: merged.settingsHash,
      };
    }
    return {
      kind: "pull-and-push",
      settings: merged.settings,
      settingsHash: merged.settingsHash,
    };
  }

  return { kind: "noop" };
}

export function readCloudSyncMeta(
  storage: Pick<Storage, "getItem"> = localStorage,
): CloudSyncMeta {
  try {
    const raw = storage.getItem(CLOUD_SYNC_META_KEY);
    if (!raw) return { enabled: true };
    const parsed = JSON.parse(raw) as Partial<CloudSyncMeta>;
    const meta: CloudSyncMeta = {
      enabled: parsed.enabled !== false,
    };
    if (typeof parsed.uid === "string" && parsed.uid.trim()) {
      meta.uid = parsed.uid.trim();
    }
    if (typeof parsed.lastSyncedAt === "string" && parsed.lastSyncedAt.trim()) {
      meta.lastSyncedAt = parsed.lastSyncedAt.trim();
    }
    if (
      typeof parsed.lastSyncedHash === "string" &&
      parsed.lastSyncedHash.trim()
    ) {
      meta.lastSyncedHash = parsed.lastSyncedHash.trim();
    }
    if (
      typeof parsed.localModifiedAtMs === "number" &&
      Number.isFinite(parsed.localModifiedAtMs) &&
      parsed.localModifiedAtMs > 0
    ) {
      meta.localModifiedAtMs = parsed.localModifiedAtMs;
    }
    return meta;
  } catch {
    return { enabled: true };
  }
}

export function saveCloudSyncMeta(
  meta: CloudSyncMeta,
  storage: StorageLike = localStorage,
): CloudSyncMeta {
  const normalized: CloudSyncMeta = {
    enabled: meta.enabled !== false,
  };
  if (meta.uid?.trim()) normalized.uid = meta.uid.trim();
  if (meta.lastSyncedAt?.trim()) {
    normalized.lastSyncedAt = meta.lastSyncedAt.trim();
  }
  if (meta.lastSyncedHash?.trim()) {
    normalized.lastSyncedHash = meta.lastSyncedHash.trim();
  }
  if (
    typeof meta.localModifiedAtMs === "number" &&
    Number.isFinite(meta.localModifiedAtMs) &&
    meta.localModifiedAtMs > 0
  ) {
    normalized.localModifiedAtMs = meta.localModifiedAtMs;
  }
  try {
    storage.setItem(CLOUD_SYNC_META_KEY, JSON.stringify(normalized));
    storage.removeItem(LEGACY_CLOUD_SYNC_CONFIG_KEY);
  } catch (error) {
    recordDiagnostic("warn", "cloud-sync.meta.save", error);
  }
  return normalized;
}

function getOrCreateDeviceId(storage: StorageLike = localStorage): string {
  try {
    const existing = storage.getItem(CLOUD_SYNC_DEVICE_ID_KEY);
    if (
      existing &&
      /^[a-zA-Z0-9_-]+$/.test(existing) &&
      existing.length <= 64
    ) {
      return existing;
    }
  } catch {
    // Ignore storage read errors.
  }
  const randomPart =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, "")
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const deviceId = `dev-${randomPart}`.slice(0, 64);
  try {
    storage.setItem(CLOUD_SYNC_DEVICE_ID_KEY, deviceId);
  } catch {
    // Ignore storage write errors.
  }
  return deviceId;
}

function parseRemoteDoc(data: unknown): RemoteCloudSyncDoc | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record.settingsJson !== "string") return null;
  let parsedSettings: unknown;
  try {
    parsedSettings = JSON.parse(record.settingsJson);
  } catch {
    return null;
  }
  if (
    !parsedSettings ||
    typeof parsedSettings !== "object" ||
    Array.isArray(parsedSettings)
  ) {
    return null;
  }
  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsedSettings)) {
    if (isPortableBackupSetting(key) && typeof value === "string") {
      settings[key] = value;
    }
  }
  const sanitized = sanitizeSettingsForCloud(settings);
  const updatedAtField = record.updatedAt as
    { toMillis?: () => number } | undefined;
  const updatedAtMs =
    updatedAtField && typeof updatedAtField.toMillis === "function"
      ? updatedAtField.toMillis()
      : Date.now();
  const out: RemoteCloudSyncDoc = {
    settings: sanitized.settings,
    settingsHash: sanitized.settingsHash,
    updatedAtMs,
  };
  if (typeof record.deviceId === "string" && record.deviceId.trim()) {
    out.deviceId = record.deviceId.trim();
  }
  return out;
}

function formatErrorMessage(error: unknown): string {
  const locale = getActiveLocale();
  const code = extractErrorCode(error);
  if (code) {
    if (code === "auth/popup-closed-by-user") {
      return translate(locale, "cloudSync.errorPopupClosed");
    }
    if (code === "auth/popup-blocked") {
      return translate(locale, "cloudSync.errorPopupBlocked");
    }
    if (code === "auth/unauthorized-domain") {
      return translate(locale, "cloudSync.errorUnauthorizedDomain");
    }
    if (code === "auth/network-request-failed") {
      return translate(locale, "cloudSync.errorNetwork");
    }
    if (code === "permission-denied" || code === "unauthenticated") {
      return translate(locale, "cloudSync.errorPermissionDenied");
    }
    if (code === "unavailable") {
      return translate(locale, "cloudSync.errorUnavailable");
    }
  }
  if (error instanceof Error) {
    try {
      const parsed = JSON.parse(error.message) as { error?: string };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error;
      }
    } catch {
      // Plain error message.
    }
    return error.message;
  }
  return translate(locale, "cloudSync.errorGeneric");
}

function applyRemoteSettings(
  settings: Record<string, string>,
  storage: Storage,
): void {
  applyingRemote = true;
  try {
    restorePortableBackupSettings(settings, storage, { replace: true });
    lastKnownLocalHash = sanitizeSettingsForCloud(
      collectPortableBackupSettings(storage),
    ).settingsHash;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("gys-cloud-sync-applied"));
    }
  } finally {
    applyingRemote = false;
  }
}

async function writeCloudDoc(
  bundle: FirebaseBundle,
  uid: string,
  mode: "create" | "update",
  settings: Record<string, string>,
): Promise<{ settingsHash: string; updatedAtIso: string }> {
  const { OperationType, handleFirestoreError, loadFirestore } = bundle;
  const { db, doc, setDoc, updateDoc, serverTimestamp } = await loadFirestore();
  const path = `${CLOUD_SYNC_COLLECTION}/${uid}`;
  const docRef = doc(db, CLOUD_SYNC_COLLECTION, uid);
  const sanitized = sanitizeSettingsForCloud(settings);
  const deviceId = getOrCreateDeviceId();

  const createPayload = {
    ownerId: uid,
    version: CLOUD_SYNC_SCHEMA_VERSION,
    settingsJson: sanitized.settingsJson,
    settingsHash: sanitized.settingsHash,
    settingsCount: sanitized.settingsCount,
    deviceId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  let effectiveMode = mode;
  try {
    if (mode === "create") {
      try {
        await setDoc(docRef, createPayload);
      } catch (createError) {
        if (extractErrorCode(createError) === "permission-denied") {
          effectiveMode = "update";
          await updateDoc(docRef, {
            version: CLOUD_SYNC_SCHEMA_VERSION,
            settingsJson: sanitized.settingsJson,
            settingsHash: sanitized.settingsHash,
            settingsCount: sanitized.settingsCount,
            deviceId,
            updatedAt: serverTimestamp(),
          });
        } else {
          throw createError;
        }
      }
    } else {
      try {
        await updateDoc(docRef, {
          version: CLOUD_SYNC_SCHEMA_VERSION,
          settingsJson: sanitized.settingsJson,
          settingsHash: sanitized.settingsHash,
          settingsCount: sanitized.settingsCount,
          deviceId,
          updatedAt: serverTimestamp(),
        });
      } catch (updateError) {
        if (extractErrorCode(updateError) === "not-found") {
          effectiveMode = "create";
          await setDoc(docRef, createPayload);
        } else {
          throw updateError;
        }
      }
    }
    activeDocExists = true;
    cachedRemoteDoc = {
      settings: sanitized.settings,
      settingsHash: sanitized.settingsHash,
      updatedAtMs: Date.now(),
      deviceId,
    };
    return {
      settingsHash: sanitized.settingsHash,
      updatedAtIso: new Date().toISOString(),
    };
  } catch (error) {
    return handleFirestoreError(
      error,
      effectiveMode === "create" ? OperationType.CREATE : OperationType.UPDATE,
      path,
    );
  }
}

function recordSyncSuccess(
  uid: string,
  settingsHash: string,
  updatedAtIso: string,
): CloudSyncSnapshot {
  resetRetryBackoff();
  const currentMeta = readCloudSyncMeta();
  saveCloudSyncMeta({
    enabled: currentMeta.enabled,
    uid,
    lastSyncedAt: updatedAtIso,
    lastSyncedHash: settingsHash,
  });
  return patchSnapshot(
    {
      status: "live",
      enabled: currentMeta.enabled,
      lastSyncedAt: updatedAtIso,
    },
    ["error", "needsBrowserSignIn"],
  );
}

async function applyReconcileAction(
  bundle: FirebaseBundle,
  uid: string,
  gen: number,
  action: ReconcileAction,
  remoteUpdatedAtMs?: number,
): Promise<CloudSyncSnapshot> {
  const storage = localStorage;
  if (action.kind === "noop") {
    const currentMeta = readCloudSyncMeta(storage);
    const updatedAtIso = remoteUpdatedAtMs
      ? new Date(remoteUpdatedAtMs).toISOString()
      : (currentMeta.lastSyncedAt ?? new Date().toISOString());
    const localHash = sanitizeSettingsForCloud(
      collectPortableBackupSettings(storage),
    ).settingsHash;
    lastKnownLocalHash = localHash;
    if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
    return recordSyncSuccess(uid, localHash, updatedAtIso);
  }

  if (action.kind === "pull") {
    applyRemoteSettings(action.settings, storage);
    const updatedAtIso = remoteUpdatedAtMs
      ? new Date(remoteUpdatedAtMs).toISOString()
      : new Date().toISOString();
    if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
    return recordSyncSuccess(uid, action.settingsHash, updatedAtIso);
  }

  if (action.kind === "pull-and-push") {
    const previousMeta = readCloudSyncMeta(storage);
    applyRemoteSettings(action.settings, storage);
    try {
      const pushed = await writeCloudDoc(
        bundle,
        uid,
        activeDocExists ? "update" : "create",
        action.settings,
      );
      if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
      return recordSyncSuccess(uid, pushed.settingsHash, pushed.updatedAtIso);
    } catch (error) {
      lastKnownLocalHash = previousMeta.lastSyncedHash ?? "";
      saveCloudSyncMeta({
        ...previousMeta,
        localModifiedAtMs: Math.max(
          previousMeta.localModifiedAtMs ?? 0,
          Date.now(),
        ),
      });
      throw error;
    }
  }

  const pushed = await writeCloudDoc(
    bundle,
    uid,
    activeDocExists ? "update" : "create",
    action.settings,
  );
  if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
  lastKnownLocalHash = pushed.settingsHash;
  return recordSyncSuccess(uid, pushed.settingsHash, pushed.updatedAtIso);
}

function enqueueReconcile<T>(task: () => Promise<T>): Promise<T> {
  const next = reconcileQueue.then(task, task);
  reconcileQueue = next.catch(() => undefined);
  return next;
}

function detachDocListener(): void {
  docListenerGeneration += 1;
  unsubDoc?.();
  unsubDoc = undefined;
  cachedRemoteDoc = null;
}

async function attachDocListener(uid: string): Promise<void> {
  detachDocListener();
  const generation = docListenerGeneration;
  const sessGen = sessionGeneration;
  const meta = readCloudSyncMeta();
  if (!meta.enabled) {
    patchSnapshot({ status: "idle", enabled: false }, ["error"]);
    ensurePollingState();
    return;
  }

  const bundle = await loadFirebaseBundle();
  if (
    activeUid !== uid ||
    docListenerGeneration !== generation ||
    sessionGeneration !== sessGen
  )
    return;
  const firestore = await bundle.loadFirestore();
  if (
    activeUid !== uid ||
    docListenerGeneration !== generation ||
    sessionGeneration !== sessGen
  )
    return;

  const { OperationType, handleFirestoreError } = bundle;
  const { db, doc, onSnapshot } = firestore;
  const path = `${CLOUD_SYNC_COLLECTION}/${uid}`;
  const docRef = doc(db, CLOUD_SYNC_COLLECTION, uid);

  patchSnapshot({ status: "syncing", enabled: true }, ["error"]);

  unsubDoc = onSnapshot(
    docRef,
    (docSnap) => {
      if (
        activeUid !== uid ||
        docListenerGeneration !== generation ||
        sessionGeneration !== sessGen
      )
        return;
      if (docSnap.metadata.hasPendingWrites) return;
      const exists = docSnap.exists();
      const data = exists ? docSnap.data() : undefined;
      void enqueueReconcile(async () => {
        if (
          activeUid !== uid ||
          docListenerGeneration !== generation ||
          sessionGeneration !== sessGen
        )
          return;
        activeDocExists = exists;
        const remote = exists && data ? parseRemoteDoc(data) : null;
        cachedRemoteDoc = remote;
        const currentMeta = readCloudSyncMeta();
        const metaForUser = currentMeta.uid === uid ? currentMeta : undefined;
        const localSettings = collectPortableBackupSettings(localStorage);
        const lastSyncedAtMs = metaForUser?.lastSyncedAt
          ? Date.parse(metaForUser.lastSyncedAt)
          : undefined;

        const action = reconcileCloudSync({
          localSettings,
          remote,
          lastSyncedHash: metaForUser?.lastSyncedHash,
          lastSyncedAtMs:
            lastSyncedAtMs && !Number.isNaN(lastSyncedAtMs)
              ? lastSyncedAtMs
              : undefined,
          localModifiedAtMs: metaForUser?.localModifiedAtMs,
        });

        await applyReconcileAction(
          bundle,
          uid,
          sessGen,
          action,
          remote?.updatedAtMs,
        );
      }).catch((error: unknown) => {
        if (activeUid !== uid || sessionGeneration !== sessGen) return;
        recordAutoRetryFailure(error);
        recordDiagnostic("warn", "cloud-sync.firestore.apply", error);
        patchSnapshot({
          status: "error",
          error: formatErrorMessage(error),
        });
      });
    },
    (error) => {
      if (docListenerGeneration !== generation || sessionGeneration !== sessGen)
        return;
      const stale = unsubDoc;
      unsubDoc = undefined;
      try {
        stale?.();
      } catch {
        // Listener may already be terminated by Firestore.
      }
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch (wrapped) {
        recordAutoRetryFailure(wrapped);
        recordDiagnostic("warn", "cloud-sync.firestore.snapshot", wrapped);
        patchSnapshot({
          status: "error",
          error: formatErrorMessage(wrapped),
        });
      }
    },
  );
  ensurePollingState();
}

function attachAuthStateListener(bundle: FirebaseBundle): void {
  if (authListenerAttached) return;
  authListenerAttached = true;
  unsubAuth?.();
  unsubAuth = bundle.onAuthStateChanged(bundle.auth, (user) => {
    detachDocListener();
    sessionGeneration += 1;
    resetRetryBackoff();
    if (!user) {
      activeUid = null;
      activeDocExists = false;
      ensurePollingState();
      patchSnapshot(
        {
          status: "signed-out",
          user: null,
          enabled: readCloudSyncMeta().enabled,
        },
        ["error"],
      );
      return;
    }

    const meta = readCloudSyncMeta();
    if (meta.uid && meta.uid !== user.uid) {
      saveCloudSyncMeta({ enabled: meta.enabled, uid: user.uid });
    } else if (!meta.uid) {
      saveCloudSyncMeta({ ...meta, uid: user.uid });
    }

    activeUid = user.uid;
    activeDocExists = false;
    const refreshedMeta = readCloudSyncMeta();
    ensurePollingState();
    patchSnapshot(
      {
        status: refreshedMeta.enabled ? "syncing" : "idle",
        enabled: refreshedMeta.enabled,
        user: {
          uid: user.uid,
          email: user.email,
          displayName: user.displayName,
        },
        ...(refreshedMeta.lastSyncedAt
          ? { lastSyncedAt: refreshedMeta.lastSyncedAt }
          : {}),
      },
      ["error", "needsBrowserSignIn"],
    );

    if (refreshedMeta.enabled) {
      const gen = sessionGeneration;
      void attachDocListener(user.uid).catch((error: unknown) => {
        if (activeUid !== user.uid || sessionGeneration !== gen) return;
        recordAutoRetryFailure(error);
        recordDiagnostic("warn", "cloud-sync.firestore.attach", error);
        patchSnapshot({
          status: "error",
          error: formatErrorMessage(error),
        });
      });
    }
  });
}

export async function syncCloudNow(
  options: { forcePush?: boolean; source?: "auto" | "manual" } = {},
): Promise<CloudSyncSnapshot> {
  const source = options.source ?? "manual";
  if (source === "auto") {
    if (autoRetryHalted || Date.now() < nextRetryAtMs) {
      return snapshot;
    }
  } else {
    resetRetryBackoff();
  }

  if (syncInFlight) {
    if (options.forcePush) pendingForcePush = true;
    else pendingSync = true;
    const result = await syncInFlight;
    if (!syncInFlight && activeUid) {
      if (pendingForcePush) {
        pendingForcePush = false;
        pendingSync = false;
        return syncCloudNow({ forcePush: true, source: "manual" });
      }
      if (pendingSync) {
        pendingSync = false;
        return syncCloudNow({ source: "auto" });
      }
    }
    return result;
  }

  const run = async (): Promise<CloudSyncSnapshot> =>
    enqueueReconcile(async () => {
      const meta = readCloudSyncMeta();
      const bundle = await loadFirebaseBundle();
      attachAuthStateListener(bundle);
      const currentUser = bundle.auth.currentUser;
      if (!currentUser) {
        return patchSnapshot({ status: "signed-out", user: null });
      }
      if (!meta.enabled && !options.forcePush) {
        return patchSnapshot({ status: "idle", enabled: false });
      }

      const uid = currentUser.uid;
      const gen = sessionGeneration;
      patchSnapshot({ status: "syncing", enabled: meta.enabled }, ["error"]);
      const path = `${CLOUD_SYNC_COLLECTION}/${uid}`;

      try {
        let remote: RemoteCloudSyncDoc | null;
        if (source === "auto" && !options.forcePush && cachedRemoteDoc) {
          remote = cachedRemoteDoc;
        } else {
          const { db, doc, getDoc } = await bundle.loadFirestore();
          if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
          const docRef = doc(db, CLOUD_SYNC_COLLECTION, uid);
          let docSnap;
          try {
            docSnap = await getDoc(docRef);
          } catch (error) {
            throw bundle.handleFirestoreError(
              error,
              bundle.OperationType.GET,
              path,
            );
          }
          if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
          activeDocExists = docSnap.exists();
          remote = docSnap.exists() ? parseRemoteDoc(docSnap.data()) : null;
          cachedRemoteDoc = remote;
        }
        const latestMeta = readCloudSyncMeta();
        const metaForUser = latestMeta.uid === uid ? latestMeta : undefined;
        const lastSyncedAtMs = metaForUser?.lastSyncedAt
          ? Date.parse(metaForUser.lastSyncedAt)
          : undefined;
        const action = reconcileCloudSync({
          localSettings: collectPortableBackupSettings(localStorage),
          remote,
          lastSyncedHash: metaForUser?.lastSyncedHash,
          lastSyncedAtMs:
            lastSyncedAtMs && !Number.isNaN(lastSyncedAtMs)
              ? lastSyncedAtMs
              : undefined,
          localModifiedAtMs: metaForUser?.localModifiedAtMs,
          forcePush: options.forcePush,
        });
        const nextSnapshot = await applyReconcileAction(
          bundle,
          uid,
          gen,
          action,
          remote?.updatedAtMs,
        );
        if (
          activeUid === uid &&
          sessionGeneration === gen &&
          readCloudSyncMeta().enabled &&
          !unsubDoc
        ) {
          void attachDocListener(uid).catch((error: unknown) => {
            if (activeUid !== uid || sessionGeneration !== gen) return;
            recordDiagnostic("warn", "cloud-sync.firestore.reattach", error);
          });
        }
        return nextSnapshot;
      } catch (error) {
        if (activeUid !== uid || sessionGeneration !== gen) return snapshot;
        recordAutoRetryFailure(error);
        recordDiagnostic("warn", "cloud-sync.firestore.sync", error);
        return patchSnapshot({
          status: "error",
          error: formatErrorMessage(error),
        });
      }
    });

  syncInFlight = run().finally(() => {
    syncInFlight = undefined;
  });
  return syncInFlight;
}

export async function setCloudSyncEnabled(enabled: boolean): Promise<void> {
  const meta = readCloudSyncMeta();
  saveCloudSyncMeta({ ...meta, enabled });
  patchSnapshot({ enabled }, ["error"]);
  ensurePollingState();
  if (!activeUid) return;
  if (enabled) {
    resetRetryBackoff();
    await attachDocListener(activeUid);
  } else {
    sessionGeneration += 1;
    detachDocListener();
    patchSnapshot({ status: "idle", enabled: false });
  }
}

export async function signInCloudSyncWithGoogle(): Promise<CloudSyncSnapshot> {
  if (typeof window !== "undefined") {
    const url = new URL(window.location.href);
    if (url.hostname === "127.0.0.1") {
      window.location.replace(getStandaloneSignInUrl(url.toString()));
      return snapshot;
    }
  }

  try {
    const bundle = await loadFirebaseBundle();
    attachAuthStateListener(bundle);
    await bundle.signInWithPopup(bundle.auth, bundle.googleProvider);
    return snapshot;
  } catch (error) {
    const code = extractErrorCode(error);
    recordDiagnostic("warn", "cloud-sync.auth.sign-in", error);
    const needsBrowserSignIn = POPUP_FALLBACK_CODES.has(code);
    return patchSnapshot({
      status: "error",
      error: formatErrorMessage(error),
      ...(needsBrowserSignIn ? { needsBrowserSignIn: true } : {}),
    });
  }
}

function clearLocalSessionState(): void {
  if (typeof window !== "undefined") window.clearTimeout(pushDebounceTimer);
  pushDebounceTimer = undefined;
  stopPolling();
  sessionGeneration += 1;
  detachDocListener();
  activeUid = null;
  activeDocExists = false;
  pendingForcePush = false;
  pendingSync = false;
  lastKnownLocalHash = "";
  cachedRemoteDoc = null;
  resetRetryBackoff();
}

export async function resetCloudSyncSession(): Promise<void> {
  clearLocalSessionState();
  const currentMeta = readCloudSyncMeta();
  try {
    if (firebaseBundlePromise || currentMeta.uid) {
      const bundle = await loadFirebaseBundle();
      await bundle.signOut(bundle.auth);
    }
  } catch (error) {
    recordDiagnostic("warn", "cloud-sync.auth.reset", error);
  }
  setSnapshot({
    status: "signed-out",
    enabled: currentMeta.enabled,
    user: null,
  });
}

export async function signOutCloudSync(): Promise<void> {
  clearLocalSessionState();
  const currentMeta = readCloudSyncMeta();
  saveCloudSyncMeta({ enabled: currentMeta.enabled });
  try {
    if (firebaseBundlePromise) {
      const bundle = await loadFirebaseBundle();
      await bundle.signOut(bundle.auth);
    }
  } catch (error) {
    recordDiagnostic("warn", "cloud-sync.auth.sign-out", error);
  }
  setSnapshot({
    status: "signed-out",
    enabled: currentMeta.enabled,
    user: null,
  });
}

export function startAutoCloudSync(): () => void {
  if (typeof window === "undefined") return () => {};

  const initialMeta = readCloudSyncMeta();
  if (initialMeta.uid) {
    lastKnownLocalHash = sanitizeSettingsForCloud(
      collectPortableBackupSettings(localStorage),
    ).settingsHash;
  }
  patchSnapshot({
    enabled: initialMeta.enabled,
    ...(initialMeta.lastSyncedAt
      ? { lastSyncedAt: initialMeta.lastSyncedAt }
      : {}),
  });

  const markLocalModified = (nextHash: string) => {
    const meta = readCloudSyncMeta();
    if (meta.uid && nextHash !== lastKnownLocalHash) {
      saveCloudSyncMeta({ ...meta, localModifiedAtMs: Date.now() });
    }
  };

  const scheduleLocalPush = (delayMs = LOCAL_PUSH_DEBOUNCE_MS) => {
    window.clearTimeout(pushDebounceTimer);
    if (autoRetryHalted) return;
    const waitMs = Math.max(delayMs, retryBackoffMs);
    pushDebounceTimer = window.setTimeout(() => {
      if (
        !activeUid ||
        applyingRemote ||
        navigator.onLine === false ||
        autoRetryHalted
      )
        return;
      if (!readCloudSyncMeta().enabled) return;
      const nextHash = sanitizeSettingsForCloud(
        collectPortableBackupSettings(localStorage),
      ).settingsHash;
      if (nextHash !== lastKnownLocalHash) {
        markLocalModified(nextHash);
        void syncCloudNow({ source: "auto" });
      }
    }, waitMs);
  };

  let disposed = false;
  // Load Firebase Auth when a user has previously signed in; attaching the
  // Firestore listener stays gated on `enabled` inside attachAuthStateListener.
  if (initialMeta.uid) {
    void loadFirebaseBundle()
      .then((bundle) => {
        if (disposed) return;
        attachAuthStateListener(bundle);
      })
      .catch((error: unknown) => {
        recordDiagnostic("warn", "cloud-sync.firebase.load", error);
      });
  }

  const onStorage = (event: StorageEvent) => {
    if (applyingRemote) return;
    if (!event.key || isPortableBackupSetting(event.key)) {
      scheduleLocalPush(1_000);
    }
  };
  const onDomainChange = () => {
    if (applyingRemote) return;
    scheduleLocalPush(LOCAL_PUSH_DEBOUNCE_MS);
  };
  const onOnline = () => {
    resetRetryBackoff();
    if (activeUid && readCloudSyncMeta().enabled && !unsubDoc) {
      const uid = activeUid;
      const gen = sessionGeneration;
      void attachDocListener(uid).catch((error: unknown) => {
        if (activeUid !== uid || sessionGeneration !== gen) return;
        recordDiagnostic("warn", "cloud-sync.firestore.reattach", error);
      });
    }
    scheduleLocalPush(400);
  };
  const flushIfDirty = () => {
    if (
      activeUid &&
      !applyingRemote &&
      navigator.onLine !== false &&
      readCloudSyncMeta().enabled &&
      !autoRetryHalted
    ) {
      const nextHash = sanitizeSettingsForCloud(
        collectPortableBackupSettings(localStorage),
      ).settingsHash;
      if (nextHash !== lastKnownLocalHash) {
        markLocalModified(nextHash);
        void syncCloudNow({ source: "auto" });
      }
    }
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      flushIfDirty();
    } else if (document.visibilityState === "visible") {
      scheduleLocalPush(800);
    }
  };

  pollCallback = () => {
    if (
      !activeUid ||
      applyingRemote ||
      document.visibilityState !== "visible" ||
      navigator.onLine === false ||
      !readCloudSyncMeta().enabled ||
      autoRetryHalted
    ) {
      return;
    }
    const nextHash = sanitizeSettingsForCloud(
      collectPortableBackupSettings(localStorage),
    ).settingsHash;
    if (nextHash !== lastKnownLocalHash) {
      markLocalModified(nextHash);
      scheduleLocalPush(600);
    }
  };
  ensurePollingState();

  const domainEvents = [
    "gys-activity-change",
    "gys-favorites-change",
    "gys-reminder-change",
    "gys-literature-progress-change",
    "gys-kidung-playlists-change",
    "gys-midi-playlist-change",
  ];
  window.addEventListener("storage", onStorage);
  window.addEventListener("online", onOnline);
  window.addEventListener("pagehide", flushIfDirty);
  for (const eventName of domainEvents) {
    window.addEventListener(eventName, onDomainChange);
  }
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    disposed = true;
    pollCallback = undefined;
    window.clearTimeout(pushDebounceTimer);
    stopPolling();
    detachDocListener();
    unsubAuth?.();
    unsubAuth = undefined;
    authListenerAttached = false;
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("pagehide", flushIfDirty);
    for (const eventName of domainEvents) {
      window.removeEventListener(eventName, onDomainChange);
    }
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
