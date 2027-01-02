import { useHymnNotation } from "./hymn-notation.js";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { translate, type Locale } from "./i18n.js";
import { midiPlayer } from "./midi-player.js";
import { speechPlayer } from "./speech-player.js";
import {
  getMidiPlaylist,
  subscribeMidiPlaylist,
  applyAutoNextMode,
  getAutoNextMode,
} from "./midi-playlist.js";
import { playAdjacentMidiHymn } from "./midi-queue.js";
import { mediaSessionBridge } from "./media-session.js";
import { MidiMusicControls, MidiTempoStepper } from "./midi-music-controls.js";
import { Icon } from "./icons.js";
import { getHymnPdfMeta, subscribeHymnPdfMeta } from "./hymn-pdf-meta.js";
import { createSnapshotSelector } from "./snapshot-selector.js";
import { useMenuPresence } from "./use-menu-presence.js";
import { navigateSmooth } from "./route-transitions.js";
import { loadCoreHymnMetadata } from "./hymn-payloads.js";

const readMediaState = createSnapshotSelector(
  midiPlayer.snapshot,
  ({ position: _position, ...state }) => state,
);

function readPreference(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Playback works without persistent preferences. */
  }
}

function MidiTimeCaption() {
  const state = useSyncExternalStore(midiPlayer.subscribe, midiPlayer.snapshot);
  return (
    <>
      {formatDuration(state.position)} / {formatDuration(state.duration)}
    </>
  );
}

/** Preview pointer scrubbing locally; update audio once on release. */
function useMediaRange(value: number, onCommit: (value: number) => void) {
  const drag = useRef<number | undefined>(undefined);
  const delivered = useRef<number | undefined>(undefined);
  const [preview, setPreview] = useState<number | undefined>(undefined);
  const cancel = () => {
    drag.current = undefined;
    setPreview(undefined);
  };
  const commit = () => {
    const next = drag.current;
    if (next === undefined) return;
    cancel();
    deliver(next);
  };
  const deliver = (next: number) => {
    // Native ranges can emit both input and change around the same key press.
    if (delivered.current === next) return;
    delivered.current = next;
    onCommit(next);
  };
  return {
    value: preview ?? value,
    onPointerDown: (event: ReactPointerEvent<HTMLInputElement>) => {
      if (event.button !== 0) return;
      delivered.current = undefined;
      drag.current = value;
      setPreview(value);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const next = event.currentTarget.valueAsNumber;
      if (drag.current === undefined) deliver(next);
      else {
        drag.current = next;
        setPreview(next);
      }
    },
    onPointerUp: commit,
    onKeyDown: () => {
      delivered.current = undefined;
    },
    onLostPointerCapture: commit,
    onPointerCancel: cancel,
    onBlur: cancel,
  };
}

function MidiSeek({
  locale,
  times = false,
}: {
  locale: Locale;
  times?: boolean;
}) {
  const state = useSyncExternalStore(midiPlayer.subscribe, midiPlayer.snapshot);
  const range = useMediaRange(
    Math.min(state.duration, state.position),
    (value) => void midiPlayer.seek(value).catch(() => undefined),
  );
  const input = (
    <input
      aria-label={translate(locale, "media.positionMidi")}
      type="range"
      min="0"
      max={Math.max(0.01, state.duration)}
      step="0.1"
      {...range}
      disabled={state.status === "loading"}
    />
  );
  return times ? (
    <div className="media-seek-time">
      <span>{formatDuration(range.value)}</span>
      {input}
      <span>{formatDuration(state.duration)}</span>
    </div>
  ) : (
    <label className="media-progress">{input}</label>
  );
}

