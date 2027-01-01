import { MidiPlaylistController } from "@gys/domain/midi-playlist";
import type {
  AutoNextMode,
  MidiPlaylist,
  MidiPlaylistItem,
} from "@gys/contracts";

const STORAGE_KEY = "gys-midi-playlist-v1";
const EVENT_NAME = "gys-midi-playlist-change";
const IDB_DB = "gys-playlist-backup";
const IDB_STORE = "kv";
const IDB_KEY = "playlists";

// The controller owns playlist invariants (deduplication, reorder, loop and
// shuffle). This adapter adds a durable browser boundary so a queue survives
// route changes, tab reloads, and encrypted backup/export without coupling the
// domain package to localStorage.
const controller = new MidiPlaylistController();
let hydrated = false;
let revision = 0;
let stableSnapshot: MidiPlaylist = controller.snapshot();
let cloudSyncBound = false;
const listeners = new Set<() => void>();

function notifyPlaylist(): void {
  for (const listener of listeners) listener();
}

function receivePlaylist(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  try {
    if (event.storageArea && event.storageArea !== localStorage) return;
    controller.import(
      event.newValue ?? JSON.stringify({ version: 1, items: [] }),
    );
    // An older IDB restore must never replace a later cross-tab edit.
    revision++;
    hydrated = true;
    stableSnapshot = controller.snapshot();
    window.dispatchEvent(new Event(EVENT_NAME));
  } catch {
    // Preserve the last valid queue when another tab writes corrupt data.
  }
}

function openBackupDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_DB);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(IDB_STORE)) {
        request.result.createObjectStore(IDB_STORE);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (db.objectStoreNames.contains(IDB_STORE)) {
        resolve(db);
      } else {
        // Self-heal: recreate the store with version+1 when it went missing.
        db.close();
        const retry = indexedDB.open(IDB_DB, (db.version || 1) + 1);
        retry.onupgradeneeded = () => {
          if (!retry.result.objectStoreNames.contains(IDB_STORE)) {
            retry.result.createObjectStore(IDB_STORE);
          }
        };
        retry.onsuccess = () => {
          retry.result.onversionchange = () => retry.result.close();
          resolve(retry.result);
        };
        retry.onerror = () => reject(retry.error);
        retry.onblocked = () => reject(new Error("IndexedDB upgrade blocked"));
      }
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

/** IndexedDB mirror (gyschordweb gys-playlist-backup): survives eviction. */
function backupPlaylistToIDB(payload: unknown): void {
  if (typeof indexedDB === "undefined") return;
  try {
    void openBackupDb().then(
      (db) => {
        try {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).put(payload, IDB_KEY);
          tx.oncomplete = () => db.close();
          tx.onerror = () => db.close();
          tx.onabort = () => db.close();
        } catch {
          db.close();
        }
      },
      () => undefined,
    );
  } catch {
    // Backup is best-effort.
  }
}

async function restorePlaylistFromIDB(): Promise<unknown> {
  if (typeof indexedDB === "undefined") return undefined;
  try {
    const db = await openBackupDb();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: unknown) => {
        if (settled) return;
        settled = true;
        db.close();
        resolve(value);
      };
      try {
        const tx = db.transaction(IDB_STORE, "readonly");
        const request = tx.objectStore(IDB_STORE).get(IDB_KEY);
        request.onsuccess = () => finish(request.result);
        request.onerror = () => finish(undefined);
        tx.onerror = () => finish(undefined);
        tx.onabort = () => finish(undefined);
      } catch {
        finish(undefined);
      }
    });
  } catch {
    return undefined;
  }
}

/**
 * Translate the gyschordweb auto-next mode into the controller's engine
 * flags. The mode is authoritative; loop/shuffle/autoNext are derived.
 */
export function applyAutoNextMode(mode: AutoNextMode): void {
  hydrate();
  const derived = {
    off: { loop: "off" as const, shuffle: false, autoNext: false },
    number: { loop: "all" as const, shuffle: false, autoNext: true },
    playlist: { loop: "all" as const, shuffle: false, autoNext: true },
    one: { loop: "one" as const, shuffle: false, autoNext: true },
    all: { loop: "all" as const, shuffle: false, autoNext: true },
    "shuffle-all": { loop: "all" as const, shuffle: true, autoNext: true },
    "shuffle-playlist": {
      loop: "all" as const,
      shuffle: true,
      autoNext: true,
    },
  }[mode];
  controller.setOptions({ autoNextMode: mode, ...derived });
  persist();
}

