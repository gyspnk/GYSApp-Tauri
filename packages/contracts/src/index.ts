import * as z from "zod";
import distributedAssets from "./distributed-assets.json" with { type: "json" };

export const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http or https");

const isSafeRelativePath = (value: string) =>
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !/[\x00-\x1f]/.test(value) &&
  !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) &&
  !/%(?:2e|2f|5c)/i.test(value) &&
  !value.split("/").some((segment) => segment === ".." || segment === ".");

const isSafeFileName = (value: string) =>
  value !== "." &&
  value !== ".." &&
  !value.includes("/") &&
  !value.includes("\\") &&
  !/[\x00-\x1f]/.test(value) &&
  !/%(?:2e|2f|5c)/i.test(value);

export const SafeRelativePathSchema = z
  .string()
  .min(1)
  .refine(isSafeRelativePath, "asset paths cannot escape their root");

export const SafeFileNameSchema = z
  .string()
  .min(1)
  .refine(isSafeFileName, "file name must be a single path segment");

export const Sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/i, "sha256 must be a 64-character hexadecimal digest");
export const SourceCommitSchema = z
  .string()
  .regex(/^[a-f0-9]{7,64}$/i, "sourceCommit must be an immutable git commit");

export const UpstreamMusicItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["midi", "pdf", "chord", "soundfont", "metadata", "asset"]),
  path: SafeRelativePathSchema,
  size: z.number().int().nonnegative(),
  sha256: Sha256Schema,
});

export const UpstreamMusicLockSchema = z.object({
  sourceRepo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  sourceCommit: SourceCommitSchema,
  generatedAt: z.string().datetime({ offset: true }),
  items: z.array(UpstreamMusicItemSchema),
});
export type UpstreamMusicLock = z.infer<typeof UpstreamMusicLockSchema>;
export type UpstreamMusicItem = z.infer<typeof UpstreamMusicItemSchema>;

export const ChordRefSchema = z.object({
  songId: z.string().min(1),
  path: SafeRelativePathSchema,
  sourceCommit: SourceCommitSchema,
  size: z.number().int().nonnegative(),
  sha256: Sha256Schema,
});
export type ChordRef = z.infer<typeof ChordRefSchema>;

export const ChordManifestV1Schema = z.object({
  version: z.literal(1),
  sourceRepo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  sourceCommit: SourceCommitSchema,
  generatedAt: z.string().datetime({ offset: true }),
  entries: z.array(ChordRefSchema),
});
export type ChordManifestV1 = z.infer<typeof ChordManifestV1Schema>;

export const ChordTokenSchema = z.object({
  token: z.string().min(1),
  index: z.number().int().nonnegative(),
});
export const ChordLineSchema = z.object({
  text: z.string(),
  chords: z.array(ChordTokenSchema),
});
export const ChordVerseSchema = z.object({
  label: z.string().min(1),
  lines: z.array(ChordLineSchema),
});
const NormalizedChordDocumentV2Schema = z.object({
  version: z.literal(2),
  songId: z.string().min(1),
  title: z.string().min(1),
  key: z.string().min(1),
  sourceCommit: SourceCommitSchema,
  sourcePath: z.string().min(1),
  verses: z.array(ChordVerseSchema),
});
const NoteAlignedChordDocumentV2Schema = z.object({
  version: z.literal(2),
  type: z.literal("note-aligned"),
  pages: z.record(
    z.string(),
    z.array(
      z.object({
        // Canonical gyschordweb reserves -1 for an intro/before-first-note
        // marker and 99999 for an outro marker. Ordinary note indexes remain
        // non-negative and are range-checked against the verified PDF at
        // render time.
        noteIdx: z.number().int().min(-1),
        chord: z.string().min(1),
      }),
    ),
  ),
});
export const ChordDocumentV2Schema = z.union([
  NormalizedChordDocumentV2Schema,
  NoteAlignedChordDocumentV2Schema,
]);
export type ChordDocumentV2 = z.infer<typeof ChordDocumentV2Schema>;

