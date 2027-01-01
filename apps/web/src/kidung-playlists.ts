/**
 * Multiple saved playlists (gyschordweb PlaylistManager parity).
 *
 * A saved playlist references songs by id. An active playlist is the target
 * of "add to playlist" from the hymn detail; "load" copies its song ids into
 * the live MIDI queue. Every mutation is mirrored into the same
 * `gys-playlist-backup` IndexedDB database used by midi-playlist.ts, so an
 * evicted localStorage cannot destroy user data.
 */
import type { HymnMetadata, MidiPlaylistItem } from "@gys/contracts";

export type SavedPlaylist = {
  id: string;
  name: string;
  songIds: string[];
  createdAt: number;
};

export function importUpstreamPlaylist(
  value: unknown,
  catalog: readonly HymnMetadata[],
): { name: string; songIds: string[] } {
  if (!value || typeof value !== "object")
    throw new Error("Playlist JSON must be an object");
  const source = value as { name?: unknown; songs?: unknown };
  if (
    typeof source.name !== "string" ||
    !source.name.trim() ||
    !Array.isArray(source.songs)
  )
    throw new Error("Playlist JSON has no name or songs");

  const catalogIds = new Map(
    catalog.map((entry) => [entry.id.toLowerCase(), entry.id]),
  );
  const songIds: string[] = [];
  for (const song of source.songs) {
    if (!song || typeof song !== "object")
      throw new Error("Playlist contains an invalid song");
    const record = song as { nomor?: unknown; judul?: unknown };
    if (typeof record.judul !== "string" || !record.judul.trim())
      throw new Error("Playlist contains an invalid song title");
    const match = String(record.nomor ?? "")
      .trim()
      .match(/^(\d{1,3})([a-z])?$/i);
    if (!match) throw new Error("Playlist contains an invalid song number");
    const sourceId = `hymn-${match[1]!.padStart(3, "0")}${match[2] ?? ""}`;
    const songId = catalogIds.get(sourceId.toLowerCase());
    if (!songId)
      throw new Error(`Playlist song ${record.nomor} is not in the catalog`);
    if (!songIds.includes(songId)) songIds.push(songId);
  }
  return { name: source.name.trim(), songIds };
}

export function exportUpstreamPlaylist(
  playlist: SavedPlaylist,
  catalog: readonly HymnMetadata[],
): {
  name: string;
  songs: Array<{ nomor: string; judul: string; fileHref: string }>;
} {
  const entries = new Map(catalog.map((entry) => [entry.id, entry]));
  return {
    name: playlist.name,
    songs: playlist.songIds.map((songId) => {
      const entry = entries.get(songId);
      if (!entry) throw new Error(`Playlist song ${songId} is unavailable`);
      const number = entry.id.match(/^hymn-(\d{3}[a-z]?)$/i)?.[1];
      if (!number)
        throw new Error(`Playlist song ${songId} has no source number`);
      return {
        nomor: number,
        judul: entry.title,
        fileHref: entry.midiPath,
      };
    }),
  };
}

export function reorderSavedPlaylistSongs(
  songIds: string[],
  from: number,
  to: number,
): string[] {
  if (
    from < 0 ||
    from >= songIds.length ||
    to < 0 ||
    to >= songIds.length ||
    from === to
  )
    return songIds;
  const reordered = [...songIds];
  const [songId] = reordered.splice(from, 1);
  if (songId !== undefined) reordered.splice(to, 0, songId);
  return reordered;
}

const STORAGE_KEY = "gys-kidung-playlists-v1";
const ACTIVE_KEY = "gys-kidung-active-playlist";
const EVENT_NAME = "gys-kidung-playlists-change";
const IDB_DB = "gys-playlist-backup";
const IDB_STORE = "kv";
const IDB_KEY = "saved-playlists";

let hydrated = false;
let revision = 0;
let playlists: SavedPlaylist[] = [];
let snapshotCache: SavedPlaylist[] | undefined;

