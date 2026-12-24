import { useState } from "react";
import { type PlatformFile } from "@gys/contracts";
import {
  decryptBackupV2,
  encryptBackupV2,
  importLegacyGysbk,
} from "@gys/domain";
import {
  collectPortableBackupSettings,
  restorePortableBackupSettings,
} from "./backup-settings.js";
import {
  checkFirebaseBackupStatus,
  readFirebaseBackupConfig,
  restoreFirebaseBackup,
  saveFirebaseBackupConfig,
  uploadFirebaseBackup,
  type FirebaseBackupConfig,
} from "./firebase-backup.js";
import { recordDiagnostic } from "./diagnostics.js";
import { translate, type Locale } from "./i18n.js";
import { createPlatformServices } from "./platform.js";

async function saveBackupFile(envelope: unknown): Promise<boolean> {
  return createPlatformServices().files.save({
    name: "gys-backup-" + new Date().toISOString().slice(0, 10) + ".gysbk",
    mimeType: "application/json",
    bytes: new TextEncoder().encode(JSON.stringify(envelope, null, 2)),
  });
}

const FIREBASE_COPY: Record<
  Locale,
  {
    modeFirebase: string;
    modeLocal: string;
    description: string;
    databaseUrl: string;
    backupSlot: string;
    authToken: string;
    optional: string;
    neverSynced: string;
    upload: string;
    restore: string;
    check: string;
    uploaded: string;
    failed: string;
    restoreFailed: string;
    found: string;
    empty: string;
  }
> = {
  id: {
    modeFirebase: "Firebase Cloud",
    modeLocal: "Berkas Lokal (.gysbk)",
    description:
      "Simpan dan pulihkan backup terenkripsi AES-GCM langsung ke Firebase Realtime Database Anda.",
    databaseUrl: "URL Firebase Realtime Database",
    backupSlot: "Nama slot backup",
    authToken: "Token autentikasi (opsional)",
    optional: "Opsional",
    neverSynced: "Belum pernah disinkronkan",
    upload: "Unggah ke Firebase",
    restore: "Pulihkan dari Firebase",
    check: "Cek status",
    uploaded: "Backup terenkripsi berhasil diunggah ke Firebase.",
    failed: "Gagal terhubung ke Firebase. Periksa URL atau aturan akses.",
    restoreFailed:
      "Gagal memulihkan dari Firebase. Periksa slot atau kata sandi.",
    found: "Backup Firebase ditemukan dan siap dipulihkan.",
    empty: "Belum ada backup di slot Firebase ini.",
  },
  en: {
    modeFirebase: "Firebase Cloud",
    modeLocal: "Local File (.gysbk)",
    description:
      "Save and restore AES-GCM encrypted backups directly to your Firebase Realtime Database.",
    databaseUrl: "Firebase Realtime Database URL",
    backupSlot: "Backup slot name",
    authToken: "Auth token (optional)",
    optional: "Optional",
    neverSynced: "Not synced yet",
    upload: "Upload to Firebase",
    restore: "Restore from Firebase",
    check: "Check status",
    uploaded: "Encrypted backup uploaded to Firebase.",
    failed: "Could not reach Firebase. Check the URL or database rules.",
    restoreFailed:
      "Could not restore from Firebase. Check the slot or password.",
    found: "Firebase backup found and ready to restore.",
    empty: "No backup exists in this Firebase slot yet.",
  },
  zh: {
    modeFirebase: "Firebase 云端备份",
    modeLocal: "本地文件 (.gysbk)",
    description:
      "将 AES-GCM 加密备份直接保存到您的 Firebase Realtime Database 并随时恢复。",
    databaseUrl: "Firebase Realtime Database 地址",
    backupSlot: "备份槽位名称",
    authToken: "认证令牌（可选）",
    optional: "可选",
    neverSynced: "尚未同步",
    upload: "上传到 Firebase",
    restore: "从 Firebase 恢复",
    check: "检查状态",
    uploaded: "加密备份已上传至 Firebase。",
    failed: "无法连接 Firebase，请检查地址或访问规则。",
    restoreFailed: "无法从 Firebase 恢复，请检查槽位或密码。",
    found: "已找到 Firebase 备份，可立即恢复。",
    empty: "此 Firebase 槽位尚无备份。",
  },
};

function formatSyncTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return FIREBASE_COPY[locale].neverSynced;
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
  const [backupPassword, setBackupPassword] = useState("");
  const [backupFile, setBackupFile] = useState<PlatformFile>();
  const [busy, setBusy] = useState(false);
  const [fbConfig, setFbConfig] = useState<FirebaseBackupConfig>(() =>
    readFirebaseBackupConfig(),
  );

  const persistFirebase = (next: FirebaseBackupConfig) => {
    setFbConfig(next);
    try {
      const saved = saveFirebaseBackupConfig(next);
      onConfigChange?.(Boolean(saved.databaseUrl));
    } catch {
      // Allow partial URL input while typing; validated on submit.
    }
  };

  const handleFirebaseUpload = async () => {
    if (backupPassword.length < 8) {
      show(translate(locale, "more.backupPasswordTooShort"));
      return;
    }
    setBusy(true);
    try {
      const saved = saveFirebaseBackupConfig(fbConfig);
      const result = await uploadFirebaseBackup(saved, backupPassword);
      setFbConfig({ ...saved, lastSyncedAt: result.updatedAt });
      onConfigChange?.(true);
      setBackupPassword("");
      show(FIREBASE_COPY[locale].uploaded);
    } catch (error) {
      recordDiagnostic("warn", "backup.firebase.upload", error);
      show(FIREBASE_COPY[locale].failed);
    } finally {
      setBusy(false);
    }
  };

  const handleFirebaseRestore = async () => {
    if (backupPassword.length < 8) {
      show(translate(locale, "more.backupPasswordRequired"));
      return;
    }
    setBusy(true);
    try {
      const saved = saveFirebaseBackupConfig(fbConfig);
      const result = await restoreFirebaseBackup(saved, backupPassword);
      setFbConfig({
        ...saved,
        ...(result.updatedAt ? { lastSyncedAt: result.updatedAt } : {}),
      });
      setBackupPassword("");
      show(translate(locale, "more.backupRestored"));
    } catch (error) {
      recordDiagnostic("warn", "backup.firebase.restore", error);
      show(FIREBASE_COPY[locale].restoreFailed);
    } finally {
      setBusy(false);
    }
  };

  const handleFirebaseCheck = async () => {
    setBusy(true);
    try {
      const saved = saveFirebaseBackupConfig(fbConfig);
      const status = await checkFirebaseBackupStatus(saved);
      if (status.exists && status.updatedAt) {
        const updated = saveFirebaseBackupConfig({
          ...saved,
          lastSyncedAt: status.updatedAt,
        });
        setFbConfig(updated);
        onConfigChange?.(true);
        show(FIREBASE_COPY[locale].found);
      } else {
        show(FIREBASE_COPY[locale].empty);
      }
    } catch (error) {
      recordDiagnostic("warn", "backup.firebase.check", error);
      show(FIREBASE_COPY[locale].failed);
    } finally {
      setBusy(false);
    }
  };

  const exportBackup = async () => {
    if (backupPassword.length < 8) {
      show(translate(locale, "more.backupPasswordTooShort"));
      return;
    }
    setBusy(true);
    try {
      const envelope = await encryptBackupV2(
        { settings: collectPortableBackupSettings() },
        backupPassword,
        { appVersion: "0.1.0", domains: ["settings"] },
      );
      const saved = await saveBackupFile(envelope);
      if (!saved) return;
      setBackupPassword("");
      show(translate(locale, "more.backupExported"));
    } catch (error) {
      recordDiagnostic("warn", "backup.export", error);
      show(translate(locale, "more.backupExportFailed"));
    } finally {
      setBusy(false);
    }
  };

  const chooseBackupFile = async () => {
    try {
      const files = await createPlatformServices().files.open({
        accept: [".gysbk", ".json"],
      });
      if (files?.[0]) setBackupFile(files[0]);
    } catch (error) {
      recordDiagnostic("warn", "backup.file.open", error);
      show(translate(locale, "more.backupFileError"));
    }
  };

  const importBackup = async () => {
    if (!backupFile) {
      show(translate(locale, "more.chooseBackupFile"));
      return;
    }
    setBusy(true);
    const backupText = new TextDecoder().decode(backupFile.bytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(backupText);
    } catch {
      parsed = undefined;
    }
    try {
      if (
        parsed &&
        typeof parsed === "object" &&
        "version" in parsed &&
        (parsed as { version?: unknown }).version === 2
      ) {
        if (backupPassword.length < 8) {
          show(translate(locale, "more.backupPasswordRequired"));
          return;
        }
        const data = await decryptBackupV2(
          parsed as Parameters<typeof decryptBackupV2>[0],
          backupPassword,
        );
        restorePortableBackupSettings(data.settings);
        setBackupPassword("");
        setBackupFile(undefined);
        show(translate(locale, "more.backupRestored"));
        return;
      }
      const legacy = await importLegacyGysbk(backupFile.bytes);
      if (legacy.settings !== undefined) {
        restorePortableBackupSettings(legacy.settings);
      }
      localStorage.setItem("gys-legacy-import-v1", JSON.stringify(legacy));
      setBackupPassword("");
      setBackupFile(undefined);
      show(translate(locale, "more.legacyImported"));
    } catch (error) {
      recordDiagnostic("warn", "backup.import", error);
      show(translate(locale, "more.invalidBackup"));
    } finally {
      setBusy(false);
    }
  };

  const hasFirebaseUrl = Boolean(fbConfig.databaseUrl.trim());

  return (
    <section
      className="more-card utility-panel backup-inline"
      aria-label={translate(locale, "more.backupPanel")}
    >
      <div className="more-card-heading">
        <div>
          <h2>{translate(locale, "more.encryptedBackup")}</h2>
        </div>
        <span className="sr-only">
          {translate(locale, "more.backupImport")}
        </span>
      </div>
      <p>{translate(locale, "more.backupDescription")}</p>

      <label className="search-field">
        <span>{translate(locale, "more.backupPassword")}</span>
        <input
          type="password"
          value={backupPassword}
          onChange={(event) => setBackupPassword(event.target.value)}
          minLength={8}
          autoComplete="new-password"
        />
      </label>

      <div className="backup-subpanel">
        <div className="backup-subpanel-head">
          <strong>{FIREBASE_COPY[locale].modeFirebase}</strong>
          <span className="backup-cloud-status">
            {formatSyncTime(fbConfig.lastSyncedAt, locale)}
          </span>
        </div>
        <p>{FIREBASE_COPY[locale].description}</p>
        <div className="backup-field-grid">
          <label className="search-field">
            <span>{FIREBASE_COPY[locale].databaseUrl}</span>
            <input
              type="url"
              placeholder="https://your-project-default-rtdb.firebasedatabase.app"
              value={fbConfig.databaseUrl}
              onChange={(event) =>
                persistFirebase({
                  ...fbConfig,
                  databaseUrl: event.target.value,
                })
              }
              autoComplete="url"
            />
          </label>
          <label className="search-field">
            <span>{FIREBASE_COPY[locale].backupSlot}</span>
            <input
              type="text"
              placeholder="default"
              value={fbConfig.backupKey}
              onChange={(event) =>
                persistFirebase({
                  ...fbConfig,
                  backupKey: event.target.value,
                })
              }
            />
          </label>
          <label className="search-field">
            <span>{FIREBASE_COPY[locale].authToken}</span>
            <input
              type="password"
              placeholder={FIREBASE_COPY[locale].optional}
              value={fbConfig.authToken ?? ""}
              onChange={(event) =>
                persistFirebase({
                  ...fbConfig,
                  authToken: event.target.value,
                })
              }
              autoComplete="off"
            />
          </label>
        </div>
        <div className="utility-actions">
          <button
            className="primary-button"
            type="button"
            disabled={busy || !hasFirebaseUrl}
            onClick={() => void handleFirebaseUpload()}
          >
            {FIREBASE_COPY[locale].upload}
          </button>
          <button
            className="quiet-button"
            type="button"
            disabled={busy || !hasFirebaseUrl}
            onClick={() => void handleFirebaseRestore()}
          >
            {FIREBASE_COPY[locale].restore}
          </button>
          <button
            className="quiet-button"
            type="button"
            disabled={busy || !hasFirebaseUrl}
            onClick={() => void handleFirebaseCheck()}
          >
            {FIREBASE_COPY[locale].check}
          </button>
        </div>
      </div>

      <div className="backup-subpanel">
        <div className="backup-subpanel-head">
          <strong>{FIREBASE_COPY[locale].modeLocal}</strong>
        </div>
        <div className="utility-actions">
          <button
            className="primary-button"
            type="button"
            disabled={busy}
            onClick={() => void exportBackup()}
          >
            {translate(locale, "more.exportBackup")}
          </button>
          <button
            className="quiet-button"
            type="button"
            disabled={busy}
            onClick={() => void chooseBackupFile()}
          >
            {backupFile?.name ?? translate(locale, "more.chooseFile")}
          </button>
          <button
            className="quiet-button"
            type="button"
            onClick={() => void importBackup()}
            disabled={busy || !backupFile}
          >
            {translate(locale, "more.import")}
          </button>
        </div>
      </div>
    </section>
  );
}