export const HymnCatalogEntrySchema = z.object({
  id: z.string().min(1),
  assetCode: z.string().min(1).optional(),
  book: z.enum([
    "rohani",
    "kidung-jemaat",
    "pujian",
    "anak",
    "mandarin",
    "english",
    // Installed Aku Senang Menyanyi volumes keep their own book code.
    "ASM-I",
    "ASM-M",
    "ASM-P",
  ]),
  number: z.number().int().positive(),
  title: z.string().min(1),
  verses: z.array(z.string().min(1)).min(1),
  lyrics: z.string().min(1),
  midiPath: SafeRelativePathSchema,
  pdfPath: SafeRelativePathSchema,
  pdfPage: z.number().int().positive().optional(),
  pdfPages: z.number().int().positive().optional(),
  chordRef: ChordRefSchema.optional(),
});
export type HymnCatalogEntry = z.infer<typeof HymnCatalogEntrySchema>;
export const HymnMetadataSchema = HymnCatalogEntrySchema.omit({
  lyrics: true,
  verses: true,
});
export type HymnMetadata = z.infer<typeof HymnMetadataSchema>;

export const LiteratureCategorySchema = z.enum([
  "kesaksian",
  "warta",
  "panduan",
  "renungan",
  "pelita-kecil",
  "pujian",
  "buku",
]);
export type LiteratureCategory = z.infer<typeof LiteratureCategorySchema>;

export const LiteratureItemSchema = z.object({
  id: z.string().min(1),
  category: LiteratureCategorySchema,
  title: z.string().min(1),
  description: z.string().default(""),
  url: HttpUrlSchema,
  imageUrl: HttpUrlSchema.optional(),
  format: z.enum(["article", "issue", "pdf"]).default("article"),
  publishedAt: z.string().datetime({ offset: true }).optional(),
  updatedAt: z.string().datetime({ offset: true }),
  source: z.literal("tjc.org"),
});
export const LiteratureCatalogSchema = z.object({
  source: z.literal("tjc.org"),
  generatedAt: z.string().datetime({ offset: true }),
  items: z.array(LiteratureItemSchema),
});
export type LiteratureItem = z.infer<typeof LiteratureItemSchema>;
export type LiteratureCatalog = z.infer<typeof LiteratureCatalogSchema>;

export const HymnalPdfSongSchema = z.object({
  startPage: z.number().int().positive(),
  pageCount: z.number().int().positive(),
  source: z.string().min(1),
});
export const HymnalPdfManifestSchema = z.object({
  sourceRepo: z.literal("ThenGB/GYSAPP-Fork"),
  sourceCommit: SourceCommitSchema,
  generatedAt: z.string().datetime({ offset: true }),
  bookCode: z.literal("KR"),
  masterPath: z.string().min(1),
  pageCount: z.number().int().positive(),
  /** Integrity metadata for the immutable master blob. Generated, never hand-edited. */
  sizeBytes: z.number().int().positive().optional(),
  sha256: Sha256Schema.optional(),
  songs: z.record(z.string(), HymnalPdfSongSchema),
});
export type HymnalPdfManifest = z.infer<typeof HymnalPdfManifestSchema>;

export const MidiPlaylistItemSchema = z.object({
  songId: z.string().min(1),
  title: z.string().min(1),
  sourceHash: Sha256Schema.optional(),
});
export const AutoNextModeSchema = z.enum([
  "off",
  "number",
  "playlist",
  "one",
  "all",
  "shuffle-all",
  "shuffle-playlist",
]);
export type AutoNextMode = z.infer<typeof AutoNextModeSchema>;
export const MidiPlaylistSchema = z.object({
  version: z.literal(1),
  items: z.array(MidiPlaylistItemSchema),
  currentIndex: z.number().int().nonnegative().default(0),
  loop: z.enum(["off", "one", "all"]).default("off"),
  shuffle: z.boolean().default(false),
  autoNext: z.boolean().default(true),
  /**
   * gyschordweb `PlaylistManager.getAutoNextMode()` parity: the authoritative
   * auto-next selection. `loop`/`shuffle`/`autoNext` remain as the derived
   * engine flags so old consumers keep working.
   */
  autoNextMode: AutoNextModeSchema.default("off"),
  crossfadeMs: z.number().int().min(0).max(10_000).default(0),
});
export type MidiPlaylistItem = z.infer<typeof MidiPlaylistItemSchema>;
export type MidiPlaylist = z.infer<typeof MidiPlaylistSchema>;

