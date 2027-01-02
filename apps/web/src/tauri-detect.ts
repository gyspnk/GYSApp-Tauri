/**
 * Lightweight Tauri shell detection kept separate from native-platform.ts so
 * startup and header components do not pull native storage/bridge adapters into
 * the initial entry bundle.
 */
export type TauriInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

type TauriGlobal = {
  __TAURI_INTERNALS__?: { invoke?: TauriInvoke };
  __TAURI__?: { invoke?: TauriInvoke };
};

export function getTauriInvoke(
  value: typeof globalThis = globalThis,
): TauriInvoke | undefined {
  const candidate = value as typeof globalThis & TauriGlobal;
  return candidate.__TAURI_INTERNALS__?.invoke ?? candidate.__TAURI__?.invoke;
}

/** True only inside a Tauri webview; Pages/PWA browsers use browser APIs. */
export function isTauriShell(value: typeof globalThis = globalThis): boolean {
  return Boolean(getTauriInvoke(value));
}
