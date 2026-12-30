import {
  collectPortableBackupSettings,
  isPortableBackupSetting,
  restorePortableBackupSettings,
} from "./backup-settings.js";
import { recordDiagnostic } from "./diagnostics.js";

const CLOUD_SYNC_META_KEY = "gys-cloud-sync-meta-v2";
const LEGACY_CLOUD_SYNC_CONFIG_KEY = "gys-firebase-cloud-sync-v1";
const CLOUD_SYNC_DEVICE_ID_KEY = "gys-cloud-sync-device-id-v1";
const CLOUD_SYNC_COLLECTION = "cloudSync";
const CLOUD_SYNC_SCHEMA_VERSION = 4;
const MAX_SETTINGS_BYTES = 262_144;
const MAX_SETTINGS_KEYS = 200;
const LOCAL_POLL_INTERVAL_MS = 10_000;
const LOCAL_PUSH_DEBOUNCE_MS = 1_500;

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
let docListenerGeneration = 0;
let activeUid: string | null = null;
let activeDocExists = false;
let lastKnownLocalHash = "";
let unsubAuth: (() => void) | undefined;
let unsubDoc: (() => void) | undefined;
let syncInFlight: Promise<CloudSyncSnapshot> | undefined;
let pendingForcePush = false;
let reconcileQueue: Promise<unknown> = Promise.resolve();
let pushDebounceTimer: number | undefined;
let applyingRemote = false;

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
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

