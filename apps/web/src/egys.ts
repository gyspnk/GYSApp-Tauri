import type { AccountProfile } from "@gys/contracts";
import { loadContracts } from "./contracts-schemas.js";
import { recordDiagnostic } from "./diagnostics.js";
import {
  getNativeEgysToken,
  removeNativeEgysToken,
} from "./native-platform.js";
import { isTauriShell } from "./tauri-detect.js";
import {
  clearEgysProfile,
  clearEgysSessionTrace,
  EGYS_PROFILE_KEY,
  readCachedEgysProfile,
  readEgysSessionTrace,
  saveEgysProfile,
  subscribeEgysProfile,
  trackEgysProfileSeen,
  type EgysSessionTrace,
} from "./egys-cache.js";
export {
  clearEgysProfile,
  clearEgysSessionTrace,
  EGYS_PROFILE_KEY,
  readCachedEgysProfile,
  readEgysSessionTrace,
  saveEgysProfile,
  subscribeEgysProfile,
  trackEgysProfileSeen,
  type EgysSessionTrace,
};

function apiUrl(path: string): string {
  const base = import.meta.env.VITE_BFF_BASE_URL?.trim();
  return base
    ? `${base.replace(/\/$/, "")}${path}`
    : `${import.meta.env.BASE_URL.replace(/\/$/, "")}${path}`;
}

/**
 * A sign-in round trip to the provider outlives a plain data fetch: e-GYS
 * answers the WhatsApp start/confirm calls after its own upstream round trip,
 * which regularly passes eight seconds. Twenty seconds keeps the deadline
 * visible (the countdown owns 120 s) without letting a dead request hang.
 */
export const EGYS_LOGIN_TIMEOUT_MS = 20_000;

/** Abort with a reason so a timeout reads as a sentence, not "signal is aborted without reason". */
function abortReason(seconds: number): DOMException {
  return new DOMException(
    `e-GYS tidak menjawab dalam ${seconds} detik.`,
    "TimeoutError",
  );
}

/**
 * The provider's own failures arrive as provider JSON, but a timeout or a lost
 * connection surfaces as a DOMException whose message is browser-internal. Any
 * message that reaches the account panel goes through here first.
 */
export function describeEgysError(error: unknown): string {
  if (error instanceof DOMException || error instanceof Error) {
    const message = error.message ?? "";
    // Route wording from the BFF comes first: it names the failed step and the
    // provider detail in parentheses is what support reads.
    const detail = message.match(/\(e-GYS [^)]*\)/)?.[0] ?? "";
    if (/whatsapp login is unavailable/i.test(message))
      return `Login WhatsApp sedang tidak tersedia. Coba lagi sebentar lagi.${detail ? ` ${detail}` : ""}`;
    if (/whatsapp code could not be verified/i.test(message))
      return `Kode WhatsApp tidak dapat diverifikasi.${detail ? ` ${detail}` : ""}`;
    if (error.name === "TimeoutError" || /timed? ?out/i.test(message))
      return "e-GYS tidak menjawab tepat waktu. Periksa koneksi lalu coba lagi.";
    if (error.name === "AbortError" || /aborted without reason/i.test(message))
      return "Permintaan ke e-GYS dibatalkan sebelum selesai. Coba lagi.";
    if (
      /failed to fetch|networkerror|load failed|network request failed/i.test(
        message,
      )
    )
      return "Tidak dapat menghubungi server e-GYS. Periksa koneksi lalu coba lagi.";
    if (message.trim()) return message;
  }
  return "Login e-GYS belum berhasil. Coba lagi.";
}

async function request(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 8_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(abortReason(Math.round(timeoutMs / 1000))),
    timeoutMs,
  );
  const parent = init.signal;
  const abort = () =>
    controller.abort(new DOMException("Permintaan dibatalkan.", "AbortError"));
  if (parent?.aborted) abort();
  else parent?.addEventListener("abort", abort, { once: true });
  const headers = new Headers(init.headers);
  // Tauri webviews do not always emit browser Fetch Metadata headers. The
  // BFF accepts this explicit marker for native cookie-authenticated
  // mutations, while the browser path remains protected by Origin checks.
  if (isTauriShell()) headers.set("x-gys-client", "native");
  if (isTauriShell() && !headers.has("authorization")) {
    try {
      const token = await getNativeEgysToken();
      if (token) headers.set("authorization", `Bearer ${token}`);
    } catch (error) {
      recordDiagnostic("warn", "egys.native-token.read", error);
    }
  }
  try {
    return await fetch(input, {
      ...init,
      headers,
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timer);
    parent?.removeEventListener("abort", abort);
  }
}

export async function getEgysProfile(
  signal?: AbortSignal,
): Promise<AccountProfile | undefined> {
  const response = await request(apiUrl("/api/v1/account/profile"), {
    credentials: "include",
    ...(signal ? { signal } : {}),
    cache: "no-store",
  });
  if (response.status === 401 || response.status === 404) return undefined;
  if (!response.ok) {
    const failure = new Error(`e-GYS profile failed: ${response.status}`);
    recordDiagnostic("error", "egys.profile", failure);
    throw failure;
  }
  const body = (await response.json()) as { profile?: unknown };
  if (!body.profile) return undefined;
  const { AccountProfileSchema } = await loadContracts();
  return AccountProfileSchema.parse(body.profile);
}

export async function signInEgysWithGoogle(credential: string): Promise<void> {
  if (!credential.trim()) throw new Error("Google credential is empty");
  const response = await request(apiUrl("/api/v1/auth/egys/google"), {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential }),
  });
  const body = (await response.json().catch(() => undefined)) as
    { ok?: unknown; error?: { message?: unknown } } | undefined;
  if (!response.ok || body?.ok !== true) {
    const message =
      typeof body?.error?.message === "string" && body.error.message.trim()
        ? body.error.message.trim()
        : `e-GYS Google login failed: ${response.status}`;
    const failure = new Error(message);
    recordDiagnostic("error", "egys.google-login", failure);
    throw failure;
  }
}

export async function signOutEgys(): Promise<void> {
  try {
    await request(apiUrl("/api/v1/auth/logout"), {
      method: "POST",
      credentials: "include",
    });
  } catch (error) {
    recordDiagnostic("warn", "egys.logout", error);
  } finally {
    if (isTauriShell()) {
      try {
        await removeNativeEgysToken();
      } catch (error) {
        recordDiagnostic("warn", "egys.native-token.remove", error);
      }
    }
    clearEgysSessionTrace();
    clearEgysProfile();
  }
}

export async function requestEgysProvider<T>(
  provider: string,
  data: object = {},
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<T> {
  const response = await request(
    apiUrl(`/api/v1/auth/egys/${provider}`),
    {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
      ...(signal ? { signal } : {}),
    },
    timeoutMs,
  );
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? (body as { error?: { message?: string } }).error?.message
        : undefined;
    throw new Error(message || "Login e-GYS belum berhasil");
  }
  return body as T;
}

export function egysWhatsAppTrackingUrl(reference?: string): string {
  const url = new URL(
    apiUrl("/api/v1/auth/egys/whatsapp/track"),
    window.location.href,
  );
  // The cookie may not survive a cross-site request in every browser, so the
  // reference also travels in the query; the worker still prefers the cookie.
  if (reference) url.searchParams.set("reference", reference);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
