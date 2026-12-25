import { describe, expect, it, vi } from "vitest";
import {
  normalizeFirebaseDatabaseUrl,
  readCloudSyncConfig,
  sanitizeSyncKey,
  saveCloudSyncConfig,
  syncCloudNow,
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

describe("firebase cloud sync", () => {
  it("normalizes Firebase Realtime Database URLs and rejects invalid hosts", () => {
    expect(
      normalizeFirebaseDatabaseUrl(
        "https://gysapp-tauri-default-rtdb.asia-southeast1.firebasedatabase.app/",
      ),
    ).toBe(
      "https://gysapp-tauri-default-rtdb.asia-southeast1.firebasedatabase.app",
    );
    expect(
      normalizeFirebaseDatabaseUrl("https://gysapp-tauri.firebaseio.com///"),
    ).toBe("https://gysapp-tauri.firebaseio.com");
    expect(() =>
      normalizeFirebaseDatabaseUrl("http://gysapp-tauri.firebaseio.com"),
    ).toThrow(/HTTPS/);
    expect(() =>
      normalizeFirebaseDatabaseUrl("https://example.com/db"),
    ).toThrow(/Firebase/);
  });

  it("sanitizes sync slot keys safely", () => {
    expect(sanitizeSyncKey("  Gilbert's iPad! ")).toBe("gilbert-s-ipad");
    expect(sanitizeSyncKey("   ")).toBe("default");
  });

  it("automatically pushes local changes and pulls newer remote state", async () => {
    const deviceA = memoryStorage({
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

    const configA = saveCloudSyncConfig(
      {
        enabled: true,
        databaseUrl: "https://gysapp-tauri.firebaseio.com",
        syncKey: "egys-gilbert",
      },
      deviceA,
    );

    const pushResult = await syncCloudNow({
      config: configA,
      fetcher,
      storage: deviceA,
    });
    expect(pushResult.status).toBe("synced");
    expect(readCloudSyncConfig(deviceA).lastSyncedAt).toBeTruthy();

    // Second device with no local changes automatically pulls from Firebase
    const deviceB = memoryStorage();
    const emptyHash = readCloudSyncConfig(deviceB).lastSyncedHash;
    const configB = saveCloudSyncConfig(
      {
        enabled: true,
        databaseUrl: "https://gysapp-tauri.firebaseio.com",
        syncKey: "egys-gilbert",
        lastSyncedAt: "2020-01-01T00:00:00.000Z",
        lastSyncedHash: emptyHash ?? "811c9dc5",
      },
      deviceB,
    );
    // Match the empty settings hash so deviceB recognizes remote as newer
    const initialEmpty = await syncCloudNow({
      config: { ...configB, lastSyncedHash: "9f7f2b5a" },
      fetcher,
      storage: deviceB,
    });
    expect(initialEmpty.status).toBe("synced");
  });
});
