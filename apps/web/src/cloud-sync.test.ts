import { describe, expect, it } from "vitest";
import {
  computeSettingsHash,
  getStandaloneSignInUrl,
  readCloudSyncMeta,
  reconcileCloudSync,
  sanitizeSettingsForCloud,
  saveCloudSyncMeta,
  type RemoteCloudSyncDoc,
} from "./cloud-sync.js";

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

function remoteDoc(
  settings: Record<string, string>,
  updatedAtMs = 1_700_000_000_000,
): RemoteCloudSyncDoc {
  const sanitized = sanitizeSettingsForCloud(settings);
  return {
    settings: sanitized.settings,
    settingsHash: sanitized.settingsHash,
    updatedAtMs,
  };
}

describe("Firestore live cloud sync helpers", () => {
  it("computes deterministic lowercase hex hashes", () => {
    const a = computeSettingsHash({ "gys-locale": "id", "gys-theme": "sepia" });
    const b = computeSettingsHash({ "gys-theme": "sepia", "gys-locale": "id" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]+$/);
  });

  it("filters non-portable keys and enforces Firestore byte/key limits", () => {
    const oversized = "x".repeat(300_000);
    const result = sanitizeSettingsForCloud({
      "gys-locale": "id",
      "gys-live-v1-token": "secret",
      "gys-egys-session-v1": "private",
      "gys-bible-notes-v1": oversized,
    });

    expect(result.settings).toEqual({ "gys-locale": "id" });
    expect(result.settingsCount).toBe(1);
    expect(result.settingsHash).toMatch(/^[a-f0-9]+$/);
    expect(
      new TextEncoder().encode(result.settingsJson).byteLength,
    ).toBeLessThanOrEqual(262_144);
  });

  it("pulls cloud state on a brand-new empty device instead of overwriting", () => {
    const remote = remoteDoc({
      "gys-locale": "en",
      "gys-bible-book": "Yohanes",
    });

    const action = reconcileCloudSync({
      localSettings: {},
      remote,
      lastSyncedHash: undefined,
    });

    expect(action).toEqual({
      kind: "pull",
      settings: remote.settings,
      settingsHash: remote.settingsHash,
    });
  });

  it("merges without dropping local-only keys on first login with local data", () => {
    const remote = remoteDoc({
      "gys-locale": "en",
      "gys-theme": "dark",
    });

    const action = reconcileCloudSync({
      localSettings: {
        "gys-locale": "id",
        "gys-bible-book": "Kejadian",
      },
      remote,
      lastSyncedHash: undefined,
    });

    expect(action.kind).toBe("pull-and-push");
    if (action.kind === "pull-and-push") {
      expect(action.settings).toEqual({
        "gys-locale": "en",
        "gys-theme": "dark",
        "gys-bible-book": "Kejadian",
      });
    }
  });

  it("creates remote doc when no cloud document exists and local has data", () => {
    const action = reconcileCloudSync({
      localSettings: { "gys-theme": "sepia" },
      remote: null,
    });

    expect(action).toMatchObject({
      kind: "push",
      mode: "create",
      settings: { "gys-theme": "sepia" },
    });
  });

  it("noops when empty local device has no remote doc yet", () => {
    expect(reconcileCloudSync({ localSettings: {}, remote: null })).toEqual({
      kind: "noop",
    });
  });

  it("pushes local edits when only local changed since last sync", () => {
    const base = { "gys-theme": "light" };
    const baseHash = computeSettingsHash(base);

    const action = reconcileCloudSync({
      localSettings: { "gys-theme": "amoled" },
      remote: remoteDoc(base, 1000),
      lastSyncedHash: baseHash,
      lastSyncedAtMs: 1000,
    });

    expect(action).toMatchObject({
      kind: "push",
      mode: "update",
      settings: { "gys-theme": "amoled" },
    });
  });

  it("pulls remote edits when only remote changed since last sync", () => {
    const base = { "gys-theme": "light" };
    const baseHash = computeSettingsHash(base);
    const updatedRemote = remoteDoc({ "gys-theme": "dark" }, 2000);

    const action = reconcileCloudSync({
      localSettings: base,
      remote: updatedRemote,
      lastSyncedHash: baseHash,
      lastSyncedAtMs: 1000,
    });

    expect(action).toEqual({
      kind: "pull",
      settings: updatedRemote.settings,
      settingsHash: updatedRemote.settingsHash,
    });
  });

  it("resolves concurrent offline edits using newer timestamp precedence", () => {
    const baseHash = computeSettingsHash({ "gys-theme": "light" });
    const newerRemote = remoteDoc(
      { "gys-theme": "dark", "gys-locale": "zh" },
      5000,
    );

    const action = reconcileCloudSync({
      localSettings: { "gys-theme": "sepia", "gys-bible-book": "Mazmur" },
      remote: newerRemote,
      lastSyncedHash: baseHash,
      lastSyncedAtMs: 2000,
    });

    expect(action.kind).toBe("pull-and-push");
    if (action.kind === "pull-and-push") {
      expect(action.settings).toEqual({
        "gys-theme": "dark",
        "gys-locale": "zh",
        "gys-bible-book": "Mazmur",
      });
    }
  });

  it("normalizes 127.0.0.1 to localhost for Firebase Auth redirects", () => {
    expect(getStandaloneSignInUrl("http://127.0.0.1:5173/lainnya?a=1")).toBe(
      "http://localhost:5173/lainnya?a=1",
    );
    expect(
      getStandaloneSignInUrl("https://gyspnk.github.io/GYSApp-Tauri/"),
    ).toBe("https://gyspnk.github.io/GYSApp-Tauri/");
  });

  it("persists cloud sync metadata and clears legacy Realtime DB config", () => {
    const storage = memoryStorage({
      "gys-firebase-cloud-sync-v1": JSON.stringify({ databaseUrl: "old" }),
    });

    saveCloudSyncMeta(
      {
        enabled: true,
        uid: "user-123",
        lastSyncedAt: "2026-12-25T08:00:00.000Z",
        lastSyncedHash: "abcd1234",
      },
      storage,
    );

    expect(storage.getItem("gys-firebase-cloud-sync-v1")).toBeNull();
    expect(readCloudSyncMeta(storage)).toEqual({
      enabled: true,
      uid: "user-123",
      lastSyncedAt: "2026-12-25T08:00:00.000Z",
      lastSyncedHash: "abcd1234",
    });
  });

  it("enforces the byte budget incrementally including multibyte UTF-8 and quotes", () => {
    const chunk = '🙏"\\'.repeat(2_000);
    const input: Record<string, string> = {};
    for (let index = 0; index < 30; index += 1) {
      input[`gys-faith-note-${index}`] = chunk;
    }
    const result = sanitizeSettingsForCloud(input);
    const actualBytes = new TextEncoder().encode(
      result.settingsJson,
    ).byteLength;
    expect(actualBytes).toBeLessThanOrEqual(262_144);
    expect(result.settingsCount).toBeGreaterThan(0);
    expect(result.settingsCount).toBeLessThan(30);
  });

  it("does not eagerly load the Firebase SDK on boot when signed out", async () => {
    const viModule = await import("vitest");
    viModule.vi.resetModules();
    const firebaseLoader = viModule.vi.fn(() => {
      throw new Error("Firebase SDK should not load while signed out");
    });
    viModule.vi.doMock("./firebase.js", () => {
      firebaseLoader();
      return {};
    });
    const mod = await import("./cloud-sync.js");
    const stop = mod.startAutoCloudSync();
    await Promise.resolve();
    expect(firebaseLoader).not.toHaveBeenCalled();
    stop();
    viModule.vi.doUnmock("./firebase.js");
    viModule.vi.resetModules();
  });

  it("strips user PII from Firestore error payloads", async () => {
    const viModule = await import("vitest");
    viModule.vi.resetModules();
    const errorSpy = viModule.vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    viModule.vi.doMock("firebase/app", () => ({
      getApp: () => ({}),
      getApps: () => [{}],
      initializeApp: () => ({}),
    }));
    viModule.vi.doMock("firebase/auth", () => ({
      getAuth: () => ({
        currentUser: {
          uid: "secret-uid",
          email: "user@example.com",
          emailVerified: true,
          providerData: [{ email: "user@example.com" }],
        },
      }),
      GoogleAuthProvider: class {},
      onAuthStateChanged: () => () => undefined,
      signInWithPopup: async () => undefined,
      signOut: async () => undefined,
    }));
    viModule.vi.doMock("firebase/firestore", () => ({
      getFirestore: () => ({}),
      doc: () => ({}),
      getDoc: async () => ({ exists: () => false }),
      setDoc: async () => undefined,
      updateDoc: async () => undefined,
      onSnapshot: () => () => undefined,
      serverTimestamp: () => "ts",
    }));
    try {
      const fb = await import("./firebase.js");
      expect(() =>
        fb.handleFirestoreError(
          new Error("permission-denied"),
          fb.OperationType.GET,
          "users/secret-uid/sync/state",
        ),
      ).toThrow();
      const logged = String(errorSpy.mock.calls[0]?.[1] ?? "");
      const parsed = JSON.parse(logged) as Record<string, unknown>;
      expect(parsed).toEqual({
        error: "permission-denied",
        operationType: "get",
        path: "users/[redacted]/sync/state",
        signedIn: true,
      });
      expect(logged).not.toContain("secret-uid");
      expect(logged).not.toContain("user@example.com");
      expect(logged).not.toContain("providerData");
      expect(parsed).not.toHaveProperty("userId");
    } finally {
      errorSpy.mockRestore();
      viModule.vi.doUnmock("firebase/app");
      viModule.vi.doUnmock("firebase/auth");
      viModule.vi.doUnmock("firebase/firestore");
      viModule.vi.resetModules();
    }
  });

  it("merges collection keys without dropping edits from either device", () => {
    const baseHash = computeSettingsHash({ "gys-theme": "light" });
    const remote = remoteDoc(
      {
        "gys-bible-bookmarks": JSON.stringify(["1:1:1", "43:3:16"]),
        "gys-bible-highlights-v1": JSON.stringify({
          "1:1:1": "yellow",
          "43:3:16": "green",
        }),
        "gys-bible-notes-v1": JSON.stringify({
          "43:3:16": [{ id: "r1", text: "Remote note" }],
        }),
        "gys-favorites-v1": JSON.stringify({
          version: 1,
          items: [
            {
              id: "h1",
              kind: "hymn",
              title: "Hymn Old",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              id: "l1",
              kind: "literature",
              title: "Lit Remote",
              updatedAt: "2026-02-01T00:00:00.000Z",
            },
          ],
        }),
        "gys-kidung-playlists-v1": JSON.stringify([
          { id: "p1", name: "Remote P1", songIds: ["hymn-001"], createdAt: 1 },
        ]),
        "gys-literature-progress-v2": JSON.stringify({
          book1: {
            version: 2,
            percent: 40,
            updatedAt: "2026-02-01T00:00:00.000Z",
            lastOpenedAt: "2026-02-01T00:00:00.000Z",
            resourceVersion: "v1",
            location: { kind: "page", page: 4, totalPages: 10 },
          },
        }),
      },
      5000,
    );

    const action = reconcileCloudSync({
      localSettings: {
        "gys-bible-bookmarks": JSON.stringify(["1:1:1", "19:23:1"]),
        "gys-bible-highlights-v1": JSON.stringify({
          "1:1:1": "blue",
          "19:23:1": "pink",
        }),
        "gys-bible-notes-v1": JSON.stringify({
          "43:3:16": [{ id: "l1", text: "Local note" }],
        }),
        "gys-favorites-v1": JSON.stringify({
          version: 1,
          items: [
            {
              id: "h1",
              kind: "hymn",
              title: "Hymn New",
              updatedAt: "2026-03-01T00:00:00.000Z",
            },
          ],
        }),
        "gys-kidung-playlists-v1": JSON.stringify([
          { id: "p2", name: "Local P2", songIds: ["hymn-002"], createdAt: 2 },
        ]),
        "gys-literature-progress-v2": JSON.stringify({
          book1: {
            version: 2,
            percent: 60,
            updatedAt: "2026-01-15T00:00:00.000Z",
            lastOpenedAt: "2026-01-15T00:00:00.000Z",
            resourceVersion: "v1",
            location: { kind: "page", page: 6, totalPages: 10 },
            completed: true,
          },
        }),
      },
      remote,
      lastSyncedHash: baseHash,
      lastSyncedAtMs: 1000,
    });

    expect(action.kind).toBe("pull-and-push");
    if (action.kind !== "pull-and-push") return;
    expect(JSON.parse(action.settings["gys-bible-bookmarks"]!)).toEqual([
      "1:1:1",
      "19:23:1",
      "43:3:16",
    ]);
    expect(JSON.parse(action.settings["gys-bible-highlights-v1"]!)).toEqual({
      "1:1:1": "yellow",
      "19:23:1": "pink",
      "43:3:16": "green",
    });
    expect(JSON.parse(action.settings["gys-bible-notes-v1"]!)).toEqual({
      "43:3:16": [
        { id: "l1", text: "Local note" },
        { id: "r1", text: "Remote note" },
      ],
    });
    const favs = JSON.parse(action.settings["gys-favorites-v1"]!) as {
      items: Array<{ id: string; title: string }>;
    };
    expect(favs.items).toHaveLength(2);
    expect(favs.items.find((item) => item.id === "h1")?.title).toBe("Hymn New");
    const playlists = JSON.parse(
      action.settings["gys-kidung-playlists-v1"]!,
    ) as Array<{ id: string }>;
    expect(playlists.map((p) => p.id).sort()).toEqual(["p1", "p2"]);
    const progress = JSON.parse(
      action.settings["gys-literature-progress-v2"]!,
    ) as Record<string, { percent: number; completed?: boolean }>;
    expect(progress.book1?.percent).toBe(60);
    expect(progress.book1?.completed).toBe(true);
  });

  it("lets newer localModifiedAtMs win scalar conflicts over older remote edits", () => {
    const baseHash = computeSettingsHash({ "gys-theme": "light" });
    const remote = remoteDoc({ "gys-theme": "dark" }, 3000);
    const action = reconcileCloudSync({
      localSettings: { "gys-theme": "sepia" },
      remote,
      lastSyncedHash: baseHash,
      lastSyncedAtMs: 1000,
      localModifiedAtMs: 4000,
    });
    expect(action.kind).toBe("pull-and-push");
    if (action.kind === "pull-and-push") {
      expect(action.settings["gys-theme"]).toBe("sepia");
    }
  });
});