export function getAutoNextMode(): AutoNextMode {
  hydrate();
  return stableSnapshot.autoNextMode;
}

function hydrate(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  if (!cloudSyncBound) {
    cloudSyncBound = true;
    window.addEventListener("gys-cloud-sync-applied", receiveCloudSyncApplied);
  }
  let serialized: string | null = null;
  try {
    serialized = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Restricted storage can still use the in-memory queue and IndexedDB mirror.
  }
  if (serialized) {
    try {
      controller.import(serialized);
      stableSnapshot = controller.snapshot();
      return;
    } catch {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        /* restricted storage */
      }
    }
  }
  // gyschordweb parity: restore from IndexedDB when localStorage was evicted.
  if (typeof indexedDB !== "undefined") {
    const restoreRevision = revision;
    void restorePlaylistFromIDB().then((restored) => {
      if (!restored || revision !== restoreRevision) return;
      try {
        const serializedBackup = JSON.stringify(restored);
        controller.import(serializedBackup);
        stableSnapshot = controller.snapshot();
        try {
          localStorage.setItem(STORAGE_KEY, serializedBackup);
        } catch {
          /* keep restored queue in memory */
        }
        window.dispatchEvent(new CustomEvent(EVENT_NAME));
      } catch {
        // The backup record can be stale/corrupt; keep localStorage as-is.
      }
    });
  }
}

function persist(): void {
  if (typeof window === "undefined") return;
  revision += 1;
  stableSnapshot = controller.snapshot();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stableSnapshot));
  } catch {
    // Quota failures must not block the queue; backup path still records it.
  }
  backupPlaylistToIDB(stableSnapshot);
  window.dispatchEvent(new CustomEvent(EVENT_NAME));
}

export function getMidiPlaylist(): MidiPlaylist {
  hydrate();
  return stableSnapshot;
}

function receiveCloudSyncApplied(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    controller.import(raw ?? JSON.stringify({ version: 1, items: [] }));
    revision++;
    hydrated = true;
    stableSnapshot = controller.snapshot();
    notifyPlaylist();
  } catch {
    // Preserve last valid queue on corrupt storage.
  }
}

export function subscribeMidiPlaylist(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener(EVENT_NAME, notifyPlaylist);
    window.addEventListener("storage", receivePlaylist);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener(EVENT_NAME, notifyPlaylist);
      window.removeEventListener("storage", receivePlaylist);
    }
  };
}

export function addMidiPlaylistItem(item: MidiPlaylistItem): boolean {
  hydrate();
  const before = controller.snapshot().items.length;
  controller.add(item);
  const added = controller.snapshot().items.length > before;
  if (added) persist();
  return added;
}

export function removeMidiPlaylistItem(songId: string): void {
  hydrate();
  controller.remove(songId);
  persist();
}

export function moveMidiPlaylistItem(from: number, to: number): void {
  hydrate();
  controller.reorder(from, to);
  persist();
}

export function selectMidiPlaylistItem(index: number): void {
  hydrate();
  controller.select(index);
  persist();
}

export function nextMidiPlaylistItem(
  random = Math.random(),
): MidiPlaylistItem | undefined {
  hydrate();
  const item = controller.next(random);
  if (item) persist();
  return item;
}

export function previousMidiPlaylistItem(): MidiPlaylistItem | undefined {
  hydrate();
  const item = controller.previous();
  if (item) persist();
  return item;
}

export function updateMidiPlaylistOptions(
  options: Partial<Omit<MidiPlaylist, "version" | "items" | "currentIndex">>,
): void {
  hydrate();
  controller.setOptions(options);
  persist();
}

export function clearMidiPlaylist(): void {
  hydrate();
  for (const item of controller.snapshot().items)
    controller.remove(item.songId);
  persist();
}

export function exportMidiPlaylist(): string {
  hydrate();
  return controller.export();
}

export function importMidiPlaylist(serialized: string): MidiPlaylist {
  hydrate();
  controller.import(serialized);
  persist();
  return controller.snapshot();
}

export function downloadMidiPlaylist(): void {
  const blob = new Blob([exportMidiPlaylist()], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `gys-midi-playlist-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