export const BiblePackManifestSchema = z.object({
  version: z.string().min(1),
  translation: z.string().min(1),
  generatedAt: z.string().datetime({ offset: true }),
  sha256: Sha256Schema,
  bytes: z.number().int().nonnegative(),
  books: z.number().int().positive(),
});
export type BiblePackManifest = z.infer<typeof BiblePackManifestSchema>;

export const BibleBookSchema = z.object({
  id: z.number().int().positive(),
  short: z.string().min(1),
  name: z.string().min(1),
  chapters: z.number().int().positive(),
});
export const BibleVerseSchema = z.object({
  id: z.string().min(1),
  book: z.string().min(1),
  bookOrder: z.number().int().positive(),
  chapter: z.number().int().positive(),
  verse: z.number().int().positive(),
  text: z.string().min(1),
});
export const BibleParallelPassageSchema = z.object({
  text: z.string().min(1),
  start: z
    .object({
      book: z.string().min(1),
      chapter: z.number().int().positive(),
      verse: z.number().int().positive(),
    })
    .optional(),
  end: z
    .object({
      book: z.string().min(1),
      chapter: z.number().int().positive(),
      verse: z.number().int().positive(),
    })
    .optional(),
});
export type BibleParallelPassage = z.infer<typeof BibleParallelPassageSchema>;

export const BiblePericopeSchema = z.object({
  id: z.string().min(1),
  book: z.string().min(1),
  chapter: z.number().int().positive(),
  verse: z.number().int().nonnegative(),
  title: z.string().min(1),
  parallels: z.array(BibleParallelPassageSchema).optional(),
});
export const BibleCrossReferenceSchema = z.object({
  book: z.string().min(1),
  chapter: z.number().int().positive(),
  verse: z.number().int().positive(),
  endBook: z.string().min(1).optional(),
  endChapter: z.number().int().positive().optional(),
  endVerse: z.number().int().positive().optional(),
});
export const BibleReaderPackSchema = z.object({
  version: z.literal(1),
  translation: z.string().min(1),
  source: z.string().min(1),
  books: z.array(BibleBookSchema).min(1),
  verses: z.array(BibleVerseSchema).min(1),
  pericopes: z.array(BiblePericopeSchema).optional(),
  crossRefs: z
    .record(z.string(), z.array(BibleCrossReferenceSchema))
    .optional(),
});
export type BibleBook = z.infer<typeof BibleBookSchema>;
export type BibleVerse = z.infer<typeof BibleVerseSchema>;
export type BiblePericope = z.infer<typeof BiblePericopeSchema>;
export type BibleCrossReference = z.infer<typeof BibleCrossReferenceSchema>;
export type BibleReaderPack = z.infer<typeof BibleReaderPackSchema>;

export const OnlineContentSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["literature", "media", "sauh", "announcement"]),
  title: z.string().min(1),
  body: z.string(),
  updatedAt: z.string().datetime({ offset: true }),
  url: HttpUrlSchema.optional(),
});
export type OnlineContent = z.infer<typeof OnlineContentSchema>;

/** A normalized Sauh Bagi Jiwa entry sourced from the GYS WordPress feed. */
export const SauhPostSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  reference: z.string().min(1).optional(),
  verse: z.string().min(1).optional(),
  body: z.string().min(1),
  url: HttpUrlSchema,
  imageUrl: HttpUrlSchema.optional(),
  imageSrcSet: z.string().min(1).optional(),
  updatedAt: z.string().datetime({ offset: true }),
  source: z.literal("tjc.org"),
});
export type SauhPost = z.infer<typeof SauhPostSchema>;

