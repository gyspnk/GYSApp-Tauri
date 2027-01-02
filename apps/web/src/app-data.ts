import { resetHymnViewerMode } from "./hymn-view-mode.js";
import { clearDiagnostics, recordDiagnostic } from "./diagnostics.js";
import { clearPlatformStorage } from "./platform.js";
import { clearPendingLiteratureProgress } from "./literature-progress.js";

export async function clearAppData() {
  await Promise.all([
    import("./chords.js").then((module) => module.stopChordSynchronization()),
    import("./cloud-sync.js")
      .then((module) => module.resetCloudSyncSession())
      .catch((error: unknown) =>
        recordDiagnostic("warn", "storage.reset.cloud-sync", error),
      ),
    import("./egys.js")
      .then((module) => module.signOutEgys())
      .catch((error: unknown) =>
        recordDiagnostic("warn", "storage.reset.egys", error),
      ),
  ]);
  let resetError: unknown;
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("gys-") || key.startsWith("gys_"))
        localStorage.removeItem(key);
    }
  } catch (error) {
    resetError = error;
    recordDiagnostic("warn", "storage.reset.local", error);
  }
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith("gys-") || key.startsWith("gys_"))
        sessionStorage.removeItem(key);
    }
  } catch (error) {
    resetError ??= error;
    recordDiagnostic("warn", "storage.reset.session", error);
  }
  try {
    await clearPlatformStorage();
  } catch (error) {
    // A private browser or a native storage permission failure must be
    // surfaced to the action handler instead of being reported as success.
    resetError ??= error;
    recordDiagnostic("warn", "storage.reset", error);
  }
  if (resetError) throw resetError;
  clearDiagnostics();
  clearPendingLiteratureProgress();
  window.dispatchEvent(
    new CustomEvent("gys-cloud-sync-applied", { detail: { reason: "reset" } }),
  );
  window.dispatchEvent(new Event("gys-reminder-change"));
  window.dispatchEvent(new Event("gys-favorites-change"));
  window.dispatchEvent(new Event("gys-egys-profile-changed"));
  resetHymnViewerMode();
}