function invalidateSnapshotCache(): void {
  snapshotCache = undefined;
}

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function openPlaylistBackupDb(): Promise<IDBDatabase> {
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
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

function backupToIDB(): void {
  if (typeof indexedDB === "undefined") return;
  void openPlaylistBackupDb()
    .then((db) => {
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.close();
        return;
      }
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        const activePlaylistId = safeGetItem(ACTIVE_KEY);
        tx.objectStore(IDB_STORE).put(
          { playlists, activePlaylistId, savedAt: Date.now() },
          IDB_KEY,
        );
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
        tx.onabort = () => db.close();
      } catch {
        db.close();
      }
    })
    .catch(() => undefined);
}

function isValidSavedPlaylist(value: unknown): value is SavedPlaylist {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SavedPlaylist>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    Array.isArray(candidate.songIds) &&
    candidate.songIds.every((id) => typeof id === "string")
  );
}

function parseSavedPlaylists(raw: string | null): SavedPlaylist[] | null {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidSavedPlaylist);
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();

function notifySavedPlaylists(): void {
  for (const listener of listeners) listener();
}

function restoreFromIDB(): void {
  if (typeof indexedDB === "undefined" || typeof window === "undefined") return;
  const shouldRestorePlaylists = safeGetItem(STORAGE_KEY) === null;
  const shouldRestoreActivePlaylist = safeGetItem(ACTIVE_KEY) === null;
  if (!shouldRestorePlaylists && !shouldRestoreActivePlaylist) return;
  const restoreRevision = revision;
  void openPlaylistBackupDb()
    .then((db) => {
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.close();
        return;
      }
      try {
        const tx = db.transaction(IDB_STORE, "readonly");
        const get = tx.objectStore(IDB_STORE).get(IDB_KEY);
        let closed = false;
        const closeDb = () => {
          if (closed) return;
          closed = true;
          db.close();
        };
        tx.oncomplete = closeDb;
        tx.onerror = closeDb;
        tx.onabort = closeDb;
        get.onerror = closeDb;
        get.onsuccess = () => {
          closeDb();
          if (revision !== restoreRevision) return;
          const backup = get.result as
            | {
                playlists?: unknown;
                activePlaylistId?: string | null;
              }
            | undefined;
          if (!Array.isArray(backup?.playlists)) return;
          const validBackupPlaylists =
            backup.playlists.filter(isValidSavedPlaylist);
          let restored = false;
          if (safeGetItem(STORAGE_KEY) === null) {
            playlists = validBackupPlaylists;
            invalidateSnapshotCache();
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify(playlists));
            } catch {
              // Keep the in-memory copy only.
            }
            restored = true;
          }
          if (
            safeGetItem(ACTIVE_KEY) === null &&
            backup.activePlaylistId &&
            validBackupPlaylists.some(
              (playlist) => playlist.id === backup.activePlaylistId,
            )
          ) {
            try {
              localStorage.setItem(ACTIVE_KEY, backup.activePlaylistId);
              restored = true;
            } catch {
              // Keep the active selection in the IndexedDB backup.
            }
          }
          if (restored) window.dispatchEvent(new CustomEvent(EVENT_NAME));
        };
      } catch {
        db.close();
      }
    })
    .catch(() => {
      // Restore is best-effort.
    });
}

function receiveStorage(event: StorageEvent): void {
  if (
    event.key !== STORAGE_KEY &&
    event.key !== ACTIVE_KEY &&
    event.key !== null
  )
    return;
  if (event.storageArea && event.storageArea !== localStorage) return;
  if (event.key === STORAGE_KEY || event.key === null) {
    const parsed = parseSavedPlaylists(event.newValue);
    if (!parsed) return;
    revision += 1;
    playlists = parsed;
    invalidateSnapshotCache();
  }
  notifySavedPlaylists();
}