export const SuaraSejatiPostSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  excerpt: z.string().min(1),
  url: HttpUrlSchema,
  imageUrl: HttpUrlSchema.optional(),
  publishedAt: z.string().datetime({ offset: true }),
  source: z.literal("tjc.org"),
});
export type SuaraSejatiPost = z.infer<typeof SuaraSejatiPostSchema>;
export const SuaraSejatiFeedSchema = z.object({
  source: z.literal("tjc.org"),
  generatedAt: z.string().datetime({ offset: true }),
  items: z.array(SuaraSejatiPostSchema),
});
export type SuaraSejatiFeed = z.infer<typeof SuaraSejatiFeedSchema>;

/**
 * Sanitized article content rendered by the application shell. The source URL
 * is retained for an explicit "source resmi" action, but the reader itself
 * never navigates the user to the upstream site.
 */
export const OnlineArticleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  url: HttpUrlSchema,
  source: z.literal("tjc.org"),
  fetchedAt: z.string().datetime({ offset: true }),
});
export type OnlineArticle = z.infer<typeof OnlineArticleSchema>;

export const AssetKindSchema = z.enum([
  "pack",
  "bible",
  "hymn-catalog",
  "literature",
  "cover",
  "thumbnail",
  "pdf",
  "chord",
  "midi",
  "soundfont",
]);
export const AssetSourceSchema = z.enum(["local", "remote"]);
export const AssetStatusSchema = z.enum([
  "available",
  "remote",
  "downloaded",
  "pinned",
  "stale",
  "missing",
  "corrupt",
]);
export const AssetManifestItemSchema = z
  .object({
    id: z.string().min(1),
    kind: AssetKindSchema,
    source: AssetSourceSchema,
    path: z.union([SafeRelativePathSchema, HttpUrlSchema]),
    url: HttpUrlSchema.optional(),
    version: z.string().min(1),
    sha256: Sha256Schema.optional(),
    bytes: z.number().int().nonnegative().optional(),
    status: AssetStatusSchema,
    lastUpdated: z.string().datetime({ offset: true }),
  })
  .superRefine((item, ctx) => {
    if (item.source === "local" && !isSafeRelativePath(item.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "local asset paths must be safe relative paths",
      });
    }
  });
export const AssetManifestV1Schema = z.object({
  version: z.literal(1),
  generatedAt: z.string().datetime({ offset: true }),
  items: z.array(AssetManifestItemSchema),
});
export type AssetKind = z.infer<typeof AssetKindSchema>;
export type AssetManifestItem = z.infer<typeof AssetManifestItemSchema>;
export type AssetManifestV1 = z.infer<typeof AssetManifestV1Schema>;

export const DistributedAssetKindSchema = z.enum([
  "bible",
  "hymnal",
  "soundfont",
]);
export const DistributedAssetTrackSchema = z.enum([
  "bibles",
  "hymnals",
  "soundfont",
]);
export const DistributedAssetPackageSchema = z.object({
  code: z.string().min(1),
  version: z.string().min(1),
  fileName: z.string().min(1),
  downloadUrl: HttpUrlSchema,
  installFileName: SafeFileNameSchema,
  sizeBytes: z.number().int().positive(),
  checksumSha256: Sha256Schema,
});
export const DistributedAssetTrackManifestSchema = z.object({
  track: DistributedAssetTrackSchema,
  releaseTag: z.string().min(1),
  publishedAt: z.string().datetime({ offset: true }),
  packages: z.array(DistributedAssetPackageSchema),
});
export const DistributedAssetMetadataSchema = z.object({
  sourceRepo: z.literal("ThenGB/GYSAPP-Fork"),
  sourceCommit: SourceCommitSchema,
  path: z.string().min(1),
  downloadUrl: HttpUrlSchema,
  sizeBytes: z.number().int().positive(),
  checksumSha256: Sha256Schema,
});
export const DistributedAssetCatalogItemSchema = z.object({
  kind: DistributedAssetKindSchema,
  code: z.string().min(1),
  title: z.string().min(1),
  track: DistributedAssetTrackSchema,
  bundledByDefault: z.boolean(),
  version: z.string().min(1),
  releaseTag: z.string().min(1),
  fileName: SafeFileNameSchema,
  downloadUrl: HttpUrlSchema,
  installFileName: SafeFileNameSchema,
  sizeBytes: z.number().int().positive(),
  checksumSha256: Sha256Schema,
  metadata: DistributedAssetMetadataSchema.optional(),
});
export const DistributedAssetCatalogSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().datetime({ offset: true }),
  sourceRepo: z.literal("ThenGB/GYSApp-Data"),
  items: z.array(DistributedAssetCatalogItemSchema),
});
export const DistributedAssetDefinitionSchema = z.object({
  code: z.string().min(1),
  kind: DistributedAssetKindSchema,
  track: DistributedAssetTrackSchema,
  title: z.string().min(1),
  bundledByDefault: z.boolean(),
  metadata: DistributedAssetMetadataSchema.optional(),
});
export const DistributedAssetConfigSchema = z.object({
  manifestUrls: z.record(DistributedAssetTrackSchema, HttpUrlSchema),
  definitions: z.array(DistributedAssetDefinitionSchema),
});
export const DISTRIBUTED_ASSET_CONFIG =
  DistributedAssetConfigSchema.parse(distributedAssets);
