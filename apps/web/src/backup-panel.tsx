import { useState, useSyncExternalStore } from "react";
import {
  getCloudSyncSnapshot,
  readCloudSyncConfig,
  saveCloudSyncConfig,
  subscribeCloudSync,
  syncCloudNow,
  type CloudSyncConfig,
} from "./firebase-backup.js";
import { type Locale } from "./i18n.js";

const CLOUD_SYNC_COPY: Record<
  Locale,
  {
    title: string;
    description: string;
    enabledLabel: string;
    databaseUrl: string;
    syncSlot: string;
    authToken: string;
    optional: string;
    neverSynced: string;
    syncing: string;
    syncNow: string;
    syncedToast: string;
    failedToast: string;
    notConfigured: string;
  }
> = {
  id: {
    title: "Sinkronisasi Cloud Otomatis",
    description:
      "Catatan Alkitab, penanda, sorotan, playlist Kidung, dan preferensi disinkronkan otomatis ke Firebase tanpa backup manual.",
    enabledLabel: "Aktifkan sinkronisasi otomatis",
    databaseUrl: "URL Firebase Realtime Database",
    syncSlot: "ID Sinkronisasi (otomatis dari akun e-GYS)",
    authToken: "Token autentikasi (opsional)",
    optional: "Opsional",
    neverSynced: "Belum tersinkron",
    syncing: "Menyinkronkan…",
    syncNow: "Sinkronkan Sekarang",
    syncedToast: "Data berhasil disinkronkan dengan Firebase.",
    failedToast:
      "Sinkronisasi Firebase gagal. Periksa URL database atau aturan akses.",
    notConfigured: "Masukkan URL Firebase Realtime Database untuk mengaktifkan.",
  },
  en: {
    title: "Automatic Cloud Sync",
    description:
      "Bible notes, bookmarks, highlights, hymn playlists, and preferences sync automatically to Firebase without manual backups.",
    enabledLabel: "Enable automatic cloud sync",
    databaseUrl: "Firebase Realtime Database URL",
    syncSlot: "Sync ID (auto-filled from e-GYS account)",
    authToken: "Auth token (optional)",
    optional: "Optional",
    neverSynced: "Not synced yet",
    syncing: "Syncing…",
    syncNow: "Sync Now",
    syncedToast: "Data synced with Firebase.",
    failedToast: "Firebase sync failed. Check the database URL or rules.",
    notConfigured: "Enter your Firebase Realtime Database URL to enable sync.",
  },
  zh: {
    title: "自动云端同步",
    description:
      "圣经笔记、书签、高亮、诗歌播放列表和偏好设置会自动同步到 Firebase，无需手动备份。",
    enabledLabel: "启用自动云端同步",
    databaseUrl: "Firebase Realtime Database 地址",
    syncSlot: "同步 ID（自动使用 e-GYS 账号）",
    authToken: "认证令牌（可选）",
    optional: "可选",
    neverSynced: "尚未同步",
    syncing: "正在同步…",
    syncNow: "立即同步",
    syncedToast: "数据已与 Firebase 同步。",
    failedToast: "Firebase 同步失败，请检查数据库地址或访问规则。",
    notConfigured: "请输入 Firebase Realtime Database 地址以启用同步。",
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

export function BackupPanel({
  locale,
  show,
  onConfigChange,
}: {
  locale: Locale;
  show: (message: string) => void;
  onConfigChange?: (configured: boolean) => void;
}) {
  const copy = CLOUD_SYNC_COPY[locale];
  const [config, setConfig] = useState<CloudSyncConfig>(() =>
    readCloudSyncConfig(),
  );
  const live = useSyncExternalStore(
    subscribeCloudSync,
    getCloudSyncSnapshot,
    getCloudSyncSnapshot,
  );

  const persist = (next: CloudSyncConfig) => {
    setConfig(next);
    try {
      const saved = saveCloudSyncConfig(next);
      onConfigChange?.(Boolean(saved.databaseUrl && saved.enabled));
    } catch {
      // Allow partial typing before URL validation on sync.
    }
  };

  const handleSyncNow = async () => {
    if (!config.databaseUrl.trim()) {
      show(copy.notConfigured);
      return;
    }
    try {
      const saved = saveCloudSyncConfig({ ...config, enabled: true });
      const result = await syncCloudNow({ config: saved, forcePush: true });
      if (result.status === "synced") {
        setConfig(readCloudSyncConfig());
        onConfigChange?.(true);
        show(copy.syncedToast);
      } else {
        show(copy.failedToast);
      }
    } catch {
      show(copy.failedToast);
    }
  };

  const hasUrl = Boolean(config.databaseUrl.trim());
  const busy = live.status === "syncing";
  const lastSynced = live.lastSyncedAt ?? config.lastSyncedAt;

  return (
    <section
      className="more-card utility-panel backup-inline"
      aria-label={copy.title}
    >
      <div className="more-card-heading">
        <div>
          <h2>{copy.title}</h2>
        </div>
        <span className="backup-cloud-status" aria-live="polite">
          {busy ? copy.syncing : formatSyncTime(lastSynced, locale)}
        </span>
      </div>
      <p>{copy.description}</p>

      <div className="backup-subpanel">
        <div className="backup-subpanel-head">
          <label className="backup-subpanel-head">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(event) => {
                const next = { ...config, enabled: event.target.checked };
                persist(next);
                if (event.target.checked && hasUrl) void syncCloudNow();
              }}
            />
            <strong>{copy.enabledLabel}</strong>
          </label>
        </div>

        <div className="backup-field-grid">
          <label className="search-field">
            <span>{copy.databaseUrl}</span>
            <input
              type="url"
              placeholder="https://gysapp-tauri-default-rtdb.asia-southeast1.firebasedatabase.app"
              value={config.databaseUrl}
              onChange={(event) =>
                persist({ ...config, databaseUrl: event.target.value })
              }
              autoComplete="url"
            />
          </label>
          <label className="search-field">
            <span>{copy.syncSlot}</span>
            <input
              type="text"
              placeholder="default"
              value={config.syncKey}
              onChange={(event) =>
                persist({ ...config, syncKey: event.target.value })
              }
            />
          </label>
          <label className="search-field">
            <span>{copy.authToken}</span>
            <input
              type="password"
              placeholder={copy.optional}
              value={config.authToken ?? ""}
              onChange={(event) =>
                persist({ ...config, authToken: event.target.value })
              }
              autoComplete="off"
            />
          </label>
        </div>

        <div className="utility-actions">
          <button
            className="primary-button"
            type="button"
            disabled={busy || !hasUrl}
            onClick={() => void handleSyncNow()}
          >
            {busy ? copy.syncing : copy.syncNow}
          </button>
        </div>
      </div>
    </section>
  );
}
