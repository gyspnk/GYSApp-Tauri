import { useSyncExternalStore } from "react";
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
import type { Locale } from "./i18n.js";

const CLOUD_SYNC_COPY: Record<
  Locale,
  {
    title: string;
    description: string;
    signIn: string;
    openInBrowser: string;
    autoSyncOn: string;
    autoSyncOff: string;
    syncNow: string;
    signOut: string;
    live: string;
    paused: string;
    syncing: string;
    signedOut: string;
    neverSynced: string;
    syncedToast: string;
    failedToast: string;
    signedOutToast: string;
    pausedToast: string;
    resumedToast: string;
  }
> = {
  id: {
    title: "Sinkronisasi Cloud Langsung",
    description:
      "Catatan Alkitab, penanda, sorotan, playlist Kidung, dan preferensi disinkronkan langsung (real-time) lewat Firebase Firestore dengan akun Google.",
    signIn: "Masuk dengan Google",
    openInBrowser: "Open in Browser to Sign In",
    autoSyncOn: "Sinkronisasi otomatis: Aktif",
    autoSyncOff: "Sinkronisasi otomatis: Dijeda",
    syncNow: "Sinkronkan Sekarang",
    signOut: "Keluar",
    live: "Live",
    paused: "Dijeda",
    syncing: "Menyinkronkan…",
    signedOut: "Belum terhubung",
    neverSynced: "Belum tersinkron",
    syncedToast: "Data tersinkron dengan Firestore.",
    failedToast: "Sinkronisasi Firestore gagal. Coba lagi nanti.",
    signedOutToast: "Akun Google Cloud Sync diputuskan.",
    pausedToast: "Sinkronisasi otomatis dijeda.",
    resumedToast: "Sinkronisasi otomatis diaktifkan kembali.",
  },
  en: {
    title: "Live Cloud Sync",
    description:
      "Bible notes, bookmarks, highlights, hymn playlists, and preferences sync in real time through Firebase Firestore using your Google account.",
    signIn: "Sign in with Google",
    openInBrowser: "Open in Browser to Sign In",
    autoSyncOn: "Auto-sync: On",
    autoSyncOff: "Auto-sync: Paused",
    syncNow: "Sync Now",
    signOut: "Sign out",
    live: "Live",
    paused: "Paused",
    syncing: "Syncing…",
    signedOut: "Not connected",
    neverSynced: "Not synced yet",
    syncedToast: "Data synced with Firestore.",
    failedToast: "Firestore sync failed. Please try again.",
    signedOutToast: "Disconnected Cloud Sync Google account.",
    pausedToast: "Automatic cloud sync paused.",
    resumedToast: "Automatic cloud sync resumed.",
  },
  zh: {
    title: "实时云端同步",
    description:
      "圣经笔记、书签、高亮、诗歌播放列表和偏好设置会通过 Firebase Firestore 与您的 Google 账号实时同步。",
    signIn: "使用 Google 登录",
    openInBrowser: "Open in Browser to Sign In",
    autoSyncOn: "自动同步：已开启",
    autoSyncOff: "自动同步：已暂停",
    syncNow: "立即同步",
    signOut: "退出",
    live: "实时",
    paused: "已暂停",
    syncing: "正在同步…",
    signedOut: "未连接",
    neverSynced: "尚未同步",
    syncedToast: "数据已与 Firestore 同步。",
    failedToast: "Firestore 同步失败，请稍后重试。",
    signedOutToast: "已断开云端同步的 Google 账号。",
    pausedToast: "已暂停自动云端同步。",
    resumedToast: "已恢复自动云端同步。",
  },
};

function formatSyncTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return CLOUD_SYNC_COPY[locale].neverSynced;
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
  const copy = CLOUD_SYNC_COPY[locale];
  const live = useSyncExternalStore(
    subscribeCloudSync,
    getCloudSyncSnapshot,
    getCloudSyncSnapshot,
  );

  const busy = live.status === "syncing";
  const embedded = isEmbeddedPreview();
  const showOpenInBrowser = embedded || Boolean(live.needsBrowserSignIn);

  const statusLabel = !live.user
    ? copy.signedOut
    : busy
      ? copy.syncing
      : live.status === "live"
        ? `${copy.live} · ${formatSyncTime(live.lastSyncedAt, locale)}`
        : live.enabled
          ? formatSyncTime(live.lastSyncedAt, locale)
          : copy.paused;

  const handleSignIn = async () => {
    const result = await signInCloudSyncWithGoogle();
    if (result.status === "error") {
      show(copy.failedToast);
    }
  };

  const handleToggleAutoSync = async () => {
    const nextEnabled = !live.enabled;
    await setCloudSyncEnabled(nextEnabled);
    show(nextEnabled ? copy.resumedToast : copy.pausedToast);
  };

  const handleSyncNow = async () => {
    const result = await syncCloudNow({ forcePush: true });
    if (result.status === "live") {
      show(copy.syncedToast);
    } else if (result.status === "error") {
      show(copy.failedToast);
    }
  };

  const handleSignOut = async () => {
    await signOutCloudSync();
    show(copy.signedOutToast);
  };

  return (
    <section
      className="more-card utility-panel cloud-sync-inline"
      aria-label={copy.title}
    >
      <div className="more-card-heading">
        <div>
          <h2>{copy.title}</h2>
        </div>
        <span className="cloud-sync-status" aria-live="polite">
          {statusLabel}
        </span>
      </div>
      <p>{copy.description}</p>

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
                onClick={() => void handleSignIn()}
              >
                {copy.signIn}
              </button>
              {showOpenInBrowser && (
                <a
                  className="secondary-button"
                  href={getStandaloneSignInUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {copy.openInBrowser}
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
                {live.enabled ? copy.autoSyncOn : copy.autoSyncOff}
              </button>
              <button
                className="primary-button"
                type="button"
                disabled={busy}
                onClick={() => void handleSyncNow()}
              >
                {busy ? copy.syncing : copy.syncNow}
              </button>
              <button
                className="quiet-button"
                type="button"
                onClick={() => void handleSignOut()}
              >
                {copy.signOut}
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
