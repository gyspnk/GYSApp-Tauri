import { useState, useSyncExternalStore } from "react";
import {
  getCloudSyncSnapshot,
  getStandaloneSignInUrl,
  isEmbeddedPreview,
  setCloudSyncEnabled,
  signInCloudSyncWithGoogle,
  signOutCloudSync,
  subscribeCloudSync,
  syncCloudNow,
} from "./cloud-sync.js";
import { translate, type Locale } from "./i18n.js";

function formatSyncTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return translate(locale, "cloudSync.neverSynced");
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(
    locale === "zh" ? "zh-CN" : locale === "en" ? "en-US" : "id-ID",
    { dateStyle: "medium", timeStyle: "short" },
  ).format(date);
}

export function CloudSyncPanel({
  locale,
  show,
}: {
  locale: Locale;
  show: (message: string) => void;
}) {
  const live = useSyncExternalStore(
    subscribeCloudSync,
    getCloudSyncSnapshot,
    getCloudSyncSnapshot,
  );

  const busy = live.status === "syncing";
  const embedded = isEmbeddedPreview();
  const showOpenInBrowser = embedded || Boolean(live.needsBrowserSignIn);

  const statusLabel = !live.user
    ? translate(locale, "cloudSync.signedOut")
    : busy
      ? translate(locale, "cloudSync.syncing")
      : live.status === "live"
        ? `${translate(locale, "cloudSync.live")} · ${formatSyncTime(live.lastSyncedAt, locale)}`
        : live.enabled
          ? formatSyncTime(live.lastSyncedAt, locale)
          : translate(locale, "cloudSync.paused");

  const [signingIn, setSigningIn] = useState(false);

  const handleSignIn = async () => {
    if (signingIn) return;
    setSigningIn(true);
    try {
      const result = await signInCloudSyncWithGoogle();
      if (result.status === "error") {
        show(translate(locale, "cloudSync.failedToast"));
      }
    } catch {
      show(translate(locale, "cloudSync.failedToast"));
    } finally {
      setSigningIn(false);
    }
  };

  const handleToggleAutoSync = async () => {
    const nextEnabled = !live.enabled;
    try {
      await setCloudSyncEnabled(nextEnabled);
      show(
        nextEnabled
          ? translate(locale, "cloudSync.resumedToast")
          : translate(locale, "cloudSync.pausedToast"),
      );
    } catch {
      show(translate(locale, "cloudSync.failedToast"));
    }
  };

  const handleSyncNow = async () => {
    try {
      const result = await syncCloudNow({ forcePush: true });
      if (result.status === "live") {
        show(translate(locale, "cloudSync.syncedToast"));
      } else if (result.status === "error") {
        show(translate(locale, "cloudSync.failedToast"));
      }
    } catch {
      show(translate(locale, "cloudSync.failedToast"));
    }
  };

  const handleSignOut = async () => {
    try {
      await signOutCloudSync();
      show(translate(locale, "cloudSync.signedOutToast"));
    } catch {
      show(translate(locale, "cloudSync.failedToast"));
    }
  };

  return (
    <section
      className="more-card utility-panel cloud-sync-inline"
      aria-label={translate(locale, "cloudSync.title")}
    >
      <div className="more-card-heading">
        <span className="cloud-sync-status" aria-live="polite">
          {statusLabel}
        </span>
      </div>
      <p>{translate(locale, "cloudSync.description")}</p>

      <div className="cloud-sync-subpanel">
        {live.user && (
          <div className="cloud-sync-head">
            <div className="cloud-sync-account">
              <strong>{live.user.displayName ?? live.user.email}</strong>
              {live.user.displayName && live.user.email && (
                <small>{live.user.email}</small>
              )}
            </div>
          </div>
        )}

        {live.status === "error" && live.error && (
          <p className="inline-error" role="alert">
            {live.error}
          </p>
        )}

        <div className="utility-actions">
          {!live.user ? (
            <>
              <button
                className="primary-button"
                type="button"
                disabled={signingIn}
                onClick={() => void handleSignIn()}
              >
                {translate(locale, "cloudSync.signIn")}
              </button>
              {showOpenInBrowser && (
                <a
                  className="secondary-button"
                  href={getStandaloneSignInUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {translate(locale, "cloudSync.openInBrowser")}
                </a>
              )}
            </>
          ) : (
            <>
              <button
                className="secondary-button"
                type="button"
                role="switch"
                aria-checked={live.enabled}
                onClick={() => void handleToggleAutoSync()}
              >
                {live.enabled
                  ? translate(locale, "cloudSync.autoSyncOn")
                  : translate(locale, "cloudSync.autoSyncOff")}
              </button>
              <button
                className="primary-button"
                type="button"
                disabled={busy}
                onClick={() => void handleSyncNow()}
              >
                {busy
                  ? translate(locale, "cloudSync.syncing")
                  : translate(locale, "cloudSync.syncNow")}
              </button>
              <button
                className="quiet-button"
                type="button"
                onClick={() => void handleSignOut()}
              >
                {translate(locale, "cloudSync.signOut")}
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