export type DistributedAssetKind = z.infer<typeof DistributedAssetKindSchema>;
export type DistributedAssetTrack = z.infer<typeof DistributedAssetTrackSchema>;
export type DistributedAssetPackage = z.infer<
  typeof DistributedAssetPackageSchema
>;
export type DistributedAssetTrackManifest = z.infer<
  typeof DistributedAssetTrackManifestSchema
>;
export type DistributedAssetCatalogItem = z.infer<
  typeof DistributedAssetCatalogItemSchema
>;
export type DistributedAssetMetadata = z.infer<
  typeof DistributedAssetMetadataSchema
>;
export type DistributedAssetCatalog = z.infer<
  typeof DistributedAssetCatalogSchema
>;
export type DistributedAssetDefinition = z.infer<
  typeof DistributedAssetDefinitionSchema
>;

export const AccountProfileSchema = z.object({
  id: z.string().min(1),
  personId: z.string().min(1).optional(),
  displayName: z.string().min(1),
  email: z.string().email().optional(),
  avatarUrl: HttpUrlSchema.optional(),
  branchCode: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  membershipNo: z.string().min(1).optional(),
  memberStatus: z.string().min(1).optional(),
  isMember: z.boolean().optional(),
  permissions: z
    .object({
      viewMembers: z.boolean().optional(),
      createMembers: z.boolean().optional(),
      updateMembers: z.boolean().optional(),
      deleteMembers: z.boolean().optional(),
      viewBranches: z.boolean().optional(),
      viewEvents: z.boolean().optional(),
      createEvents: z.boolean().optional(),
      updateEvents: z.boolean().optional(),
      archiveEvents: z.boolean().optional(),
    })
    .optional(),
  provider: z.enum(["google", "apple", "egys"]).optional(),
  locale: z.enum(["id", "en", "zh"]).default("id"),
});
export type AccountProfile = z.infer<typeof AccountProfileSchema>;

export const EgysOpenApiMetaSchema = z.object({
  available: z.boolean(),
  source: z.enum(["runtime-generated", "not-present-in-upstream-checkout"]),
  docsPath: z.string().startsWith("/"),
  uiPath: z.string().startsWith("/"),
  enabledBy: z.string().min(1),
  schemas: z.literal("generated-from-controllers"),
});
export type EgysOpenApiMeta = z.infer<typeof EgysOpenApiMetaSchema>;

export const EgysUpstreamMetaSchema = z.object({
  sourceRepo: z.literal("Gereja-Yesus-Sejati/egys"),
  sourceCommit: SourceCommitSchema.nullable(),
  openApi: EgysOpenApiMetaSchema.optional(),
});
export type EgysUpstreamMeta = z.infer<typeof EgysUpstreamMetaSchema>;

export const ErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "INTEGRITY_ERROR",
  "OFFLINE",
  "INTERNAL_ERROR",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export const ErrorResponseSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    requestId: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export type Capability =
  | "speech"
  | "audio"
  | "mediaSession"
  | "wakeLock"
  | "database"
  | "secureStorage"
  | "fileDialog"
  | "share"
  | "notifications"
  | "deepLinks"
  | "lifecycle";

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface AtomicBlobStore {
  get(key: string): Promise<Uint8Array | undefined>;
  putAtomic(key: string, bytes: Uint8Array): Promise<void>;
  remove(key: string): Promise<void>;
}