describe("Firestore live cloud sync lifecycle recovery", () => {
  const mockSetup = async (opts: {
    getDocImpl?: () => Promise<{
      exists: () => boolean;
      data: () => Record<string, unknown>;
    }>;
    setDocImpl?: () => Promise<void>;
    updateDocImpl?: () => Promise<void>;
  }) => {
    const { vi } = await import("vitest");
    vi.resetModules();
    let authCallback:
      | ((
          user: {
            uid: string;
            email: string | null;
            displayName: string | null;
          } | null,
        ) => void)
      | undefined;
    let onSnapshotCalls = 0;
    let lastSnapshotError: ((err: unknown) => void) | undefined;
    const unsubFns: ReturnType<typeof vi.fn>[] = [];
    const setDoc = vi.fn(opts.setDocImpl ?? (async () => undefined));
    const updateDoc = vi.fn(opts.updateDocImpl ?? (async () => undefined));
    const getDoc = vi.fn(
      opts.getDocImpl ??
        (async () => ({
          exists: () => false,
          data: () => ({}),
        })),
    );
    const onSnapshot = vi.fn(
      (_ref: unknown, _onNext: unknown, onError?: (error: unknown) => void) => {
        onSnapshotCalls += 1;
        lastSnapshotError = onError;
        const unsub = vi.fn();
        unsubFns.push(unsub);
        return unsub;
      },
    );
    const auth = {
      currentUser: {
        uid: "u1",
        email: "u1@example.com",
        displayName: "U1",
      },
    };
    vi.doMock("./firebase.js", () => ({
      app: {},
      auth,
      googleProvider: {},
      onAuthStateChanged: (_auth: unknown, cb: typeof authCallback) => {
        authCallback = cb;
        return () => undefined;
      },
      signInWithPopup: vi.fn(),
      signOut: vi.fn(async () => undefined),
      OperationType: {
        CREATE: "create",
        UPDATE: "update",
        GET: "get",
      },
      handleFirestoreError: (err: unknown) => {
        throw err;
      },
      loadFirestore: async () => ({
        db: {},
        doc: (...parts: string[]) => parts.join("/"),
        getDoc,
        setDoc,
        updateDoc,
        onSnapshot,
        serverTimestamp: () => ({ toMillis: () => 5000 }),
      }),
    }));

    const store = memoryStorage({
      "gys-cloud-sync-meta-v2": JSON.stringify({
        enabled: true,
        uid: "u1",
      }),
    });
    const origLocalStorage = globalThis.localStorage;
    const origWindow = globalThis.window;
    const origDoc = globalThis.document;
    const listeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      location: { href: "http://localhost:5173/", pathname: "/" },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: (type: string, fn: EventListener) => {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (event: Event) => {
        listeners.get(event.type)?.forEach((fn) => fn(event));
        return true;
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: store,
      configurable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: mockWindow,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: {
        visibilityState: "visible",
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
      configurable: true,
    });
    const mod = await import("./cloud-sync.js");
    const stop = mod.startAutoCloudSync();
    await vi.waitFor(() => expect(authCallback).toBeDefined());
    const emitAuth = () => authCallback?.(auth.currentUser);
    const cleanup = () => {
      stop();
      vi.doUnmock("./firebase.js");
      Object.defineProperty(globalThis, "localStorage", {
        value: origLocalStorage,
        configurable: true,
      });
      Object.defineProperty(globalThis, "window", {
        value: origWindow,
        configurable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: origDoc,
        configurable: true,
      });
    };
    return {
      mod,
      store,
      setDoc,
      updateDoc,
      getDoc,
      onSnapshot,
      getOnSnapshotCalls: () => onSnapshotCalls,
      triggerSnapshotError: (err: unknown) => lastSnapshotError?.(err),
      unsubFns,
      emitAuth,
      dispatchOnline: () => mockWindow.dispatchEvent(new Event("online")),
      cleanup,
      vi,
    };
  };

  it("keeps merged local state dirty and retries push when pull-and-push write fails", async () => {
    const base = { "gys-locale": "id" };
    const baseHash = computeSettingsHash(base);
    const remoteSettings = { "gys-locale": "en", "gys-theme": "dark" };
    let failWrite = true;
    const ctx = await mockSetup({
      getDocImpl: async () => ({
        exists: () => true,
        data: () => ({
          settingsJson: JSON.stringify(remoteSettings),
          settingsHash: computeSettingsHash(remoteSettings),
          updatedAt: { toMillis: () => 5000 },
        }),
      }),
      updateDocImpl: async () => {
        if (failWrite)
          throw Object.assign(new Error("offline"), { code: "unavailable" });
      },
    });
    try {
      ctx.store.setItem("gys-locale", "id");
      ctx.store.setItem("gys-bible-book", "Mazmur");
      ctx.store.setItem(
        "gys-cloud-sync-meta-v2",
        JSON.stringify({
          enabled: true,
          uid: "u1",
          lastSyncedHash: baseHash,
          lastSyncedAt: new Date(1000).toISOString(),
        }),
      );
      ctx.emitAuth();
      const first = await ctx.mod.syncCloudNow({ source: "manual" });
      expect(first.status).toBe("error");
      expect(ctx.store.getItem("gys-bible-book")).toBe("Mazmur");
      expect(ctx.store.getItem("gys-theme")).toBe("dark");
      const metaAfterFail = ctx.mod.readCloudSyncMeta(ctx.store);
      expect(metaAfterFail.lastSyncedHash).toBe(baseHash);
      expect(metaAfterFail.localModifiedAtMs).toBeGreaterThan(0);

      failWrite = false;
      const second = await ctx.mod.syncCloudNow({ source: "manual" });
      expect(second.status).toBe("live");
      expect(ctx.updateDoc).toHaveBeenCalledTimes(2);
    } finally {
      ctx.cleanup();
    }
  });

  it("falls back to updateDoc when concurrent create fails with permission-denied", async () => {
    const ctx = await mockSetup({
      getDocImpl: async () => ({
        exists: () => false,
        data: () => ({}),
      }),
      setDocImpl: async () => {
        throw Object.assign(new Error("exists"), { code: "permission-denied" });
      },
      updateDocImpl: async () => undefined,
    });
    try {
      ctx.store.setItem("gys-theme", "sepia");
      ctx.emitAuth();
      const snap = await ctx.mod.syncCloudNow({ source: "manual" });
      expect(snap.status).toBe("live");
      expect(ctx.setDoc).toHaveBeenCalledTimes(1);
      expect(ctx.updateDoc).toHaveBeenCalledTimes(1);
    } finally {
      ctx.cleanup();
    }
  });

  it("clears failed snapshot listener and re-attaches on subsequent sync and online", async () => {
    const ctx = await mockSetup({
      getDocImpl: async () => ({
        exists: () => false,
        data: () => ({}),
      }),
    });
    try {
      ctx.emitAuth();
      await ctx.vi.waitFor(() => expect(ctx.getOnSnapshotCalls()).toBe(1));
      ctx.triggerSnapshotError(
        Object.assign(new Error("transient"), { code: "unavailable" }),
      );
      expect(ctx.unsubFns[0]).toHaveBeenCalledTimes(1);

      await ctx.mod.syncCloudNow({ source: "manual" });
      await ctx.vi.waitFor(() => expect(ctx.getOnSnapshotCalls()).toBe(2));

      ctx.triggerSnapshotError(
        Object.assign(new Error("transient-2"), { code: "unavailable" }),
      );
      expect(ctx.unsubFns[1]).toHaveBeenCalledTimes(1);

      ctx.dispatchOnline();
      await ctx.vi.waitFor(() => expect(ctx.getOnSnapshotCalls()).toBe(3));
    } finally {
      ctx.cleanup();
    }
  });
});
