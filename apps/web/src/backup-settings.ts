import {
  clearPendingLiteratureProgress,
  hasUnsavedLiteratureProgress,
  readLiteratureProgress,
  LITERATURE_PROGRESS_KEY,
} from "./literature-progress.js";

type PortableStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "length" | "key"
>;

const PORTABLE_BACKUP_KEYS = new Set([
  "gys-locale",
  "gys-theme",
  "gys-shell-settings-v1",
  "gys-activity-v1",
  "gys-favorites-v1",
  "gys-literature-progress-v2",
  "gys-bible-book",
  "gys-bible-chapter",
  "gys-bible-version-v1",
  "gys-bible-last-reading",
  "gys-bible-bookmarks",
  "gys-bible-notes-v1",
  "gys-bible-highlights-v1",
  "gys-bible-highlight-palette-v1",
  "gys-bible-search-history-v1",
  "gys-bible-split-v1",
  "gys-bible-split-ratio-v1",
  "gys-daily-sauh-mode-v1",
  "gys-sidebar-collapsed-v1",
  "gys-media-minimized",
  "gys-media-position-v1",
  "gys-midi-preferences-v1",
  "gys-hymn-typography-v1",
  "gys-speech-voice-v1",
  "gys-speech-rate-v1",
  "gys-speech-engine-v1",
  "gys-report-draft",
  "gys-reminder-time-v1",
  "gys-midi-playlist-v1",
  "gys-hymn-chord-visibility-v1",
  "gys-accent-color",
  "gys-bible-secondary-version",
  "gys-bible-split-sync-scroll-v1",
  "gys-bible-typography-v1",
  "gys-chord-ui-prefs",
  "gys-hymn-natural-chords",
  "gys-hymn-view-scope",
  "gys-hymn-viewer-prefs-v1",
  "gys-kidung-active-playlist",
  "gys-kidung-playlists-v1",
  "gys-lyrics-font-size",
  "gys-lyrics-header-collapsed",
  "gys-lyrics-line-spacing",
  "gys-lyrics-show-chords",
  "gys-hymn-accidental",
  "gys-speech-pitch-v1",
  "gys-speech-volume-v1",
  "gys-ui-preferences-v1",
]);

const PORTABLE_BACKUP_PREFIXES = [
  "gys-pdf-page:",
  "gys-pdf-layout:",
  "gys-faith-pdf-",
  "gys-faith-note-",
];

export function isPortableBackupSetting(key: string): boolean {
  return (
    PORTABLE_BACKUP_KEYS.has(key) ||
    PORTABLE_BACKUP_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export function collectPortableBackupSettings(
  storage: PortableStorage = localStorage,
): Record<string, string> {
  const keys = new Set(PORTABLE_BACKUP_KEYS);
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isPortableBackupSetting(key)) keys.add(key);
  }
  const settings = Object.fromEntries(
    [...keys].flatMap((key) => {
      const value = storage.getItem(key);
      return value === null ? [] : [[key, value]];
    }),
  );
  if (
    typeof window !== "undefined" &&
    storage === window.localStorage &&
    hasUnsavedLiteratureProgress()
  ) {
    settings[LITERATURE_PROGRESS_KEY] = JSON.stringify(
      readLiteratureProgress(),
    );
  }
  return settings;
}

export function restorePortableBackupSettings(
  settings: unknown,
  storage: PortableStorage = localStorage,
  options: { replace?: boolean } = {},
): number {
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw new Error("settings missing");
  const incoming = new Set<string>();
  let restored = 0;
  let progressRestored = false;
  let activityRestored = false;
  let favoritesRestored = false;
  let playlistsRestored = false;
  let midiPlaylistRestored = false;
  for (const [key, value] of Object.entries(settings)) {
    if (!isPortableBackupSetting(key) || typeof value !== "string") continue;
    incoming.add(key);
    storage.setItem(key, value);
    if (
      key === "gys-literature-progress-v2" ||
      key === "gys-literature-progress-v1"
    )
      progressRestored = true;
    if (key === "gys-activity-v1") activityRestored = true;
    if (key === "gys-favorites-v1") favoritesRestored = true;
    if (
      key === "gys-kidung-playlists-v1" ||
      key === "gys-kidung-active-playlist"
    )
      playlistsRestored = true;
    if (key === "gys-midi-playlist-v1") midiPlaylistRestored = true;
    restored += 1;
  }
  if (options.replace) {
    const toRemove: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key && isPortableBackupSetting(key) && !incoming.has(key)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      storage.removeItem(key);
      if (
        key === "gys-literature-progress-v2" ||
        key === "gys-literature-progress-v1"
      )
        progressRestored = true;
      if (key === "gys-activity-v1") activityRestored = true;
      if (key === "gys-favorites-v1") favoritesRestored = true;
      if (
        key === "gys-kidung-playlists-v1" ||
        key === "gys-kidung-active-playlist"
      )
        playlistsRestored = true;
      if (key === "gys-midi-playlist-v1") midiPlaylistRestored = true;
    }
  }
  if (typeof window !== "undefined" && storage === window.localStorage) {
    if (progressRestored) {
      clearPendingLiteratureProgress();
      window.dispatchEvent(new Event("gys-literature-progress-change"));
    }
    if (activityRestored)
      window.dispatchEvent(new Event("gys-activity-change"));
    if (favoritesRestored)
      window.dispatchEvent(new Event("gys-favorites-change"));
    if (playlistsRestored)
      window.dispatchEvent(new Event("gys-kidung-playlists-change"));
    if (midiPlaylistRestored)
      window.dispatchEvent(new Event("gys-midi-playlist-change"));
    window.dispatchEvent(new Event("gys-reminder-change"));
  }
  return restored;
}