function receiveCloudSyncApplied(): void {
  const parsed = parseSavedPlaylists(safeGetItem(STORAGE_KEY));
  if (!parsed) return;
  revision += 1;
  hydrated = true;
  playlists = parsed;
  invalidateSnapshotCache();
  notifySavedPlaylists();
}

let cloudSyncBound = false;

function hydrate(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  if (!cloudSyncBound) {
    cloudSyncBound = true;
    window.addEventListener("gys-cloud-sync-applied", receiveCloudSyncApplied);
  }
  const serialized = safeGetItem(STORAGE_KEY);
  if (serialized) {
    const parsed = parseSavedPlaylists(serialized);
    playlists = parsed ?? [];
  }
  restoreFromIDB();
}

function persist(): void {
  if (typeof window === "undefined") return;
  revision += 1;
  invalidateSnapshotCache();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(playlists));
  } catch {
    // Quota failures still mirror to IDB below.
  }
  backupToIDB();
  window.dispatchEvent(new CustomEvent(EVENT_NAME));
}

function makeId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function getSavedPlaylists(): SavedPlaylist[] {
  hydrate();
  snapshotCache ??= playlists.map((playlist) => ({
    ...playlist,
    songIds: [...playlist.songIds],
  }));
  return snapshotCache;
}

export function subscribeSavedPlaylists(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener(EVENT_NAME, notifySavedPlaylists);
    window.addEventListener("storage", receiveStorage);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener(EVENT_NAME, notifySavedPlaylists);
      window.removeEventListener("storage", receiveStorage);
    }
  };
}

export function createSavedPlaylist(
  name: string,
  songIds: string[] = [],
): SavedPlaylist {
  hydrate();
  const playlist: SavedPlaylist = {
    id: makeId(),
    name: name.trim() || "Playlist Baru",
    songIds: [...new Set(songIds)],
    createdAt: Date.now(),
  };
  playlists.push(playlist);
  persist();
  return playlist;
}

export function deleteSavedPlaylist(id: string): void {
  hydrate();
  playlists = playlists.filter((playlist) => playlist.id !== id);
  if (getActivePlaylistId() === id) {
    try {
      localStorage.removeItem(ACTIVE_KEY);
    } catch {
      // ignore
    }
  }
  persist();
}

export function renameSavedPlaylist(id: string, name: string): void {
  hydrate();
  const playlist = playlists.find((candidate) => candidate.id === id);
  if (!playlist) return;
  playlist.name = name.trim() || playlist.name;
  persist();
}

export function getActivePlaylistId(): string | null {
  hydrate();
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function setActivePlaylist(id: string | null): void {
  hydrate();
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // ignore
  }
  backupToIDB();
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(EVENT_NAME));
}

export function addSongToActivePlaylist(songId: string): boolean {
  hydrate();
  const active = getActivePlaylistId();
  const playlist = active
    ? playlists.find((candidate) => candidate.id === active)
    : undefined;
  if (!playlist) return false;
  if (playlist.songIds.includes(songId)) return false;
  playlist.songIds.push(songId);
  persist();
  return true;
}

export function removeSongFromPlaylist(
  playlistId: string,
  songId: string,
): void {
  hydrate();
  const playlist = playlists.find((candidate) => candidate.id === playlistId);
  if (!playlist) return;
  playlist.songIds = playlist.songIds.filter(
    (candidate) => candidate !== songId,
  );
  persist();
}

export function moveSavedPlaylistSong(
  playlistId: string,
  from: number,
  to: number,
): void {
  hydrate();
  const playlist = playlists.find((candidate) => candidate.id === playlistId);
  if (!playlist) return;
  const reordered = reorderSavedPlaylistSongs(playlist.songIds, from, to);
  if (reordered === playlist.songIds) return;
  playlist.songIds = reordered;
  persist();
}

/** Loads the saved playlist's songs into the live MIDI queue (replaces it). */
export function playlistItemsOf(playlist: SavedPlaylist): MidiPlaylistItem[] {
  return playlist.songIds.map((songId) => ({ songId, title: songId }));
}
