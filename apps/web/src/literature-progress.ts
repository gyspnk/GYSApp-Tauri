import { recordDiagnostic } from "./diagnostics.js";

export type LiteratureLocation =
  | { kind: "page"; page: number; totalPages: number }
  | { kind: "scroll"; ratio: number };

export type LiteratureProgress = {
  version: 2;
  percent: number;
  updatedAt: string;
  lastOpenedAt: string;
  resourceVersion: string;
  location?: LiteratureLocation;
  furthestLocation?: LiteratureLocation;
  downloadedAt?: string;
  completed?: boolean;
};

// ponytail: undated upstream items keep one stable version; invalidate them
// when the catalog starts supplying a real source date.
export const UNDATED_LITERATURE_RESOURCE_VERSION = "1970-01-01T00:00:00.000Z";

export function literatureResourceVersion(publishedAt?: string): string {
  return publishedAt ?? UNDATED_LITERATURE_RESOURCE_VERSION;
}

export function isLiteratureProgressCompatible(
  progress: Pick<LiteratureProgress, "resourceVersion"> | undefined,
  item: { publishedAt?: string | undefined },
): boolean {
  return Boolean(
    progress &&
    (!item.publishedAt ||
      progress.resourceVersion ===
        literatureResourceVersion(item.publishedAt) ||
      progress.resourceVersion === "legacy"),
  );
}

export function literaturePagePercent(
  page: number,
  totalPages: number,
): number {
  if (!Number.isFinite(page) || !Number.isFinite(totalPages) || page <= 0)
    return 0;
  return Math.min(
    100,
    Math.max(1, Math.round((page / Math.max(1, totalPages)) * 100)),
  );
}

export const LITERATURE_PROGRESS_KEY = "gys-literature-progress-v2";
const LEGACY_PROGRESS_KEY = "gys-literature-progress-v1";
const CHANGE_EVENT = "gys-literature-progress-change";
const pendingProgress = new Map<string, LiteratureProgress>();

export function hasUnsavedLiteratureProgress(id?: string): boolean {
  return id === undefined ? pendingProgress.size > 0 : pendingProgress.has(id);
}

export function clearPendingLiteratureProgress(): void {
  if (!pendingProgress.size) return;
  pendingProgress.clear();
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function validLocation(value: unknown): value is LiteratureLocation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const location = value as Record<string, unknown>;
  if (location.kind === "page") {
    return (
      Number.isInteger(location.page) &&
      Number(location.page) > 0 &&
      Number.isInteger(location.totalPages) &&
      Number(location.totalPages) > 0 &&
      Number(location.page) <= Number(location.totalPages)
    );
  }
  return (
    location.kind === "scroll" &&
    typeof location.ratio === "number" &&
    Number.isFinite(location.ratio) &&
    location.ratio >= 0 &&
    location.ratio <= 1
  );
}

export function normalizeLiteratureProgress(
  value: unknown,
  resourceVersion: string,
): LiteratureProgress | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entry = value as Record<string, unknown>;
  const percent = Number(entry.percent);
  const updatedAt = isIsoDate(entry.updatedAt)
    ? entry.updatedAt
    : new Date().toISOString();
  const lastOpenedAt = isIsoDate(entry.lastOpenedAt)
    ? entry.lastOpenedAt
    : updatedAt;
  const version =
    typeof entry.resourceVersion === "string" && entry.resourceVersion
      ? entry.resourceVersion
      : resourceVersion;
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return;
  const location = validLocation(entry.location) ? entry.location : undefined;
  const furthestLocation = validLocation(entry.furthestLocation)
    ? entry.furthestLocation
    : location;
  return {
    version: 2,
    percent: Math.round(Math.min(100, Math.max(0, percent))),
    updatedAt,
    lastOpenedAt,
    resourceVersion: version,
    ...(location ? { location } : {}),
    ...(furthestLocation ? { furthestLocation } : {}),
    ...(isIsoDate(entry.downloadedAt)
      ? { downloadedAt: entry.downloadedAt }
      : {}),
    ...(entry.completed === true ? { completed: true } : {}),
  };
}

function readRaw(key: string): unknown {
  if (typeof window === "undefined") return undefined;
  try {
    return JSON.parse(localStorage.getItem(key) ?? "{}");
  } catch {
    return undefined;
  }
}

