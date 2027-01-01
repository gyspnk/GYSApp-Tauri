import { withDeadline } from "./with-deadline.js";
import { useHymnNotation } from "./hymn-notation.js";
import { useLyricReflow } from "./lyric-reflow.js";
import { useGestureFont } from "./gesture-font.js";
import { PdfReader, preloadPdfReader } from "./pdf-reader-loader.js";
import { LoadingProgress } from "./loading-progress.js";
import { transitionReader } from "./reader-transition.js";
import { useMenuPresence } from "./use-menu-presence.js";
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  type ChordDocumentV2,
  type HymnCatalogEntry,
  type UpstreamMusicLock,
} from "@gys/contracts";
import { ChordNotAvailableError, MidiLoader } from "@gys/domain";
import { translate, type Locale } from "./i18n.js";
import { KidungReaderPicker } from "./kidung-reader-rail.js";
import { createBrowserChordRepository } from "./chords.js";
import {
  ChordCapability,
  chordKeyIndex,
  chordKeyName,
  inferChordDocumentKey,
  matchChordLinesToLyrics,
  transposeBetweenKeys,
  transposeToKey,
  transposeChord,
} from "./chord-viewer.js";
import type { ChordLayoutPage } from "./chord-layout-pdf.js";
import type { PdfChordOverlayMarker } from "./pdf.js";
import {
  downloadMusicAsset,
  findMusicAsset,
  loadMusicAsset,
  loadMusicLock,
} from "./music-assets.js";
import { midiPlayer } from "./midi-player.js";
import { HymnMidiProgress } from "./kidung-midi-progress.js";
import { createSnapshotSelector } from "./snapshot-selector.js";
import { recordDiagnostic } from "./diagnostics.js";

const readMidiReaderState = createSnapshotSelector(
  midiPlayer.snapshot,
  ({ position: _position, ...reader }) => reader,
);
const sharedMidiLoader = new MidiLoader();
let sharedMeasureCanvas: HTMLCanvasElement | undefined;
function getMeasureCanvas(): HTMLCanvasElement {
  if (!sharedMeasureCanvas) {
    sharedMeasureCanvas = document.createElement("canvas");
  }
  return sharedMeasureCanvas;
}
import { MidiMusicControls, MidiTempoStepper } from "./midi-music-controls.js";
import { speechPlayer } from "./speech-player.js";
import { Select } from "./select.js";
import { Icon } from "./icons.js";
import { isFavorite, subscribeFavorites, toggleFavorite } from "./favorites.js";
import { getActivity, setHymnActivity } from "./history.js";
import { loadForkHymnalPdf } from "./fork-pdf.js";
import { loadInstalledDistributedHymnalPdf } from "./distributed-hymnals.js";
import {
  getHymnPdfMeta,
  rememberHymnPdfMeta,
  resolveHymnMidiDefaults,
  warmHymnPdfMeta,
} from "./hymn-pdf-meta.js";
import { readHymnViewerPrefs } from "./hymn-viewer-prefs.js";
import { observeSingleLineFit } from "./text-fit.js";
import { getDistributedAssetManager } from "./distributed-asset-manager.js";
import {
  addMidiPlaylistItem,
  getMidiPlaylist,
  removeMidiPlaylistItem,
  selectMidiPlaylistItem,
  subscribeMidiPlaylist,
} from "./midi-playlist.js";
import {
  addSongToActivePlaylist,
  getActivePlaylistId,
  getSavedPlaylists,
  subscribeSavedPlaylists,
} from "./kidung-playlists.js";
import { hapticTick } from "./haptics.js";
import {
  readHymnViewerMode,
  readHymnChordVisibility,
  type HymnViewerMode,
  writeHymnChordVisibility,
  writeHymnViewerMode,
} from "./hymn-view-mode.js";
import {
  DEFAULT_HYMN_TYPOGRAPHY,
  MIN_HYMN_FONT_SIZE,
  MAX_HYMN_FONT_SIZE,
  clampHymnFontSize,
  readHymnTypography,
  hasHymnTypography,
  readNaturalChordPreference,
  writeHymnTypography,
  type HymnTypography,
} from "./hymn-preferences.js";
import { measureHymnFontFit } from "./hymn-autofit.js";
import { LyricsPanel } from "./lyrics-panel.js";
import {
  type CatalogState,
  numberLabel,
  formatMidiTime,
  hymnPdfPageRange,
  uniqueItems,
} from "./kidung-shared.js";

type HymnPdfAsset = {
  src: string;
  bytes?: Uint8Array;
  initialPage: number;
  pageCount?: number;
  source: "fork" | "canonical" | "distributed";
  sourceVersion: string;
};

const parsedLyricsCache = new Map<string, string[]>();

function getHymnVerses(item: HymnCatalogEntry | undefined): string[] {
  if (!item) return [];
  const key = `${item.id}:${item.lyrics.length}:${item.verses.length}`;
  const cached = parsedLyricsCache.get(key);
  if (cached) return cached;
  const verses = item.verses.length
    ? item.verses
    : item.lyrics.split(/\n\s*\n/).filter(Boolean);
  parsedLyricsCache.set(key, verses);
  while (parsedLyricsCache.size > 96)
    parsedLyricsCache.delete(parsedLyricsCache.keys().next().value as string);
  return verses;
}

