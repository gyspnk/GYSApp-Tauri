export type ActivityState = {
  version: 1;
  bible?: { book: string; chapter: number; updatedAt: string };
  hymn?: {
    id: string;
    title: string;
    number: number;
    verseIndex: number;
    updatedAt: string;
  };
};

const KEY = "gys-activity-v1";
const EVENT = "gys-activity-change";
const empty: ActivityState = { version: 1 };
let cachedRaw: string | null | undefined;
let cachedState: ActivityState = empty;

export function getActivity(): ActivityState {
  if (typeof window === "undefined") return empty;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === cachedRaw) return cachedState;
    cachedRaw = raw;
    const value: unknown = JSON.parse(raw ?? "null");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      cachedState = empty;
      return empty;
    }
    const parsed = value as Partial<ActivityState>;
    if (parsed.version !== 1) {
      cachedState = empty;
      return empty;
    }
    const bible = parsed.bible;
    const hymn = parsed.hymn;
    const validBible =
      bible &&
      typeof bible.book === "string" &&
      bible.book.length > 0 &&
      Number.isInteger(bible.chapter) &&
      bible.chapter > 0 &&
      typeof bible.updatedAt === "string" &&
      !Number.isNaN(Date.parse(bible.updatedAt));
    const validHymn =
      hymn &&
      typeof hymn.id === "string" &&
      hymn.id.length > 0 &&
      typeof hymn.title === "string" &&
      hymn.title.length > 0 &&
      Number.isInteger(hymn.number) &&
      hymn.number > 0 &&
      Number.isInteger(hymn.verseIndex) &&
      hymn.verseIndex >= 0 &&
      typeof hymn.updatedAt === "string" &&
      !Number.isNaN(Date.parse(hymn.updatedAt));
    cachedState = {
      version: 1,
      ...(validBible ? { bible } : {}),
      ...(validHymn ? { hymn } : {}),
    };
    return cachedState;
  } catch {
    cachedState = empty;
    return empty;
  }
}

function save(next: ActivityState) {
  if (typeof window === "undefined") return;
  const serialized = JSON.stringify(next);
  try {
    localStorage.setItem(KEY, serialized);
    cachedRaw = serialized;
    cachedState = next;
  } catch {
    // Ignore quota or restricted storage write failures.
  }
  window.dispatchEvent(new CustomEvent(EVENT));
}

export function setBibleActivity(book: string, chapter: number) {
  const previous = getActivity().bible;
  if (
    previous?.book === book &&
    previous.chapter === chapter &&
    Date.now() - Date.parse(previous.updatedAt) < 2_000
  )
    return;
  save({
    ...getActivity(),
    version: 1,
    bible: { book, chapter, updatedAt: new Date().toISOString() },
  });
}

export function setHymnActivity(
  item: { id: string; title: string; number: number },
  verseIndex = 0,
) {
  const previous = getActivity().hymn;
  if (
    previous?.id === item.id &&
    previous.verseIndex === verseIndex &&
    Date.now() - Date.parse(previous.updatedAt) < 2_000
  )
    return;
  save({
    ...getActivity(),
    version: 1,
    hymn: { ...item, verseIndex, updatedAt: new Date().toISOString() },
  });
}

export function subscribeActivity(listener: () => void) {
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

export function activitySnapshot() {
  return getActivity();
}