export function reconcileCloudSync(params: {
  localSettings: Record<string, string>;
  remote: RemoteCloudSyncDoc | null;
  lastSyncedHash?: string | undefined;
  lastSyncedAtMs?: number | undefined;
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
    const merged = sanitizeSettingsForCloud({
      ...local.settings,
      ...remote.settings,
    });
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
    const remoteWins = remote.updatedAtMs >= (params.lastSyncedAtMs ?? 0);
    const merged = sanitizeSettingsForCloud(
      remoteWins
        ? { ...local.settings, ...remote.settings }
        : { ...remote.settings, ...local.settings },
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
  storage.setItem(CLOUD_SYNC_META_KEY, JSON.stringify(normalized));
  storage.removeItem(LEGACY_CLOUD_SYNC_CONFIG_KEY);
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
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (code) {
    if (code === "auth/popup-closed-by-user") return "Sign-in was cancelled.";
    if (code === "auth/popup-blocked")
      return "Sign-in popup was blocked by the browser.";
    if (code === "auth/unauthorized-domain")
      return "This domain is not authorized for sign-in.";
    if (code === "auth/network-request-failed")
      return "Network error while syncing. Please check your connection.";
    if (code === "permission-denied")
      return "Sync permission denied. Please sign in again.";
    if (code === "unavailable") return "Cloud sync is temporarily unavailable.";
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
  return "Cloud sync failed";
}

function applyRemoteSettings(
  settings: Record<string, string>,
  storage: Storage,
): void {
  applyingRemote = true;
  try {
    restorePortableBackupSettings(settings, storage);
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

  try {
    if (mode === "create") {
      await setDoc(docRef, {
        ownerId: uid,
        version: CLOUD_SYNC_SCHEMA_VERSION,
        settingsJson: sanitized.settingsJson,
        settingsHash: sanitized.settingsHash,
        settingsCount: sanitized.settingsCount,
        deviceId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(docRef, {
        version: CLOUD_SYNC_SCHEMA_VERSION,
        settingsJson: sanitized.settingsJson,
        settingsHash: sanitized.settingsHash,
        settingsCount: sanitized.settingsCount,
        deviceId,
        updatedAt: serverTimestamp(),
      });
    }
    activeDocExists = true;
    return {
      settingsHash: sanitized.settingsHash,
      updatedAtIso: new Date().toISOString(),
    };
  } catch (error) {
    return handleFirestoreError(
      error,
      mode === "create" ? OperationType.CREATE : OperationType.UPDATE,
      path,
    );
  }
}

function recordSyncSuccess(
  uid: string,
  settingsHash: string,
  updatedAtIso: string,
): CloudSyncSnapshot {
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
    return recordSyncSuccess(uid, localHash, updatedAtIso);
  }

  if (action.kind === "pull") {
    applyRemoteSettings(action.settings, storage);
    const updatedAtIso = remoteUpdatedAtMs
      ? new Date(remoteUpdatedAtMs).toISOString()
      : new Date().toISOString();
    return recordSyncSuccess(uid, action.settingsHash, updatedAtIso);
  }

  if (action.kind === "pull-and-push") {
    applyRemoteSettings(action.settings, storage);
    const pushed = await writeCloudDoc(
      bundle,
      uid,
      activeDocExists ? "update" : "create",
      action.settings,
    );
    if (activeUid !== uid) return snapshot;
    return recordSyncSuccess(uid, pushed.settingsHash, pushed.updatedAtIso);
  }

  const pushed = await writeCloudDoc(
    bundle,
    uid,
    activeDocExists ? "update" : "create",
    action.settings,
  );
  if (activeUid !== uid) return snapshot;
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
}

async function attachDocListener(uid: string): Promise<void> {
  detachDocListener();
  const generation = docListenerGeneration;
  const meta = readCloudSyncMeta();
  if (!meta.enabled) {
    patchSnapshot({ status: "idle", enabled: false }, ["error"]);
    return;
  }

  const bundle = await loadFirebaseBundle();
  if (activeUid !== uid || docListenerGeneration !== generation) return;
  const firestore = await bundle.loadFirestore();
  if (activeUid !== uid || docListenerGeneration !== generation) return;

  const { OperationType, handleFirestoreError } = bundle;
  const { db, doc, onSnapshot } = firestore;
  const path = `${CLOUD_SYNC_COLLECTION}/${uid}`;
  const docRef = doc(db, CLOUD_SYNC_COLLECTION, uid);

  patchSnapshot({ status: "syncing", enabled: true }, ["error"]);

  unsubDoc = onSnapshot(
    docRef,
    (docSnap) => {
      if (activeUid !== uid || docListenerGeneration !== generation) return;
      if (docSnap.metadata.hasPendingWrites) return;
      const exists = docSnap.exists();
      const data = exists ? docSnap.data() : undefined;
      void enqueueReconcile(async () => {
        if (activeUid !== uid || docListenerGeneration !== generation) return;
        activeDocExists = exists;
        const remote = exists && data ? parseRemoteDoc(data) : null;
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
        });

        await applyReconcileAction(bundle, uid, action, remote?.updatedAtMs);
      }).catch((error: unknown) => {
        recordDiagnostic("warn", "cloud-sync.firestore.apply", error);
        patchSnapshot({
          status: "error",
          error: formatErrorMessage(error),
        });
      });
    },
    (error) => {
      if (docListenerGeneration !== generation) return;
      try {
        handleFirestoreError(error, OperationType.GET, path);
      } catch (wrapped) {
        recordDiagnostic("warn", "cloud-sync.firestore.snapshot", wrapped);
        patchSnapshot({
          status: "error",
          error: formatErrorMessage(wrapped),
        });
      }
    },
  );
}

function attachAuthStateListener(bundle: FirebaseBundle): void {
  if (authListenerAttached) return;
  authListenerAttached = true;
  unsubAuth?.();
  unsubAuth = bundle.onAuthStateChanged(bundle.auth, (user) => {
    detachDocListener();
    if (!user) {
      activeUid = null;
      activeDocExists = false;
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
      void attachDocListener(user.uid).catch((error: unknown) => {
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
  options: { forcePush?: boolean } = {},
): Promise<CloudSyncSnapshot> {
  if (syncInFlight) {
    if (options.forcePush) pendingForcePush = true;
    const result = await syncInFlight;
    if (pendingForcePush && !syncInFlight) {
      pendingForcePush = false;
      return syncCloudNow({ forcePush: true });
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
      patchSnapshot({ status: "syncing", enabled: true }, ["error"]);
      const path = `${CLOUD_SYNC_COLLECTION}/${uid}`;

      try {
        const { db, doc, getDoc } = await bundle.loadFirestore();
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
        activeDocExists = docSnap.exists();
        const remote = docSnap.exists() ? parseRemoteDoc(docSnap.data()) : null;
        const metaForUser = meta.uid === uid ? meta : undefined;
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
          forcePush: options.forcePush,
        });
        return await applyReconcileAction(
          bundle,
          uid,
          action,
          remote?.updatedAtMs,
        );
      } catch (error) {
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
  if (!activeUid) return;
  if (enabled) {
    await attachDocListener(activeUid);
  } else {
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
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
    recordDiagnostic("warn", "cloud-sync.auth.sign-in", error);
    const needsBrowserSignIn = POPUP_FALLBACK_CODES.has(code);
    return patchSnapshot({
      status: "error",
      error: formatErrorMessage(error),
      ...(needsBrowserSignIn ? { needsBrowserSignIn: true } : {}),
    });
  }
}

export async function signOutCloudSync(): Promise<void> {
  if (typeof window !== "undefined") window.clearTimeout(pushDebounceTimer);
  detachDocListener();
  activeUid = null;
  activeDocExists = false;
  lastKnownLocalHash = "";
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
  lastKnownLocalHash = sanitizeSettingsForCloud(
    collectPortableBackupSettings(localStorage),
  ).settingsHash;
  patchSnapshot({
    enabled: initialMeta.enabled,
    ...(initialMeta.lastSyncedAt
      ? { lastSyncedAt: initialMeta.lastSyncedAt }
      : {}),
  });

  const scheduleLocalPush = (delayMs = LOCAL_PUSH_DEBOUNCE_MS) => {
    window.clearTimeout(pushDebounceTimer);
    pushDebounceTimer = window.setTimeout(() => {
      if (!activeUid || applyingRemote || navigator.onLine === false) return;
      if (!readCloudSyncMeta().enabled) return;
      const nextHash = sanitizeSettingsForCloud(
        collectPortableBackupSettings(localStorage),
      ).settingsHash;
      if (nextHash !== lastKnownLocalHash) {
        void syncCloudNow();
      }
    }, delayMs);
  };

  let disposed = false;
  // Only download the Firebase SDK after boot when the user has previously
  // signed in with Cloud Sync enabled; signed-out visitors load it on demand.
  if (initialMeta.uid && initialMeta.enabled) {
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
  const onOnline = () => scheduleLocalPush(400);
  const flushIfDirty = () => {
    if (
      activeUid &&
      !applyingRemote &&
      navigator.onLine !== false &&
      readCloudSyncMeta().enabled
    ) {
      const nextHash = sanitizeSettingsForCloud(
        collectPortableBackupSettings(localStorage),
      ).settingsHash;
      if (nextHash !== lastKnownLocalHash) void syncCloudNow();
    }
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      flushIfDirty();
    } else if (document.visibilityState === "visible") {
      scheduleLocalPush(800);
    }
  };

  const pollId = window.setInterval(() => {
    if (
      !activeUid ||
      applyingRemote ||
      document.visibilityState !== "visible" ||
      navigator.onLine === false ||
      !readCloudSyncMeta().enabled
    ) {
      return;
    }
    const nextHash = sanitizeSettingsForCloud(
      collectPortableBackupSettings(localStorage),
    ).settingsHash;
    if (nextHash !== lastKnownLocalHash) {
      scheduleLocalPush(600);
    }
  }, LOCAL_POLL_INTERVAL_MS);

  const domainEvents = [
    "gys-activity-change",
    "gys-favorites-change",
    "gys-reminder-change",
    "gys-literature-progress-change",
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
    window.clearTimeout(pushDebounceTimer);
    window.clearInterval(pollId);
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