export function HymnDetail({
  locale,
  songId,
  state,
  musicLock,
  railCollapsed = false,
  onToggleRail,
}: {
  locale: Locale;
  songId: string;
  state: CatalogState;
  musicLock?: UpstreamMusicLock;
  railCollapsed?: boolean | undefined;
  onToggleRail?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // One number explains the reader click: how much of it was this render.
  // Hosted baselines collect marks, so this needs no extra harness.
  const [renderStartedAt] = useState(() => performance.now());
  const requestedMode = searchParams.get("mode");
  const item =
    state.status === "ready"
      ? state.items.find((candidate) => candidate.id === songId)
      : undefined;
  const readerControlGroup = useId();
  // The hosted navigation baseline needs to know whether the click waited for
  // data or for this render; two marks are enough and cost nothing at runtime.
  useEffect(() => {
    performance.mark(
      `gys-reader-render-${Math.round(performance.now() - renderStartedAt)}`,
    );
    performance.mark("gys-reader-mounted");
    const frame = requestAnimationFrame(() =>
      performance.mark("gys-reader-painted"),
    );
    return () => cancelAnimationFrame(frame);
  }, []);
  const [verseIndex, setVerseIndex] = useState(() => {
    const last = getActivity().hymn;
    return last?.id === songId ? Math.max(0, last.verseIndex) : 0;
  });
  const [transpose, setTranspose] = useState(
    () => midiPlayer.settingsSnapshot().transpose,
  );
  const transposeRef = useRef(transpose);
  const [sourceKeyIndex, setSourceKeyIndex] = useState(0);
  const [keyIndex, setKeyIndex] = useState(() => {
    const initialTranspose = midiPlayer.settingsSnapshot().transpose;
    return ((initialTranspose % 12) + 12) % 12;
  });
  const [accidental, setAccidental] = useHymnNotation();
  const [capo, setCapo] = useState(0);
  const [viewScope, setViewScope] = useState<"all" | "verse">(() => {
    if (typeof window === "undefined") return "verse";
    return (
      (localStorage.getItem("gys-hymn-view-scope") as "all" | "verse") ??
      "verse"
    );
  });
  const updateViewScope = (scope: "all" | "verse") => {
    setViewScope(scope);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("gys-hymn-view-scope", scope);
      } catch {
        // Storage may be unavailable or full.
      }
    }
  };
  const [autoScrollActive, setAutoScrollActive] = useState(false);
  const [autoScrollSpeed, setAutoScrollSpeed] = useState(2);
  const autoScrollTimer = useRef<number | undefined>(undefined);
  const [typography, setTypography] = useState<HymnTypography>(() =>
    readHymnTypography(songId),
  );
  const [chordStatus, setChordStatus] = useState<
    "idle" | "loading" | "ready" | "error" | "unavailable"
  >("idle");
  const [chordDocument, setChordDocument] = useState<ChordDocumentV2>();
  const [chordBaseOffset, setChordBaseOffset] = useState(0);
  const [chordLayout, setChordLayout] = useState<ChordLayoutPage[]>([]);
  const [chordOverlays, setChordOverlays] = useState<
    Record<string, PdfChordOverlayMarker[]>
  >({});
  const [chordsVisible, setChordsVisible] = useState(() =>
    readHymnChordVisibility(songId),
  );
  const [midiStatus, setMidiStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [soundfontInstalled, setSoundfontInstalled] = useState(false);
  const [viewerMode, setViewerMode] = useState<HymnViewerMode>(() =>
    requestedMode === "pdf" || requestedMode === "lyrics"
      ? requestedMode
      : readHymnViewerMode(),
  );
  // Landscape phones without a split rail carry a compact song picker bar
  // above the text. Tablet landscape (>= 1024px) & desktop keep the rail.
  const showsSongPicker =
    useMediaQuery("(orientation: landscape) and (max-width: 1023px)") &&
    viewerMode !== "pdf";
  const [pdfUrl, setPdfUrl] = useState<string>();
  const [pdfBytes, setPdfBytes] = useState<Uint8Array>();
  const [pdfInitialPage, setPdfInitialPage] = useState(1);
  const [pdfPageCount, setPdfPageCount] = useState<number>();
  // A distributed hymnal ships one master PDF; a song whose index page is
  // missing would otherwise paint every page of the book at once.
  const [pdfWholeBook, setPdfWholeBook] = useState(false);
  const [pdfSource, setPdfSource] = useState<
    "fork" | "canonical" | "distributed"
  >("fork");
  const [pdfVersion, setPdfVersion] = useState<string>();
  const [pdfStatus, setPdfStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const pdfPageRange = hymnPdfPageRange({
    initialPage: pdfInitialPage,
    pageCount: pdfPageCount,
  });
  /** True when a hymnal master is the only source and this song has no page. */
  const pdfUnmapped = pdfSource === "distributed" && !pdfPageRange;
  // A reader in text mode nearly always offers the printed score next. Warm
  // that chunk while the page is idle so the first PDF tap paints instead of
  // downloading it (measured: cold 679 ms, warm 130 ms at 390x844).
  useEffect(() => {
    if (!item?.pdfPath || viewerMode === "pdf") return;
    const connection = (
      navigator as Navigator & { connection?: { saveData?: boolean } }
    ).connection;
    if (connection?.saveData) return;
    const timer = window.setTimeout(() => {
      void preloadPdfReader().catch(() => undefined);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [item?.pdfPath, viewerMode]);
  const [notice, setNotice] = useState("");
  const [favorite, setFavorite] = useState(false);
  const [playlist, setPlaylist] = useState(() => getMidiPlaylist());
  // gyschordweb chord editor (note-aligned): 5 taps on title toggles it,
  // edited chords are local until the user saves the .chord.json.
  const [chordEditorEnabled, setChordEditorEnabled] = useState(false);
  const [lyricsPanelOpen, setLyricsPanelOpen] = useState(false);
  const [pdfKeyMenuOpen, setPdfKeyMenuOpen] = useState(false);
  const pdfKeyMenuRef = useRef<HTMLDivElement>(null);
  const pdfKeyMenuPresent = useMenuPresence(pdfKeyMenuOpen, pdfKeyMenuRef);
  const railExpandRef = useRef<HTMLButtonElement>(null);
  const railExpandOpen = Boolean(railCollapsed && onToggleRail);
  const railExpandPresent = useMenuPresence(railExpandOpen, railExpandRef);
  const autoScrollSelectRef = useRef<HTMLSelectElement>(null);
  const autoScrollSelectPresent = useMenuPresence(
    autoScrollActive,
    autoScrollSelectRef,
  );
  const capoResetRef = useRef<HTMLButtonElement>(null);
  const capoResetPresent = useMenuPresence(capo > 0, capoResetRef);
  const pdfTransposeResetRef = useRef<HTMLButtonElement>(null);
  const pdfTransposeResetPresent = useMenuPresence(
    transpose !== 0,
    pdfTransposeResetRef,
  );
  const chordEditorRef = useRef<HTMLDivElement>(null);
  const chordEditorPresent = useMenuPresence(
    chordEditorEnabled,
    chordEditorRef,
  );
  useEffect(() => {
    if (!pdfKeyMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".pdf-key-control")
      )
        return;
      setPdfKeyMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      setPdfKeyMenuOpen(false);
      pdfKeyMenuRef.current
        ?.closest(".pdf-key-control")
        ?.querySelector<HTMLButtonElement>(".pdf-key-btn")
        ?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pdfKeyMenuOpen]);
  const [editableChords, setEditableChords] = useState<
    Record<string, PdfChordOverlayMarker[]>
  >({});
  const titleTapTimer = useRef<number | undefined>(undefined);
  const titleTapCount = useRef(0);
  const chordFileInput = useRef<HTMLInputElement>(null);
  const handleTitleTap = () => {
    titleTapCount.current += 1;
    if (titleTapTimer.current !== undefined)
      window.clearTimeout(titleTapTimer.current);
    titleTapTimer.current = window.setTimeout(() => {
      titleTapCount.current = 0;
    }, 1800);
    const required = chordEditorEnabled ? 3 : 5;
    if (titleTapCount.current < required) return;
    titleTapCount.current = 0;
    const nextEnabled = !chordEditorEnabled;
    setChordEditorEnabled(nextEnabled);
    // Seed the editable clone from the transposed overlay when opening.
    if (nextEnabled) {
      setEditableChords(
        Object.fromEntries(
          Object.entries(pdfChordOverlays).map(([page, markers]) => [
            page,
            markers.map((marker) => ({ ...marker })),
          ]),
        ),
      );
    }
    show(nextEnabled ? "Mode edit chord aktif" : "Mode edit chord nonaktif");
  };
  const gesturePointers = useRef(new Map<number, { x: number; y: number }>());
  const swipeStart = useRef<{ x: number; y: number; time: number } | undefined>(
    undefined,
  );
  const pinchStart = useRef<
    | {
        distance: number;
        fontSize: number;
        nextFontSize: number;
      }
    | undefined
  >(undefined);
  const [gestureActive, setGestureActive] = useState(false);
  const lastFitRef = useRef<number>(0);
  const holdState = useRef<{
    timeout: number | undefined;
    interval: number | undefined;
  }>({ timeout: undefined, interval: undefined });
  // gyschordweb-style press-and-hold steppers: a quick tap must fire the step
  // exactly once, so a hold that just ended suppresses the trailing click.
  const lastHoldAt = useRef(0);
  const holdStart = (fn: () => void) => {
    holdState.current.timeout = window.setTimeout(() => {
      fn();
      lastHoldAt.current = Date.now();
      holdState.current.interval = window.setInterval(() => {
        fn();
        lastHoldAt.current = Date.now();
      }, 90);
    }, 400);
  };
  const holdStop = () => {
    if (holdState.current.timeout !== undefined)
      window.clearTimeout(holdState.current.timeout);
    if (holdState.current.interval !== undefined)
      window.clearInterval(holdState.current.interval);
    holdState.current.timeout = undefined;
    holdState.current.interval = undefined;
  };
  /** onClick wrapper for buttons that also support press-and-hold. */
  const tapStep = (fn: () => void) => () => {
    if (Date.now() - lastHoldAt.current < 350) return;
    fn();
  };
  const [transitionDirection, setTransitionDirection] = useState<
    "previous" | "next"
  >("next");
  const autoLoadedSong = useRef<string | undefined>(undefined);
  const userSetTransposeRef = useRef(false);
  const autoplayRequestRef = useRef(false);
  const keyInitialized = useRef(false);
  const chordRun = useRef(0);
  const chordAbort = useRef<AbortController | undefined>(undefined);
  const pdfRun = useRef(0);
  const pdfAssetPromise = useRef<Promise<HymnPdfAsset> | undefined>(undefined);
  const preloadRun = useRef(0);
  const midiLoadGeneration = useRef(0);
  const isMidiSwitchingRef = useRef(false);
  const chordRepository = useMemo(createBrowserChordRepository, []);
  const midiLoader = sharedMidiLoader;
  useEffect(() => {
    return () => {
      if (holdState.current.timeout !== undefined)
        window.clearTimeout(holdState.current.timeout);
      if (holdState.current.interval !== undefined)
        window.clearInterval(holdState.current.interval);
      if (titleTapTimer.current !== undefined)
        window.clearTimeout(titleTapTimer.current);
    };
  }, []);
  const lyricsRef = useRef<HTMLElement>(null);
  const gestureFont = useGestureFont(lyricsRef);
  const allLyricsRef = useRef<HTMLDivElement>(null);
  const gestureTarget = useRef<HTMLElement | null>(null);

  const [fitFontSize, setFitFontSize] = useState(
    () => readHymnTypography(songId).fontSize,
  );
  const midiSettings = useSyncExternalStore(
    midiPlayer.subscribeSettings,
    midiPlayer.settingsSnapshot,
    midiPlayer.settingsSnapshot,
  );
  const midiState = useSyncExternalStore(
    midiPlayer.subscribe,
    readMidiReaderState,
    readMidiReaderState,
  );
  const savedPlaylists = useSyncExternalStore(
    subscribeSavedPlaylists,
    getSavedPlaylists,
    getSavedPlaylists,
  );
  const activeSavedPlaylistId = getActivePlaylistId();
  const hasActiveSavedPlaylist = Boolean(
    activeSavedPlaylistId &&
    savedPlaylists.some((entry) => entry.id === activeSavedPlaylistId),
  );
  const midiAvailable = !item?.assetCode;
  const midiPlayerEnabled =
    midiStatus === "loading" ||
    Boolean(midiState.songId && midiState.status !== "idle");
  useEffect(() => {
    if (
      !midiPlayerEnabled ||
      midiState.songId !== songId ||
      !["ready", "paused", "stopped"].includes(midiState.status)
    )
      return;
    void midiPlayer.warmCurrent().catch(() => undefined);
  }, [
    midiPlayerEnabled,
    songId,
    midiState.songId,
    midiState.status,
    midiState.tempo,
    midiState.transpose,
    midiState.instrument,
  ]);
  const verses = useMemo(() => getHymnVerses(item), [item]);
  const safeVerseIndex = Math.min(verseIndex, Math.max(0, verses.length - 1));
  useLyricReflow(
    lyricsRef,
    `${songId}-${safeVerseIndex}-${viewScope}-${viewerMode}-${Boolean(item)}`,
  );
  useLyricReflow(
    allLyricsRef,
    `${songId}-${viewScope}-${viewerMode}-${Boolean(item)}`,
  );
  useEffect(() => {
    setGestureActive(false);
    return () => {
      gestureFont.cancel();
      const ids = [...gesturePointers.current.keys()];
      gesturePointers.current.clear();
      pinchStart.current = undefined;
      swipeStart.current = undefined;
      for (const id of ids) {
        if (gestureTarget.current?.hasPointerCapture(id))
          gestureTarget.current.releasePointerCapture(id);
      }
      gestureTarget.current = null;
    };
  }, [songId, safeVerseIndex, viewerMode]);

  const sequence = useMemo(
    () => (state.status === "ready" ? uniqueItems(state.items) : []),
    [state],
  );
  const index = item
    ? sequence.findIndex((candidate) => candidate.id === item.id)
    : -1;
  // gyschordweb wrap-around navigation (number mode: last → first).
  const prev =
    sequence.length === 0
      ? undefined
      : index > 0
        ? sequence[index - 1]
        : sequence[sequence.length - 1];
  const next =
    sequence.length === 0
      ? undefined
      : index >= 0 && index < sequence.length - 1
        ? sequence[index + 1]
        : sequence[0];
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void getDistributedAssetManager()
        .getStore()
        .hasCachedPayload("GeneralUser-GS")
        .then((installed) => active && setSoundfontInstalled(installed));
    };
    refresh();
    window.addEventListener("gys-distributed-assets-change", refresh);
    return () => {
      active = false;
      window.removeEventListener("gys-distributed-assets-change", refresh);
    };
  }, []);
  useEffect(() => {
    if (item)
      setHymnActivity(
        { id: item.id, title: item.title, number: item.number },
        safeVerseIndex,
      );
  }, [item, safeVerseIndex]);
  // gyschordweb `_resolveSongTempoForLoad`: the per-song PDF tempo/key cache
  // is warmed only when a PDF- or MIDI-backed feature is explicitly used so
  // text-first hymn pages do not download PDF.js or the master PDF eagerly.
  // (see loadChord / loadMidi)

  // gyschordweb _forceAutoPlayNext: after a song switch that happened while
  // MIDI was playing, start the new song automatically once it is prepared.
  useEffect(() => {
    if (
      !autoplayRequestRef.current ||
      !item ||
      midiStatus !== "ready" ||
      midiPlayer.snapshot().songId !== item.id ||
      midiPlayer.isPlaying()
    )
      return;
    autoplayRequestRef.current = false;
    void speechPlayer
      .stop()
      .then(() => midiPlayer.play())
      .then(() => undefined)
      .catch(() => undefined);
  }, [item, midiStatus]);
  useEffect(() => {
    setTypography(readHymnTypography(songId));
    setFitFontSize(readHymnTypography(songId).fontSize);
    // gyschordweb originalPdfKey: a detected PDF key is the display base;
    // natural-chord preference seeds a default -1 transpose for black keys.
    // A transpose the reader restored from storage counts even before the song
    // is loaded: `hasTransposePreference` only matches the player's current
    // song, which is still empty on a cold start, so seeding the default here
    // would overwrite the user's saved transpose on every reload.
    const snapshot = midiPlayer.settingsSnapshot();
    const hasTransposePreference =
      midiPlayer.hasTransposePreference(songId) ||
      midiPlayer.hasStoredTransposePreference();
    userSetTransposeRef.current = hasTransposePreference;
    const meta = getHymnPdfMeta(songId);
    const natural = readNaturalChordPreference();
    const baseTranspose = hasTransposePreference
      ? snapshot.transpose
      : resolveHymnMidiDefaults(meta, natural).transpose;
    setTranspose(baseTranspose);
    transposeRef.current = baseTranspose;
    if (meta?.keySemitone !== undefined && meta.keySemitone != null) {
      setSourceKeyIndex(meta.keySemitone);
      setKeyIndex((((meta.keySemitone + baseTranspose) % 12) + 12) % 12);
      keyInitialized.current = true; // PDF key wins over chord-doc inference
    } else {
      setSourceKeyIndex(0);
      setKeyIndex(((baseTranspose % 12) + 12) % 12);
      keyInitialized.current = false;
    }
  }, [songId]);
  useEffect(() => {
    transposeRef.current = transpose;
  }, [transpose]);
  useEffect(() => {
    if (midiPlayer.snapshot().songId !== songId) return;
    if (midiSettings.transpose !== transpose) {
      transposeRef.current = midiSettings.transpose;
      setTranspose(midiSettings.transpose);
      setKeyIndex((((sourceKeyIndex + midiSettings.transpose) % 12) + 12) % 12);
    }
  }, [midiSettings.transpose, songId, sourceKeyIndex, transpose]);
  useEffect(() => {
    if (!item) return;
    setFavorite(isFavorite("hymn", item.id));
    return subscribeFavorites(() => setFavorite(isFavorite("hymn", item.id)));
  }, [item]);
  useEffect(
    () => subscribeMidiPlaylist(() => setPlaylist(getMidiPlaylist())),
    [],
  );
  // gyschordweb body.viewer-active: fullscreen overlay + scroll lock.
  useEffect(() => {
    document.body.classList.toggle("gys-viewer-active", viewerMode === "pdf");
    return () => document.body.classList.remove("gys-viewer-active");
  }, [viewerMode]);
  const overlayTitleRef = useRef<HTMLDivElement>(null);
  // gyschordweb handleGlobalKeydown (viewer-active): song nav + transpose.
  useEffect(() => {
    if (viewerMode !== "pdf") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      )
        return;
      if (event.ctrlKey || event.metaKey) return;
      if (event.key === "[") {
        event.preventDefault();
        updateTranspose(transpose - 1);
      } else if (event.key === "]") {
        event.preventDefault();
        updateTranspose(transpose + 1);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        goToNeighbor(prev);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goToNeighbor(next);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewerMode, prev, next, transpose]);
  useEffect(
    () => () => {
      chordRun.current += 1;
      chordAbort.current?.abort();
      pdfRun.current += 1;
      preloadRun.current += 1;
    },
    [],
  );
  useEffect(() => {
    return () => {
      if (pdfUrl?.startsWith("blob:")) URL.revokeObjectURL(pdfUrl);
    };
  }, [pdfUrl]);
  useEffect(() => {
    if (
      !item ||
      !musicLock ||
      typeof navigator === "undefined" ||
      !navigator.onLine
    )
      return;
    const connection = (
      navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string };
      }
    ).connection;
    if (
      connection?.saveData ||
      /(^|-)2g$/.test(connection?.effectiveType ?? "")
    )
      return;
    const run = ++preloadRun.current;
    // gyschordweb prefs.preloadEnabled/preloadCount: mode-aware neighbours.
    const viewPrefs = readHymnViewerPrefs();
    if (!viewPrefs.preloadEnabled) return;
    const count = viewPrefs.preloadCount;
    const candidates: HymnCatalogEntry[] = [];
    if (sequence.length > 0 && index >= 0) {
      for (let offset = 1; offset <= count; offset++) {
        const before =
          sequence[(index - offset + sequence.length) % sequence.length];
        const after = sequence[(index + offset) % sequence.length];
        if (before) candidates.push(before);
        if (after) candidates.push(after);
      }
    }
    const uniqueNeighbors = [
      ...new Map(
        candidates.map((candidate) => [candidate.id, candidate]),
      ).values(),
    ];
    const warm = () => {
      if (run !== preloadRun.current) return;
      const prefetchedPdf = new Set<string>();
      for (const candidate of uniqueNeighbors) {
        if (chordsVisible)
          void chordRepository.getChord(candidate.id).catch(() => undefined);
        // Text readers must not download neighbouring scores or render audio.
        if (
          viewerMode === "pdf" &&
          pdfStatus === "ready" &&
          !candidate.assetCode
        ) {
          void (async () => {
            try {
              // All KR songs share one master: warm its page descriptors,
              // rather than downloading a second per-song PDF collection.
              const asset = await loadForkHymnalPdf(candidate.id);
              if (run !== preloadRun.current) return;
              const { pdfDocuments } = await import("./pdf-document-cache.js");
              if (run !== preloadRun.current) return;
              const lease = pdfDocuments.acquire(asset.src);
              try {
                const document = await lease.promise;
                if (run === preloadRun.current)
                  await document.getPage(asset.initialPage);
              } finally {
                lease.release();
              }
            } catch {
              if (run !== preloadRun.current) return;
              const pdfRef = findMusicAsset(
                musicLock,
                "pdf",
                candidate.pdfPath,
              );
              if (pdfRef && !prefetchedPdf.has(pdfRef.sha256)) {
                prefetchedPdf.add(pdfRef.sha256);
                void loadMusicAsset(pdfRef).catch(() => undefined);
              }
            }
          })();
        }
        // Give the foreground song the worker first; warm neighbours once
        // actual playback has started, rather than competing with its render.
        if (!midiPlayerEnabled || midiState.status !== "playing") continue;
        const ref = findMusicAsset(musicLock, "midi", candidate.midiPath);
        if (
          !ref ||
          midiPlayer.hasPreloadedSync(
            ref.sha256,
            midiSettings.transpose,
            midiSettings.instrument,
            midiSettings.tempo,
          )
        )
          continue;
        void (async () => {
          try {
            const bytes = await loadMusicAsset(ref);
            if (run !== preloadRun.current) return;
            const loaded = await midiLoader.load({
              id: candidate.id,
              url: `https://raw.githubusercontent.com/gyspnk/gyschordweb/${musicLock.sourceCommit}/docs/${ref.path}`,
              sourceHash: ref.sha256,
              bytes,
            });
            if (run !== preloadRun.current) return;
            await midiPlayer.preload({
              songId: candidate.id,
              title: candidate.title,
              midi: loaded.midi,
              rawMidi: bytes,
              sourceHash: ref.sha256,
              tempo: midiSettings.tempo,
              transpose: midiSettings.transpose,
              instrument: midiSettings.instrument,
            });
          } catch {
            // Foreground loads retain their own actionable error state.
          }
        })();
      }
    };
    const idle =
      typeof window.requestIdleCallback === "function"
        ? window.requestIdleCallback(warm, { timeout: 1000 })
        : undefined;
    const timer = idle === undefined ? window.setTimeout(warm, 400) : undefined;
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
      if (preloadRun.current === run) preloadRun.current += 1;
    };
  }, [
    chordsVisible,
    viewerMode,
    pdfStatus,
    midiPlayerEnabled,
    midiState.status,
    chordRepository,
    item,
    midiLoader,
    midiSettings.instrument,
    midiSettings.tempo,
    midiSettings.transpose,
    musicLock,
    next,
    prev,
    soundfontInstalled,
  ]);
  useEffect(() => {
    if (!item || autoLoadedSong.current === item.id) return;
    autoLoadedSong.current = item.id;
    if (chordsVisible && chordStatus === "idle") void loadChord();
  }, [item, chordStatus, chordsVisible, pdfStatus]);
  useEffect(() => {
    if (requestedMode === "pdf" || requestedMode === "lyrics") {
      setViewerMode(requestedMode);
      writeHymnViewerMode(requestedMode);
    }
  }, [requestedMode]);
  useEffect(() => {
    if (item && viewerMode === "pdf" && pdfStatus === "idle") void loadPdf();
  }, [item, viewerMode, pdfStatus]);
  useEffect(() => {
    const updated = (event: Event) => {
      if (
        (event as CustomEvent<{ songId: string }>).detail.songId === item?.id &&
        chordsVisible
      )
        void loadChord();
    };
    window.addEventListener("gys-chords-updated", updated);
    return () => window.removeEventListener("gys-chords-updated", updated);
  }, [item?.id, chordsVisible]);
  const lyricLines = (verses[safeVerseIndex] ?? "").split("\n");
  const lyricText = lyricLines.join("\n");
  const chordLines = useMemo(
    () =>
      matchChordLinesToLyrics(
        lyricLines,
        chordDocument,
        chordLayout,
        safeVerseIndex,
        verses,
      ),
    [chordDocument, chordLayout, safeVerseIndex, lyricText, verses],
  );
  const allVersesChordLines = useMemo(() => {
    if (!chordDocument || !chordsVisible) return [];
    return verses.map((verseText, vIdx) => {
      const lines = verseText.split("\n");
      return matchChordLinesToLyrics(
        lines,
        chordDocument,
        chordLayout,
        vIdx,
        verses,
      );
    });
  }, [chordDocument, chordLayout, chordsVisible, verses]);

  useEffect(() => {
    if (!autoScrollActive) {
      if (autoScrollTimer.current)
        cancelAnimationFrame(autoScrollTimer.current);
      return;
    }
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(100, now - last) / 1000;
      last = now;
      const px = autoScrollSpeed * 20 * dt;
      const candidates = [
        ".hymn-all-verses-container",
        ".lyrics-sheet",
        ".pdf-stage",
      ];
      let target: HTMLElement | null = null;
      for (const selector of candidates) {
        const el = document.querySelector<HTMLElement>(selector);
        if (el && el.scrollHeight > el.clientHeight + 2) {
          target = el;
          break;
        }
      }
      if (target) {
        target.scrollTop += px;
        if (target.scrollTop + target.clientHeight >= target.scrollHeight - 4) {
          setAutoScrollActive(false);
          return;
        }
      } else {
        window.scrollBy({ top: px, behavior: "auto" });
        if (
          window.innerHeight + window.scrollY >=
          document.documentElement.scrollHeight - 10
        ) {
          setAutoScrollActive(false);
          return;
        }
      }
      autoScrollTimer.current = requestAnimationFrame(step);
    };
    autoScrollTimer.current = requestAnimationFrame(step);
    return () => {
      if (autoScrollTimer.current)
        cancelAnimationFrame(autoScrollTimer.current);
    };
  }, [autoScrollActive, autoScrollSpeed]);

  useEffect(() => {
    if (viewerMode !== "lyrics") return;
    const element = lyricsRef.current;
    if (!element) return;
    let target = readHymnTypography(songId).fontSize;
    let timer: number | undefined;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (timer === undefined) {
        const rootScale =
          parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;
        target =
          parseFloat(getComputedStyle(element).fontSize) / rootScale || target;
      }
      const units =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? element.clientHeight
            : 1;
      target = clampHymnFontSize(
        target * Math.exp(-event.deltaY * units * 0.002),
      );
      setFitFontSize(target);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        setTypography((current) =>
          writeHymnTypography(songId, { ...current, fontSize: target }),
        );
      }, 180);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", wheel);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        writeHymnTypography(songId, {
          ...readHymnTypography(songId),
          fontSize: target,
        });
      }
    };
  }, [songId, item?.id, viewerMode, safeVerseIndex, viewScope]);

  useLayoutEffect(() => {
    if (viewerMode !== "lyrics") return;
    const element = lyricsRef.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (pinchStart.current) return;
      const adaptive =
        Math.round(
          Math.max(
            18,
            Math.min(
              44,
              Math.sqrt(element.clientWidth * element.clientHeight) * 0.05,
            ),
          ) * 10,
        ) / 10;
      const preferred = hasHymnTypography(songId)
        ? typography.fontSize
        : adaptive;
      const canvas = getMeasureCanvas();
      const context = canvas.getContext("2d");
      let lineFit = preferred;
      if (context && !hasHymnTypography(songId)) {
        const style = getComputedStyle(element);
        const rootScale =
          parseFloat(getComputedStyle(document.documentElement).fontSize) / 16;
        context.font = `${style.fontWeight} ${preferred * rootScale}px ${style.fontFamily}`;
        const lines = Array.from(element.querySelectorAll("p"));
        const widest = Math.max(
          1,
          ...lines.map(
            (line) =>
              context.measureText(
                line.querySelector(".chord-text-layer")?.textContent ??
                  line.textContent ??
                  "",
              ).width,
          ),
        );
        lineFit = Math.max(
          16,
          Math.min(
            preferred,
            (preferred * (element.clientWidth - 12)) / widest,
          ),
        );
      }
      const next = hasHymnTypography(songId)
        ? clampHymnFontSize(lineFit)
        : measureHymnFontFit(
            element,
            lineFit,
            element.clientHeight,
            lastFitRef.current,
          );
      lastFitRef.current = next;
      setFitFontSize((current) => (current === next ? current : next));
    };
    const schedule = () => {
      if (frame) return;
      frame =
        typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(measure)
          : window.setTimeout(measure, 0);
    };
    // A verse snapshot must include its fitted type, not a later resize.
    measure();
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(schedule)
        : undefined;
    observer?.observe(element);
    window.addEventListener("resize", schedule, { passive: true });
    window.visualViewport?.addEventListener("resize", schedule, {
      passive: true,
    });
    return () => {
      if (frame) {
        if (typeof window.cancelAnimationFrame === "function")
          window.cancelAnimationFrame(frame);
        else window.clearTimeout(frame);
      }
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
    };
  }, [
    accidental,
    chordDocument,
    chordLayout,
    chordBaseOffset,
    chordsVisible,
    lyricText,
    safeVerseIndex,
    transpose,
    typography.fontSize,
    typography.lineHeight,
    viewerMode,
  ]);
  const pdfChordOverlays = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(chordOverlays).map(([page, markers]) => [
          page,
          markers.map((marker) => ({
            ...marker,
            chord: transposeChord(
              marker.chord,
              transpose - capo + chordBaseOffset,
              accidental,
            ),
          })),
        ]),
      ),
    [accidental, chordOverlays, transpose, capo, chordBaseOffset],
  );
  const editChordAt = (pageKey: string, noteIdx: number, current: string) => {
    const input = window.prompt(
      "Masukkan chord (contoh: C, C♯, B♭, Fdim, Aadd9).\nKosongkan untuk hapus chord di posisi ini.",
      current,
    );
    if (input === null) return;
    const nextChord = input.trim();
    setEditableChords((prev) => {
      const page = prev[pageKey] ?? [];
      const next = nextChord
        ? page.map((marker) =>
            marker.noteIdx === noteIdx
              ? { ...marker, chord: nextChord }
              : marker,
          )
        : page.filter((marker) => marker.noteIdx !== noteIdx);
      return { ...prev, [pageKey]: next };
    });
  };
  const downloadEditorChords = () => {
    // gyschordweb saveNoteChordConfigurationFile: reverse-transpose on save so
    // the file stays relative to the original source data.
    const reverse = -(transpose - capo + chordBaseOffset);
    const pages: Record<string, Array<{ noteIdx: number; chord: string }>> = {};
    for (const [page, markers] of Object.entries(editableChords)) {
      pages[page] = markers
        .filter((marker) => marker.chord.trim().length > 0)
        .map((marker) => ({
          noteIdx: marker.noteIdx,
          chord: transposeChord(marker.chord, reverse, accidental),
        }));
    }
    const documentPayload = {
      version: 2,
      type: "note-aligned",
      pages,
    };
    const blob = new Blob([JSON.stringify(documentPayload, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = window.document.createElement("a");
    anchor.href = url;
    anchor.download =
      `${numberLabel(item?.number ?? 0, item?.id)}_${(item?.title ?? "kidung").replace(/[^\w -]/g, "")}.chord.json`.replace(
        /\s+/g,
        "_",
      );
    window.document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    show("Chord tersimpan sebagai file .chord.json");
  };
  const importEditorChords = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => {
      try {
        const parsed: unknown = JSON.parse(text);
        const candidate = parsed as {
          version?: unknown;
          type?: unknown;
          pages?: unknown;
        };
        if (
          candidate.version !== 2 ||
          candidate.type !== "note-aligned" ||
          !candidate.pages ||
          typeof candidate.pages !== "object"
        ) {
          show("Format file tidak dikenali (harus note-aligned v2).");
          return;
        }
        // Re-attach to known note positions from the verified overlay.
        const normalized: Record<string, PdfChordOverlayMarker[]> = {};
        for (const [page, entries] of Object.entries(
          candidate.pages as Record<
            string,
            Array<{ noteIdx?: unknown; chord?: unknown }>
          >,
        )) {
          if (!Array.isArray(entries)) continue;
          const known = pdfChordOverlays[page] ?? [];
          const markers = entries
            .map((entry) => {
              const noteIdx = Number(entry.noteIdx);
              if (!Number.isInteger(noteIdx) || typeof entry.chord !== "string")
                return undefined;
              const anchorNote = known.find((m) => m.noteIdx === noteIdx);
              if (!anchorNote) return undefined; // no geometry for this note index
              return {
                noteIdx,
                chord: transposeChord(
                  entry.chord,
                  transpose - capo + chordBaseOffset,
                  accidental,
                ),
                xPct: anchorNote.xPct,
                yPct: anchorNote.yPct,
              };
            })
            .filter((marker): marker is PdfChordOverlayMarker =>
              Boolean(marker),
            );
          if (markers.length > 0) normalized[page] = markers;
        }
        setEditableChords(normalized);
        show(`Chord dimuat: ${file.name}`);
      } catch {
        show("Gagal membaca file chord.");
      }
    });
  };
  const musicMidiRef = musicLock
    ? findMusicAsset(musicLock, "midi", item?.midiPath ?? "")
    : undefined;
  const musicPdfRef = musicLock
    ? findMusicAsset(musicLock, "pdf", item?.pdfPath ?? "")
    : undefined;
  if (state.status === "loading")
    return (
      <div className="page">
        <div className="loading-panel" role="status">
          <LoadingProgress label={translate(locale, "kidung.catalogLoading")} />
        </div>
      </div>
    );
  if (state.status === "error" || !item)
    return (
      <div className="page">
        <section
          className="route-recovery"
          role="status"
          aria-live="polite"
          aria-labelledby="kidung-not-found-title"
        >
          <div className="route-recovery-mark" aria-hidden="true">
            <Icon name="music" size={25} />
          </div>
          <h1 id="kidung-not-found-title">
            {translate(locale, "kidung.notFound")}
          </h1>
          <p>{translate(locale, "kidung.notFoundBody")}</p>
          <Link className="primary-button" to="/kidung">
            {translate(locale, "kidung.back")}
          </Link>
        </section>
      </div>
    );
  const show = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(""), 2600);
  };
  const goToNeighbor = (song: { id: string } | undefined) => {
    if (!song) return;
    if (midiPlayer.isPlaying()) autoplayRequestRef.current = true;
    transitionReader(() => navigate(`/kidung/${song.id}`, { replace: true }));
  };
  const toggle = () => {
    if (!item) return;
    hapticTick("medium");
    const next = toggleFavorite({
      kind: "hymn",
      id: item.id,
      title: item.title,
    });
    setFavorite(next);
    show(
      next
        ? translate(locale, "kidung.favoriteSaved")
        : translate(locale, "kidung.favoriteRemoved"),
    );
  };

  const changeVerse = (delta: -1 | 1) => {
    const target = safeVerseIndex + delta;
    setTransitionDirection(delta > 0 ? "next" : "previous");
    hapticTick("light");
    if (target >= 0 && target < verses.length) {
      transitionReader(() => setVerseIndex(target), "lyrics");
      return;
    }
    const song = delta > 0 ? next : prev;
    if (song) {
      // gyschordweb _forceAutoPlayNext: keep playing across song changes.
      if (midiPlayer.isPlaying()) autoplayRequestRef.current = true;
      transitionReader(() => navigate(`/kidung/${song.id}`, { replace: true }));
    }
  };
  const pointerDistance = () => {
    const points = [...gesturePointers.current.values()];
    const first = points[0];
    const second = points[1];
    return first && second
      ? Math.hypot(second.x - first.x, second.y - first.y)
      : 0;
  };
  const onLyricsPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch") return;
    gestureTarget.current = event.currentTarget;
    gesturePointers.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic accessibility tests do not register a native pointer.
    }
    if (gesturePointers.current.size === 1) {
      swipeStart.current = {
        x: event.clientX,
        y: event.clientY,
        time: Date.now(),
      };
    } else if (gesturePointers.current.size === 2) {
      const distance = pointerDistance();
      pinchStart.current = {
        distance,
        fontSize: fitFontSize,
        nextFontSize: fitFontSize,
      };
      swipeStart.current = undefined;
      setGestureActive(true);
    }
  };
  const onLyricsPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!gesturePointers.current.has(event.pointerId)) return;
    gesturePointers.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    const pinch = pinchStart.current;
    if (!pinch || gesturePointers.current.size < 2 || pinch.distance <= 0)
      return;
    event.preventDefault();
    const nextFontSize = clampHymnFontSize(
      pinch.fontSize * (pointerDistance() / pinch.distance),
    );
    pinch.nextFontSize = Math.round(nextFontSize * 10) / 10;
    gestureFont.queue(pinch.nextFontSize);
  };
  const finishLyricsPointer = (event: ReactPointerEvent<HTMLElement>) => {
    if (!gesturePointers.current.has(event.pointerId)) return;
    const cancelled = event.type !== "pointerup";
    if (cancelled) {
      const ids = [...gesturePointers.current.keys()];
      gesturePointers.current.clear();
      for (const id of ids)
        if (event.currentTarget.hasPointerCapture(id))
          event.currentTarget.releasePointerCapture(id);
    }

    const wasPinching = Boolean(pinchStart.current);
    const start = swipeStart.current;
    gesturePointers.current.delete(event.pointerId);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId))
        event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The browser can release a touch pointer before React receives cancel.
    }
    if (wasPinching) {
      if (gesturePointers.current.size < 2) {
        const base = pinchStart.current?.fontSize;
        const nextFontSize = cancelled ? undefined : gestureFont.finish();
        if (cancelled) {
          gestureFont.cancel();
          if (lyricsRef.current && base !== undefined)
            lyricsRef.current.style.fontSize = `${base / 16}rem`;
        }
        pinchStart.current = undefined;
        setGestureActive(false);
        if (nextFontSize !== undefined) {
          setFitFontSize(nextFontSize);
          setTypography(
            writeHymnTypography(item.id, {
              ...typography,
              fontSize: nextFontSize,
            }),
          );
        }
      }
      return;
    }
    swipeStart.current = undefined;
    if (!start || cancelled) return;
    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;
    if (
      Math.abs(deltaX) >= 56 &&
      Math.abs(deltaX) > Math.abs(deltaY) * 1.35 &&
      Date.now() - start.time < 650
    )
      changeVerse(deltaX < 0 ? 1 : -1);
  };
  /**
   * Resolve the exact PDF resource used by every presentation in this hymn.
   * Chord extraction and the visible PDF used to race independently: a Fork
   * failure could leave the chord layer mapped to the master while the reader
   * had already fallen back to the canonical per-song PDF. Sharing this
   * immutable request makes the resource/version boundary explicit and keeps
   * both modes on the same page geometry.
   */
  const loadPdfAsset = (): Promise<HymnPdfAsset> => {
    const existing = pdfAssetPromise.current;
    if (existing) return existing;
    const request = (async () => {
      if (item.assetCode && item.assetCode !== "KR") {
        const distributedPdf = await loadInstalledDistributedHymnalPdf(
          item,
          getDistributedAssetManager().getStore(),
        );
        return {
          ...distributedPdf,
          source: "distributed" as const,
        } satisfies HymnPdfAsset;
      }
      let forkError: unknown;
      try {
        // A stalled fork manifest must not hold the score back: the canonical
        // music asset is right behind it and the worker proxy is usually warm.
        const forkPdf = await withDeadline(
          loadForkHymnalPdf(item.id),
          6_000,
          undefined,
        );
        if (!forkPdf) throw new Error("Fork PDF timed out");
        return {
          src: forkPdf.src,
          initialPage: forkPdf.initialPage,
          pageCount: forkPdf.pageCount,
          source: "fork" as const,
          sourceVersion: forkPdf.sourceVersion,
        } satisfies HymnPdfAsset;
      } catch (error) {
        forkError = error;
      }
      const resolvedPdfRef =
        musicPdfRef ??
        findMusicAsset(await loadMusicLock(), "pdf", item.pdfPath);
      if (!resolvedPdfRef) throw forkError ?? new Error("PDF unavailable");
      const bytes = await loadMusicAsset(resolvedPdfRef);
      return {
        src: "",
        bytes,
        initialPage: 1,
        source: "canonical" as const,
        sourceVersion: resolvedPdfRef.sha256,
      } satisfies HymnPdfAsset;
    })();
    pdfAssetPromise.current = request;
    void request.catch(() => {
      if (pdfAssetPromise.current === request)
        pdfAssetPromise.current = undefined;
    });
    return request;
  };
  const loadChord = async () => {
    const run = ++chordRun.current;
    chordAbort.current?.abort();
    const controller = new AbortController();
    chordAbort.current = controller;
    setChordStatus("loading");
    setChordBaseOffset(0);
    setChordLayout([]);
    setChordOverlays({});
    try {
      const nextDocument = await chordRepository.getChord(
        item.id,
        controller.signal,
      );
      if (controller.signal.aborted || run !== chordRun.current) return;
      let nextLayout: ChordLayoutPage[] = [];
      let nextOverlays: Record<string, PdfChordOverlayMarker[]> = {};
      if ("type" in nextDocument && nextDocument.type === "note-aligned") {
        try {
          // Reuse the exact PDF resource shown by the reader; the shared
          // immutable request also deduplicates the first PDF/chord open.
          const pdfAsset = await loadPdfAsset();
          let layoutPages = nextDocument.pages;
          const layoutResourceKey = `${item.id}:${pdfAsset.sourceVersion}`;
          if (pdfAsset.source === "fork") {
            // Chord JSON pages are song-relative; the fork manifest maps them
            // to absolute pages in the shared KR master PDF.
            const offset = Math.max(0, pdfAsset.initialPage - 1);
            layoutPages = Object.fromEntries(
              Object.entries(nextDocument.pages).map(([page, entries]) => [
                String(Number(page) + offset),
                entries,
              ]),
            );
          }
          // PDF.js and the coordinate mapper are only needed for a visible
          // note-aligned chord layer. Keep them outside the Kidung route's
          // first-load chunk so text-only readers do not pay the PDF cost.
          const { buildChordPresentationFromPdf } =
            await import("./chord-layout-pdf.js");
          const presentation = await buildChordPresentationFromPdf(
            pdfAsset.bytes ?? pdfAsset.src,
            layoutPages,
            layoutResourceKey,
          );
          if (controller.signal.aborted || run !== chordRun.current) return;
          nextLayout = presentation.layout;
          nextOverlays = presentation.overlays;
          const meta = presentation.metadata;
          if (meta?.keySemitone != null) {
            const documentKey = chordKeyIndex(
              inferChordDocumentKey(nextDocument) ?? "",
            );
            setChordBaseOffset(
              documentKey === undefined
                ? 0
                : transposeBetweenKeys(documentKey, meta.keySemitone),
            );
            rememberHymnPdfMeta(item.id, meta);
            const offset = userSetTransposeRef.current
              ? transposeRef.current
              : resolveHymnMidiDefaults(meta, readNaturalChordPreference())
                  .transpose;
            setSourceKeyIndex(meta.keySemitone);
            setKeyIndex((((meta.keySemitone + offset) % 12) + 12) % 12);
            setTranspose(offset);
            transposeRef.current = offset;
            keyInitialized.current = true;
          }
        } catch {
          // Chord JSON remains useful offline even when its optional PDF
          // coordinate source is unavailable; the viewer renders a clear
          // degraded note-index fallback below.
          // Keep the usable note-index fallback without interrupting reading.
        }
      }
      setChordDocument(nextDocument);
      const sourceKey = inferChordDocumentKey(nextDocument);
      if (!keyInitialized.current && sourceKey) {
        const nextSourceKey = chordKeyIndex(sourceKey);
        if (nextSourceKey !== undefined) {
          setSourceKeyIndex(nextSourceKey);
          setKeyIndex(
            (((nextSourceKey + transposeRef.current) % 12) + 12) % 12,
          );
        }
        keyInitialized.current = true;
      }
      setChordLayout(nextLayout);
      setChordOverlays(nextOverlays);
      setChordStatus("ready");
    } catch (error) {
      if (controller.signal.aborted || run !== chordRun.current) return;
      const unavailable = error instanceof ChordNotAvailableError;
      setChordStatus(unavailable ? "unavailable" : "error");
      // The inline error/retry panel already explains unavailable chords.
    } finally {
      if (chordAbort.current === controller) chordAbort.current = undefined;
    }
  };
  const loadPdf = async () => {
    const run = ++pdfRun.current;
    setViewerMode("pdf");
    writeHymnViewerMode("pdf");
    setPdfStatus("loading");
    setPdfVersion(undefined);
    setPdfWholeBook(false);
    try {
      const [asset] = await Promise.all([loadPdfAsset(), preloadPdfReader()]);
      const nextUrl =
        asset.src ||
        (asset.bytes
          ? URL.createObjectURL(
              new Blob([asset.bytes.slice().buffer as ArrayBuffer], {
                type: "application/pdf",
              }),
            )
          : "");
      if (run !== pdfRun.current) {
        if (nextUrl.startsWith("blob:")) URL.revokeObjectURL(nextUrl);
        return;
      }
      setPdfBytes(asset.bytes);
      setPdfInitialPage(asset.initialPage);
      setPdfPageCount(asset.pageCount);
      setPdfSource(asset.source);
      setPdfVersion(asset.sourceVersion);
      setPdfUrl((previous) => {
        if (previous?.startsWith("blob:")) URL.revokeObjectURL(previous);
        return nextUrl;
      });
      setPdfStatus("ready");
    } catch {
      if (run !== pdfRun.current) return;
      setPdfStatus("error");
    }
  };
  const selectViewerMode = (mode: HymnViewerMode) => {
    writeHymnViewerMode(mode);
    const next = new URLSearchParams(searchParams);
    next.delete("mode");
    if (mode === "pdf") void preloadPdfReader().catch(() => undefined);
    transitionReader(() => {
      setViewerMode(mode);
      navigate({ search: next.toString() }, { replace: true });
    });
  };
  const toggleChords = () => {
    const next = !chordsVisible;
    setChordsVisible(next);
    writeHymnChordVisibility(item.id, next);
    if (next && chordStatus !== "ready" && chordStatus !== "loading")
      void loadChord();
  };
  const loadMidi = async () => {
    // Mirror gyschordweb MidiEngine guards: isLoading/isSwitching + generation gate
    if (midiPlayer.isLoading() || isMidiSwitchingRef.current) {
      return;
    }
    if (!musicLock) {
      setMidiStatus("error");
      show(translate(locale, "kidung.midiUnavailable"));
      return;
    }
    const ref = findMusicAsset(musicLock, "midi", item.midiPath);
    if (!ref) {
      setMidiStatus("error");
      show(translate(locale, "kidung.midiUnavailable"));
      return;
    }
    const thisGeneration = ++midiLoadGeneration.current;
    isMidiSwitchingRef.current = true;
    try {
      (window as unknown as { isMidiSwitching?: boolean }).isMidiSwitching =
        true;
    } catch {
      /* ignore */
    }
    setMidiStatus("loading");
    const songMetaPromise = warmHymnPdfMeta(item);
    try {
      // Opening the player needs MIDI bytes, not a rendered soundfont buffer.
      // Playback/preloading prepares audio independently after the dock is ready.
      const rawUrl = `https://raw.githubusercontent.com/gyspnk/gyschordweb/${musicLock.sourceCommit}/docs/${ref.path}`;
      const bytes = await loadMusicAsset(ref);
      if (midiLoadGeneration.current !== thisGeneration) return;
      const loaded = await midiLoader.load({
        id: item.id,
        url: rawUrl,
        sourceHash: ref.sha256,
        bytes,
      });
      if (midiLoadGeneration.current !== thisGeneration) return;
      const songMeta = await songMetaPromise;
      if (midiLoadGeneration.current !== thisGeneration) return;
      const midiDefaults = resolveHymnMidiDefaults(
        songMeta,
        readNaturalChordPreference(),
      );
      const targetTranspose = userSetTransposeRef.current
        ? transposeRef.current
        : midiPlayer.hasTransposePreference(songId)
          ? midiPlayer.settingsSnapshot().transpose
          : midiDefaults.transpose;
      await midiPlayer.resumeContext();
      const loadedIntoPlayer = await midiPlayer.load(
        item.id,
        item.title,
        loaded.midi,
        {
          rawMidi: bytes,
          sourceHash: ref.sha256,
          midiUrl: rawUrl,
          tempo: midiDefaults.tempo,
          transpose: targetTranspose,
        },
      );
      if (midiLoadGeneration.current !== thisGeneration) return;
      if (!loadedIntoPlayer) return;
      if (songMeta.keySemitone != null) {
        setSourceKeyIndex(songMeta.keySemitone);
        keyInitialized.current = true;
        setKeyIndex(
          (((songMeta.keySemitone + targetTranspose) % 12) + 12) % 12,
        );
      }
      transposeRef.current = targetTranspose;
      setTranspose(targetTranspose);
      const queueIndex = getMidiPlaylist().items.findIndex(
        (entry) => entry.songId === item.id,
      );
      if (queueIndex >= 0) selectMidiPlaylistItem(queueIndex);
      setMidiStatus("ready");
    } catch (error) {
      if (midiLoadGeneration.current !== thisGeneration) return;
      setMidiStatus("error");
      show(translate(locale, "kidung.midiUnavailable"));
      recordDiagnostic("warn", "kidung.midiLoad", error);
    } finally {
      if (midiLoadGeneration.current === thisGeneration) {
        isMidiSwitchingRef.current = false;
        try {
          (window as unknown as { isMidiSwitching?: boolean }).isMidiSwitching =
            false;
        } catch {
          /* ignore */
        }
      }
    }
  };
  const toggleMidiPlayer = async () => {
    if (midiPlayerEnabled) {
      ++midiLoadGeneration.current;
      isMidiSwitchingRef.current = false;
      (window as unknown as { isMidiSwitching?: boolean }).isMidiSwitching =
        false;
      autoplayRequestRef.current = false;
      setMidiStatus("idle");
      await midiPlayer.close();
      return;
    }
    await loadMidi();
  };
  const renderedKey = chordKeyName(keyIndex, accidental);
  const updateTypography = (patch: Partial<HymnTypography>) => {
    setTypography((current) =>
      writeHymnTypography(item.id, { ...current, ...patch }),
    );
  };
  const updateTranspose = (next: number) => {
    const bounded = Math.max(-24, Math.min(24, next));
    userSetTransposeRef.current = true;
    transposeRef.current = bounded;
    setTranspose(bounded);
    setKeyIndex((((sourceKeyIndex + bounded) % 12) + 12) % 12);
    void midiPlayer.setTranspose(bounded).catch(() => undefined);
  };
  return (
    <div
      className={`page hymn-detail-page ${viewerMode === "pdf" ? "is-pdf-viewer" : "is-text-viewer"}`}
    >
      <section className="detail-hero">
        <div className="hymn-text-title">
          <Link
            className="viewer-chrome-button"
            to="/kidung"
            aria-label={translate(locale, "kidung.back")}
          >
            <Icon name="chevronLeft" size={18} />
            <span className="sr-only">{translate(locale, "kidung.back")}</span>
          </Link>
          {railExpandPresent && onToggleRail && (
            <button
              ref={railExpandRef}
              type="button"
              className="viewer-chrome-button kidung-rail-expand-btn"
              data-kidung-presence={railExpandOpen}
              inert={!railExpandOpen || undefined}
              aria-hidden={!railExpandOpen || undefined}
              onClick={onToggleRail}
              aria-expanded={false}
              aria-label={translate(locale, "kidung.expandList")}
              title={translate(locale, "kidung.expandList")}
            >
              <Icon name="panelLeftOpen" size={18} />
            </button>
          )}
          <span className="hymn-header-number" aria-hidden="true">
            {numberLabel(item.number, item.id)}
          </span>
          <h1 title={item.title}>{item.title}</h1>
        </div>
        <div className="hymn-text-toolbar">
          <div className="detail-actions">
            {!item.assetCode && (
              <button
                type="button"
                className="quiet-button hymn-action"
                onClick={toggleChords}
                disabled={chordStatus === "loading"}
                aria-busy={chordStatus === "loading"}
                title={
                  chordsVisible
                    ? translate(locale, "kidung.hideChord")
                    : translate(locale, "kidung.showChord")
                }
                aria-pressed={chordsVisible}
                aria-label={
                  chordStatus === "loading"
                    ? translate(locale, "kidung.loadingChord")
                    : chordsVisible
                      ? translate(locale, "kidung.hideChord")
                      : translate(locale, "kidung.showChord")
                }
              >
                <span
                  className={`hymn-action-icon${chordStatus === "loading" ? " is-loading" : ""}`}
                  aria-hidden="true"
                >
                  <Icon name="chord" size={18} />
                </span>
                <span className="hymn-action-caption" aria-hidden="true">
                  Chord
                </span>
                <span className="hymn-action-label">
                  {chordStatus === "loading"
                    ? translate(locale, "kidung.loadingChord")
                    : chordsVisible
                      ? translate(locale, "kidung.hideChord")
                      : translate(locale, "kidung.showChord")}
                </span>
              </button>
            )}
            {!item.assetCode && (
              <button
                type="button"
                className="primary-button hymn-action hymn-action-primary hymn-midi-toggle"
                onClick={() => void toggleMidiPlayer()}
                aria-pressed={midiPlayerEnabled}
                aria-busy={midiStatus === "loading"}
                aria-controls={
                  midiState.songId && midiState.status !== "idle"
                    ? "persistent-media-player"
                    : undefined
                }
                title={translate(
                  locale,
                  midiPlayerEnabled ? "kidung.closeMidi" : "kidung.openMidi",
                )}
                aria-label={translate(
                  locale,
                  midiPlayerEnabled ? "kidung.closeMidi" : "kidung.openMidi",
                )}
              >
                <span
                  className={`hymn-action-icon${midiStatus === "loading" ? " is-loading" : ""}`}
                  aria-hidden="true"
                >
                  <Icon name="piano" size={18} />
                </span>
                <span className="hymn-action-caption" aria-hidden="true">
                  MIDI
                </span>
                <span className="hymn-action-label">
                  {translate(
                    locale,
                    midiPlayerEnabled ? "kidung.closeMidi" : "kidung.openMidi",
                  )}
                </span>
              </button>
            )}
          </div>

          {viewerMode !== "pdf" && (
            <button
              type="button"
              className="hymn-partitur-toggle reader-mode-button"
              disabled={!item.pdfPath && !item.assetCode}
              aria-label={translate(locale, "kidung.score")}
              title={translate(locale, "kidung.score")}
              onPointerEnter={() =>
                void preloadPdfReader().catch(() => undefined)
              }
              onFocus={() => void preloadPdfReader().catch(() => undefined)}
              onClick={() => selectViewerMode("pdf")}
            >
              <Icon name="file" size={20} />
              <span className="hymn-action-caption" aria-hidden="true">
                {translate(locale, "kidung.score")}
              </span>
            </button>
          )}
          <details className="hymn-more-actions" name="hymn-text-toolbar-menu">
            <summary
              className="hymn-more-actions-summary"
              aria-label={translate(locale, "kidung.options")}
              title={translate(locale, "kidung.options")}
            >
              <Icon name="more" size={18} />
              <span className="hymn-action-caption" aria-hidden="true">
                {translate(locale, "kidung.moreShort")}
              </span>
              <span className="sr-only">
                {translate(locale, "kidung.options")}
              </span>
            </summary>
            <div className="hymn-more-actions-panel">
              <div className="hymn-segmented-toolbar">
                {viewerMode !== "pdf" && (
                  <div
                    className="hymn-scope-pill-group"
                    role="group"
                    aria-label={translate(locale, "kidung.verseScope")}
                  >
                    <button
                      type="button"
                      className={`hymn-scope-pill-btn${viewScope === "all" ? " is-active" : ""}`}
                      onClick={() => updateViewScope("all")}
                      title={translate(locale, "kidung.showAllVerses")}
                      aria-pressed={viewScope === "all"}
                    >
                      {translate(locale, "kidung.allVerses")}
                    </button>
                    <button
                      type="button"
                      className={`hymn-scope-pill-btn${viewScope === "verse" ? " is-active" : ""}`}
                      onClick={() => updateViewScope("verse")}
                      title={translate(locale, "kidung.showVerseByVerse")}
                      aria-pressed={viewScope === "verse"}
                    >
                      {translate(locale, "kidung.verseLabel", {
                        count: safeVerseIndex + 1,
                      })}
                    </button>
                  </div>
                )}

                <div className="hymn-autoscroll-control">
                  <button
                    type="button"
                    className={`quiet-button hymn-autoscroll-btn${autoScrollActive ? " is-active" : ""}`}
                    onClick={() => setAutoScrollActive((a) => !a)}
                    title={
                      autoScrollActive
                        ? translate(locale, "kidung.autoScrollStop")
                        : translate(locale, "kidung.autoScrollStart")
                    }
                    aria-label={
                      autoScrollActive
                        ? translate(locale, "kidung.autoScrollStop")
                        : translate(locale, "kidung.autoScrollStart")
                    }
                    aria-pressed={autoScrollActive}
                  >
                    <span className="hymn-action-icon" aria-hidden="true">
                      <Icon
                        name={autoScrollActive ? "pause" : "south"}
                        size={16}
                      />
                    </span>
                    <span className="hymn-action-caption" aria-hidden="true">
                      {autoScrollActive
                        ? translate(locale, "kidung.autoScrollActive", {
                            speed: autoScrollSpeed,
                          })
                        : translate(locale, "kidung.autoScroll")}
                    </span>
                    <span className="hymn-action-label">
                      {autoScrollActive
                        ? translate(locale, "kidung.autoScrollActive", {
                            speed: autoScrollSpeed,
                          })
                        : translate(locale, "kidung.autoScroll")}
                    </span>
                  </button>
                  {autoScrollSelectPresent && (
                    <select
                      ref={autoScrollSelectRef}
                      className="hymn-autoscroll-speed-select"
                      data-kidung-presence={autoScrollActive}
                      inert={!autoScrollActive || undefined}
                      aria-hidden={!autoScrollActive || undefined}
                      value={autoScrollSpeed}
                      onChange={(e) =>
                        setAutoScrollSpeed(Number(e.target.value))
                      }
                      aria-label={translate(locale, "kidung.autoScrollSpeed")}
                    >
                      <option value={1}>1×</option>
                      <option value={2}>2×</option>
                      <option value={3}>3×</option>
                      <option value={4}>4×</option>
                      <option value={5}>5×</option>
                    </select>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="quiet-button hymn-action hymn-fullscreen-action"
                onClick={(event) => {
                  setLyricsPanelOpen(true);
                  event.currentTarget
                    .closest("details")
                    ?.removeAttribute("open");
                }}
                aria-label={translate(locale, "kidung.fullscreenLyrics")}
              >
                <span className="hymn-action-icon" aria-hidden="true">
                  <Icon name="fullscreen" size={18} />
                </span>
                <span className="hymn-action-caption" aria-hidden="true">
                  {translate(locale, "kidung.fullscreenLyrics")}
                </span>
                <span className="hymn-action-label">
                  {translate(locale, "kidung.fullscreenLyrics")}
                </span>
              </button>
              <button
                type="button"
                className="quiet-button hymn-action"
                onClick={toggle}
                aria-pressed={favorite}
              >
                <span className="hymn-action-icon" aria-hidden="true">
                  <Icon name="heart" size={18} />
                </span>
                <span className="hymn-action-caption" aria-hidden="true">
                  {favorite
                    ? translate(locale, "kidung.favorite")
                    : translate(locale, "kidung.saveFavorite")}
                </span>
                <span className="hymn-action-label">
                  {favorite
                    ? translate(locale, "kidung.favorite")
                    : translate(locale, "kidung.saveFavorite")}
                </span>
              </button>
              {!item.assetCode &&
                (() => {
                  const inQueue = playlist.items.some(
                    (entry) => entry.songId === item.id,
                  );
                  return (
                    <button
                      type="button"
                      className="quiet-button hymn-action"
                      aria-pressed={inQueue}
                      aria-label={
                        inQueue
                          ? translate(locale, "kidung.queueRemove")
                          : translate(locale, "kidung.queueAdd")
                      }
                      title={
                        inQueue
                          ? translate(locale, "kidung.queueRemove")
                          : translate(locale, "kidung.queueAdd")
                      }
                      onClick={() => {
                        if (inQueue) {
                          removeMidiPlaylistItem(item.id);
                          show(translate(locale, "kidung.queueRemoved"));
                          return;
                        }
                        addMidiPlaylistItem({
                          songId: item.id,
                          title: item.title,
                          ...(musicMidiRef?.sha256
                            ? {
                                sourceHash: musicMidiRef.sha256,
                              }
                            : {}),
                        });
                        show(translate(locale, "kidung.queueAdded"));
                      }}
                    >
                      <span className="hymn-action-icon" aria-hidden="true">
                        <Icon
                          name={inQueue ? "playlistAddCheck" : "playlist"}
                          size={18}
                        />
                      </span>
                      <span className="hymn-action-caption" aria-hidden="true">
                        {inQueue
                          ? translate(locale, "kidung.queueCount", {
                              count: playlist.items.length,
                            })
                          : translate(locale, "kidung.queueAdd")}
                      </span>
                      <span className="hymn-action-label">
                        {inQueue
                          ? translate(locale, "kidung.queueCount", {
                              count: playlist.items.length,
                            })
                          : translate(locale, "kidung.queueAdd")}
                      </span>
                    </button>
                  );
                })()}
              {!item.assetCode && hasActiveSavedPlaylist && (
                <button
                  type="button"
                  className="quiet-button hymn-action"
                  onClick={() => {
                    const added = addSongToActivePlaylist(item.id);
                    show(
                      added
                        ? translate(locale, "kidung.savedToActivePlaylist")
                        : translate(locale, "kidung.activePlaylistMissing"),
                    );
                  }}
                >
                  <span className="hymn-action-icon" aria-hidden="true">
                    <Icon name="bookmark" size={18} />
                  </span>
                  <span className="hymn-action-caption" aria-hidden="true">
                    {translate(locale, "kidung.saveToPlaylist")}
                  </span>
                  <span className="hymn-action-label">
                    {translate(locale, "kidung.saveToPlaylist")}
                  </span>
                </button>
              )}
              {pdfBytes && (
                <button
                  type="button"
                  className="quiet-button hymn-action"
                  onClick={() => {
                    const ref = musicPdfRef;
                    if (pdfSource === "canonical" && ref)
                      downloadMusicAsset(ref, pdfBytes);
                    if (pdfSource === "fork")
                      downloadMusicAsset(
                        {
                          id: `KR-${numberLabel(item.number, item.id)}`,
                          path: "kr_master.pdf",
                        },
                        pdfBytes,
                      );
                    if (pdfSource === "distributed")
                      downloadMusicAsset(
                        { id: item.id, path: item.pdfPath },
                        pdfBytes,
                      );
                  }}
                >
                  <span className="hymn-action-icon" aria-hidden="true">
                    <Icon name="download" size={18} />
                  </span>
                  <span className="hymn-action-caption" aria-hidden="true">
                    {translate(locale, "kidung.downloadPdf")}
                  </span>
                  <span className="hymn-action-label">
                    {translate(locale, "kidung.downloadPdf")}
                  </span>
                </button>
              )}
              <details
                className="hymn-reader-settings"
                name="hymn-reader-settings"
              >
                <summary
                  className="hymn-reader-settings-summary"
                  aria-label={translate(locale, "kidung.readerSettings")}
                  title={translate(locale, "kidung.readerSettings")}
                >
                  <span className="reader-aa-label" aria-hidden="true">
                    Aa
                  </span>
                  <span className="hymn-action-caption" aria-hidden="true">
                    {translate(locale, "kidung.readerSettings")}
                  </span>
                  <span className="reader-settings-copy">
                    {translate(locale, "kidung.readerSettings")}
                  </span>
                </summary>
                <div className="song-controls">
                  <details
                    className="reader-settings-group hymn-reading-settings"
                    name={readerControlGroup}
                    open
                  >
                    <summary>{translate(locale, "kidung.textSpacing")}</summary>
                    <div className="reader-settings-group-body">
                      <div
                        className="reader-preferences"
                        aria-label={translate(locale, "kidung.textSettings")}
                      >
                        <div className="reader-pref-row">
                          <span className="reader-pref-label">
                            {translate(locale, "kidung.text")}
                          </span>
                          <div className="reader-pref-stepper">
                            <button
                              type="button"
                              onPointerDown={() =>
                                holdStart(() =>
                                  updateTypography({
                                    fontSize: fitFontSize - 1,
                                  }),
                                )
                              }
                              onPointerUp={holdStop}
                              onPointerLeave={holdStop}
                              onPointerCancel={holdStop}
                              onClick={tapStep(() =>
                                updateTypography({
                                  fontSize: fitFontSize - 1,
                                }),
                              )}
                              disabled={fitFontSize <= MIN_HYMN_FONT_SIZE}
                              aria-label={translate(
                                locale,
                                "common.decreaseText",
                              )}
                            >
                              A−
                            </button>
                            <output aria-live="polite">
                              {Math.round(fitFontSize)} px
                            </output>
                            <button
                              type="button"
                              onPointerDown={() =>
                                holdStart(() =>
                                  updateTypography({
                                    fontSize: fitFontSize + 1,
                                  }),
                                )
                              }
                              onPointerUp={holdStop}
                              onPointerLeave={holdStop}
                              onPointerCancel={holdStop}
                              onClick={tapStep(() =>
                                updateTypography({
                                  fontSize: fitFontSize + 1,
                                }),
                              )}
                              disabled={fitFontSize >= MAX_HYMN_FONT_SIZE}
                              aria-label={translate(
                                locale,
                                "common.increaseText",
                              )}
                            >
                              A+
                            </button>
                          </div>
                        </div>
                        <div className="reader-pref-row is-spacing">
                          <button
                            type="button"
                            onPointerDown={() =>
                              holdStart(() =>
                                updateTypography({
                                  lineHeight: typography.lineHeight - 0.1,
                                }),
                              )
                            }
                            onPointerUp={holdStop}
                            onPointerLeave={holdStop}
                            onPointerCancel={holdStop}
                            onClick={tapStep(() =>
                              updateTypography({
                                lineHeight: typography.lineHeight - 0.1,
                              }),
                            )}
                            aria-label={translate(
                              locale,
                              "kidung.decreaseSpacing",
                            )}
                          >
                            {translate(locale, "kidung.spacingDecreaseShort")}
                          </button>
                          <button
                            type="button"
                            onPointerDown={() =>
                              holdStart(() =>
                                updateTypography({
                                  lineHeight: typography.lineHeight + 0.1,
                                }),
                              )
                            }
                            onPointerUp={holdStop}
                            onPointerLeave={holdStop}
                            onPointerCancel={holdStop}
                            onClick={tapStep(() =>
                              updateTypography({
                                lineHeight: typography.lineHeight + 0.1,
                              }),
                            )}
                            aria-label={translate(
                              locale,
                              "kidung.increaseSpacing",
                            )}
                          >
                            {translate(locale, "kidung.spacingIncreaseShort")}
                          </button>
                          <button
                            type="button"
                            className="text-button reader-pref-reset"
                            aria-label={translate(locale, "kidung.resetText")}
                            title={translate(locale, "kidung.resetText")}
                            onClick={() =>
                              updateTypography(DEFAULT_HYMN_TYPOGRAPHY)
                            }
                          >
                            <Icon name="reset" size={18} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </details>
                  <details
                    className="reader-settings-group hymn-music-settings"
                    name={readerControlGroup}
                  >
                    <summary>{translate(locale, "kidung.musicChord")}</summary>
                    <div className="reader-settings-group-body">
                      {midiAvailable && (
                        <div className="hymn-midi-reader-controls">
                          {midiState.status === "loading" && (
                            <div
                              className="midi-preload-bar"
                              role="progressbar"
                              aria-label={translate(
                                locale,
                                "kidung.loadingMidi",
                              )}
                              aria-valuenow={midiState.loadingProgress}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <div
                                className="midi-preload-fill"
                                style={{
                                  width: `${Math.max(4, midiState.loadingProgress)}%`,
                                }}
                              />
                            </div>
                          )}
                          {(midiState.songId === item.id &&
                            (midiState.status === "playing" ||
                              midiState.status === "paused" ||
                              midiState.status === "ready" ||
                              midiState.status === "stopped")) ||
                          midiState.status === "loading" ? (
                            midiState.duration > 0 ? (
                              <HymnMidiProgress
                                locale={locale}
                                switching={isMidiSwitchingRef.current}
                              />
                            ) : null
                          ) : null}
                          <div
                            className="hymn-midi-volume"
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              marginTop: 6,
                            }}
                          >
                            <span style={{ fontSize: "0.75rem", minWidth: 48 }}>
                              {translate(locale, "media.volumeShort")}
                            </span>
                            <input
                              type="range"
                              min={0}
                              max={1}
                              step={0.05}
                              value={midiState.muted ? 0 : midiState.volume}
                              onChange={(e) =>
                                void midiPlayer
                                  .setVolume(Number(e.target.value))
                                  .catch(() => undefined)
                              }
                              style={{ flex: 1 }}
                              aria-label={translate(locale, "media.volumeMidi")}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                void midiPlayer
                                  .setMuted(!midiState.muted)
                                  .catch(() => undefined)
                              }
                              className="media-mute-button"
                              aria-label={translate(
                                locale,
                                midiState.muted
                                  ? "media.unmuteMidi"
                                  : "media.muteMidi",
                              )}
                            >
                              <Icon
                                name={midiState.muted ? "volumeOff" : "volume"}
                                size={16}
                              />
                            </button>
                          </div>
                          <output className="hymn-soundfont-active">
                            <span>
                              {translate(locale, "kidung.activeSoundfont")}
                            </span>
                            <strong>
                              {midiState.soundfont ??
                                (soundfontInstalled
                                  ? "GeneralUser-GS"
                                  : "TimGM6mb")}
                            </strong>
                          </output>
                        </div>
                      )}
                      <MidiMusicControls
                        locale={locale}
                        keyIndex={keyIndex}
                        accidental={accidental}
                        transpose={transpose}
                        instrument={
                          midiAvailable ? midiSettings.instrument : undefined
                        }
                        surface="reader"
                        onTransposeChange={updateTranspose}
                      />
                      {midiAvailable && (
                        <MidiTempoStepper
                          locale={locale}
                          tempo={midiSettings.tempo}
                          reader
                        />
                      )}
                      <Select
                        value={accidental}
                        onChange={setAccidental}
                        label={translate(locale, "kidung.notation")}
                        options={[
                          {
                            value: "sharp",
                            label: translate(locale, "kidung.sharp"),
                          },
                          {
                            value: "flat",
                            label: translate(locale, "kidung.flat"),
                          },
                        ]}
                      />
                      <div className="capo-control">
                        <span>
                          {translate(locale, "kidung.capo", {
                            value:
                              capo === 0
                                ? translate(locale, "kidung.noCapo")
                                : translate(locale, "kidung.fret", {
                                    count: capo,
                                  }),
                          })}
                        </span>
                        <div className="capo-btn-group">
                          <button
                            type="button"
                            onPointerDown={() =>
                              holdStart(() =>
                                setCapo((c) => Math.max(0, c - 1)),
                              )
                            }
                            onPointerUp={holdStop}
                            onPointerLeave={holdStop}
                            onPointerCancel={holdStop}
                            onClick={tapStep(() =>
                              setCapo((c) => Math.max(0, c - 1)),
                            )}
                            disabled={capo <= 0}
                            aria-label={translate(locale, "kidung.capoDown")}
                          >
                            −
                          </button>
                          <strong>{capo === 0 ? "0" : capo}</strong>
                          <button
                            type="button"
                            onPointerDown={() =>
                              holdStart(() =>
                                setCapo((c) => Math.min(11, c + 1)),
                              )
                            }
                            onPointerUp={holdStop}
                            onPointerLeave={holdStop}
                            onPointerCancel={holdStop}
                            onClick={tapStep(() =>
                              setCapo((c) => Math.min(11, c + 1)),
                            )}
                            disabled={capo >= 11}
                            aria-label={translate(locale, "kidung.capoUp")}
                          >
                            +
                          </button>
                          {capoResetPresent && (
                            <button
                              ref={capoResetRef}
                              type="button"
                              className="transpose-reset-btn"
                              data-kidung-presence={capo > 0}
                              inert={capo <= 0 || undefined}
                              aria-hidden={capo <= 0 || undefined}
                              onClick={() => setCapo(0)}
                              aria-label={translate(locale, "kidung.resetCapo")}
                              title={translate(locale, "kidung.resetCapo")}
                            >
                              <Icon name="repeat" size={18} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </details>
                </div>
              </details>
            </div>
          </details>
        </div>
      </section>
      {showsSongPicker && state.status === "ready" && (
        <KidungReaderPicker
          locale={locale}
          state={state}
          activeId={songId}
          onNavigate={() => {
            const node = document.querySelector<HTMLDetailsElement>(
              ".kidung-reader-picker",
            );
            if (node) node.open = false;
          }}
        />
      )}
      <section className="hymn-detail-surface">
        {viewerMode === "pdf" && (
          <div className="gys-pdf-overlay">
            <div
              className={`hymn-pdf-viewer-chrome${
                midiAvailable || !item.assetCode ? "" : " is-no-music"
              }`}
              role="toolbar"
              aria-label={translate(locale, "kidung.pdfNavigation")}
            >
              <button
                type="button"
                className="viewer-chrome-button"
                onClick={() => transitionReader(() => navigate("/kidung"))}
                aria-label={translate(locale, "kidung.back")}
              >
                <span aria-hidden="true">
                  <Icon name="chevronLeft" size={18} />
                </span>
                <span className="sr-only">
                  {translate(locale, "kidung.songs")}
                </span>
              </button>
              <div
                className="hymn-pdf-viewer-title"
                id="pdf-viewer-title-wrapper"
                ref={overlayTitleRef}
                onClick={handleTitleTap}
                title={
                  import.meta.env.DEV
                    ? translate(locale, "kidung.editChordHint")
                    : undefined
                }
              >
                <strong id="pdf-viewer-title">{item.title}</strong>
                <small id="pdf-viewer-number">
                  No. {numberLabel(item.number, item.id)}
                </small>
              </div>
              <button
                type="button"
                className="viewer-chrome-button hymn-pdf-text-toggle reader-mode-button"
                aria-label={translate(locale, "kidung.text")}
                title={translate(locale, "kidung.text")}
                onClick={() => selectViewerMode("lyrics")}
              >
                <span className="reader-mode-glyph" aria-hidden="true">
                  Aa
                </span>
              </button>
              {(midiAvailable || !item.assetCode) && (
                <details
                  className="pdf-music-menu"
                  name="hymn-music-controls"
                  onToggle={(event) => {
                    if (event.currentTarget.open) setNotice("");
                    else setPdfKeyMenuOpen(false);
                  }}
                >
                  <summary
                    className="viewer-chrome-button pdf-music-summary"
                    aria-label={translate(locale, "kidung.musicOptions")}
                    title={translate(locale, "kidung.musicOptions")}
                  >
                    <span aria-hidden="true">
                      <Icon name="music" size={18} />
                    </span>
                  </summary>
                  <div className="pdf-music-menu-panel">
                    {midiAvailable && (
                      <button
                        type="button"
                        className="quiet-button pdf-music-action"
                        aria-expanded={midiPlayerEnabled}
                        aria-pressed={midiPlayerEnabled}
                        onClick={(event) => {
                          const menu = event.currentTarget.closest("details");
                          if (menu) menu.open = false;
                          void toggleMidiPlayer();
                        }}
                      >
                        <Icon
                          name={midiPlayerEnabled ? "cross" : "music"}
                          size={18}
                        />
                        <span>
                          {translate(
                            locale,
                            midiPlayerEnabled
                              ? "kidung.closeMidi"
                              : "kidung.openMidi",
                          )}
                        </span>
                      </button>
                    )}
                    {!item.assetCode && (
                      <button
                        type="button"
                        className="quiet-button pdf-music-action"
                        onClick={toggleChords}
                        disabled={chordStatus === "loading"}
                        aria-pressed={chordsVisible}
                      >
                        <Icon name="musicNote" size={18} />
                        <span>
                          {chordStatus === "loading"
                            ? translate(locale, "kidung.loadingChord")
                            : chordsVisible
                              ? translate(locale, "kidung.hideChord")
                              : translate(locale, "kidung.showChord")}
                        </span>
                      </button>
                    )}
                    {!item.assetCode && (
                      <div
                        className="pdf-transpose-inline"
                        role="group"
                        aria-label={translate(locale, "kidung.transposePdf")}
                      >
                        <div className="pdf-key-control">
                          <button
                            id="pdf-key-trigger"
                            type="button"
                            className="viewer-chrome-button pdf-key-btn"
                            onClick={() => setPdfKeyMenuOpen((open) => !open)}
                            aria-expanded={pdfKeyMenuOpen}
                            aria-haspopup="listbox"
                            aria-controls={
                              pdfKeyMenuPresent ? "pdf-key-listbox" : undefined
                            }
                            aria-label={translate(locale, "kidung.key")}
                            title={translate(locale, "kidung.key")}
                          >
                            {chordKeyName(keyIndex, accidental)}
                          </button>
                          {pdfKeyMenuPresent && (
                            <div
                              ref={pdfKeyMenuRef}
                              id="pdf-key-listbox"
                              className="pdf-key-dropdown"
                              data-menu-open={pdfKeyMenuOpen}
                              inert={!pdfKeyMenuOpen}
                              aria-hidden={!pdfKeyMenuOpen}
                              role="listbox"
                              aria-label={translate(locale, "kidung.key")}
                              onKeyDown={(event) => {
                                const options = Array.from(
                                  event.currentTarget.querySelectorAll<HTMLButtonElement>(
                                    'button[role="option"]:not(:disabled)',
                                  ),
                                );
                                if (!options.length) return;
                                const currentIndex = options.indexOf(
                                  document.activeElement as HTMLButtonElement,
                                );
                                if (event.key === "ArrowDown") {
                                  event.preventDefault();
                                  options[
                                    (currentIndex + 1 + options.length) %
                                      options.length
                                  ]?.focus();
                                } else if (event.key === "ArrowUp") {
                                  event.preventDefault();
                                  options[
                                    (currentIndex - 1 + options.length) %
                                      options.length
                                  ]?.focus();
                                } else if (event.key === "Home") {
                                  event.preventDefault();
                                  options[0]?.focus();
                                } else if (event.key === "End") {
                                  event.preventDefault();
                                  options[options.length - 1]?.focus();
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  setPdfKeyMenuOpen(false);
                                  document
                                    .getElementById("pdf-key-trigger")
                                    ?.focus({ preventScroll: true });
                                }
                              }}
                            >
                              {Array.from({ length: 12 }, (_, value) => (
                                <button
                                  key={value}
                                  type="button"
                                  role="option"
                                  aria-selected={value === keyIndex}
                                  className={
                                    value === keyIndex
                                      ? "is-selected"
                                      : undefined
                                  }
                                  onClick={() => {
                                    updateTranspose(
                                      transposeToKey(
                                        keyIndex,
                                        value,
                                        transpose,
                                      ),
                                    );
                                    setPdfKeyMenuOpen(false);
                                    document
                                      .getElementById("pdf-key-trigger")
                                      ?.focus({ preventScroll: true });
                                  }}
                                >
                                  {chordKeyName(value, accidental)}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          className="viewer-chrome-button pdf-accidental-btn"
                          onClick={() =>
                            setAccidental((current) =>
                              current === "sharp" ? "flat" : "sharp",
                            )
                          }
                          aria-pressed={accidental === "flat"}
                          aria-label={translate(
                            locale,
                            "kidung.accidentalSwitch",
                          )}
                          title={translate(
                            locale,
                            accidental === "sharp"
                              ? "kidung.sharp"
                              : "kidung.flat",
                          )}
                        >
                          {accidental === "sharp" ? "♯" : "♭"}
                        </button>
                        <div className="pdf-transpose-btns">
                          <button
                            type="button"
                            className="viewer-chrome-button"
                            onClick={() => updateTranspose(transpose - 1)}
                            aria-label={translate(
                              locale,
                              "kidung.transposeDown",
                            )}
                          >
                            −
                          </button>
                          <strong>
                            {transpose > 0 ? `+${transpose}` : transpose}
                          </strong>
                          <button
                            type="button"
                            className="viewer-chrome-button"
                            onClick={() => updateTranspose(transpose + 1)}
                            aria-label={translate(locale, "kidung.transposeUp")}
                          >
                            +
                          </button>
                          {pdfTransposeResetPresent && (
                            <button
                              ref={pdfTransposeResetRef}
                              type="button"
                              className="viewer-chrome-button pdf-transpose-reset"
                              data-kidung-presence={transpose !== 0}
                              inert={transpose === 0 || undefined}
                              aria-hidden={transpose === 0 || undefined}
                              onClick={() => updateTranspose(0)}
                              aria-label={translate(
                                locale,
                                "kidung.resetTranspose",
                              )}
                              title={translate(locale, "kidung.resetTranspose")}
                            >
                              <Icon name="repeat" size={18} />
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </details>
              )}
              {chordEditorPresent && (
                <div
                  ref={chordEditorRef}
                  className="chord-editor-toolbar"
                  data-kidung-presence={chordEditorEnabled}
                  inert={!chordEditorEnabled || undefined}
                  aria-hidden={!chordEditorEnabled || undefined}
                  role="toolbar"
                  aria-label={translate(locale, "kidung.chordEditor")}
                >
                  <strong className="chord-editor-label">
                    {translate(locale, "kidung.chordEditor")}
                  </strong>
                  <button
                    type="button"
                    className="viewer-chrome-button"
                    onClick={downloadEditorChords}
                  >
                    <span className="viewer-chrome-copy">
                      {translate(locale, "kidung.save")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="viewer-chrome-button"
                    onClick={() => chordFileInput.current?.click()}
                  >
                    <span className="viewer-chrome-copy">
                      {translate(locale, "kidung.import")}
                    </span>
                  </button>
                  <input
                    ref={chordFileInput}
                    className="sr-only"
                    type="file"
                    tabIndex={-1}
                    aria-hidden="true"
                    accept=".json,.chord.json"
                    onChange={(event) => {
                      importEditorChords(event.target.files?.[0]);
                      event.currentTarget.value = "";
                    }}
                  />
                </div>
              )}
            </div>
            {pdfStatus === "loading" && (
              <div className="loading-panel" role="status">
                <LoadingProgress
                  label={translate(locale, "kidung.pdfOpening")}
                />
              </div>
            )}
            {pdfStatus === "error" && (
              <div className="error-panel" role="alert">
                <strong>{translate(locale, "kidung.pdfFailed")}</strong>
                <span>{translate(locale, "kidung.pdfRetry")}</span>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => void loadPdf()}
                >
                  {translate(locale, "kidung.retry")}
                </button>
              </div>
            )}
            {pdfStatus === "ready" && pdfUnmapped && !pdfWholeBook && (
              <div className="hymn-pdf-unmapped" role="status">
                <strong>{translate(locale, "kidung.partiturUnmapped")}</strong>
                <span>{translate(locale, "kidung.partiturUnmappedHint")}</span>
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => setPdfWholeBook(true)}
                >
                  {translate(locale, "kidung.partiturOpenBook")}
                </button>
              </div>
            )}
            {pdfStatus === "ready" && (!pdfUnmapped || pdfWholeBook) && (
              <Suspense
                fallback={
                  <div className="loading-panel">
                    <LoadingProgress
                      label={translate(locale, "kidung.pdfOpening")}
                    />
                  </div>
                }
              >
                <PdfReader
                  src={pdfUrl ?? ""}
                  {...(pdfBytes ? { data: pdfBytes } : {})}
                  initialPage={pdfInitialPage}
                  locale={locale}
                  {...(pdfPageRange ? { pageRange: pdfPageRange } : {})}
                  progressKey={`hymn:${item.id}:${pdfVersion ?? pdfSource}`}
                  {...(pdfUrl ? { downloadUrl: pdfUrl } : {})}
                  title={item.title}
                  variant="hymn"
                  itemNavigation={{
                    ...(prev ? { previous: () => goToNeighbor(prev) } : {}),
                    ...(next ? { next: () => goToNeighbor(next) } : {}),
                    previousLabel: translate(locale, "kidung.previousSong"),
                    nextLabel: translate(locale, "kidung.nextSong"),
                  }}
                  chordOverlays={
                    chordEditorEnabled ? editableChords : pdfChordOverlays
                  }
                  chordsVisible={chordsVisible}
                  editorEnabled={chordEditorEnabled}
                  onEditChord={editChordAt}
                />
              </Suspense>
            )}
          </div>
        )}

        {viewerMode !== "pdf" &&
          (viewScope === "all" ? (
            <div className="hymn-all-verses-container" ref={allLyricsRef}>
              {verses.map((verseText, vIdx) => {
                const vLines = verseText.split("\n");
                const vChordLines = allVersesChordLines[vIdx] ?? [];
                return (
                  <article
                    key={`${item.id}-verse-${vIdx}`}
                    className="lyrics-sheet is-continuous"
                    style={{
                      fontSize: `${fitFontSize / 16}rem`,
                      lineHeight: typography.lineHeight,
                    }}
                  >
                    <div className="hymn-verse-header">
                      <span className="hymn-verse-number-badge">
                        Bait {vIdx + 1}
                      </span>
                    </div>
                    {vLines.map((line, index) => {
                      const chordLine = vChordLines[index];
                      return (
                        <p key={`${index}-${line}`}>
                          <ChordCapability
                            lines={[
                              chordLine ?? {
                                text: line || "\u00A0",
                                chords: [],
                              },
                            ]}
                            active={chordsVisible}
                            transpose={transpose - capo + chordBaseOffset}
                            accidental={accidental}
                            locale={locale}
                          />
                        </p>
                      );
                    })}
                  </article>
                );
              })}
            </div>
          ) : (
            <article
              className={`lyrics-sheet verse-enter is-${transitionDirection}${gestureActive ? " is-pinching" : ""}`}
              key={`${item.id}-${safeVerseIndex}`}
              ref={lyricsRef}
              aria-label={`${item.title}, bait ${safeVerseIndex + 1}`}
              style={{
                fontSize: `${fitFontSize / 16}rem`,
                lineHeight: typography.lineHeight,
              }}
              data-autofit-font-size={fitFontSize}
              onPointerDown={onLyricsPointerDown}
              onPointerMove={onLyricsPointerMove}
              onPointerUp={finishLyricsPointer}
              onPointerCancel={finishLyricsPointer}
              onLostPointerCapture={finishLyricsPointer}
            >
              {lyricLines.map((line, index) => {
                const chordLine = chordLines[index];
                return (
                  <p key={`${index}-${line}`}>
                    <ChordCapability
                      lines={[
                        chordLine ?? { text: line || "\u00A0", chords: [] },
                      ]}
                      active={chordsVisible}
                      transpose={transpose - capo + chordBaseOffset}
                      accidental={accidental}
                      locale={locale}
                    />
                  </p>
                );
              })}
            </article>
          ))}
        {chordsVisible && chordStatus === "loading" && (
          <span className="sr-only" role="status">
            {translate(locale, "kidung.chordVerifying")}
          </span>
        )}
        {chordsVisible &&
          (chordStatus === "error" || chordStatus === "unavailable") && (
            <div
              className="error-panel"
              role={chordStatus === "unavailable" ? "status" : "alert"}
            >
              <strong>{translate(locale, "kidung.chordUnavailable")}</strong>
              {chordStatus === "error" && (
                <>
                  <span>{translate(locale, "kidung.connectRetry")}</span>
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => void loadChord()}
                  >
                    {translate(locale, "kidung.retry")}
                  </button>
                </>
              )}
            </div>
          )}
        {viewerMode !== "pdf" && (
          <nav
            className={`hymn-text-footer${viewScope === "all" ? " is-all-verses" : ""}`}
            aria-label={translate(locale, "kidung.verseNavigation")}
          >
            <button
              type="button"
              disabled={!prev}
              onClick={() => goToNeighbor(prev)}
              aria-label={translate(locale, "kidung.previous")}
              title={translate(locale, "kidung.previous")}
            >
              <Icon name="skipPrevious" size={19} />
            </button>
            {viewScope === "verse" ? (
              <>
                <button
                  type="button"
                  disabled={safeVerseIndex === 0}
                  onClick={() => changeVerse(-1)}
                  aria-label={translate(locale, "kidung.previousVerse")}
                  title={translate(locale, "kidung.previousVerse")}
                >
                  <Icon name="chevronLeft" size={19} />
                </button>
                <span>
                  {translate(locale, "kidung.verseCount", {
                    current: safeVerseIndex + 1,
                    total: verses.length,
                  })}
                </span>
                <button
                  type="button"
                  disabled={safeVerseIndex >= verses.length - 1}
                  onClick={() => changeVerse(1)}
                  aria-label={translate(locale, "kidung.nextVerse")}
                  title={translate(locale, "kidung.nextVerse")}
                >
                  <Icon name="chevronRight" size={19} />
                </button>
              </>
            ) : (
              <span className="hymn-all-verses-summary">
                {translate(locale, "kidung.allVerseCount", {
                  count: verses.length,
                })}
              </span>
            )}
            <button
              type="button"
              disabled={!next}
              onClick={() => goToNeighbor(next)}
              aria-label={translate(locale, "kidung.next")}
              title={translate(locale, "kidung.next")}
            >
              <Icon name="skipNext" size={19} />
            </button>
          </nav>
        )}
      </section>
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
      {lyricsPanelOpen && (
        <LyricsPanel
          locale={locale}
          item={item}
          verses={verses}
          getChordLinesForVerse={(verseIdx) =>
            matchChordLinesToLyrics(
              (verses[verseIdx] ?? "").split("\n"),
              chordDocument,
              chordLayout,
              verseIdx,
            )
          }
          initialVerseIndex={safeVerseIndex}
          transpose={transpose}
          sourceKeyIndex={sourceKeyIndex}
          chordTranspose={transpose - capo + chordBaseOffset}
          onTransposeChange={updateTranspose}
          onNavigateSong={(delta) => goToNeighbor(delta < 0 ? prev : next)}
          canNavigatePrevious={Boolean(prev)}
          canNavigateNext={Boolean(next)}
          onClose={() => setLyricsPanelOpen(false)}
        />
      )}
    </div>
  );
}

// The reader decides its own layout from the viewport, so a resize that turns
// the phone must re-render the picker without a navigation.
function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(
    () => window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const sync = () => setMatches(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [query]);
  return matches;
}