/** Structured persistence boundary used by repositories that outgrow simple
 * preferences. The implementation may use IndexedDB in a browser or a
 * native app-data database adapter; callers never depend on the engine. */
export interface PlatformDatabase extends KeyValueStore {
  readonly engine: "indexeddb" | "native-app-data" | "memory";
}

/** Secrets are intentionally separate from ordinary preferences and blobs. */
export interface SecretStore {
  readonly persistent: boolean;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface PlatformNotificationOptions {
  body?: string;
  tag?: string;
}

export interface PlatformNotifications {
  permission(): Promise<NotificationPermission | "unsupported">;
  show(title: string, options?: PlatformNotificationOptions): Promise<void>;
}

export interface PlatformFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface PlatformFileDialogs {
  open(options?: {
    accept?: readonly string[];
    multiple?: boolean;
    signal?: AbortSignal;
  }): Promise<PlatformFile[] | undefined>;
  save(file: PlatformFile): Promise<boolean>;
}

export interface PlatformShare {
  share(data: { title?: string; text?: string; url?: string }): Promise<void>;
}

export interface PlatformDeepLinks {
  current(): string | undefined;
  subscribe(listener: (url: string) => void): () => void;
}

export type PlatformLifecycleEvent = "foreground" | "background" | "beforeExit";
export interface PlatformLifecycle {
  subscribe(event: PlatformLifecycleEvent, listener: () => void): () => void;
}

export interface SpeechVoice {
  id: string;
  name: string;
  language: string;
  local: boolean;
}

/**
 * The Edge compatibility gateway may expose the voices it actually supports.
 * Keeping this separate from browser voices prevents the UI from inventing
 * options that the configured gateway does not serve.
 */
export const EdgeTtsVoiceSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9-]{2,80}$/),
  name: z.string().trim().min(1).max(120),
  language: z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/),
  local: z.literal(false).default(false),
});
export type EdgeTtsVoice = z.infer<typeof EdgeTtsVoiceSchema>;
export const EdgeTtsVoicesResponseSchema = z.object({
  voices: z.array(EdgeTtsVoiceSchema).max(128),
});
export type EdgeTtsVoicesResponse = z.infer<typeof EdgeTtsVoicesResponseSchema>;

export const SpeechEnginePreferenceSchema = z.enum(["auto", "edge", "local"]);
export type SpeechEnginePreference = z.infer<
  typeof SpeechEnginePreferenceSchema
>;
export const EdgeTtsRequestSchema = z.object({
  text: z.string().trim().min(1).max(8_000),
  voice: z
    .string()
    .regex(/^[A-Za-z0-9-]{2,80}$/)
    .default("id-ID-GadisNeural"),
  rate: z.number().min(0.5).max(2).default(0.9),
  pitch: z.number().min(0.5).max(2).default(1),
  volume: z.number().min(0).max(1).default(1),
});
export type EdgeTtsRequest = z.infer<typeof EdgeTtsRequestSchema>;

export interface SpeechProvider {
  readonly id: string;
  status(): Promise<{ available: boolean; offline: boolean; reason?: string }>;
  voices(signal?: AbortSignal): Promise<SpeechVoice[]>;
  speak(
    text: string,
    options: {
      voiceId?: string;
      languageTag?: string;
      rate?: number;
      pitch?: number;
      volume?: number;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

export interface PlatformServices {
  hasCapability(capability: Capability): boolean;
  keyValue: KeyValueStore;
  database: PlatformDatabase;
  blobs: AtomicBlobStore;
  secrets: SecretStore;
  notifications: PlatformNotifications;
  files: PlatformFileDialogs;
  share: PlatformShare;
  speech: SpeechProvider[];
  deepLinks: PlatformDeepLinks;
  lifecycle: PlatformLifecycle;
  openExternal(url: string): Promise<void>;
  now(): number;
}

export const LocaleSchema = z.enum(["id", "en", "zh"]);
export type Locale = z.infer<typeof LocaleSchema>;
