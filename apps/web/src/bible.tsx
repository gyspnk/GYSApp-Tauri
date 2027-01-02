import { createChapterSwipe } from "./chapter-swipe.js";
import { formatVerseNumbers, sortByVerseNumber } from "./verse-selection.js";
import { installReadingZoom } from "./reading-zoom.js";
import { BibleNotesPopup } from "./bible-notes-popup.js";
import { rememberDialogOpener, useDialogFocus } from "./dialog-focus.js";
import {
  type BibleNotes,
  BOOK_KEY,
  CHAPTER_KEY,
  BOOKMARKS_KEY,
  NOTES_KEY,
  HIGHLIGHTS_KEY,
  HIGHLIGHT_PALETTE_KEY,
  VERSION_KEY,
  MAX_CUSTOM_HIGHLIGHT_COLORS,
  readSavedNumber,
  readSavedVersion,
  readStringSet,
  readBibleNotes,
  readBibleHighlights,
  readCustomHighlightColors,
  makeBibleNoteId,
} from "./bible-reader-storage.js";
import { useReadinessMarker } from "./readiness.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent,
} from "react";
import { createPortal } from "react-dom";
import type {
  BibleBook,
  BibleCrossReference,
  BibleReaderPack,
} from "@gys/contracts";
import { sanitizeBibleText, type BibleVerse } from "@gys/domain";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { translate, type Locale } from "./i18n.js";
import {
  parseBibleDeepLink,
  resolveBibleDeepLink,
} from "./global-bible-search.js";
import { setBibleActivity } from "./history.js";
import { speechPlayer } from "./speech-player.js";
import { bibleSpeechLanguage } from "./bible-language.js";
import {
  calculateProportionalScroll,
  calculateVerseAnchorScroll,
  useBibleSplitController,
} from "./bible-split.js";
import { recordDiagnostic } from "./diagnostics.js";
import {
  BIBLE_FONT_SIZE_MAX,
  BIBLE_FONT_SIZE_MIN,
  decreaseBibleFontSize,
  increaseBibleFontSize,
  readBibleTypography,
  subscribeBibleTypography,
  writeBibleTypography,
  type BibleTypography,
} from "./bible-typography.js";
import { hapticTick } from "./haptics.js";
import {
  BiblePickerModal,
  BibleQuickNavOverlay,
  type QuickNavDragState,
} from "./bible-quick-nav.js";
import {
  getDistributedAssetManager,
  type ManagedDistributedAsset,
} from "./distributed-asset-manager.js";
import { loadBibleReaderPack } from "./bible-distributed.js";
import {
  loadBundledBiblePack,
  getCachedBundledBiblePack,
} from "./bible-pack-loader.js";
import {
  loadBibleBookIndex,
  ProgressiveBiblePack,
} from "./bible-progressive-pack.js";
import { Icon } from "./icons.js";
import { ChapterPane } from "./bible-chapter.js";
import {
  DEFAULT_HIGHLIGHT_COLORS,
  isCustomHighlightColor,
} from "./bible-highlights.js";
import { setBibleHeaderState } from "./bible-header-store.js";

type PackState =
  | { status: "loading" }
  | { status: "ready"; pack: BibleReaderPack }
  | { status: "error"; message: string };

type SelectionToolbarState = {
  text: string;
  verseId?: string;
  left: number;
  top: number;
};

function cleanVerse(verse: BibleVerse): string {
  return sanitizeBibleText(verse.text);
}

function speechVerseId(
  context: { path: string } | undefined,
): string | undefined {
  const marker = "#bible-verse-";
  const hashIndex = context?.path.indexOf(marker) ?? -1;
  if (hashIndex < 0) return undefined;
  const encoded = context?.path.slice(hashIndex + marker.length);
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

function findNextTarget(
  books: readonly BibleBook[],
  book: BibleBook,
  chapter: number,
  delta: number,
): { book: BibleBook; chapter: number } | undefined {
  const index = books.findIndex((candidate) => candidate.id === book.id);
  if (index < 0) return undefined;
  if (delta > 0) {
    if (chapter < book.chapters) return { book, chapter: chapter + 1 };
    const nextBook = books[index + 1];
    return nextBook ? { book: nextBook, chapter: 1 } : undefined;
  }
  if (chapter > 1) return { book, chapter: chapter - 1 };
  const previousBook = books[index - 1];
  return previousBook
    ? { book: previousBook, chapter: previousBook.chapters }
    : undefined;
}

const EMPTY_BOOKMARKS = new Set<string>();
const EMPTY_HIGHLIGHTS: Record<string, string> = {};
const EMPTY_VERSE_MAP = new Map<string, BibleVerse>();

// Fixed overlays belong inside the app's main landmark: axe's `region` rule
// reports page content that sits outside every landmark, and a body portal is
// exactly that. The shell is mounted before the interactions that open these
// layers; the body fallback keeps standalone renders working.
function fixedOverlayRoot(): HTMLElement {
  return document.getElementById("main-content") ?? document.body;
}

function safeSetStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private browsing or quota errors must not break reading.
  }
}

type PackIndex = {
  byChapter: Map<string, BibleVerse[]>;
  byId: Map<string, BibleVerse>;
  sortedByNumericId: Array<{ num: number; verse: BibleVerse }>;
};

function numericVerseId(verse: BibleVerse): number {
  return Number(verse.book) * 1_000_000 + verse.chapter * 1_000 + verse.verse;
}

const packIndexCache = new WeakMap<BibleReaderPack, PackIndex>();

function buildPackIndex(pack: BibleReaderPack): PackIndex {
  const cached = packIndexCache.get(pack);
  if (cached) return cached;
  const byChapter = new Map<string, BibleVerse[]>();
  const byId = new Map<string, BibleVerse>();
  const sortedByNumericId: Array<{ num: number; verse: BibleVerse }> = [];
  let isSorted = true;
  let prevNum = -Infinity;
  for (const verse of pack.verses) {
    const key = `${verse.book}:${verse.chapter}`;
    let list = byChapter.get(key);
    if (!list) {
      list = [];
      byChapter.set(key, list);
    }
    list.push(verse);
    byId.set(verse.id, verse);
    const num = numericVerseId(verse);
    if (num < prevNum) isSorted = false;
    prevNum = num;
    sortedByNumericId.push({ num, verse });
  }
  if (!isSorted) sortedByNumericId.sort((a, b) => a.num - b.num);
  const index = { byChapter, byId, sortedByNumericId };
  packIndexCache.set(pack, index);
  return index;
}

function buildChapterIndex(pack: BibleReaderPack): Map<string, BibleVerse[]> {
  const byChapter = new Map<string, BibleVerse[]>();
  for (const verse of pack.verses) {
    const key = `${verse.book}:${verse.chapter}`;
    let list = byChapter.get(key);
    if (!list) {
      list = [];
      byChapter.set(key, list);
    }
    list.push(verse);
  }
  return byChapter;
}

function sliceVersesByNumericRange(
  sorted: ReadonlyArray<{ num: number; verse: BibleVerse }>,
  startId: number,
  endId: number,
): BibleVerse[] {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]!.num < startId) lo = mid + 1;
    else hi = mid;
  }
  const result: BibleVerse[] = [];
  for (let i = lo; i < sorted.length && sorted[i]!.num <= endId; i += 1) {
    result.push(sorted[i]!.verse);
  }
  return result;
}

