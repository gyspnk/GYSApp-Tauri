import type { AccountProfile } from "@gys/contracts";

const SESSION_KEY = "gys-egys-session-v1";
export const EGYS_PROFILE_KEY = "gys-egys-profile-v1";
const PROFILE_CHANGED = "gys-egys-profile-changed";

export type EgysSessionTrace = {
  userId: string;
  displayName?: string;
  branchCode?: string;
  branchName?: string;
  isMember?: boolean;
  firstLoginAt: string;
  lastSeenAt: string;
};

function readSession(): EgysSessionTrace | undefined {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { userId?: unknown }).userId === "string"
    )
      return parsed as EgysSessionTrace;
  } catch {
    // corrupt trace: start fresh
  }
  return undefined;
}

function writeSession(trace: EgysSessionTrace) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(trace));
  } catch {
    // storage quota must not break auth
  }
}

/**
 * Device-side login tracking: every successful profile read updates
 * `lastSeenAt`; a different account resets `firstLoginAt`. This powers the
 * settings screen's "login terakhir" indicator without storing tokens.
 */
export function trackEgysProfileSeen(
  profile: AccountProfile,
): EgysSessionTrace {
  const now = new Date().toISOString();
  const previous = readSession();
  if (previous && previous.userId === profile.id) {
    const next = {
      ...previous,
      ...(profile.displayName ? { displayName: profile.displayName } : {}),
      ...(profile.branchCode ? { branchCode: profile.branchCode } : {}),
      ...(profile.branchName ? { branchName: profile.branchName } : {}),
      ...(profile.isMember !== undefined ? { isMember: profile.isMember } : {}),
      lastSeenAt: now,
    };
    writeSession(next);
    return next;
  }
  const fresh: EgysSessionTrace = {
    userId: profile.id,
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    ...(profile.branchCode ? { branchCode: profile.branchCode } : {}),
    ...(profile.branchName ? { branchName: profile.branchName } : {}),
    ...(profile.isMember !== undefined ? { isMember: profile.isMember } : {}),
    firstLoginAt: now,
    lastSeenAt: now,
  };
  writeSession(fresh);
  return fresh;
}

export function readEgysSessionTrace(): EgysSessionTrace | undefined {
  return readSession();
}

export function clearEgysSessionTrace() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export function subscribeEgysProfile(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === EGYS_PROFILE_KEY || event.key === null) listener();
  };
  window.addEventListener(PROFILE_CHANGED, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PROFILE_CHANGED, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * The cache is written only after the schema validated the profile, so the
 * synchronous read checks the two required fields instead of pulling zod into
 * the first paint (B-24).
 */
function isCachedProfile(value: unknown): value is AccountProfile {
  if (!value || typeof value !== "object") return false;
  const profile = value as { id?: unknown; displayName?: unknown };
  return (
    typeof profile.id === "string" &&
    profile.id.length > 0 &&
    typeof profile.displayName === "string" &&
    profile.displayName.length > 0
  );
}

export function readCachedEgysProfile(): AccountProfile | undefined {
  try {
    const raw = localStorage.getItem(EGYS_PROFILE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return isCachedProfile(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function saveEgysProfile(profile: AccountProfile): void {
  try {
    localStorage.setItem(EGYS_PROFILE_KEY, JSON.stringify(profile));
    trackEgysProfileSeen(profile);
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event(PROFILE_CHANGED));
}

export function clearEgysProfile(): void {
  try {
    localStorage.removeItem(EGYS_PROFILE_KEY);
  } catch {
    // ignore
  }
  window.dispatchEvent(new Event(PROFILE_CHANGED));
}
