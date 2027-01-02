import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  featureMessages,
  getLocaleMessagesRevision,
  hasLocaleMessages,
  loadLocaleMessages,
  messages,
  subscribeLocaleMessages,
  translate,
  type Locale,
} from "./i18n.js";

const LOCALES: Locale[] = ["id", "en", "zh"];

// English and Chinese ship as separate chunks, so a unit test that inspects
// the tables has to ask for them first.
beforeAll(async () => {
  await loadLocaleMessages("en");
  await loadLocaleMessages("zh");
});

function allKeys(locale: Locale): Set<string> {
  return new Set([
    ...Object.keys(messages[locale]),
    ...Object.keys(featureMessages[locale]),
  ]);
}

// Keys referenced through ternaries or the navigation table instead of a
// literal translate(locale, "...") call. Kept as a curated list so the
// completeness guard also covers dynamic lookups.
const DYNAMIC_KEYS = [
  "kidung.openMidi",
  "kidung.showScore",
  "kidung.showText",
  "kidung.closeMidi",
  "more.collectionLiterature",
  "more.collectionSuara",
  "more.collectionSauh",
  "more.whatsappLogin",
  "more.appleLogin",
  "shell.online",
  "shell.offline",
  "nav.home",
  "nav.bible",
  "nav.kidung",
  "nav.iman",
  "nav.more",
  "home.sauh",
  "home.today",
  "page.kidungBody",
  "bible.bookmark",
  "bible.version",
  "bible.versionOne",
  "bible.stopChapter",
  "bible.readChapter",
  "bible.crossReferenceAria",
  "bible.colorYellow",
  "bible.colorBlue",
  "bible.colorGreen",
  "bible.highlight",
  "bible.unhighlight",
  "bible.customHighlightColor",
  "more.assetBible",
  "more.assetHymns",
  "more.assetSoundfont",
  "more.assetUpdateAction",
  "more.assetRedownloadAction",
  "more.accent.forest",
  "more.accent.church-blue",
  "more.accent.ink",
  "image.previewError",
  "image.previewMissing",
  "more.accent.sapphire",
  "more.accent.emerald",
  "more.accent.ruby",
  "more.accent.violet",
  "more.accent.amber",
  "more.accent.teal",
  "more.accent.rose",
  "more.accent.sunset",
  "more.density.comfortable",
  "more.density.standard",
  "more.density.compact",
  "more.font.auto",
  "more.font.hymnal",
  "more.font.sans",
  "literature.category.all",
  "literature.category.kesaksian",
  "literature.category.warta",
  "literature.category.pelitaKecil",
  "literature.category.panduan",
  "literature.category.renungan",
  "literature.category.buku",
  "literature.category.pujian",
  "literature.format.article",
  "literature.format.issue",
  "literature.format.pdf",
  "literature.officialSource",
  "literature.favorite",
  "literature.saveFavorite",
  "literature.favoriteSaved",
  "literature.favoriteRemoved",
  "kidung.chordColor.blue",
  "kidung.chordColor.red",
  "kidung.chordColor.green",
  "kidung.chordColor.yellow",
  "kidung.chordColor.purple",
  "kidung.chordColor.pink",
  "kidung.chordColor.teal",
  "kidung.chordColor.orange",
  "kidung.chordColor.brown",
  "kidung.chordColor.gray",
  "kidung.chordColor.indigo",
  "kidung.chordColor.cyan",
  "kidung.settingsChordThemeSwatch",
  "kidung.settingsChordFillSwatch",
  "shell.routeOpening",
  "shell.appErrorTitle",
  "shell.appErrorBody",
  "shell.reload",
  "pdf.settings",
  "pdf.layout.single",
  "pdf.layout.two",
  "pdf.layout.vertical",
  "pdf.layout.horizontal",
  "pdf.layout.verticalTitle",
  "pdf.layout.horizontalTitle",
  "pdf.settingsClose",
  "pdf.downloadError",
  "pdf.fullscreen",
  "pdf.exitFullscreen",
  "pdf.error404",
  "pdf.error",
  "media.volumeMidi",
  "media.volumeSpeech",
  "media.controlsSpeech",
  "media.controlsMidi",
  "media.previousVerse",
  "media.nextVerse",
  "media.stopSpeech",
  "media.stopMidi",
  "media.minimize",
  "media.restore",
  "bible.edgeEndpointPlaceholder",
  "bible.pickerSearchPlaceholder",
  "kidung.lyrics.play",
  "kidung.lyrics.pause",
  "kidung.lyrics.hideChords",
  "kidung.lyrics.showChords",
  "kidung.lyrics.showControls",
  "kidung.lyrics.hideControls",
  "kidung.removeSongFromPlaylist",
  "kidung.queueSongExists",
  "kidung.queueSongAdd",
  "kidung.score",
  "kidung.showFilters",
  "kidung.hideFilters",
  "kidung.collapseList",
  "kidung.expandList",
  // Returned by getRouteTitleKey() in route-frames.tsx, never written as a
  // literal translate() call, so the source scan cannot see it.
  "page.moreTitle",
];