export function BiblePage({ locale }: { locale: Locale }) {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const progressivePackRef = useRef<ProgressiveBiblePack | undefined>(
    undefined,
  );
  const [packState, setPackState] = useState<PackState>(() => {
    const pack =
      readSavedVersion() === "b_tb" ? getCachedBundledBiblePack() : undefined;
    return pack ? { status: "ready", pack } : { status: "loading" };
  });
  const [selectedVersionCode, setSelectedVersionCode] =
    useState(readSavedVersion);
  const [bibleAssets, setBibleAssets] = useState<ManagedDistributedAsset[]>([]);
  const [assetCatalogReady, setAssetCatalogReady] = useState(false);
  const deepLink = useMemo(
    () => parseBibleDeepLink(searchParams),
    [searchParams],
  );
  const lastAppliedDeepLinkRef = useRef<string | undefined>(undefined);
  const [selectedBook, setSelectedBook] = useState(() =>
    readSavedNumber(BOOK_KEY, 1),
  );
  const [selectedChapter, setSelectedChapter] = useState(() =>
    readSavedNumber(CHAPTER_KEY, 1),
  );
  const selectedBookRef = useRef(selectedBook);
  selectedBookRef.current = selectedBook;
  const [bookmarks, setBookmarks] = useState<Set<string>>(() =>
    readStringSet(BOOKMARKS_KEY),
  );
  const [notes, setNotes] = useState<BibleNotes>(readBibleNotes);
  const [highlights, setHighlights] =
    useState<Record<string, string>>(readBibleHighlights);
  const [customHighlightColors, setCustomHighlightColors] = useState(
    readCustomHighlightColors,
  );
  useEffect(() => {
    const onCloudSyncApplied = () => {
      setBookmarks(readStringSet(BOOKMARKS_KEY));
      setNotes(readBibleNotes());
      setHighlights(readBibleHighlights());
      setCustomHighlightColors(readCustomHighlightColors());
    };
    window.addEventListener("gys-cloud-sync-applied", onCloudSyncApplied);
    return () =>
      window.removeEventListener("gys-cloud-sync-applied", onCloudSyncApplied);
  }, []);
  const quickNavSuppressTimerRef = useRef<number | undefined>(undefined);
  const copiedTimerRef = useRef<number | undefined>(undefined);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const noteFocusTimerRef = useRef<number | undefined>(undefined);
  const scrollIntoViewTimerRef = useRef<number | undefined>(undefined);
  const bookRef = useRef<BibleBook | undefined>(undefined);
  const booksRef = useRef<BibleBook[]>([]);
  const chapterRef = useRef(1);
  useEffect(() => {
    return () => {
      if (quickNavSuppressTimerRef.current !== undefined)
        window.clearTimeout(quickNavSuppressTimerRef.current);
      if (copiedTimerRef.current !== undefined)
        window.clearTimeout(copiedTimerRef.current);
      if (toastTimerRef.current !== undefined)
        window.clearTimeout(toastTimerRef.current);
      if (noteFocusTimerRef.current !== undefined)
        window.clearTimeout(noteFocusTimerRef.current);
      if (scrollIntoViewTimerRef.current !== undefined)
        window.clearTimeout(scrollIntoViewTimerRef.current);
    };
  }, []);
  const [selectedVerseId, setSelectedVerseId] = useState<string>();
  const [multiVerseIds, setMultiVerseIds] = useState<string[]>([]);
  const multiAnchorRef = useRef<string | undefined>(undefined);
  const [noteTargetIds, setNoteTargetIds] = useState<string[]>([]);
  const [selectedNoteId, setSelectedNoteId] = useState<string>();
  const selectedNoteIdRef = useRef<string | undefined>(undefined);
  selectedNoteIdRef.current = selectedNoteId;
  const [noteDraft, setNoteDraft] = useState("");
  const [speaking, setSpeaking] = useState(false);
  const [speechControlsOpen, setSpeechControlsOpen] = useState(
    () => searchParams.get("settings") === "audio",
  );
  const [copied, setCopied] = useState(false);
  const [toast, setToast] = useState("");
  const flashToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== undefined)
      window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = undefined;
      setToast("");
    }, 2400);
  }, []);
  const [selectionToolbar, setSelectionToolbar] = useState<
    SelectionToolbarState | undefined
  >();
  const [secondaryVersionCode, setSecondaryVersionCode] = useState(() => {
    if (typeof window === "undefined") return "b_tb";
    return localStorage.getItem("gys-bible-secondary-version") ?? "b_tb";
  });
  const [secondaryPackState, setSecondaryPackState] = useState<PackState>({
    status: "loading",
  });
  const [secondaryPackAttempt, setSecondaryPackAttempt] = useState(0);
  const [crossRefModal, setCrossRefModal] = useState<
    | {
        pericopeId: string;
        title: string;
        refs: readonly BibleCrossReference[];
      }
    | undefined
  >(undefined);
  const crossRefDialogRef = useRef<HTMLDivElement>(null);
  const crossRefOpenerRef = useRef<HTMLElement | null>(null);
  useDialogFocus({
    open: crossRefModal !== undefined,
    dialogRef: crossRefDialogRef,
    openerRef: crossRefOpenerRef,
    onClose: () => setCrossRefModal(undefined),
    initialFocusSelector: ".bible-crossref-close",
  });
  const {
    splitView,
    setSplitView,
    splitRatio,
    setSplitRatio,
    splitLayoutRef,
    startSplitDrag,
    syncScroll,
    setSyncScroll,
    toggleSyncScroll,
    isStacked,
  } = useBibleSplitController();
  const pageZoomRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (pageZoomRef.current) return installReadingZoom(pageZoomRef.current);
  }, []);
  // Remember that this reader opened the Bible so the next home visit can
  // warm the 7.6 MB pack in the background (see route-preload).
  useEffect(() => {
    try {
      window.localStorage.setItem("gys-bible-visited", "1");
    } catch {
      // Private modes may refuse storage; the marker is only an optimization.
    }
  }, []);
  const primaryScrollRef = useRef<HTMLDivElement | null>(null);
  const secondaryScrollRef = useRef<HTMLDivElement | null>(null);
  const isSyncingRef = useRef(false);

  const [pickerModalOpen, setPickerModalOpen] = useState(false);
  const pickerTriggerRef = useRef<HTMLElement | null>(null);
  const [notesPopupOpen, setNotesPopupOpen] = useState(false);
  const [packAttempt, setPackAttempt] = useState(0);
  useEffect(() => {
    if (packState.status === "error")
      recordDiagnostic(
        "warn",
        "bible.pack.error",
        new Error(packState.message),
      );
  }, [packState]);
  const [quickNavDrag, setQuickNavDrag] = useState<
    QuickNavDragState | undefined
  >(undefined);
  const chapterSwipe = useRef(createChapterSwipe());
  const quickNavRef = useRef<
    | {
        pointerId: number;
        startX: number;
        startY: number;
        startTime: number;
        hasDragged: boolean;
        levelStartY: number;
        currentY: number;
        activeColumn: "book" | "chapter" | "verse";
        initialBookIndex: number;
        initialChapter: number;
        initialVerse: number;
        currentBookId: number;
        currentChapter: number;
        currentVerse: number;
      }
    | undefined
  >(undefined);
  const suppressQuickNavClickRef = useRef(false);
  const [typography, setTypography] = useState<BibleTypography>(() =>
    readBibleTypography(),
  );
  const typographyRef = useRef(typography);
  typographyRef.current = typography;
  const changeFontSize = useCallback((direction: 1 | -1) => {
    const next =
      direction === 1
        ? increaseBibleFontSize(typographyRef.current)
        : decreaseBibleFontSize(typographyRef.current);
    typographyRef.current = next;
    // Persist from the event handler: React may replay state updaters in dev.
    writeBibleTypography(next);
    setTypography(next);
  }, []);
  const openPickerModal = useCallback((trigger?: HTMLElement | null) => {
    pickerTriggerRef.current =
      trigger ??
      (typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    setPickerModalOpen(true);
  }, []);
  const closePickerModal = useCallback(() => {
    setPickerModalOpen(false);
    window.requestAnimationFrame(() => {
      const target = pickerTriggerRef.current;
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  }, []);
  useEffect(
    () => subscribeBibleTypography(() => setTypography(readBibleTypography())),
    [],
  );
  useEffect(() => {
    let active = true;
    const manager = getDistributedAssetManager();
    const refresh = async () => {
      try {
        const statuses = await manager.loadStatuses();
        if (active) {
          setBibleAssets(statuses.filter((asset) => asset.kind === "bible"));
          setAssetCatalogReady(true);
        }
      } catch {
        if (active) setAssetCatalogReady(true);
      }
    };
    void refresh();
    const onAssetsChanged = () => void refresh();
    window.addEventListener("gys-distributed-assets-change", onAssetsChanged);
    return () => {
      active = false;
      window.removeEventListener(
        "gys-distributed-assets-change",
        onAssetsChanged,
      );
    };
  }, []);

  const startQuickNav = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    pickerTriggerRef.current = event.currentTarget;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    suppressQuickNavClickRef.current = false;
    const bookId = bookRef.current?.id ?? selectedBookRef.current;
    const currentChapter = chapterRef.current;
    quickNavRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: Date.now(),
      hasDragged: false,
      levelStartY: event.clientY,
      currentY: event.clientY,
      activeColumn: "book",
      initialBookIndex: Math.max(
        0,
        booksRef.current.findIndex((candidate) => candidate.id === bookId),
      ),
      initialChapter: currentChapter,
      initialVerse: 1,
      currentBookId: bookId,
      currentChapter,
      currentVerse: 1,
    };
  }, []);

  const quickNavKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const currentBook = bookRef.current;
      if (!currentBook) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openPickerModal(event.currentTarget);
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        setSelectedChapter((value) => Math.max(1, value - 1));
      } else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        setSelectedChapter((value) =>
          Math.min(currentBook.chapters, value + 1),
        );
      }
    },
    [openPickerModal],
  );

  const syncPaneByVerseAnchor = (
    source: HTMLDivElement,
    target: HTMLDivElement,
  ) => {
    const sourceRows = source.querySelectorAll<HTMLElement>(".verse-row");
    const targetRows = target.querySelectorAll<HTMLElement>(".verse-row");
    const sourceTop = source.getBoundingClientRect().top;
    let lo = 0;
    let hi = sourceRows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sourceRows[mid]!.getBoundingClientRect().bottom > sourceTop + 1) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    const sourceIndex = lo < sourceRows.length ? lo : -1;
    const targetIndex =
      sourceIndex < 0 || targetRows.length === 0
        ? -1
        : calculateVerseAnchorScroll(
            sourceIndex + 1,
            sourceRows.length,
            targetRows.length,
          ) - 1;
    const sourceRow = sourceRows[sourceIndex];
    const targetRow = targetRows[targetIndex];
    if (!sourceRow || !targetRow) {
      target.scrollTop = calculateProportionalScroll(
        source.scrollTop,
        source.scrollHeight,
        source.clientHeight,
        target.scrollHeight,
        target.clientHeight,
      );
      return;
    }

    const sourceRect = sourceRow.getBoundingClientRect();
    const targetRect = targetRow.getBoundingClientRect();
    const targetTop = target.getBoundingClientRect().top;
    const verseProgress =
      sourceRect.height > 0
        ? Math.max(
            0,
            Math.min(1, (sourceTop - sourceRect.top) / sourceRect.height),
          )
        : 0;
    target.scrollTop +=
      targetRect.top - targetTop + verseProgress * targetRect.height;
  };

  const onPrimaryScroll = () => {
    if (!splitView || !syncScroll || isSyncingRef.current) return;
    const primary = primaryScrollRef.current;
    const secondary = secondaryScrollRef.current;
    if (!primary || !secondary) return;
    isSyncingRef.current = true;
    syncPaneByVerseAnchor(primary, secondary);
    requestAnimationFrame(() => {
      isSyncingRef.current = false;
    });
  };

  const onSecondaryScroll = () => {
    if (!splitView || !syncScroll || isSyncingRef.current) return;
    const primary = primaryScrollRef.current;
    const secondary = secondaryScrollRef.current;
    if (!primary || !secondary) return;
    isSyncingRef.current = true;
    syncPaneByVerseAnchor(secondary, primary);
    requestAnimationFrame(() => {
      isSyncingRef.current = false;
    });
  };

  // A cross-space search result can deep-link straight to a verse. The
  // reference is applied only after the offline pack validates it, so an
  // invalid or stale link falls back to the saved reading position instead
  // of leaving the reader on a missing chapter. Re-applying the same
  // reference is a no-op, so revisiting the route does not fight the user's
  // manual navigation.
  useEffect(() => {
    if (!deepLink) return;
    const key = `${location.key}:${deepLink.version ?? ""}:${deepLink.book}:${deepLink.chapter}:${deepLink.verse}`;
    if (lastAppliedDeepLinkRef.current === key) return;
    if (deepLink.version) {
      if (deepLink.version !== "b_tb") {
        if (!assetCatalogReady) return;
        const versionAvailable = bibleAssets.some(
          (asset) =>
            asset.code === deepLink.version &&
            (asset.state === "installed" || asset.state === "update"),
        );
        if (!versionAvailable) return;
      }
      if (selectedVersionCode !== deepLink.version) {
        setPackState({ status: "loading" });
        setSelectedVerseId(undefined);
        setSelectedVersionCode(deepLink.version);
        safeSetStorage(VERSION_KEY, deepLink.version);
        return;
      }
    }
    if (packState.status !== "ready") return;
    const resolved = resolveBibleDeepLink(packState.pack, deepLink);
    if (!resolved) return;
    lastAppliedDeepLinkRef.current = key;
    setSelectedBook(resolved.bookId);
    setSelectedChapter(resolved.chapter);
    setSelectedVerseId(
      `${resolved.bookId}:${resolved.chapter}:${resolved.verse}`,
    );
  }, [
    assetCatalogReady,
    bibleAssets,
    deepLink,
    location.key,
    packState,
    selectedVersionCode,
  ]);

  useEffect(() => {
    const controller = new AbortController();
    let idleId: number | undefined;
    let fallbackTimer: number | undefined;
    const cached =
      selectedVersionCode === "b_tb" ? getCachedBundledBiblePack() : undefined;
    setPackState(
      cached ? { status: "ready", pack: cached } : { status: "loading" },
    );
    const loadFull = () =>
      selectedVersionCode === "b_tb"
        ? loadBundledBiblePack()
        : loadBibleReaderPack(
            selectedVersionCode,
            getDistributedAssetManager().getStore(),
          );
    let request: Promise<BibleReaderPack> | undefined;
    // The shelf index is one small file and lets the reader paint the chapter
    // it was opened on, instead of waiting for the whole 1,7 MB pack. On a
    // slow link the full pack would compete with that first book, so it is
    // started once the painted snapshot is in place (fallbacks keep it
    // correct when the index is unavailable).
    const startFullPack = () => {
      if (controller.signal.aborted || request) return;
      request = loadFull();
      void request
        .then((pack) => {
          if (controller.signal.aborted) return;
          progressivePackRef.current = undefined;
          setPackState({ status: "ready", pack });
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted)
            setPackState({
              status: "error",
              message:
                error instanceof Error
                  ? error.message
                  : "Unable to load the offline TB reader",
            });
        });
    };
    const startFullPackWhenIdle = () => {
      if (controller.signal.aborted || request) return;
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(() => startFullPack(), {
          timeout: 1_500,
        });
      } else {
        fallbackTimer = window.setTimeout(startFullPack, 600);
      }
    };
    progressivePackRef.current = undefined;
    if (selectedVersionCode !== "b_tb") {
      startFullPack();
    } else {
      void loadBibleBookIndex()
        .then(async (index) => {
          const progressive = new ProgressiveBiblePack(index);
          progressivePackRef.current = progressive;
          await progressive.ensure(String(selectedBookRef.current));
          if (controller.signal.aborted) return;
          const snapshot = progressive.snapshot();
          if (!snapshot) {
            startFullPack();
            return;
          }
          setPackState((current) =>
            current.status === "loading"
              ? { status: "ready", pack: snapshot }
              : current,
          );
          startFullPackWhenIdle();
        })
        .catch((error: unknown) => {
          progressivePackRef.current = undefined;
          console.warn("[bible] progressive pack unavailable", error);
          startFullPack();
        });
    }
    return () => {
      controller.abort();
      if (
        idleId !== undefined &&
        typeof window.cancelIdleCallback === "function"
      ) {
        window.cancelIdleCallback(idleId);
      }
      if (fallbackTimer !== undefined) {
        window.clearTimeout(fallbackTimer);
      }
    };
  }, [packAttempt, selectedVersionCode]);

  // While the full pack is still arriving, opening another book loads just
  // that book's file and refreshes the growing snapshot.
  useEffect(() => {
    const progressive = progressivePackRef.current;
    if (!progressive) return;
    void progressive.ensure(String(selectedBook)).then(() => {
      const snapshot = progressive.snapshot();
      if (snapshot) setPackState({ status: "ready", pack: snapshot });
    });
  }, [selectedBook]);

  useEffect(() => {
    safeSetStorage("gys-bible-secondary-version", secondaryVersionCode);
  }, [secondaryVersionCode]);

  useEffect(() => {
    if (!splitView) return;
    if (
      secondaryVersionCode === selectedVersionCode &&
      packState.status === "ready"
    ) {
      setSecondaryPackState({ status: "ready", pack: packState.pack });
      return;
    }
    const controller = new AbortController();
    setSecondaryPackState({ status: "loading" });
    const request =
      secondaryVersionCode === "b_tb"
        ? loadBundledBiblePack()
        : loadBibleReaderPack(
            secondaryVersionCode,
            getDistributedAssetManager().getStore(),
          );
    void request
      .then((pack) => {
        if (!controller.signal.aborted)
          setSecondaryPackState({ status: "ready", pack });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setSecondaryPackState({
            status: "error",
            message:
              error instanceof Error
                ? error.message
                : "Unable to load secondary pack",
          });
      });
    return () => controller.abort();
  }, [
    splitView,
    secondaryVersionCode,
    selectedVersionCode,
    packState,
    packAttempt,
    secondaryPackAttempt,
  ]);

  const books = useMemo(
    () => (packState.status === "ready" ? packState.pack.books : []),
    [packState],
  );
  const packIndex = useMemo(
    () =>
      packState.status === "ready" ? buildPackIndex(packState.pack) : undefined,
    [packState],
  );
  const secondaryByChapter = useMemo(
    () =>
      secondaryPackState.status === "ready"
        ? buildChapterIndex(secondaryPackState.pack)
        : undefined,
    [secondaryPackState],
  );
  const bibleVersionOptions = useMemo(
    () => [
      { value: "b_tb", label: "Terjemahan Baru", shortLabel: "TB" },
      ...bibleAssets
        .filter(
          (asset) =>
            asset.code !== "b_tb" &&
            (asset.state === "installed" || asset.state === "update"),
        )
        .map((asset) => {
          const raw = asset.code.replace(/^b_/, "").toUpperCase();
          const short =
            raw === "TB" ||
            asset.title.toLowerCase().includes("terjemahan baru")
              ? "TB"
              : raw === "KJV" ||
                  asset.title.toLowerCase().includes("king james")
                ? "KJV"
                : raw === "CUV" ||
                    asset.title.toLowerCase().includes("chinese union")
                  ? "CUV"
                  : raw === "AYT"
                    ? "AYT"
                    : raw === "BBE"
                      ? "BBE"
                      : raw.length <= 5
                        ? raw
                        : asset.title.slice(0, 4).toUpperCase();
          return { value: asset.code, label: asset.title, shortLabel: short };
        }),
    ],
    [bibleAssets],
  );
  useEffect(() => {
    if (!assetCatalogReady || selectedVersionCode === "b_tb") return;
    if (
      bibleVersionOptions.some((option) => option.value === selectedVersionCode)
    )
      return;
    setSelectedVersionCode("b_tb");
    safeSetStorage(VERSION_KEY, "b_tb");
  }, [assetCatalogReady, bibleVersionOptions, selectedVersionCode]);
  const book =
    books.find((candidate) => candidate.id === selectedBook) ?? books[0];
  const chapter = Math.min(selectedChapter, book?.chapters ?? selectedChapter);
  bookRef.current = book;
  booksRef.current = books;
  chapterRef.current = chapter;
  // Each held level advances after two seconds; only releasing on Ayat commits.
  const quickNavLevel = quickNavDrag?.activeColumn;
  const quickNavHeldValue = quickNavDrag
    ? quickNavDrag.activeColumn === "book"
      ? quickNavDrag.bookId
      : quickNavDrag.activeColumn === "chapter"
        ? quickNavDrag.chapter
        : quickNavDrag.verse
    : undefined;
  useEffect(() => {
    if (!quickNavLevel || quickNavLevel === "verse") return;
    if (quickNavDrag?.isOutside) return;
    const timer = window.setTimeout(() => {
      const active = quickNavRef.current;
      if (!active || !active.hasDragged) return;
      if (quickNavDrag?.isOutside) return;
      hapticTick("hold");
      active.levelStartY = active.currentY;
      if (quickNavLevel === "book") {
        active.activeColumn = "chapter";
        active.initialChapter = 1;
        active.currentChapter = 1;
        active.currentVerse = 1;
        setQuickNavDrag((value) =>
          value
            ? {
                ...value,
                activeColumn: "chapter",
                chapter: 1,
                verse: 1,
                isOutside: false,
              }
            : value,
        );
      } else {
        active.activeColumn = "verse";
        active.initialVerse = 1;
        active.currentVerse = 1;
        setQuickNavDrag((value) =>
          value
            ? { ...value, activeColumn: "verse", verse: 1, isOutside: false }
            : value,
        );
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [quickNavHeldValue, quickNavLevel, quickNavDrag?.isOutside]);

  const quickNavValueAtPoint = (clientX: number, clientY: number) => {
    const list = document.querySelector<HTMLElement>(".quick-nav-column-list");
    if (!list) return undefined;
    const bounds = list.getBoundingClientRect();
    if (
      clientX < bounds.left ||
      clientX > bounds.right ||
      clientY < bounds.top ||
      clientY > bounds.bottom
    ) {
      return undefined;
    }
    let closest: { value: number; distance: number } | undefined;
    for (const item of list.querySelectorAll<HTMLElement>(
      "[data-quick-nav-value]",
    )) {
      const rect = item.getBoundingClientRect();
      const distance =
        (clientX - (rect.left + rect.right) / 2) ** 2 +
        (clientY - (rect.top + rect.bottom) / 2) ** 2;
      const value = Number(item.dataset.quickNavValue);
      if (Number.isFinite(value) && (!closest || distance < closest.distance)) {
        closest = { value, distance };
      }
    }
    return closest?.value;
  };

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const active = quickNavRef.current;
      if (!active || active.pointerId !== event.pointerId) return;
      const dx = event.clientX - active.startX;
      const dy = event.clientY - active.startY;
      active.currentY = event.clientY;

      if (!active.hasDragged && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
        active.hasDragged = true;
        const currentBook =
          books.find((candidate) => candidate.id === active.currentBookId) ??
          book;
        setQuickNavDrag({
          activeColumn: "book",
          bookId: active.currentBookId,
          chapter: active.currentChapter,
          verse: 1,
          bookName: currentBook?.name ?? translate(locale, "nav.bible"),
          totalChapters: currentBook?.chapters ?? 1,
          totalVerses: 1,
          isOutside: false,
        });
      }

      if (!active.hasDragged) return;

      event.preventDefault();
      const pointedValue = quickNavValueAtPoint(event.clientX, event.clientY);
      const isOutside = pointedValue === undefined;
      if (isOutside) {
        // di luar box aktif → deselect, tidak auto proceed sampai kembali ke dalam
        setQuickNavDrag((prev) =>
          prev && !prev.isOutside ? { ...prev, isOutside: true } : prev,
        );
        return;
      }
      let nextBookId = active.currentBookId;
      let nextChapter = active.currentChapter;
      let nextVerse = active.currentVerse;
      if (active.activeColumn === "book") {
        const index = books.findIndex(
          (candidate) => candidate.id === pointedValue,
        );
        if (index !== -1) {
          nextBookId = books[index]!.id;
          nextChapter = 1;
          nextVerse = 1;
        }
      }
      const currentB =
        books.find((candidate) => candidate.id === nextBookId) ?? book!;
      if (active.activeColumn === "chapter" && currentB) {
        nextChapter = Math.min(currentB.chapters, pointedValue);
        nextVerse = 1;
      }
      const totalVerses = packIndex
        ? (packIndex.byChapter.get(`${nextBookId}:${nextChapter}`)?.length ??
            0) ||
          1
        : 30;
      if (active.activeColumn === "verse") {
        nextVerse = Math.min(totalVerses, pointedValue);
      }

      if (
        nextBookId !== active.currentBookId ||
        nextChapter !== active.currentChapter ||
        nextVerse !== active.currentVerse
      ) {
        hapticTick("light");
        active.currentBookId = nextBookId;
        active.currentChapter = nextChapter;
        active.currentVerse = nextVerse;
      }

      setQuickNavDrag((prev) =>
        prev &&
        prev.activeColumn === active.activeColumn &&
        prev.bookId === nextBookId &&
        prev.chapter === nextChapter &&
        prev.verse === nextVerse &&
        prev.isOutside === false
          ? prev
          : {
              activeColumn: active.activeColumn,
              bookId: nextBookId,
              chapter: nextChapter,
              verse: nextVerse,
              bookName: currentB?.name ?? translate(locale, "nav.bible"),
              totalChapters: currentB?.chapters ?? 1,
              totalVerses,
              isOutside: false,
            },
      );
    };

    const end = (event: PointerEvent) => {
      const active = quickNavRef.current;
      if (!active || active.pointerId !== event.pointerId) return;

      if (active.hasDragged) {
        suppressQuickNavClickRef.current = true;
        setPickerModalOpen(false);
        const targetChapter =
          active.activeColumn === "book" ? 1 : active.currentChapter;
        const targetVerse =
          active.activeColumn === "verse" ? active.currentVerse : 1;
        setSelectedBook(active.currentBookId);
        setSelectedChapter(targetChapter);
        setSelectedVerseId(
          `${active.currentBookId}:${targetChapter}:${targetVerse}`,
        );
        quickNavRef.current = undefined;
        setQuickNavDrag(undefined);
        if (quickNavSuppressTimerRef.current !== undefined)
          window.clearTimeout(quickNavSuppressTimerRef.current);
        quickNavSuppressTimerRef.current = window.setTimeout(() => {
          quickNavSuppressTimerRef.current = undefined;
          suppressQuickNavClickRef.current = false;
        }, 750);
      } else {
        quickNavRef.current = undefined;
        setQuickNavDrag(undefined);
        setPickerModalOpen(true);
      }
    };

    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [book, books, packIndex]);

  const chapterVerses = useMemo(() => {
    if (!packIndex || !book) return [];
    return packIndex.byChapter.get(`${book.id}:${chapter}`) ?? [];
  }, [book, chapter, packIndex]);
  useReadinessMarker(
    "gys-bible-chapter-ready",
    packState.status === "ready" && chapterVerses.length > 0,
  );
  const nextTarget = useMemo(
    () => (book ? findNextTarget(books, book, chapter, 1) : undefined),
    [books, book, chapter],
  );
  const secondaryChapter = useMemo(() => {
    if (
      !splitView ||
      secondaryPackState.status !== "ready" ||
      !secondaryByChapter ||
      !book
    )
      return undefined;
    const pack = secondaryPackState.pack;
    const secondaryBook =
      pack.books.find((candidate) => candidate.id === selectedBook) ??
      pack.books.find(
        (candidate) => String(candidate.id) === String(book.id),
      ) ??
      book;
    return {
      book: secondaryBook,
      verses: secondaryByChapter.get(`${secondaryBook.id}:${chapter}`) ?? [],
    };
  }, [
    splitView,
    secondaryPackState,
    secondaryByChapter,
    selectedBook,
    book,
    chapter,
  ]);
  const selectedVerse = selectedVerseId
    ? chapterVerses.find((verse) => verse.id === selectedVerseId)
    : undefined;

  const [exitingVerse, setExitingVerse] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const activeVerseRef = useRef<BibleVerse | undefined>(undefined);

  if (selectedVerse) {
    activeVerseRef.current = selectedVerse;
  }

  const handleCloseSelectedVerse = useCallback(() => {
    setMultiVerseIds([]);
    setExitingVerse(true);
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    exitTimerRef.current = setTimeout(() => {
      setSelectedVerseId(undefined);
      setExitingVerse(false);
      activeVerseRef.current = undefined;
    }, 180);
  }, []);

  useEffect(() => {
    return () => {
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setMultiVerseIds([]);
  }, [selectedBook, selectedChapter]);

  useEffect(() => {
    if (notesPopupOpen) return;
    setNoteTargetIds([]);
  }, [notesPopupOpen]);

  useEffect(() => {
    if (selectedVerseId) {
      setExitingVerse(false);
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
    }
  }, [selectedVerseId]);

  const multiSelectedVerses = useMemo(() => {
    if (!multiVerseIds.length || !packIndex) return [];
    return multiVerseIds
      .map((id) => packIndex.byId.get(id))
      .filter((verse): verse is BibleVerse => Boolean(verse));
  }, [multiVerseIds, packIndex]);
  const multiMode = multiVerseIds.length > 0;
  const toolbarVerse =
    (multiMode ? multiSelectedVerses[0] : selectedVerse) ??
    (exitingVerse ? activeVerseRef.current : undefined);

  useEffect(() => {
    const onSelectionChange = () => {
      const selection = window.getSelection();
      const text = selection?.toString().trim() ?? "";
      if (!selection || selection.isCollapsed || text.length < 2) {
        setSelectionToolbar(undefined);
        return;
      }
      const node = selection.anchorNode;
      const element =
        node?.nodeType === Node.ELEMENT_NODE
          ? (node as Element)
          : node?.parentElement;
      const reader = element?.closest(".bible-reader");
      if (!reader) {
        setSelectionToolbar(undefined);
        return;
      }
      const range = selection.rangeCount ? selection.getRangeAt(0) : undefined;
      const rect = range?.getBoundingClientRect();
      if (!rect) return;
      const verse = element?.closest<HTMLElement>(".verse-row");
      const left = Math.max(8, Math.min(window.innerWidth - 280, rect.left));
      const top =
        rect.top < 64
          ? Math.min(window.innerHeight - 52, rect.bottom + 8)
          : rect.top - 52;
      setSelectionToolbar({
        text,
        left,
        top,
        ...(verse?.id ? { verseId: verse.id.replace("bible-verse-", "") } : {}),
      });
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () =>
      document.removeEventListener("selectionchange", onSelectionChange);
  }, []);
  const speechSnapshot = useSyncExternalStore(
    speechPlayer.subscribe,
    speechPlayer.snapshot,
    speechPlayer.snapshot,
  );
  useEffect(() => {
    speechPlayer.warm();
  }, []);
  const speechAvailable =
    typeof window !== "undefined" && speechSnapshot.available;
  const bibleLanguageTag = bibleSpeechLanguage(selectedVersionCode);
  const speakingVerseId = useMemo(
    () =>
      speechSnapshot.status === "speaking" || speechSnapshot.status === "paused"
        ? speechVerseId(speechSnapshot.context)
        : undefined,
    [speechSnapshot.context, speechSnapshot.status],
  );
  useEffect(() => {
    setSpeaking(
      speechSnapshot.status === "loading" ||
        speechSnapshot.status === "speaking" ||
        speechSnapshot.status === "paused",
    );
  }, [speechSnapshot.status]);

  useEffect(() => {
    if (!book) return;
    // Keep the chapter within the book's bounds. Do NOT re-write
    // `selectedBook` here: `book` is derived from `selectedBook` at render
    // time, so writing it back would clobber a freshly applied deep-link
    // (e.g. /bible?book=43 opens Yohanes, not the previous Kejadian).
    setSelectedChapter((value) => Math.min(value, book.chapters));
  }, [book]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    safeSetStorage(BOOK_KEY, String(selectedBook));
    safeSetStorage(CHAPTER_KEY, String(chapter));
    safeSetStorage(
      "gys-bible-last-reading",
      JSON.stringify({ book: book?.name, chapter }),
    );
    if (book) setBibleActivity(book.name, chapter);
  }, [book, chapter, selectedBook]);

  useEffect(() => {
    safeSetStorage(BOOKMARKS_KEY, JSON.stringify([...bookmarks]));
  }, [bookmarks]);
  useEffect(() => {
    safeSetStorage(NOTES_KEY, JSON.stringify(notes));
  }, [notes]);
  useEffect(() => {
    safeSetStorage(HIGHLIGHTS_KEY, JSON.stringify(highlights));
  }, [highlights]);
  useEffect(() => {
    safeSetStorage(
      HIGHLIGHT_PALETTE_KEY,
      JSON.stringify(customHighlightColors),
    );
  }, [customHighlightColors]);
  useEffect(() => {
    if (!selectedVerseId) {
      setSelectedNoteId(undefined);
      setNoteDraft("");
      return;
    }
    const verseNotes = notes[selectedVerseId] ?? [];
    const selectedNote =
      verseNotes.find((note) => note.id === selectedNoteIdRef.current) ??
      verseNotes[0];
    if (selectedNote?.id !== selectedNoteIdRef.current)
      setSelectedNoteId(selectedNote?.id);
    setNoteDraft(selectedNote?.text ?? "");
    if (scrollIntoViewTimerRef.current !== undefined)
      window.clearTimeout(scrollIntoViewTimerRef.current);
    scrollIntoViewTimerRef.current = window.setTimeout(() => {
      scrollIntoViewTimerRef.current = undefined;
      document
        .getElementById(`bible-verse-${selectedVerseId}`)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 0);
  }, [chapterVerses, notes, selectedVerseId]);
  useEffect(() => {
    if (!speakingVerseId || !window.location.pathname.endsWith("/bible"))
      return;
    const frame = window.requestAnimationFrame(() => {
      document
        .getElementById(`bible-verse-${speakingVerseId}`)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [speakingVerseId]);
  const navigateBy = (delta: number) => {
    if (!book) return;
    const target = findNextTarget(books, book, chapter, delta);
    if (!target) return;
    setSelectedBook(target.book.id);
    setSelectedChapter(target.chapter);
    setSelectedVerseId(undefined);
  };

  const toggleBookmark = (id: string) => {
    hapticTick("medium");
    setBookmarks((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectVerse = (
    verse: BibleVerse,
    modifiers?: { shiftKey?: boolean; additive?: boolean; longPress?: boolean },
  ) => {
    setNoteTargetIds([]);
    if (multiMode) {
      const anchor = multiAnchorRef.current;
      const anchorIndex = anchor
        ? chapterVerses.findIndex((item) => item.id === anchor)
        : -1;
      const targetIndex = chapterVerses.findIndex(
        (item) => item.id === verse.id,
      );
      if (modifiers?.shiftKey && anchorIndex >= 0 && targetIndex >= 0) {
        const from = Math.min(anchorIndex, targetIndex);
        const to = Math.max(anchorIndex, targetIndex);
        const range = chapterVerses.slice(from, to + 1).map((item) => item.id);
        setMultiVerseIds((current) => [
          ...current,
          ...range.filter((id) => !current.includes(id)),
        ]);
        return;
      }
      multiAnchorRef.current = verse.id;
      setMultiVerseIds((current) => {
        const next = current.includes(verse.id)
          ? current.filter((id) => id !== verse.id)
          : [...current, verse.id];
        // Dropping verses one by one should end in a normal single selection,
        // not in an empty multi mode with nothing to do.
        if (next.length === 1) {
          setSelectedVerseId(next[0]);
          multiAnchorRef.current = next[0];
          return [];
        }
        return next;
      });
      return;
    }
    // A second tap is itself the signal: with one verse selected, tapping a
    // different verse selects both instead of replacing the first one. There is
    // no mode button to press first.
    if (
      selectedVerseId &&
      selectedVerseId !== verse.id &&
      !modifiers?.additive &&
      !modifiers?.longPress &&
      !modifiers?.shiftKey
    ) {
      multiAnchorRef.current = verse.id;
      setMultiVerseIds([selectedVerseId, verse.id]);
      setSelectedVerseId(undefined);
      setExitingVerse(false);
      hapticTick("light");
      return;
    }
    // Adaptive entry: a long press, ⌘/Ctrl click or shift click is itself the
    // signal that the reader wants more than one verse, so no mode button has
    // to be pressed first.
    if (modifiers?.additive || modifiers?.longPress || modifiers?.shiftKey) {
      const anchor = selectedVerseId ?? verse.id;
      const anchorIndex = chapterVerses.findIndex((item) => item.id === anchor);
      const targetIndex = chapterVerses.findIndex(
        (item) => item.id === verse.id,
      );
      const picked =
        modifiers.shiftKey && anchorIndex >= 0 && targetIndex >= 0
          ? chapterVerses
              .slice(
                Math.min(anchorIndex, targetIndex),
                Math.max(anchorIndex, targetIndex) + 1,
              )
              .map((item) => item.id)
          : [verse.id];
      multiAnchorRef.current = anchor;
      setMultiVerseIds(Array.from(new Set(picked)));
      setSelectedVerseId(undefined);
      setExitingVerse(false);
      hapticTick("light");
      return;
    }
    setSelectedVerseId((current) =>
      current === verse.id ? undefined : verse.id,
    );
  };

  const clearMultiSelect = () => {
    multiAnchorRef.current = undefined;
    setMultiVerseIds([]);
    setNoteTargetIds([]);
  };

  useEffect(() => {
    if (!multiMode && !selectedVerseId && !selectionToolbar) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Dialogs own Escape while they are open.
      if (document.querySelector('[role="dialog"]')) return;
      if (multiMode) {
        clearMultiSelect();
      }
      if (selectedVerseId) {
        setSelectedVerseId(undefined);
      }
      if (selectionToolbar) {
        setSelectionToolbar(undefined);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [multiMode, selectedVerseId, selectionToolbar, clearMultiSelect]);

  const speakVerses = (verses: readonly BibleVerse[]) => {
    if (!verses.length || !speechAvailable) return;
    setSpeaking(true);
    const options = {
      rate: speechSnapshot.rate,
      pitch: speechSnapshot.pitch,
      volume: speechSnapshot.volume,
      languageTag: bibleLanguageTag,
      ...(speechSnapshot.voiceId ? { voiceId: speechSnapshot.voiceId } : {}),
    };
    void speechPlayer
      .speak(
        verses.map((verse) => ({
          id: verse.id,
          text: `${verse.verse}. ${cleanVerse(verse)}`,
          context: {
            path: `/bible#bible-verse-${encodeURIComponent(verse.id)}`,
            label: `${book?.name ?? translate(locale, "nav.bible")} ${verse.chapter}:${verse.verse}`,
          },
        })),
        options,
      )
      .finally(() => setSpeaking(false));
  };

  const copyText = async (
    text: string,
    message = translate(locale, "bible.copied"),
  ) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      flashToast(message);
      if (copiedTimerRef.current !== undefined)
        window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = undefined;
        setCopied(false);
      }, 1600);
      return message;
    } catch {
      setCopied(false);
      return undefined;
    }
  };

  const copyChapter = async () => {
    if (!chapterVerses.length) return;
    await copyText(
      `${book?.name ?? ""} ${chapter}\n${chapterVerses
        .map((verse) => `${verse.verse}. ${cleanVerse(verse)}`)
        .join("\n")}`,
    );
  };

  useEffect(() => {
    if (packState.status !== "ready" || !book) {
      setBibleHeaderState(null);
      return;
    }

    setBibleHeaderState({
      active: true,
      bookName: book.name,
      chapter,
      totalChapters: book.chapters,
      verseCount: chapterVerses.length,
      versionCode: selectedVersionCode,
      versionOptions: bibleVersionOptions,
      onSelectVersion: (value) => {
        setSelectedVersionCode(value);
        safeSetStorage(VERSION_KEY, value);
        setSelectedVerseId(undefined);
      },
      onOpenPicker: (trigger) => {
        if (suppressQuickNavClickRef.current) {
          suppressQuickNavClickRef.current = false;
          return;
        }
        openPickerModal(trigger);
      },
      startQuickNav,
      quickNavKeyDown,
      fontSize: typography.fontSize,
      minFontSize: BIBLE_FONT_SIZE_MIN,
      maxFontSize: BIBLE_FONT_SIZE_MAX,
      onIncreaseFontSize: () => changeFontSize(1),
      onDecreaseFontSize: () => changeFontSize(-1),
      splitView,
      onToggleSplitView: () => setSplitView((value) => !value),
      secondaryVersionCode,
      onSelectSecondaryVersion: setSecondaryVersionCode,
      syncScroll,
      onToggleSyncScroll: toggleSyncScroll,
      speechAvailable,
      speaking,
      speechStatus: speechSnapshot.status,
      onToggleSpeech: () => {
        if (speechSnapshot.status === "speaking") {
          void speechPlayer.pause();
        } else if (speechSnapshot.status === "paused") {
          void speechPlayer.resume();
        } else {
          if (book && chapterVerses.length) {
            void speechPlayer.speak(
              chapterVerses.map((verse) => ({
                id: verse.id,
                text: `${verse.verse}. ${cleanVerse(verse)}`,
                context: {
                  path: `/bible#bible-verse-${encodeURIComponent(verse.id)}`,
                  label: `${book.name} ${verse.chapter}:${verse.verse}`,
                },
              })),
              {
                rate: speechSnapshot.rate,
                pitch: speechSnapshot.pitch,
                volume: speechSnapshot.volume,
                languageTag: bibleLanguageTag,
                ...(speechSnapshot.voiceId
                  ? { voiceId: speechSnapshot.voiceId }
                  : {}),
              },
            );
          }
        }
      },
      copied,
      onCopyChapter: () => void copyChapter(),
      speechControlsOpen,
      onToggleSpeechControls: () =>
        setSpeechControlsOpen((current) => !current),
      onOpenNotes: () => setNotesPopupOpen(true),
    });
  }, [
    packState.status,
    book,
    chapter,
    chapterVerses.length,
    selectedVersionCode,
    secondaryVersionCode,
    bibleVersionOptions,
    startQuickNav,
    quickNavKeyDown,
    openPickerModal,
    changeFontSize,
    typography.fontSize,
    splitView,
    syncScroll,
    speechAvailable,
    speaking,
    speechSnapshot.status,
    speechControlsOpen,
    copied,
  ]);

  useEffect(() => {
    return () => setBibleHeaderState(null);
  }, []);

  const actionVerses = multiMode
    ? multiSelectedVerses
    : selectedVerse
      ? [selectedVerse]
      : [];

  const verseLabel = (verse: BibleVerse) =>
    `${book?.name ?? ""} ${chapter}:${verse.verse}`.trim();

  const copySelected = async () => {
    if (!book || !actionVerses.length) return;
    await copyText(
      actionVerses
        .map((verse) => `${verseLabel(verse)} ${cleanVerse(verse)}`)
        .join("\n"),
    );
  };

  const shareSelected = async () => {
    if (!book || !actionVerses.length) return;
    const text = actionVerses
      .map((verse) => `${verseLabel(verse)}\n${cleanVerse(verse)}`)
      .join("\n\n");
    if (navigator.share) {
      await navigator
        .share({ title: `${book.name} ${chapter}`, text })
        .catch(() => undefined);
    } else {
      await copyText(text);
    }
  };

  const applyHighlightToSelection = (color: string) => {
    const ids = actionVerses.map((verse) => verse.id);
    if (!ids.length) return;
    const allSame = ids.every((id) => highlights[id] === color);
    setHighlights((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (allSame) delete next[id];
        else next[id] = color;
      }
      return next;
    });
  };

  const copySelection = async () => {
    if (!selectionToolbar) return;
    await copyText(
      selectionToolbar.text,
      translate(locale, "bible.textCopied"),
    );
    window.getSelection()?.removeAllRanges();
    setSelectionToolbar(undefined);
  };

  const shareSelection = async () => {
    if (!selectionToolbar) return;
    if (navigator.share) {
      await navigator
        .share({
          title:
            `Alkitab ${packState.status === "ready" ? packState.pack.translation : ""}`.trim(),
          text: selectionToolbar.text,
        })
        .catch(() => undefined);
    } else {
      await copyText(
        selectionToolbar.text,
        translate(locale, "bible.textCopied"),
      );
    }
    window.getSelection()?.removeAllRanges();
    setSelectionToolbar(undefined);
  };

  const noteSelection = () => {
    const verseId = selectionToolbar?.verseId;
    if (verseId) {
      setSelectedVerseId(verseId);
      setNoteTargetIds([verseId]);
      setSelectedNoteId(undefined);
      setNoteDraft("");
      setNotesPopupOpen(true);
    }
    window.getSelection()?.removeAllRanges();
    setSelectionToolbar(undefined);
  };

  const saveNote = () => {
    const targets = noteTargetIds.length
      ? noteTargetIds
      : selectedVerseId
        ? [selectedVerseId]
        : [];
    if (!targets.length) return;
    const text = noteDraft.trim();
    if (!text) {
      if (!selectedNoteId) return;
      setNotes((current) => {
        const next = { ...current };
        for (const [verseId, list] of Object.entries(next)) {
          if (!list.some((note) => note.id === selectedNoteId)) continue;
          const remaining = list.filter((note) => note.id !== selectedNoteId);
          if (remaining.length) next[verseId] = remaining;
          else delete next[verseId];
        }
        return next;
      });
      setSelectedNoteId(undefined);
      setNoteDraft("");
      return;
    }
    const noteId = selectedNoteId ?? makeBibleNoteId();
    setNotes((current) => {
      const next = { ...current };
      const saved = { id: noteId, text };
      if (
        Object.values(current).some((list) =>
          list.some((note) => note.id === noteId),
        )
      ) {
        // Editing an existing note updates every verse it is linked to, so a
        // combined note never drifts between verses.
        for (const [verseId, list] of Object.entries(next)) {
          if (!list.some((note) => note.id === noteId)) continue;
          next[verseId] = list.map((note) =>
            note.id === noteId ? saved : note,
          );
        }
        return next;
      }
      for (const id of targets) {
        next[id] = [...(next[id] ?? []), saved];
      }
      return next;
    });
    setSelectedNoteId(noteId);
    setNoteDraft(text);
    flashToast(translate(locale, "bible.noteSaved"));
  };

  const beginNoteForSelectedVerse = () => {
    setSelectedNoteId(undefined);
    setNoteDraft("");
  };

  const focusSelectedVerseNote = () => {
    const targets = actionVerses.map((verse) => verse.id);
    setNoteTargetIds(targets);
    if (targets[0]) setSelectedVerseId(targets[0]);
    setSelectedNoteId(undefined);
    setNoteDraft("");
    setNotesPopupOpen(true);
    // focus after popup mounts
    if (noteFocusTimerRef.current !== undefined)
      window.clearTimeout(noteFocusTimerRef.current);
    noteFocusTimerRef.current = window.setTimeout(() => {
      noteFocusTimerRef.current = undefined;
      const note = document.querySelector<HTMLTextAreaElement>(
        ".bible-note-field textarea",
      );
      note?.focus();
    }, 50);
  };

  const addNoteForNewVerse = () => {
    setNotesPopupOpen(false);
    setPickerModalOpen(true);
  };

  const onVerseTouchStart = (event: TouchEvent<HTMLElement>) => {
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, [contenteditable]")
    ) {
      chapterSwipe.current.cancel();
      return;
    }
    chapterSwipe.current.start(event.touches, event.timeStamp);
  };
  const onVerseTouchMove = (event: TouchEvent<HTMLElement>) => {
    chapterSwipe.current.move(event.touches);
  };
  const onVerseTouchEnd = (event: TouchEvent<HTMLElement>) => {
    const delta = chapterSwipe.current.end(
      event.changedTouches,
      event.touches.length,
      event.timeStamp,
    );
    if (delta !== undefined) navigateBy(delta);
  };

  const verseById = packIndex?.byId ?? EMPTY_VERSE_MAP;
  const noteRange = sortByVerseNumber(
    multiSelectedVerses.filter((verse) => noteTargetIds.includes(verse.id)),
  );
  const noteRangeLabel =
    noteRange.length > 1
      ? `${book?.name ?? ""} ${chapter}:${formatVerseNumbers(
          noteRange.map((verse) => verse.verse),
        )}`
      : undefined;
  const noteRangePreview =
    noteRange.length > 1
      ? noteRange
          .map((verse) => `${verse.verse}. ${cleanVerse(verse)}`)
          .join(" ")
      : undefined;

  const savedNotesList = useMemo(
    () =>
      Object.entries(notes)
        .flatMap(([noteVerseId, verseNotes]) =>
          verseNotes.map((note) => ({ noteVerseId, note })),
        )
        .map(({ noteVerseId, note }) => {
          const noteVerse = verseById.get(noteVerseId);
          return noteVerse
            ? {
                id: `${noteVerse.id}:${note.id}`,
                verseId: noteVerse.id,
                noteId: note.id,
                verse: noteVerse,
                text: note.text,
                label: `${books.find((candidate) => String(candidate.id) === noteVerse.book)?.name ?? noteVerse.book} ${noteVerse.chapter}:${noteVerse.verse}`,
              }
            : undefined;
        })
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
        .filter(
          (entry) => !selectedVerseId || entry.verseId === selectedVerseId,
        )
        .sort((left, right) =>
          left.label.localeCompare(right.label, "id", { numeric: true }),
        ),
    [notes, verseById, books, selectedVerseId],
  );

  const openCrossRefs = useCallback(
    (id: string, refs: readonly BibleCrossReference[], title: string) => {
      rememberDialogOpener(crossRefOpenerRef);
      setCrossRefModal({ pericopeId: id, title, refs });
    },
    [],
  );
  const selectParallel = useCallback(
    (bId: number, ch: number, v: number) => {
      setSelectedBook(bId);
      setSelectedChapter(ch);
      setSelectedVerseId(`${bId}:${ch}:${v}`);
    },
    [setSelectedBook, setSelectedChapter],
  );
  const primaryChapterStep = useMemo(
    () =>
      book
        ? {
            back: Boolean(findNextTarget(books, book, chapter, -1)),
            forward: Boolean(findNextTarget(books, book, chapter, 1)),
          }
        : undefined,
    [books, book, chapter],
  );
  const selectVerseRef = useRef(selectVerse);
  selectVerseRef.current = selectVerse;
  const stableSelectVerse = useCallback(
    (
      verse: BibleVerse,
      modifiers?: {
        shiftKey?: boolean;
        additive?: boolean;
        longPress?: boolean;
      },
    ) => selectVerseRef.current(verse, modifiers),
    [],
  );
  const toggleBookmarkRef = useRef(toggleBookmark);
  toggleBookmarkRef.current = toggleBookmark;
  const stableToggleBookmark = useCallback(
    (id: string) => toggleBookmarkRef.current(id),
    [],
  );
  const navigateByRef = useRef(navigateBy);
  navigateByRef.current = navigateBy;
  const stableNavigateBy = useCallback(
    (delta: number) => navigateByRef.current(delta),
    [],
  );
  const onPrimaryScrollRef = useRef(onPrimaryScroll);
  onPrimaryScrollRef.current = onPrimaryScroll;
  const stableOnPrimaryScroll = useCallback(
    () => onPrimaryScrollRef.current(),
    [],
  );
  const onSecondaryScrollRef = useRef(onSecondaryScroll);
  onSecondaryScrollRef.current = onSecondaryScroll;
  const stableOnSecondaryScroll = useCallback(
    () => onSecondaryScrollRef.current(),
    [],
  );

  const splitStyle = {
    "--bible-split": `${splitRatio}%`,
    "--bible-font-size": `${typography.fontSize / 16}rem`,
    "--bible-line-height": `${typography.lineHeight}`,
  } as CSSProperties & {
    "--bible-split": string;
    "--bible-font-size": string;
    "--bible-line-height": string;
  };

  return (
    <div className="page bible-page" ref={pageZoomRef}>
      <h1 className="sr-only">{translate(locale, "page.bibleTitle")}</h1>
      {packState.status === "loading" && (
        <section
          className={`bible-reader bible-loading-reader${
            splitView ? " is-split" : ""
          }`}
          aria-label={translate(locale, "page.bibleTitle")}
          aria-busy="true"
          data-testid="bible-loading-reader"
        >
          <div
            className="bible-loading-status"
            role="status"
            aria-live="polite"
          >
            <span className="bible-loading-spinner" aria-hidden="true" />
            <span>{translate(locale, "bible.loading")}</span>
          </div>
          <div
            className={`bible-loading-layout${splitView ? " is-split" : ""}`}
            style={splitStyle}
          >
            {Array.from({ length: splitView ? 2 : 1 }, (_, paneIndex) => (
              <div
                className={`bible-loading-pane ${
                  paneIndex === 0 ? "is-primary" : "is-secondary"
                }`}
                key={paneIndex}
                aria-hidden="true"
              >
                <div className="bible-loading-heading">
                  <span className="bible-loading-line is-kicker" />
                  <span className="bible-loading-line is-title" />
                </div>
                <div className="bible-loading-verse-list">
                  {Array.from({ length: 7 }, (_, verseIndex) => (
                    <div className="bible-loading-verse" key={verseIndex}>
                      <span className="bible-loading-number" />
                      <span className="bible-loading-copy">
                        <span className="bible-loading-line" />
                        <span
                          className={`bible-loading-line${
                            verseIndex % 3 === 0 ? " is-short" : ""
                          }`}
                        />
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
            {splitView && (
              <div className="bible-loading-divider" aria-hidden="true" />
            )}
          </div>
        </section>
      )}
      {packState.status === "error" && (
        <div className="error-panel" role="alert">
          <strong>{translate(locale, "bible.offlineError")}</strong>
          <span>{translate(locale, "common.errorBody")}</span>
          <button
            className="primary-button"
            type="button"
            onClick={() => {
              setPackState({ status: "loading" });
              setPackAttempt((attempt) => attempt + 1);
            }}
          >
            {translate(locale, "bible.retry")}
          </button>
        </div>
      )}

      {/* The swipe lives on the reader, not the pane: a pack swap replaces the
          pane mid-gesture and used to drop the chapter intent. */}
      {packState.status === "ready" && book && (
        <section
          className={`bible-reader${splitView ? " is-split" : ""}`}
          aria-label={translate(locale, "page.bibleTitle")}
          onTouchStart={onVerseTouchStart}
          onTouchMove={onVerseTouchMove}
          onTouchEnd={onVerseTouchEnd}
          onTouchCancel={() => {
            chapterSwipe.current.cancel();
            chapterSwipe.current.end([], 0, 0);
          }}
        >
          <div
            className="bible-reader-layout"
            ref={splitLayoutRef}
            style={splitStyle}
          >
            <ChapterPane
              locale={locale}
              book={book}
              chapter={chapter}
              verses={chapterVerses}
              translation={packState.pack.translation}
              pericopes={packState.pack.pericopes}
              crossRefs={packState.pack.crossRefs}
              onOpenCrossRefs={openCrossRefs}
              onSelectParallel={selectParallel}
              bookmarks={bookmarks}
              highlights={highlights}
              selectedVerseId={selectedVerseId}
              selectedVerseIds={multiMode ? multiVerseIds : undefined}
              speakingVerseId={speakingVerseId}
              scrollRef={primaryScrollRef}
              onScroll={stableOnPrimaryScroll}
              onSelect={stableSelectVerse}
              onChapterStep={stableNavigateBy}
              chapterStep={primaryChapterStep}
              onBookmark={stableToggleBookmark}
            />
            {splitView && (
              <div
                className="bible-split-divider"
                role="separator"
                aria-label={translate(locale, "bible.splitResize")}
                aria-orientation={isStacked ? "horizontal" : "vertical"}
                aria-valuemin={20}
                aria-valuemax={80}
                aria-valuenow={splitRatio}
                tabIndex={0}
                onPointerDown={startSplitDrag}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                    event.preventDefault();
                    setSplitRatio((value) => Math.max(20, value - 2));
                  } else if (
                    event.key === "ArrowRight" ||
                    event.key === "ArrowDown"
                  ) {
                    event.preventDefault();
                    setSplitRatio((value) => Math.min(80, value + 2));
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    setSplitRatio(20);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    setSplitRatio(80);
                  }
                }}
              >
                <span aria-hidden="true" />
              </div>
            )}
            {splitView &&
              (() => {
                if (secondaryPackState.status === "loading") {
                  return (
                    <div
                      className="bible-pane-secondary bible-side-empty"
                      role="status"
                    >
                      {translate(locale, "bible.secondaryLoading")}
                    </div>
                  );
                }
                if (secondaryPackState.status === "error") {
                  return (
                    <div
                      className="bible-pane-secondary bible-side-empty"
                      role="alert"
                    >
                      <p>
                        {translate(locale, "bible.secondaryError", {
                          version:
                            bibleVersionOptions.find(
                              (option) => option.value === secondaryVersionCode,
                            )?.shortLabel ??
                            secondaryVersionCode
                              .replace(/^b_/u, "")
                              .toUpperCase(),
                        })}
                      </p>
                      <button
                        className="text-button"
                        type="button"
                        onClick={() =>
                          setSecondaryPackAttempt((attempt) => attempt + 1)
                        }
                      >
                        {translate(locale, "bible.retry")}
                      </button>
                    </div>
                  );
                }
                const secPack = secondaryPackState.pack;
                if (!secondaryChapter) return null;
                const { book: secBook, verses: secVerses } = secondaryChapter;
                return (
                  <ChapterPane
                    locale={locale}
                    book={secBook}
                    chapter={chapter}
                    verses={secVerses}
                    translation={secPack.translation}
                    pericopes={secPack.pericopes}
                    crossRefs={secPack.crossRefs}
                    onOpenCrossRefs={openCrossRefs}
                    onSelectParallel={selectParallel}
                    bookmarks={EMPTY_BOOKMARKS}
                    highlights={EMPTY_HIGHLIGHTS}
                    selectedVerseId={selectedVerseId}
                    speakingVerseId={speakingVerseId}
                    secondary
                    scrollRef={secondaryScrollRef}
                    onScroll={stableOnSecondaryScroll}
                    onSelect={stableSelectVerse}
                    onBookmark={stableToggleBookmark}
                  />
                );
              })()}
          </div>
          {quickNavDrag &&
            createPortal(
              <BibleQuickNavOverlay
                books={books}
                dragState={quickNavDrag}
                locale={locale}
              />,
              fixedOverlayRoot(),
            )}
          {quickNavDrag &&
            createPortal(
              <div
                className="quick-nav-multistep"
                data-step={quickNavDrag.activeColumn}
              >
                <span>
                  {translate(locale, "bible.quickStep")}{" "}
                  {quickNavDrag.activeColumn === "book"
                    ? `1/3 · ${translate(locale, "bible.quickBook")}`
                    : quickNavDrag.activeColumn === "chapter"
                      ? `2/3 · ${translate(locale, "bible.quickChapter")}`
                      : `3/3 · ${translate(locale, "bible.quickVerse")}`}{" "}
                  —{" "}
                  {quickNavDrag.activeColumn === "verse"
                    ? translate(locale, "bible.quickRelease")
                    : translate(locale, "bible.quickContinue")}
                </span>
              </div>,
              fixedOverlayRoot(),
            )}
        </section>
      )}
      <BibleNotesPopup
        locale={locale}
        selectionLabel={noteRange.length > 1 ? noteRangeLabel : undefined}
        selectionPreview={noteRange.length > 1 ? noteRangePreview : undefined}
        selectionCount={noteRange.length > 1 ? noteRange.length : undefined}
        notesPopupOpen={notesPopupOpen}
        setNotesPopupOpen={setNotesPopupOpen}
        savedNotesList={savedNotesList}
        bookmarks={bookmarks}
        selectedVerse={selectedVerse}
        book={book}
        chapter={chapter}
        noteDraft={noteDraft}
        setNoteDraft={setNoteDraft}
        saveNote={saveNote}
        selectedVerseId={selectedVerseId}
        beginNoteForSelectedVerse={beginNoteForSelectedVerse}
        addNoteForNewVerse={addNoteForNewVerse}
        setSelectedBook={setSelectedBook}
        setSelectedChapter={setSelectedChapter}
        setSelectedVerseId={setSelectedVerseId}
        setSelectedNoteId={setSelectedNoteId}
        notes={notes}
        setNotes={setNotes}
        selectedNoteId={selectedNoteId}
      />
      {packState.status === "ready" &&
        book &&
        createPortal(
          <BiblePickerModal
            open={pickerModalOpen}
            onClose={closePickerModal}
            restoreFocusTarget={pickerTriggerRef.current}
            books={books}
            currentBookId={book.id}
            currentChapter={chapter}
            currentVerse={selectedVerse?.verse}
            allVerses={packState.pack.verses}
            onSelect={(target) => {
              setSelectedBook(target.bookId);
              setSelectedChapter(target.chapter);
              if (target.verse) {
                setSelectedVerseId(
                  `${target.bookId}:${target.chapter}:${target.verse}`,
                );
              } else {
                setSelectedVerseId(undefined);
              }
            }}
            locale={locale}
          />,
          document.body,
        )}
      {toolbarVerse &&
        book &&
        createPortal(
          <div
            className={`selected-verse-toolbar${exitingVerse ? " is-exiting" : ""}`}
            data-testid="selected-verse-toolbar"
            role="toolbar"
            aria-label={translate(locale, "bible.selectedVerseActions")}
          >
            <div
              className="selected-verse-context"
              aria-live={multiMode ? "polite" : undefined}
            >
              <strong>
                {multiMode
                  ? translate(locale, "bible.selectedCount", {
                      count: String(multiSelectedVerses.length),
                    })
                  : `${book.name} ${chapter}:${toolbarVerse.verse}`}
              </strong>
              <span>
                {multiMode
                  ? `${book.name} ${chapter}:${formatVerseNumbers(
                      multiSelectedVerses.map((verse) => verse.verse),
                    )}`
                  : cleanVerse(toolbarVerse)}
              </span>
            </div>
            <div className="selected-verse-actions">
              <button
                className="quiet-button"
                type="button"
                onClick={() => void copySelected()}
              >
                {translate(locale, "bible.copy")}
              </button>
              <button
                className="quiet-button"
                type="button"
                onClick={() => void shareSelected()}
              >
                {translate(locale, "bible.share")}
              </button>
              <button
                className="quiet-button"
                type="button"
                disabled={!speechAvailable}
                onClick={() => speakVerses(actionVerses)}
              >
                {translate(locale, "bible.readVerse")}
              </button>
              <div
                className="selected-verse-highlights"
                role="group"
                aria-label={translate(locale, "bible.highlightColor")}
              >
                {DEFAULT_HIGHLIGHT_COLORS.map((color) => {
                  const active = multiMode
                    ? multiSelectedVerses.every(
                        (verse) => highlights[verse.id] === color,
                      )
                    : highlights[toolbarVerse.id] === color;
                  const colorName = translate(
                    locale,
                    color === "yellow"
                      ? "bible.colorYellow"
                      : color === "blue"
                        ? "bible.colorBlue"
                        : "bible.colorGreen",
                  );
                  return (
                    <button
                      className={`highlight-dot is-${color}${active ? " is-active" : ""}`}
                      key={color}
                      type="button"
                      aria-label={translate(
                        locale,
                        active ? "bible.unhighlight" : "bible.highlight",
                        { color: colorName },
                      )}
                      aria-pressed={active}
                      onClick={() => applyHighlightToSelection(color)}
                    />
                  );
                })}
                {customHighlightColors.map((color) => {
                  const active = multiMode
                    ? multiSelectedVerses.every(
                        (verse) => highlights[verse.id] === color,
                      )
                    : highlights[toolbarVerse.id] === color;
                  return (
                    <button
                      className={`highlight-dot is-custom${active ? " is-active" : ""}`}
                      key={color}
                      type="button"
                      style={{ "--highlight-color": color } as CSSProperties}
                      aria-label={translate(
                        locale,
                        active ? "bible.unhighlight" : "bible.highlight",
                        { color },
                      )}
                      aria-pressed={active}
                      onClick={() => applyHighlightToSelection(color)}
                    />
                  );
                })}
                <label className="highlight-custom">
                  <Icon name="palette" size={18} />
                  <input
                    type="color"
                    aria-label={translate(locale, "bible.customHighlightColor")}
                    value={customHighlightColors[0] ?? "#b54747"}
                    onChange={(event) => {
                      const color = event.currentTarget.value.toLowerCase();
                      setCustomHighlightColors((current) =>
                        [
                          color,
                          ...current.filter((entry) => entry !== color),
                        ].slice(0, MAX_CUSTOM_HIGHLIGHT_COLORS),
                      );
                      applyHighlightToSelection(color);
                    }}
                  />
                </label>
              </div>
              <button
                className="quiet-button"
                type="button"
                onClick={focusSelectedVerseNote}
              >
                {translate(locale, "bible.notes")}
              </button>
              {multiMode && (
                <button
                  className="quiet-button"
                  type="button"
                  onClick={clearMultiSelect}
                >
                  {translate(locale, "bible.doneSelecting")}
                </button>
              )}
              <button
                className="selected-verse-close"
                type="button"
                aria-label={translate(locale, "bible.closeSelectedVerse")}
                onClick={handleCloseSelectedVerse}
              >
                ×
              </button>
            </div>
          </div>,
          fixedOverlayRoot(),
        )}
      {selectionToolbar && (
        <div
          className="selection-toolbar"
          role="toolbar"
          aria-label={translate(locale, "bible.textActions")}
          style={{ left: selectionToolbar.left, top: selectionToolbar.top }}
          onMouseDown={(event) => event.preventDefault()}
        >
          <button type="button" onClick={() => void copySelection()}>
            {translate(locale, "bible.copy")}
          </button>
          <button type="button" onClick={() => void shareSelection()}>
            {translate(locale, "bible.share")}
          </button>
          {selectionToolbar.verseId && (
            <button type="button" onClick={noteSelection}>
              {translate(locale, "bible.noteAction")}
            </button>
          )}
          <button
            type="button"
            aria-label={translate(locale, "bible.closeTextActions")}
            onClick={() => {
              window.getSelection()?.removeAllRanges();
              setSelectionToolbar(undefined);
            }}
          >
            ×
          </button>
        </div>
      )}
      {crossRefModal &&
        createPortal(
          <div
            className="bible-crossref-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={`${translate(locale, "bible.crossReferences")}: ${crossRefModal.title}`}
            onClick={() => setCrossRefModal(undefined)}
          >
            <div
              className="bible-crossref-modal"
              ref={crossRefDialogRef}
              tabIndex={-1}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="bible-crossref-header">
                <div>
                  <small>{translate(locale, "bible.crossReferences")}</small>
                  <strong>{crossRefModal.title}</strong>
                </div>
                <button
                  type="button"
                  className="bible-crossref-close"
                  aria-label={translate(locale, "bible.closeCrossReferences")}
                  onClick={() => setCrossRefModal(undefined)}
                >
                  ×
                </button>
              </div>
              <div className="bible-crossref-list">
                {crossRefModal.refs.map((ref, idx) => {
                  const pack =
                    packState.status === "ready"
                      ? packState.pack
                      : secondaryPackState.status === "ready"
                        ? secondaryPackState.pack
                        : undefined;
                  const bookName =
                    pack?.books.find((b) => String(b.id) === ref.book)?.name ??
                    translate(locale, "bible.bookFallback", { book: ref.book });
                  const endBook = ref.endBook ?? ref.book;
                  const endChapter = ref.endChapter ?? ref.chapter;
                  const endBookName =
                    pack?.books.find((b) => String(b.id) === endBook)?.name ??
                    translate(locale, "bible.bookFallback", { book: endBook });
                  const label = `${bookName} ${ref.chapter}:${ref.verse}${ref.endVerse ? (endBook === ref.book && endChapter === ref.chapter ? `-${ref.endVerse}` : ` – ${endBookName} ${endChapter}:${ref.endVerse}`) : ""}`;
                  const startId =
                    Number(ref.book) * 1_000_000 +
                    ref.chapter * 1000 +
                    ref.verse;
                  const endId = ref.endVerse
                    ? Number(endBook) * 1_000_000 +
                      endChapter * 1000 +
                      ref.endVerse
                    : startId;
                  const rangeVerses =
                    packState.status === "ready" && packIndex
                      ? sliceVersesByNumericRange(
                          packIndex.sortedByNumericId,
                          startId,
                          endId,
                        )
                      : pack?.verses.filter((verse) => {
                          const id = numericVerseId(verse);
                          return id >= startId && id <= endId;
                        });
                  const snippet = rangeVerses
                    ?.map((verse) => `${verse.verse}. ${cleanVerse(verse)}`)
                    .join(" ");
                  return (
                    <button
                      key={`${ref.book}:${ref.chapter}:${ref.verse}-${idx}`}
                      type="button"
                      className="bible-crossref-card"
                      onClick={() => {
                        const bookId = Number(ref.book);
                        setSelectedBook(bookId);
                        setSelectedChapter(ref.chapter);
                        setSelectedVerseId(
                          `${bookId}:${ref.chapter}:${ref.verse}`,
                        );
                        setCrossRefModal(undefined);
                        // ensure primary version is used for navigation; secondary will sync via same book/chapter
                      }}
                    >
                      <span className="bible-crossref-card-header">
                        <strong className="bible-crossref-ref-tag">
                          {label}
                        </strong>
                        <Icon name="arrow" size={12} />
                      </span>
                      {snippet && (
                        <span className="bible-crossref-snippet">
                          {snippet}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>,
          document.body,
        )}
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
