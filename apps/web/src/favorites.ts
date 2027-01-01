export type FavoriteKind = "hymn" | "literature";

export type FavoriteItem = {
  id: string;
  kind: FavoriteKind;
  title: string;
  updatedAt: string;
};

type FavoriteState = {
  version: 1;
  items: FavoriteItem[];
};

const KEY = "gys-favorites-v1";
const EVENT = "gys-favorites-change";
const EMPTY: FavoriteState = { version: 1, items: [] };
let cachedRaw: string | null | undefined;
let cachedState: FavoriteState = EMPTY;

function read(): FavoriteState {
  if (typeof window === "undefined") return EMPTY;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === cachedRaw) return cachedState;
    cachedRaw = raw;
    const value = JSON.parse(raw ?? "null") as Partial<FavoriteState> | null;
    if (value?.version !== 1 || !Array.isArray(value.items)) {
      cachedState = EMPTY;
      return EMPTY;
    }
    const items = value.items.filter((item): item is FavoriteItem =>
      Boolean(
        item &&
        typeof item === "object" &&
        typeof (item as FavoriteItem).id === "string" &&
        ((item as FavoriteItem).kind === "hymn" ||
          (item as FavoriteItem).kind === "literature") &&
        typeof (item as FavoriteItem).title === "string" &&
        (item as FavoriteItem).title.length > 0 &&
        typeof (item as FavoriteItem).updatedAt === "string" &&
        !Number.isNaN(Date.parse((item as FavoriteItem).updatedAt)),
      ),
    );
    cachedState = {
      version: 1,
      items,
    };
    return cachedState;
  } catch {
    cachedState = EMPTY;
    return EMPTY;
  }
}

function write(next: FavoriteState) {
  if (typeof window === "undefined") return;
  const serialized = JSON.stringify(next);
  try {
    localStorage.setItem(KEY, serialized);
    cachedRaw = serialized;
    cachedState = next;
  } catch {
    // Keep UI responsive when storage quota or private mode rejects writes.
  }
  window.dispatchEvent(new CustomEvent(EVENT));
}

export function getFavorites(): FavoriteItem[] {
  return read().items;
}

export function isFavorite(kind: FavoriteKind, id: string): boolean {
  return read().items.some((item) => item.kind === kind && item.id === id);
}

export function toggleFavorite(item: Omit<FavoriteItem, "updatedAt">): boolean {
  const current = read().items;
  const exists = current.some(
    (candidate) => candidate.kind === item.kind && candidate.id === item.id,
  );
  const next = exists
    ? current.filter(
        (candidate) =>
          !(candidate.kind === item.kind && candidate.id === item.id),
      )
    : [...current, { ...item, updatedAt: new Date().toISOString() }];
  write({ version: 1, items: next });
  return !exists;
}

export function subscribeFavorites(listener: () => void) {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener();
  };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}