export function MediaSurface({ locale }: { locale: Locale }) {
  const navigate = useNavigate();
  const location = useLocation();
  const snapshot = useSyncExternalStore(
    midiPlayer.subscribe,
    readMediaState,
    readMediaState,
  );
  const speechSnapshot = useSyncExternalStore(
    speechPlayer.subscribe,
    speechPlayer.snapshot,
    speechPlayer.snapshot,
  );
  const playlist = useSyncExternalStore(
    subscribeMidiPlaylist,
    getMidiPlaylist,
    getMidiPlaylist,
  );
  const midiHasSession = Boolean(snapshot.songId && snapshot.status !== "idle");
  const speechHasSession =
    (speechSnapshot.total > 0 && speechSnapshot.status !== "idle") ||
    speechSnapshot.playerOpen;
  type MediaKind = "midi" | "speech";
  const [activeMediaKind, setActiveMediaKind] = useState<MediaKind | undefined>(
    () => (speechHasSession ? "speech" : midiHasSession ? "midi" : undefined),
  );
  const previousMediaRef = useRef({
    midiSongId: snapshot.songId,
    midiStatus: snapshot.status,
    speechStatus: speechSnapshot.status,
    speechPlayerOpen: Boolean(speechSnapshot.playerOpen),
    speechContextPath: speechSnapshot.context?.path,
  });
  useEffect(() => {
    const previous = previousMediaRef.current;
    const speechStarted =
      ((speechSnapshot.status === "loading" ||
        speechSnapshot.status === "speaking") &&
        speechSnapshot.status !== previous.speechStatus) ||
      (Boolean(speechSnapshot.playerOpen) && !previous.speechPlayerOpen) ||
      (speechHasSession &&
        speechSnapshot.context?.path !== previous.speechContextPath);
    const midiStarted =
      snapshot.songId !== previous.midiSongId ||
      ((snapshot.status === "loading" || snapshot.status === "playing") &&
        snapshot.status !== previous.midiStatus);

    previousMediaRef.current = {
      midiSongId: snapshot.songId,
      midiStatus: snapshot.status,
      speechStatus: speechSnapshot.status,
      speechPlayerOpen: Boolean(speechSnapshot.playerOpen),
      speechContextPath: speechSnapshot.context?.path,
    };

    if (speechStarted) setActiveMediaKind("speech");
    else if (midiStarted) setActiveMediaKind("midi");
  }, [
    snapshot.songId,
    snapshot.status,
    speechHasSession,
    speechSnapshot.context?.path,
    speechSnapshot.playerOpen,
    speechSnapshot.status,
  ]);
  useEffect(() => {
    setActiveMediaKind((current) => {
      if (current === "speech" && !speechHasSession)
        return midiHasSession ? "midi" : undefined;
      if (current === "midi" && !midiHasSession)
        return speechHasSession ? "speech" : undefined;
      if (!current)
        return speechHasSession
          ? "speech"
          : midiHasSession
            ? "midi"
            : undefined;
      return current;
    });
  }, [midiHasSession, speechHasSession]);
  const speechActive = activeMediaKind === "speech";
  const isKidungMedia = activeMediaKind === "midi";
  const hasMediaSession = speechActive ? speechHasSession : midiHasSession;
  // gyschordweb mini-player parity: key/accidental mirror the hymn transpose
  // state; the displayed key is derived from the current transpose offset.
  const [keyAccidental, setKeyAccidental] = useHymnNotation();
  const [tempoOpen, setTempoOpen] = useState(false);
  const tempoRef = useRef<HTMLDivElement>(null);
  const tempoPresent = useMenuPresence(tempoOpen, tempoRef);
  useEffect(() => {
    if (!tempoOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (target instanceof Element && target.closest(".media-tempo-control")) {
        return;
      }
      setTempoOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setTempoOpen(false);
      document
        .querySelector<HTMLButtonElement>(".media-tempo-toggle")
        ?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [tempoOpen]);
  const tempoRange = useMediaRange(
    snapshot.tempo,
    (value) => void midiPlayer.setTempo(value).catch(() => undefined),
  );
  const midiLoopMode = getAutoNextMode();
  const cycleLoopMode = () => {
    const order: Array<"off" | "one" | "all"> = ["off", "one", "all"];
    let current: "off" | "one" | "all" = "off";
    if (midiLoopMode === "off") current = "off";
    else if (midiLoopMode === "one") current = "one";
    else if (midiLoopMode === "all") current = "all";
    const next = order[(order.indexOf(current) + 1) % order.length] ?? "off";
    applyAutoNextMode(next);
  };
  const loopLabel = {
    off: translate(locale, "media.loopOff"),
    one: translate(locale, "media.loopOne"),
    all: translate(locale, "media.loopAll"),
    number: translate(locale, "media.loopNumber"),
    playlist: translate(locale, "media.loopPlaylist"),
    "shuffle-all": translate(locale, "media.loopShuffleAll"),
    "shuffle-playlist": translate(locale, "media.loopShufflePlaylist"),
  }[midiLoopMode];
  const loopBadge =
    midiLoopMode === "off" ? "0" : midiLoopMode === "one" ? "1" : "∞";
  // Key index from the current transpose offset, matching the hymn viewer.
  const songMeta = useSyncExternalStore(subscribeHymnPdfMeta, () =>
    snapshot.songId ? getHymnPdfMeta(snapshot.songId) : undefined,
  );
  const sourceKey = songMeta?.keySemitone ?? 0;
  const keyIndex = (((sourceKey + snapshot.transpose) % 12) + 12) % 12;
  // gyschordweb mini-player subtitle: shows the effective auto-next mode and
  // the next song when known.
  const autoNextSubtitle = (() => {
    if (midiLoopMode === "one")
      return translate(locale, "media.singleLoopMode");
    if (midiLoopMode === "off") return translate(locale, "media.loopModeOff");
    const currentIndex = playlist.items.findIndex(
      (entry) => entry.songId === snapshot.songId,
    );
    if (midiLoopMode === "shuffle-all")
      return currentIndex >= 0
        ? translate(locale, "media.shuffleAllSongs")
        : translate(locale, "media.shuffleAll");
    if (midiLoopMode === "shuffle-playlist")
      return translate(locale, "media.shufflePlaylist");
    if (midiLoopMode === "playlist") {
      if (currentIndex >= 0 && currentIndex < playlist.items.length - 1)
        return translate(locale, "media.playlistNext", {
          title: playlist.items[currentIndex + 1]?.title ?? "",
        });
      return currentIndex >= 0
        ? translate(locale, "media.playlistFinished")
        : translate(locale, "media.autoNextPlaylist");
    }
    if (currentIndex >= 0 && currentIndex < playlist.items.length - 1)
      return translate(locale, "media.nextTitle", {
        title: playlist.items[currentIndex + 1]?.title ?? "",
      });
    return currentIndex >= 0
      ? translate(locale, "media.endOfList")
      : translate(locale, "media.queueEmpty");
  })();
  // gyschordweb mini-player lyrics toggle: jump into the hymn text view.
  const openHymnLyrics = () => {
    if (snapshot.songId)
      void navigateSmooth(
        navigate,
        `/kidung/${encodeURIComponent(snapshot.songId)}?mode=lyrics`,
      );
  };
  const mediaTitle = speechActive
    ? (speechSnapshot.context?.label ??
      translate(locale, "media.bibleVerse", {
        current: Math.max(1, speechSnapshot.currentIndex + 1),
        total: speechSnapshot.total,
      }))
    : (snapshot.title ?? snapshot.songId);
  const mediaPath = speechActive
    ? speechSnapshot.context?.path
    : snapshot.songId
      ? `/kidung/${encodeURIComponent(snapshot.songId)}`
      : undefined;
  const surfaceRef = useRef<HTMLElement>(null);
  const transitionRect = useRef<DOMRect | undefined>(undefined);
  const animationRef = useRef<Animation | undefined>(undefined);
  const dockTransitionRun = useRef(0);
  const dockEntrance = useRef(false);
  const pendingDock = useRef<boolean | undefined>(undefined);
  const [dockSettled, setDockSettled] = useState(true);
  useEffect(
    () => () => {
      dockTransitionRun.current++;
      animationRef.current?.cancel();
      document.documentElement.style.removeProperty("--reader-media-space");
      document.documentElement.style.removeProperty("--reader-media-clearance");
    },
    [],
  );
  const [minimized, setMinimized] = useState(
    () =>
      readPreference("gys-media-minimized") === "1" ||
      (readPreference("gys-media-minimized") === null && !isKidungMedia),
  );
  const [edge, setEdge] = useState<{ side: "left" | "right"; y: number }>(
    () => {
      try {
        const saved = JSON.parse(
          localStorage.getItem("gys-midi-edge") ?? "null",
        );
        if (
          (saved?.side === "left" || saved?.side === "right") &&
          Number.isFinite(saved.y)
        )
          return { side: saved.side, y: Math.max(0, Math.min(1, saved.y)) };
      } catch {
        /* Use the default edge for a missing or malformed preference. */
      }
      return { side: "left", y: 0.55 };
    },
  );
  const drag = useRef<
    | {
        id: number;
        dx: number;
        dy: number;
        x: number;
        y: number;
        startX: number;
        startY: number;
        moved: boolean;
      }
    | undefined
  >(undefined);
  const suppressDragClick = useRef(false);
  useEffect(() => {
    writePreference("gys-midi-edge", JSON.stringify(edge));
  }, [edge]);
  const startDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !surfaceRef.current) return;
    const rect = surfaceRef.current.getBoundingClientRect();
    animationRef.current?.cancel();
    suppressDragClick.current = false;
    drag.current = {
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      id: event.pointerId,
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
      x: rect.left,
      y: rect.top,
    };
    surfaceRef.current.style.setProperty("--edge-drag-x", `${rect.left}px`);
    surfaceRef.current.style.setProperty("--edge-drag-y", `${rect.top}px`);
    surfaceRef.current.classList.add("is-edge-dragging");
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    const surface = surfaceRef.current;
    if (!current || current.id !== event.pointerId || !surface) return;
    if (!current.moved) {
      if (
        Math.hypot(
          event.clientX - current.startX,
          event.clientY - current.startY,
        ) < 6
      )
        return;
      current.moved = true;
    }
    current.x = Math.max(
      0,
      Math.min(
        window.innerWidth - surface.offsetWidth,
        event.clientX - current.dx,
      ),
    );
    current.y = Math.max(
      8,
      Math.min(
        window.innerHeight - surface.offsetHeight - 8,
        event.clientY - current.dy,
      ),
    );
    surface.style.setProperty("--edge-drag-x", `${current.x}px`);
    surface.style.setProperty("--edge-drag-y", `${current.y}px`);
    surface.classList.add("is-edge-dragging");
  };
  const finishDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    const surface = surfaceRef.current;
    if (!current || current.id !== event.pointerId || !surface) return;
    if (current.moved) transitionRect.current = surface.getBoundingClientRect();
    drag.current = undefined;
    surface.classList.remove("is-edge-dragging");
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (!current.moved) {
      // Touch browsers can omit the compatibility click after a captured drag.
      if (event.pointerType === "touch" && event.type !== "pointercancel") {
        suppressDragClick.current = true;
        toggleDock();
      }
      return;
    }
    suppressDragClick.current = true;
    setEdge({
      side:
        current.x + surface.offsetWidth / 2 < window.innerWidth / 2
          ? "left"
          : "right",
      y: (current.y + surface.offsetHeight / 2) / window.innerHeight,
    });
  };
  const moveDockWithKeyboard = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (
      ![
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "Home",
        "End",
      ].includes(event.key)
    )
      return;
    event.preventDefault();
    transitionRect.current = surfaceRef.current?.getBoundingClientRect();
    setEdge((current) => ({
      side:
        event.key === "ArrowLeft"
          ? "left"
          : event.key === "ArrowRight"
            ? "right"
            : current.side,
      y:
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? 1
            : Math.max(
                0,
                Math.min(
                  1,
                  current.y +
                    (event.key === "ArrowUp"
                      ? -0.05
                      : event.key === "ArrowDown"
                        ? 0.05
                        : 0),
                ),
              ),
    }));
  };
  const [sidebarBounds, setSidebarBounds] = useState({ left: 12, width: 232 });
  const [paneBounds, setPaneBounds] = useState<{
    left: number;
    right: number;
  } | null>(null);
  const toggleDock = () => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const next = !(pendingDock.current ?? minimized);
    const run = ++dockTransitionRun.current;
    const opacity = getComputedStyle(surface).opacity;
    animationRef.current?.cancel();
    pendingDock.current = next;
    if (
      next === minimized ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      pendingDock.current = undefined;
      dockEntrance.current = false;
      setDockSettled(true);
      setMinimized(next);
      return;
    }
    setDockSettled(false);
    const exit = surface.animate([{ opacity }, { opacity: 0 }], {
      duration: 200,
      easing: "ease-in",
      fill: "forwards",
    });
    exit.id = "gys-midi-dock-exit";
    animationRef.current = exit;
    void exit.finished
      .then(() => {
        if (run !== dockTransitionRun.current) return;
        pendingDock.current = undefined;
        dockEntrance.current = true;
        transitionRect.current = surface.getBoundingClientRect();
        setMinimized(next);
      })
      .catch(() => undefined);
  };
  useEffect(() => {
    const syncPreference = () => {
      dockTransitionRun.current++;
      pendingDock.current = undefined;
      dockEntrance.current = false;
      setDockSettled(true);
      transitionRect.current = undefined;
      animationRef.current?.cancel();
      setMinimized(readPreference("gys-media-minimized") === "1");
    };
    window.addEventListener("gys-media-preference-change", syncPreference);
    return () =>
      window.removeEventListener("gys-media-preference-change", syncPreference);
  }, []);
  useEffect(() => {
    writePreference("gys-media-minimized", minimized ? "1" : "0");
  }, [minimized]);
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !isKidungMedia || minimized) {
      if (!isKidungMedia || dockSettled) {
        document.documentElement.style.removeProperty("--reader-media-space");
        document.documentElement.style.removeProperty(
          "--reader-media-clearance",
        );
      }
      return;
    }
    const measure = (entries?: ResizeObserverEntry[]) => {
      const height = Math.ceil(
        entries?.[0]?.borderBoxSize[0]?.blockSize ?? surface.offsetHeight,
      );
      const bottom = parseFloat(getComputedStyle(surface).bottom) || 0;
      const style = document.documentElement.style;
      style.setProperty("--reader-media-space", `${height + 20}px`);
      // PDF docks have a different bottom inset from text and narrow layouts.
      style.setProperty("--reader-media-clearance", `${height + bottom + 8}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    measure();
    let frame = 0;
    const onResize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    window.addEventListener("resize", onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(frame);
    };
  }, [minimized, isKidungMedia, dockSettled, location.key]);
  useLayoutEffect(() => {
    const anchor = document.querySelector<HTMLElement>(".sidebar-media-anchor");
    if (!anchor) return;
    let frame = 0;
    const measure = () => {
      const rect = anchor.getBoundingClientRect();
      setSidebarBounds((prev) =>
        prev && prev.left === rect.left && prev.width === rect.width
          ? prev
          : { left: rect.left, width: rect.width },
      );
    };
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(anchor);
    measure();
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, []);
  useLayoutEffect(() => {
    if (
      !isKidungMedia ||
      minimized ||
      !location.pathname.startsWith("/kidung/")
    ) {
      setPaneBounds(null);
      return;
    }
    const findPane = () =>
      document
        .querySelector<HTMLElement>(".hymn-detail-page.is-text-viewer")
        ?.closest<HTMLElement>(".kidung-reader-pane") ?? null;
    let pane = findPane();
    let frame = 0;
    const measure = () => {
      const target = findPane();
      if (!target) {
        setPaneBounds(null);
        return;
      }
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0) {
        setPaneBounds(null);
        return;
      }
      const nextLeft = Math.max(12, Math.round(rect.left));
      const nextRight = Math.max(
        12,
        Math.round(window.innerWidth - rect.right),
      );
      setPaneBounds((prev) =>
        prev && prev.left === nextLeft && prev.right === nextRight
          ? prev
          : { left: nextLeft, right: nextRight },
      );
    };
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const observer = new ResizeObserver(scheduleMeasure);
    const bodyObserver = new MutationObserver(() => {
      const nextPane = findPane();
      if (nextPane && nextPane !== pane) {
        if (pane) observer.unobserve(pane);
        pane = nextPane;
        observer.observe(pane);
        bodyObserver.disconnect();
        scheduleMeasure();
      }
    });
    if (pane) {
      observer.observe(pane);
    } else if (!document.querySelector(".hymn-detail-page.is-pdf-viewer")) {
      const root = document.getElementById("main-content");
      if (root) bodyObserver.observe(root, { childList: true, subtree: true });
    }
    const split = document.querySelector<HTMLElement>(".kidung-reader-split");
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.propertyName === "grid-template-columns") scheduleMeasure();
    };
    split?.addEventListener("transitionend", onTransitionEnd);
    measure();
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      bodyObserver.disconnect();
      split?.removeEventListener("transitionend", onTransitionEnd);
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [isKidungMedia, minimized, location.pathname, location.search]);
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const previous = transitionRect.current;
    transitionRect.current = undefined;
    if (!surface || !previous) return;
    animationRef.current?.cancel();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      dockEntrance.current = false;
      setDockSettled(true);
      return;
    }
    const next = surface.getBoundingClientRect();
    const entering = dockEntrance.current;
    dockEntrance.current = false;
    const animation = surface.animate(
      [
        {
          transform: entering
            ? "translateY(8px)"
            : `translate(${previous.left - next.left}px, ${previous.top - next.top}px)`,
          opacity: entering ? 0 : 1,
        },
        { transform: "none", opacity: 1 },
      ],
      { duration: entering ? 480 : 340, easing: "cubic-bezier(.2,.8,.2,1)" },
    );
    animation.id = entering ? "gys-midi-dock-enter" : "gys-midi-edge-move";
    animationRef.current = animation;
    const run = dockTransitionRun.current;
    void animation.finished
      .then(() => {
        if (run === dockTransitionRun.current) setDockSettled(true);
      })
      .catch(() => undefined);
    return () => animation.cancel();
  }, [minimized, edge, hasMediaSession]);
  useEffect(() => {
    mediaSessionBridge.setSpeechActive(speechActive);
  }, [speechActive, speechSnapshot.status]);
  // The bridge outlives this surface: hand system routing back to MIDI on
  // unmount so a stale speech flag cannot capture transport after close.
  useEffect(() => () => mediaSessionBridge.setSpeechActive(false), []);
  useEffect(() => {
    if (!hasMediaSession || !("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: mediaTitle ?? "GYS",
      artist: "Gereja Yesus Sejati",
      album: speechActive ? "Alkitab TB" : "Kidung Rohani",
    });
  }, [hasMediaSession, mediaTitle, speechActive]);
  const [neighbors, setNeighbors] = useState({ previous: false, next: false });
  useEffect(() => {
    if (!isKidungMedia || !snapshot.songId) return;
    let active = true;
    void loadCoreHymnMetadata()
      .then((catalog) => {
        if (!active) return;
        const current = catalog.find((song) => song.id === snapshot.songId);
        const songs = catalog.filter(
          (song) =>
            song.book === current?.book && !song.assetCode && song.midiPath,
        );
        const index = songs.findIndex((song) => song.id === snapshot.songId);
        setNeighbors({
          previous: index > 0,
          next: index >= 0 && index < songs.length - 1,
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [isKidungMedia, snapshot.songId]);
  if (!hasMediaSession) return null;
  const playing = speechActive
    ? speechSnapshot.status === "speaking"
    : snapshot.status === "playing";
  const currentPlaylistIndex = playlist.items.findIndex(
    (item) => item.songId === snapshot.songId,
  );
  const queueActive = currentPlaylistIndex >= 0 && playlist.items.length > 1;
  const canPlayPrevious = queueActive
    ? currentPlaylistIndex > 0
    : neighbors.previous;
  const canPlayNext = queueActive
    ? currentPlaylistIndex < playlist.items.length - 1
    : neighbors.next;
  const togglePlayback = () => {
    if (speechActive) {
      if (speechSnapshot.status === "error") {
        void speechPlayer.stop();
      } else if (playing) {
        void speechPlayer.pause();
      } else if (speechSnapshot.status === "paused") {
        void speechPlayer.resume();
      } else {
        void speechPlayer.play();
      }
      return;
    }
    if (!playing) void speechPlayer.pause();
    void (playing ? midiPlayer.pause() : midiPlayer.play()).catch(
      () => undefined,
    );
  };
  const midiTempoControls = (
    <div className="media-tempo-control">
      <button
        type="button"
        className="media-tempo-toggle"
        onClick={(event) => {
          if (!tempoOpen) {
            const music = event.currentTarget
              .closest(".media-surface")
              ?.querySelector<HTMLDetailsElement>(".media-advanced-controls");
            if (music) music.open = false;
          }
          setTempoOpen((open) => !open);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setTempoOpen(false);
        }}
        aria-expanded={tempoOpen}
        aria-label={translate(locale, "media.tempoControl")}
        title={translate(locale, "media.tempoControl")}
      >
        <Icon name="metronome" size={14} />
        <strong>{snapshot.tempo}</strong>
        <small>BPM</small>
      </button>
      {tempoPresent && (
        <div
          ref={tempoRef}
          className="media-tempo-popover"
          data-menu-open={tempoOpen}
          inert={!tempoOpen}
          aria-hidden={!tempoOpen}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setTempoOpen(false);
              event.currentTarget.parentElement
                ?.querySelector<HTMLButtonElement>("button")
                ?.focus();
            }
          }}
          role="group"
          aria-label={translate(locale, "media.tempoDialog")}
        >
          <input
            aria-label={translate(locale, "media.tempoInput")}
            type="range"
            min="30"
            max="220"
            step="1"
            {...tempoRange}
          />
          <MidiTempoStepper locale={locale} tempo={snapshot.tempo} />
        </div>
      )}
    </div>
  );
  const midiAdvancedControls = (
    <>
      <div className="media-midi-actions">
        <button
          className="media-control media-loop-control"
          type="button"
          onClick={cycleLoopMode}
          aria-pressed={midiLoopMode !== "off"}
          aria-label={translate(locale, "media.loopControl", {
            mode: loopLabel,
          })}
          title={translate(locale, "media.loopTitle", { mode: loopLabel })}
        >
          <Icon name="repeat" size={16} />
          {isKidungMedia ? (
            <span className="media-action-caption" aria-hidden="true">
              {translate(locale, "media.loopTitle", { mode: loopLabel })}
            </span>
          ) : (
            <small aria-hidden="true">{loopBadge}</small>
          )}
        </button>
        <button
          className="media-control"
          type="button"
          onClick={() =>
            setKeyAccidental((current) =>
              current === "sharp" ? "flat" : "sharp",
            )
          }
          aria-label={translate(locale, "media.notation")}
          aria-pressed={keyAccidental === "flat"}
          title={
            keyAccidental === "sharp"
              ? translate(locale, "media.notationSharp")
              : translate(locale, "media.notationFlat")
          }
        >
          {keyAccidental === "sharp" ? "♯" : "♭"}
          {isKidungMedia && (
            <span className="media-action-caption" aria-hidden="true">
              {translate(locale, "media.notationShort")}
            </span>
          )}
        </button>
        <button
          className="media-control"
          type="button"
          onClick={openHymnLyrics}
          aria-label={translate(locale, "media.lyrics")}
          title={translate(locale, "media.lyrics")}
        >
          <Icon name="menuBook" size={16} />
          {isKidungMedia && (
            <span className="media-action-caption" aria-hidden="true">
              {translate(locale, "kidung.text")}
            </span>
          )}
        </button>
      </div>
    </>
  );
  const secondaryControls = (
    <>
      <button
        className="media-control media-secondary-control media-stop-control"
        type="button"
        onClick={() =>
          void (speechActive ? speechPlayer.stop() : midiPlayer.stop())
        }
        aria-label={translate(
          locale,
          speechActive ? "media.stopSpeech" : "media.stopMidi",
        )}
      >
        <Icon name="stop" size={16} />
      </button>
      <button
        className="media-control media-secondary-control media-mute-control"
        type="button"
        onClick={() =>
          speechActive
            ? speechPlayer.setVolume(speechSnapshot.volume > 0 ? 0 : 1)
            : midiPlayer.setMuted(!snapshot.muted)
        }
        aria-label={
          speechActive
            ? speechSnapshot.volume > 0
              ? translate(locale, "media.muteSpeech")
              : translate(locale, "media.unmuteSpeech")
            : snapshot.muted
              ? translate(locale, "media.unmuteMidi")
              : translate(locale, "media.muteMidi")
        }
        aria-pressed={
          speechActive ? speechSnapshot.volume === 0 : snapshot.muted
        }
      >
        <Icon
          name={
            speechActive
              ? speechSnapshot.volume === 0
                ? "volumeOff"
                : "volume"
              : snapshot.muted
                ? "volumeOff"
                : "volume"
          }
          size={16}
        />
      </button>
    </>
  );

  const transportControls = (
    <div
      className="media-transport-controls"
      role="group"
      aria-label={translate(
        locale,
        speechActive ? "media.controlsSpeech" : "media.controlsMidi",
      )}
    >
      {
        <button
          className="media-control media-secondary-control media-previous-control"
          type="button"
          onClick={() =>
            speechActive
              ? void speechPlayer.previous().catch(() => undefined)
              : void playAdjacentMidiHymn(-1).catch(() => undefined)
          }
          aria-label={translate(
            locale,
            speechActive ? "media.previousVerse" : "media.previousSong",
          )}
          disabled={
            speechActive ? speechSnapshot.currentIndex <= 0 : !canPlayPrevious
          }
        >
          <Icon name="skipPrevious" size={18} />
        </button>
      }
      <button
        className="media-control media-primary-control"
        type="button"
        onClick={togglePlayback}
        aria-label={
          playing
            ? translate(locale, "shell.pause")
            : translate(locale, "shell.play")
        }
      >
        <span className="media-play-glyph" key={playing ? "pause" : "play"}>
          <Icon name={playing ? "pause" : "play"} size={18} />
        </span>
      </button>
      {
        <button
          className="media-control media-secondary-control media-next-control"
          type="button"
          onClick={() =>
            speechActive
              ? void speechPlayer.next().catch(() => undefined)
              : void playAdjacentMidiHymn(1).catch(() => undefined)
          }
          aria-label={translate(
            locale,
            speechActive ? "media.nextVerse" : "media.nextSong",
          )}
          disabled={
            speechActive
              ? speechSnapshot.currentIndex < 0 ||
                speechSnapshot.currentIndex >= speechSnapshot.total - 1
              : !canPlayNext
          }
        >
          <Icon name="skipNext" size={18} />
        </button>
      }
    </div>
  );
  return (
    <aside
      id="persistent-media-player"
      ref={surfaceRef}
      className={`media-surface persistent-media${minimized ? " is-minimized" : ""}${isKidungMedia ? " is-kidung-media is-edge-player" : ""}${speechActive ? " is-speech-media" : ""}${sidebarBounds.width < 100 ? " is-rail-player" : ""}`}
      data-edge={edge.side}
      data-playing={playing}
      data-backend={
        speechActive
          ? (speechSnapshot.providerId ?? "speech")
          : snapshot.backend
      }
      style={
        {
          "--media-edge-y": edge.y,
          "--media-sidebar-left": `${sidebarBounds.left}px`,
          "--media-sidebar-width": `${sidebarBounds.width}px`,
          ...(paneBounds
            ? {
                "--media-pane-left": `${paneBounds.left}px`,
                "--media-pane-right": `${paneBounds.right}px`,
              }
            : {}),
        } as CSSProperties
      }
      aria-label={translate(locale, "shell.media")}
    >
      <div className="media-art" aria-hidden="true">
        <Icon name={speechActive ? "bible" : "music"} size={19} />
      </div>
      {minimized && !isKidungMedia && (
        <button
          className="media-mini-context"
          type="button"
          onClick={() => mediaPath && void navigateSmooth(navigate, mediaPath)}
          disabled={!mediaPath}
          aria-label={translate(locale, "media.openSource", {
            title: mediaTitle ?? translate(locale, "media.source"),
          })}
        >
          <strong>{mediaTitle ?? translate(locale, "media.mediaGys")}</strong>
          <small>
            {speechActive ? (
              `${translate(locale, "nav.bible")} · ${Math.max(1, speechSnapshot.currentIndex + 1)}/${speechSnapshot.total}`
            ) : snapshot.status === "loading" ? (
              translate(locale, "media.loadingMidi", {
                percent: snapshot.loadingProgress,
              })
            ) : (
              <>
                MIDI · <MidiTimeCaption />
              </>
            )}
          </small>
        </button>
      )}
      <div className="media-main">
        <div className="media-meta">
          {isKidungMedia ? (
            <div className="media-meta-top">
              <small>MIDI</small>
            </div>
          ) : (
            <small>
              {speechActive
                ? translate(locale, "media.readingAloud")
                : snapshot.status === "loading"
                  ? translate(locale, "media.loadingMidi", {
                      percent: snapshot.loadingProgress,
                    })
                  : snapshot.backend === "fluidsynth"
                    ? translate(locale, "media.midiAccompaniment")
                    : translate(locale, "shell.media")}
              {!speechActive && playlist.items.length > 0
                ? ` · ${translate(locale, "media.queueCount", { count: playlist.items.length })}`
                : ""}
            </small>
          )}
          {mediaPath ? (
            <button
              className="media-context-link"
              type="button"
              onClick={() => void navigateSmooth(navigate, mediaPath)}
              title={translate(locale, "media.openSource", {
                title: mediaTitle ?? translate(locale, "media.source"),
              })}
              aria-label={translate(locale, "media.openSource", {
                title: mediaTitle ?? translate(locale, "media.source"),
              })}
            >
              {isKidungMedia && <MidiActivity />}
              <strong>{mediaTitle}</strong>
            </button>
          ) : (
            <strong>{mediaTitle}</strong>
          )}
          {isKidungMedia && !minimized && <MidiSeek locale={locale} times />}
          {!isKidungMedia && (
            <span>
              {speechActive ? (
                speechSnapshot.status === "error" ? (
                  (speechSnapshot.error ??
                  translate(locale, "media.speechError"))
                ) : speechSnapshot.currentIndex >= 0 ? (
                  translate(locale, "media.speechVerse", {
                    current: speechSnapshot.currentIndex + 1,
                    total: speechSnapshot.total,
                  })
                ) : (
                  translate(locale, "media.speechReady")
                )
              ) : (
                <MidiTimeCaption />
              )}
            </span>
          )}
          {!speechActive && !isKidungMedia && (
            <small className="media-autonext-subtitle">
              {autoNextSubtitle}
            </small>
          )}
        </div>
        {speechActive ? (
          <div
            className="speech-progress-track"
            role="progressbar"
            aria-label={translate(locale, "media.speechProgress")}
            aria-valuemin={0}
            aria-valuemax={Math.max(1, speechSnapshot.total)}
            aria-valuenow={Math.min(
              Math.max(1, speechSnapshot.total),
              Math.max(0, speechSnapshot.currentIndex + 1),
            )}
          >
            <div
              className="speech-progress-fill"
              style={{
                width: `${Math.min(100, Math.max(0, ((speechSnapshot.currentIndex + 1) / Math.max(1, speechSnapshot.total)) * 100))}%`,
              }}
            />
          </div>
        ) : !isKidungMedia ? (
          <MidiSeek locale={locale} />
        ) : null}
        {!minimized &&
          !isKidungMedia &&
          !speechActive &&
          playlist.items.length > 0 && (
            <div
              className="media-queue-controls"
              role="group"
              aria-label={translate(locale, "media.queueTitle")}
            >
              <button
                className="media-control"
                type="button"
                onClick={() =>
                  void playAdjacentMidiHymn(-1).catch(() => undefined)
                }
                aria-label={translate(locale, "media.previousSong")}
              >
                <Icon name="skipPrevious" size={18} />
              </button>
              <button
                className="media-control"
                type="button"
                onClick={() =>
                  void playAdjacentMidiHymn(1).catch(() => undefined)
                }
                aria-label={translate(locale, "media.nextSong")}
              >
                <Icon name="skipNext" size={18} />
              </button>
            </div>
          )}
        {!minimized && (
          <div className="media-adjustments">
            {!isKidungMedia && (
              <label className="media-volume-control">
                <span>{translate(locale, "media.volumeShort")}</span>
                <input
                  aria-label={translate(
                    locale,
                    speechActive ? "media.volumeSpeech" : "media.volumeMidi",
                  )}
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={speechActive ? speechSnapshot.volume : snapshot.volume}
                  onChange={(event) =>
                    speechActive
                      ? speechPlayer.setVolume(Number(event.target.value))
                      : void midiPlayer.setVolume(Number(event.target.value))
                  }
                />
              </label>
            )}
            {speechActive ? (
              <label className="media-speech-rate-control">
                <span>{translate(locale, "media.speed")}</span>
                <select
                  aria-label={translate(locale, "media.speedSpeech")}
                  value={speechSnapshot.rate}
                  onChange={(e) => speechPlayer.setRate(Number(e.target.value))}
                >
                  <option value={0.75}>0.75x</option>
                  <option value={0.9}>0.9x</option>
                  <option value={1.0}>1.0x</option>
                  <option value={1.25}>1.25x</option>
                  <option value={1.5}>1.5x</option>
                </select>
              </label>
            ) : (
              <>
                {!isKidungMedia && (
                  <div className="media-kicker" aria-hidden="true">
                    <span className="media-status-dot" />
                    <span>{translate(locale, "media.midiQueue")}</span>
                  </div>
                )}
                {!isKidungMedia && <MidiSeek locale={locale} times />}
                {isKidungMedia && midiTempoControls}
                {isKidungMedia ? (
                  <details
                    className="media-advanced-controls"
                    name="hymn-music-controls"
                    onToggle={(event) => {
                      if (event.currentTarget.open) setTempoOpen(false);
                    }}
                  >
                    <summary
                      className="media-advanced-summary"
                      aria-label={translate(locale, "media.advanced")}
                    >
                      <Icon name="settings" size={18} />
                    </summary>
                    <div className="media-advanced-panel">
                      <h3 className="media-panel-heading">
                        {translate(locale, "media.musicGroup")}
                      </h3>
                      {isKidungMedia && (
                        <MidiMusicControls
                          locale={locale}
                          keyIndex={keyIndex}
                          accidental={keyAccidental}
                          transpose={snapshot.transpose}
                          instrument={snapshot.instrument}
                        />
                      )}

                      <h3 className="media-panel-heading">
                        {translate(locale, "media.playbackGroup")}
                      </h3>
                      <div className="media-utility-controls">
                        <label className="media-volume-control">
                          <span>{translate(locale, "media.volumeShort")}</span>
                          <input
                            aria-label={translate(
                              locale,
                              speechActive
                                ? "media.volumeSpeech"
                                : "media.volumeMidi",
                            )}
                            type="range"
                            min="0"
                            max="1"
                            step="0.01"
                            value={
                              speechActive
                                ? speechSnapshot.volume
                                : snapshot.volume
                            }
                            onChange={(event) =>
                              speechActive
                                ? speechPlayer.setVolume(
                                    Number(event.target.value),
                                  )
                                : void midiPlayer.setVolume(
                                    Number(event.target.value),
                                  )
                            }
                          />
                        </label>

                        {secondaryControls}
                      </div>
                      {midiAdvancedControls}
                      <button
                        className="media-queue-badge"
                        type="button"
                        onClick={() =>
                          void navigateSmooth(
                            navigate,
                            "/kidung?section=playlist",
                          )
                        }
                        aria-label={`${translate(locale, "media.queueOpen")}${playlist.items.length ? ` · ${translate(locale, "media.queueSongCount", { count: playlist.items.length })}` : ""}`}
                        title={`${translate(locale, "media.queueTitle")}${playlist.items.length ? ` · ${playlist.items.length}` : ""}`}
                      >
                        <Icon name="queueMusic" size={14} />
                        <span>{translate(locale, "media.queueTitle")}</span>
                        <span aria-hidden="true">{playlist.items.length}</span>
                      </button>
                    </div>
                  </details>
                ) : (
                  <>
                    {midiAdvancedControls}
                    {midiTempoControls}
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {!minimized ? (
        isKidungMedia ? (
          <div className="media-playback-row">{transportControls}</div>
        ) : (
          transportControls
        )
      ) : isKidungMedia ? null : (
        <button
          className="media-control media-primary-control"
          type="button"
          onClick={togglePlayback}
          aria-label={
            playing
              ? translate(locale, "shell.pause")
              : translate(locale, "shell.play")
          }
        >
          <span className="media-play-glyph" key={playing ? "pause" : "play"}>
            <Icon name={playing ? "pause" : "play"} size={18} />
          </span>
        </button>
      )}
      {!minimized && !isKidungMedia && secondaryControls}
      {!minimized && (
        <button
          className="media-control media-secondary-control media-close-button"
          type="button"
          onClick={() =>
            speechActive
              ? speechPlayer.togglePlayer(false)
              : void midiPlayer.close()
          }
          aria-label={
            speechActive
              ? translate(locale, "media.closePlayer")
              : translate(locale, "kidung.closeMidi")
          }
          title={translate(locale, "media.closePlayerTitle")}
        >
          <Icon name="cross" size={16} />
        </button>
      )}
      <button
        className={`media-minimize${isKidungMedia && minimized ? " media-drag-handle" : ""}`}
        type="button"
        onClick={(event) => {
          const wasDragged = suppressDragClick.current;
          suppressDragClick.current = false;
          if (!wasDragged || event.detail === 0) toggleDock();
        }}
        onPointerDown={(event) => {
          suppressDragClick.current = false;
          if (isKidungMedia && minimized) startDrag(event);
        }}
        onPointerMove={isKidungMedia && minimized ? moveDrag : undefined}
        onPointerUp={isKidungMedia && minimized ? finishDrag : undefined}
        onPointerCancel={isKidungMedia && minimized ? finishDrag : undefined}
        onKeyDown={
          isKidungMedia && minimized ? moveDockWithKeyboard : undefined
        }
        aria-description={
          isKidungMedia && minimized
            ? translate(locale, "media.movePlayer")
            : undefined
        }
        title={
          isKidungMedia && minimized
            ? translate(locale, "media.movePlayer")
            : undefined
        }
        aria-expanded={!minimized}
        aria-label={translate(
          locale,
          minimized ? "media.restore" : "media.minimize",
        )}
      >
        {isKidungMedia && minimized ? (
          <span
            className="media-edge-glyph"
            key={playing ? "playing" : "paused"}
          >
            {playing ? <MidiActivity /> : <Icon name="musicNote" size={16} />}
          </span>
        ) : (
          <Icon name={minimized ? "fullscreen" : "chevronDown"} size={16} />
        )}
      </button>
      {!speechActive && snapshot.status === "loading" && (
        <div
          className="media-load-track"
          role="progressbar"
          aria-label={translate(locale, "kidung.loadingMidi")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={snapshot.loadingProgress}
        >
          <span
            style={{
              transform: `scaleX(${Math.max(0.04, snapshot.loadingProgress / 100)})`,
            }}
          />
        </div>
      )}
    </aside>
  );
}

function formatDuration(value: number): string {
  const seconds = Math.max(0, Math.floor(value));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function MidiActivity() {
  return (
    <span className="media-activity" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