function readMapFrom(key: string): Record<string, unknown> {
  const parsed = readRaw(key);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function readLiteratureProgress(
  resourceVersions?: ReadonlyMap<string, string>,
): Record<string, LiteratureProgress> {
  const current = readMapFrom(LITERATURE_PROGRESS_KEY);
  const legacy = readMapFrom(LEGACY_PROGRESS_KEY);
  const result: Record<string, LiteratureProgress> = {};
  for (const [id, value] of Object.entries({ ...legacy, ...current })) {
    const resourceVersion = resourceVersions?.get(id) ?? "legacy";
    const normalized = normalizeLiteratureProgress(value, resourceVersion);
    if (normalized) result[id] = normalized;
  }
  for (const [id, pending] of pendingProgress) {
    const durable = result[id];
    if (!durable || durable.resourceVersion !== pending.resourceVersion) {
      result[id] =
        !durable ||
        Date.parse(pending.updatedAt) >= Date.parse(durable.updatedAt)
          ? pending
          : durable;
      continue;
    }
    const latest =
      Date.parse(pending.updatedAt) >= Date.parse(durable.updatedAt)
        ? pending
        : durable;
    const furthest =
      locationRatio(pending.furthestLocation ?? pending.location) >
      locationRatio(durable.furthestLocation ?? durable.location)
        ? (pending.furthestLocation ?? pending.location)
        : (durable.furthestLocation ?? durable.location);
    const downloadedAt =
      latest.downloadedAt ?? durable.downloadedAt ?? pending.downloadedAt;
    result[id] = {
      ...latest,
      percent: Math.max(pending.percent, durable.percent),
      ...(furthest ? { furthestLocation: furthest } : {}),
      ...(downloadedAt ? { downloadedAt } : {}),
      ...(pending.completed || durable.completed ? { completed: true } : {}),
    };
  }
  return result;
}

function locationRatio(location?: LiteratureLocation): number {
  return !location
    ? -1
    : location.kind === "scroll"
      ? location.ratio
      : location.page / location.totalPages;
}

export function saveLiteratureProgress(
  id: string,
  progress: LiteratureProgress,
): LiteratureProgress {
  if (typeof window === "undefined") return progress;
  const next = readLiteratureProgress();
  const previous = next[id];
  const compatible = previous?.resourceVersion === progress.resourceVersion;
  const previousFurthest = compatible
    ? (previous.furthestLocation ?? previous.location)
    : undefined;
  const furthest =
    locationRatio(progress.furthestLocation) > locationRatio(previousFurthest)
      ? progress.furthestLocation
      : previousFurthest;
  const location =
    progress.location ?? (compatible ? previous.location : undefined);
  const furthestLocation =
    locationRatio(location) > locationRatio(furthest) ? location : furthest;
  const saved: LiteratureProgress = {
    ...progress,
    percent: Math.max(progress.percent, compatible ? previous.percent : 0),
    ...(location ? { location } : {}),
    ...(furthestLocation ? { furthestLocation } : {}),
    ...(progress.completed || (compatible && previous.completed)
      ? { completed: true }
      : {}),
  };
  next[id] = saved;
  try {
    localStorage.setItem(LITERATURE_PROGRESS_KEY, JSON.stringify(next));
    // The write includes pending entries from every reader, not just this id.
    pendingProgress.clear();
  } catch (error) {
    if (!pendingProgress.has(id))
      recordDiagnostic("warn", "literature.progress.persist", error);
    pendingProgress.set(id, saved);
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  return saved;
}

export function removeLiteratureProgress(id: string): void {
  if (typeof window === "undefined") return;
  const current = readMapFrom(LITERATURE_PROGRESS_KEY);
  const legacy = readMapFrom(LEGACY_PROGRESS_KEY);
  const hadCurrent = Object.hasOwn(current, id);
  const hadLegacy = Object.hasOwn(legacy, id);
  if (!hadCurrent && !hadLegacy && !pendingProgress.has(id)) return;

  if (hadCurrent) {
    delete current[id];
    try {
      localStorage.setItem(LITERATURE_PROGRESS_KEY, JSON.stringify(current));
    } catch {
      // Ignore quota or restricted storage write failures.
    }
  }
  if (hadLegacy) {
    delete legacy[id];
    try {
      localStorage.setItem(LEGACY_PROGRESS_KEY, JSON.stringify(legacy));
    } catch {
      // Ignore quota or restricted storage write failures.
    }
  }

  const pagePrefix = `gys-pdf-page:literature:${id}:`;
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(pagePrefix)) localStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage cleanup errors.
  }
  pendingProgress.delete(id);
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

export function subscribeLiteratureProgress(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handler = () => listener();
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}

export function getRecentLiteratureIds(limit = 12): string[] {
  return Object.entries(readLiteratureProgress())
    .sort(([, left], [, right]) =>
      right.lastOpenedAt.localeCompare(left.lastOpenedAt),
    )
    .slice(0, limit)
    .map(([id]) => id);
}

export function isResumeLocationValid(
  location: LiteratureLocation | undefined,
  resourceVersion: string,
  expectedPageCount?: number,
  storedResourceVersion?: string,
): boolean {
  if (
    !location ||
    (storedResourceVersion && storedResourceVersion !== resourceVersion)
  )
    return false;
  if (location.kind === "scroll") return true;
  return (
    location.page > 0 &&
    location.page <= location.totalPages &&
    (expectedPageCount === undefined || location.page <= expectedPageCount)
  );
}