// Raw source scan without node types: Vite resolves the module list at build
// time, and the matched keys are exactly the literal translate() calls.
const sources = import.meta.glob("./*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

const literalKeys = new Set<string>();
for (const [path, text] of Object.entries(sources)) {
  if (path === "./i18n.ts" || path.endsWith(".test.ts")) continue;
  for (const match of text.matchAll(
    /translate\(\s*locale(?:Ref\.current)?,\s*["']([^"']+)["']/g,
  )) {
    literalKeys.add(match[1] ?? "");
  }
}

describe("i18n completeness", () => {
  it("keeps the same key set across every locale", () => {
    const reference = allKeys("id");
    expect(reference.size).toBeGreaterThan(0);
    for (const locale of LOCALES.slice(1)) {
      expect(allKeys(locale)).toEqual(reference);
    }
  });

  it("resolves every literal translate() key without falling back", () => {
    expect(literalKeys.size).toBeGreaterThan(0);
    for (const key of literalKeys) {
      for (const locale of LOCALES) {
        const resolved = translate(locale, key);
        expect(
          resolved,
          `${locale} must resolve "${key}" (got the raw key back)`,
        ).not.toBe(key);
      }
    }
  });

  it("resolves every dynamically referenced key in every locale", () => {
    for (const key of DYNAMIC_KEYS) {
      for (const locale of LOCALES) {
        expect(
          translate(locale, key),
          `${locale} must resolve dynamic key "${key}"`,
        ).not.toBe(key);
      }
    }
  });

  it("does not leave unused keys in the tables", () => {
    const expected = new Set([...literalKeys, ...DYNAMIC_KEYS]);
    for (const locale of LOCALES) {
      const extra = [...allKeys(locale)].filter((key) => !expected.has(key));
      expect(extra, `${locale} has keys no component uses`).toEqual([]);
    }
  });
});

describe("lazy locale loading", () => {
  it("reports readiness and notifies revision subscribers when loading en messages", async () => {
    const savedMessages = { ...messages.en };
    const savedFeatures = { ...featureMessages.en };
    const listener = vi.fn();
    const unsubscribe = subscribeLocaleMessages(listener);
    try {
      for (const key of Object.keys(messages.en)) delete messages.en[key];
      for (const key of Object.keys(featureMessages.en)) {
        delete featureMessages.en[key];
      }
      expect(hasLocaleMessages("id")).toBe(true);
      expect(hasLocaleMessages("en")).toBe(false);
      const before = getLocaleMessagesRevision();

      await loadLocaleMessages("en");

      expect(hasLocaleMessages("en")).toBe(true);
      expect(getLocaleMessagesRevision()).toBe(before + 1);
      expect(listener).toHaveBeenCalledTimes(1);

      await loadLocaleMessages("en");
      expect(getLocaleMessagesRevision()).toBe(before + 1);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      for (const key of Object.keys(messages.en)) delete messages.en[key];
      Object.assign(messages.en, savedMessages);
      for (const key of Object.keys(featureMessages.en)) {
        delete featureMessages.en[key];
      }
      Object.assign(featureMessages.en, savedFeatures);
    }
  });
});
