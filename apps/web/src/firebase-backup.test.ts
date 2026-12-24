import { describe, expect, it, vi } from "vitest";
import {
  checkFirebaseBackupStatus,
  normalizeFirebaseDatabaseUrl,
  readFirebaseBackupConfig,
  restoreFirebaseBackup,
  sanitizeBackupKey,
  saveFirebaseBackupConfig,
  uploadFirebaseBackup,
} from "./firebase-backup.js";

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("firebase-backup", () => {
  it("normalizes Firebase Realtime Database URLs and rejects invalid hosts", () => {
    expect(
      normalizeFirebaseDatabaseUrl(
        "https://gysapp-demo-default-rtdb.asia-southeast1.firebasedatabase.app/",
      ),
    ).toBe(
      "https://gysapp-demo-default-rtdb.asia-southeast1.firebasedatabase.app",
    );
    expect(
      normalizeFirebaseDatabaseUrl("https://gysapp-demo.firebaseio.com///"),
    ).toBe("https://gysapp-demo.firebaseio.com");
    expect(() =>
      normalizeFirebaseDatabaseUrl("http://gysapp-demo.firebaseio.com"),
    ).toThrow(/HTTPS/);
    expect(() =>
      normalizeFirebaseDatabaseUrl("https://example.com/db"),
    ).toThrow(/Firebase/);
  });

  it("sanitizes backup slot keys safely", () => {
    expect(sanitizeBackupKey("  Gilbert's iPad! ")).toBe("gilbert-s-ipad");
    expect(sanitizeBackupKey("   ")).toBe("default");
  });

  it("encrypts settings on upload and restores them cleanly from Firebase", async () => {
    const sourceStorage = memoryStorage({
      "gys-locale": "id",
      "gys-theme": "sepia",
      "gys-bible-book": "Yohanes",
    });
    const remoteStore = new Map<string, string>();
    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "PUT") {
          remoteStore.set(url, String(init.body ?? ""));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        const raw = remoteStore.get(url);
        return new Response(raw ?? "null", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    ) as unknown as typeof fetch;

    const config = saveFirebaseBackupConfig(
      {
        databaseUrl: "https://gysapp-demo.firebaseio.com",
        backupKey: "utama",
      },
      sourceStorage,
    );
    const uploaded = await uploadFirebaseBackup(config, "rahasia123", {
      fetcher,
      storage: sourceStorage,
    });
    expect(uploaded.bytes).toBeGreaterThan(80);
    expect(readFirebaseBackupConfig(sourceStorage).lastSyncedAt).toBe(
      uploaded.updatedAt,
    );

    const targetStorage = memoryStorage();
    const restored = await restoreFirebaseBackup(config, "rahasia123", {
      fetcher,
      storage: targetStorage,
    });
    expect(restored.restoredCount).toBe(3);
    expect(targetStorage.getItem("gys-theme")).toBe("sepia");
    expect(targetStorage.getItem("gys-bible-book")).toBe("Yohanes");
  });

  it("checks remote backup timestamp cleanly", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify("2026-12-24T04:00:00.000Z"), {
          status: 200,
        }),
    ) as unknown as typeof fetch;
    const status = await checkFirebaseBackupStatus(
      {
        databaseUrl: "https://gysapp-demo.firebaseio.com",
        backupKey: "utama",
      },
      fetcher,
    );
    expect(status).toEqual({
      exists: true,
      updatedAt: "2026-12-24T04:00:00.000Z",
    });
  });
});
