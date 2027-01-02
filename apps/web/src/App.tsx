import {
  HomePage,
  BiblePage,
  BibleHeader,
  KidungPage,
  FaithPage,
  MorePage,
  LiteraturePage,
  LiteratureDetailPage,
  SauhPage,
  SuaraPage,
  SuaraDetailPage,
} from "./route-pages.js";
import {
  NonReaderRouteLoading,
  NotFoundPage,
  RouteErrorBoundary,
} from "./route-frames.js";
import { useReadinessMarker } from "./readiness.js";
import { clearStaleShellCaches } from "./chunk-recovery.js";
import { focusRouteHeading, routeTitle } from "./route-a11y.js";
import { useMenuPresence } from "./use-menu-presence.js";
import {
  Component,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type RefObject,
  type ReactNode,
} from "react";
import {
  BrowserRouter,
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
} from "react-router-dom";
import {
  DESTINATIONS,
  destinationForPath,
  type Destination,
} from "./navigation.js";
import {
  getLocaleMessagesRevision,
  hasLocaleMessages,
  loadLocaleMessages,
  subscribeLocaleMessages,
  translate,
  type Locale,
} from "./i18n.js";
import {
  getMediaActivitySnapshot,
  subscribeMediaActivity,
} from "./media-activity-bus.js";
import { Select } from "./select.js";
import { recordDiagnostic } from "./diagnostics.js";
import {
  chordStartupSyncAllowed,
  type StartupConnection,
} from "./chord-sync-gate.js";
import { useScreenWakeLock } from "./wake-lock.js";
import {
  getShellSettingsStorage,
  readShellSettings,
  writeShellSettings,
  type ShellTheme,
} from "./settings.js";
import { Icon } from "./icons.js";
import { AccountMenu } from "./account-menu.js";
import {
  readSidebarCollapsed,
  writeSidebarCollapsed,
} from "./shell-preferences.js";

const MediaSurface = lazy(() =>
  import("./media-surface.js").then(({ MediaSurface: Surface }) => ({
    default: Surface,
  })),
);

const GlobalSearch = lazy(() =>
  import("./global-search.js").then(({ GlobalSearch: Search }) => ({
    default: Search,
  })),
);

const WelcomePage = lazy(() =>
  import("./welcome.js").then(({ WelcomePage: Page }) => ({
    default: Page,
  })),
);

type Theme = ShellTheme;

async function handleHardRefresh() {
  if (navigator.onLine) {
    try {
      if ("caches" in window) {
        await clearStaleShellCaches(window.caches);
      }
      if ("serviceWorker" in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.map((reg) => reg.unregister()));
      }
      window.sessionStorage.removeItem("gys_chunk_reload");
    } catch {
      // ignore purge error
    }
  }
  window.location.reload();
}

function getActiveLocale(): Locale {
  const storage = getShellSettingsStorage();
  if (storage) return readShellSettings(storage).locale;
  const documentLocale =
    typeof document === "undefined" ? "" : document.documentElement.lang;
  return documentLocale === "en" || documentLocale === "zh"
    ? documentLocale
    : "id";
}

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  public override state: { failed: boolean } = { failed: false };
  public static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  public override componentDidCatch(error: Error, info: ErrorInfo): void {
    recordDiagnostic("error", "react-error-boundary", error);
    console.error("GYSApp shell error", error, info);
  }
  public override render(): ReactNode {
    if (this.state.failed)
      return (
        <main
          className="error-state route-recovery"
          aria-live="assertive"
          data-testid="app-error-boundary"
        >
          <div className="route-recovery-mark" aria-hidden="true">
            <Icon name="book" size={27} />
          </div>
          <h1>{translate(getActiveLocale(), "shell.appErrorTitle")}</h1>
          <p>{translate(getActiveLocale(), "shell.appErrorBody")}</p>
          <button
            className="primary-button"
            type="button"
            autoFocus
            onClick={() => void handleHardRefresh()}
          >
            {translate(getActiveLocale(), "shell.reload")}
          </button>
        </main>
      );
    return this.props.children;
  }
}

const THEME_COLOR_MAP = {
  light: "#fbf8f3",
  sepia: "#f4ecd8",
  dark: "#101417",
  amoled: "#000000",
} as const;

function syncThemeColorMeta(theme: Theme): void {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const isDark =
    theme === "dark" ||
    (theme === "system" &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  meta.setAttribute(
    "content",
    theme === "amoled"
      ? THEME_COLOR_MAP.amoled
      : isDark
        ? THEME_COLOR_MAP.dark
        : theme === "sepia"
          ? THEME_COLOR_MAP.sepia
          : THEME_COLOR_MAP.light,
  );
}

const LOCALE_OPTIONS: ReadonlyArray<{ value: Locale; label: string }> = [
  { value: "id", label: "ID" },
  { value: "en", label: "EN" },
  { value: "zh", label: "中文" },
];

function useAppSettings() {
  const storage = getShellSettingsStorage();
  const [settings, setSettings] = useState(() => readShellSettings(storage));
  const localeRevision = useSyncExternalStore(
    subscribeLocaleMessages,
    getLocaleMessagesRevision,
    getLocaleMessagesRevision,
  );
  const localeRequestRef = useRef(0);
  const pendingLocaleRef = useRef<Locale | null>(null);
  const currentLocaleRef = useRef(settings.locale);
  currentLocaleRef.current = settings.locale;
  useEffect(() => {
    const persisted = pendingLocaleRef.current
      ? { ...settings, locale: pendingLocaleRef.current }
      : settings;
    writeShellSettings(persisted, storage);
    document.documentElement.lang = settings.locale;
  }, [settings, storage]);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    syncThemeColorMeta(settings.theme);
    if (settings.theme !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => syncThemeColorMeta("system");
    mq.addEventListener("change", onScheme);
    return () => mq.removeEventListener("change", onScheme);
  }, [settings.theme]);
  useEffect(() => {
    const onCloudSync = (event: Event) => {
      if (
        (event as CustomEvent<{ reason?: string }>).detail?.reason === "reset"
      ) {
        return;
      }
      const next = readShellSettings(storage);
      if (
        next.locale !== currentLocaleRef.current &&
        !hasLocaleMessages(next.locale)
      ) {
        const reqId = (localeRequestRef.current += 1);
        pendingLocaleRef.current = next.locale;
        writeShellSettings(next, storage);
        setSettings((current) =>
          current.theme === next.theme && current.onboarded === next.onboarded
            ? current
            : {
                ...current,
                theme: next.theme,
                onboarded: next.onboarded,
              },
        );
        void loadLocaleMessages(next.locale)
          .catch(() => undefined)
          .then(() => {
            if (localeRequestRef.current !== reqId) return;
            pendingLocaleRef.current = null;
            setSettings((current) =>
              current.locale === next.locale
                ? current
                : { ...current, locale: next.locale },
            );
          });
        return;
      }
      localeRequestRef.current += 1;
      pendingLocaleRef.current = null;
      setSettings((current) =>
        current.locale === next.locale &&
        current.theme === next.theme &&
        current.onboarded === next.onboarded
          ? current
          : next,
      );
    };
    window.addEventListener("gys-cloud-sync-applied", onCloudSync);
    return () =>
      window.removeEventListener("gys-cloud-sync-applied", onCloudSync);
  }, [storage]);
  const setLocale = useCallback(
    (locale: Locale) => {
      const reqId = (localeRequestRef.current += 1);
      if (hasLocaleMessages(locale)) {
        pendingLocaleRef.current = null;
        setSettings((current) =>
          current.locale === locale ? current : { ...current, locale },
        );
        return;
      }
      // Persist first: a reload right after the click must keep the choice even
      // while the table chunk is still coming. Defer updating React state until
      // the messages are in place, so memoized shell chrome never paints
      // Indonesian fallbacks under the new locale.
      pendingLocaleRef.current = locale;
      writeShellSettings({ ...readShellSettings(storage), locale }, storage);
      void loadLocaleMessages(locale)
        .catch(() => undefined)
        .then(() => {
          if (localeRequestRef.current !== reqId) return;
          pendingLocaleRef.current = null;
          setSettings((current) =>
            current.locale === locale ? current : { ...current, locale },
          );
        });
    },
    [storage],
  );
  const finishWelcome = useCallback(() => {
    setSettings((current) =>
      current.onboarded ? current : { ...current, onboarded: true },
    );
  }, []);
  const setTheme = useCallback((theme: Theme) => {
    // Freeze dropdown focus scroll before the lazy transition import can wait.
    window.scrollTo({ left: scrollX, top: scrollY, behavior: "instant" });
    const update = () => setSettings((current) => ({ ...current, theme }));
    void import("./theme-transition.js")
      .then((module) => module.transitionTheme(update))
      .catch(update);
  }, []);
  return useMemo(
    () => ({
      locale: settings.locale,
      localeRevision,
      setLocale,
      theme: settings.theme,
      setTheme,
      onboarded: settings.onboarded,
      finishWelcome,
    }),
    [
      settings.locale,
      localeRevision,
      setLocale,
      settings.theme,
      setTheme,
      settings.onboarded,
      finishWelcome,
    ],
  );
}

const Navigation = memo(function Navigation({
  locale,
}: {
  locale: Locale;
  localeRevision: number;
}) {
  const location = useLocation();
  useEffect(() => {
    let cancelled = false;
    let disposeWarm: (() => void) | undefined;
    void import("./route-preload.js")
      .then((module) => {
        if (!cancelled) disposeWarm = module.warmNavigation();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      disposeWarm?.();
    };
  }, []);
  const activePath = useMemo(
    () => destinationForPath(location.pathname),
    [location.pathname],
  );

  return (
    <nav
      className="primary-nav"
      aria-label={translate(locale, "shell.navigation")}
    >
      {DESTINATIONS.map((destination) => {
        const label = translate(locale, destination.labelKey);
        // Hover warms the route code only. Warming payloads here made the
        // measured click slower (1 007 ms vs 786 ms), because parsing the data
        // competes with the render the click is waiting for.
        const preload = () =>
          void import("./route-preload.js")
            .then((module) =>
              module.preloadRoute(destination.path, { data: false }),
            )
            .catch(() => undefined);
        return (
          <Link
            key={destination.path}
            onPointerEnter={preload}
            onFocus={preload}
            to={destination.path}
            className={`nav-item${destination.path === activePath ? " is-active" : ""}`}
            aria-current={destination.path === activePath ? "page" : undefined}
            aria-label={label}
            title={label}
            data-nav-label={label}
          >
            <Icon name={destination.icon} />
            <span className="nav-copy">
              <strong>{label}</strong>
            </span>
          </Link>
        );
      })}
    </nav>
  );
});

const Header = memo(function Header({
  locale,
  setLocale,
  onOpenSearch,
  searchTriggerRef,
  pathname,
}: {
  locale: Locale;
  localeRevision: number;
  setLocale: (value: Locale) => void;
  onOpenSearch: () => void;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  pathname: string;
}) {
  if (pathname === "/bible") {
    return (
      <Suspense
        fallback={
          /* The chunk is still loading, so the bar shows the same control
             shapes disabled instead of a line of text that the buttons then
             replace — the owner saw that text flash on every cold open. */
          <header className="topbar is-reader-context">
            <div className="reader-context-bar">
              <div className="reader-context-left">
                <span
                  className="reader-context-picker-placeholder"
                  aria-hidden="true"
                >
                  <Icon name="book" size={16} />
                  <Icon name="chevronDown" size={12} />
                </span>
                <div className="reader-version-select-wrap">
                  <span
                    className="reader-context-select-placeholder"
                    aria-hidden="true"
                  />
                </div>
              </div>
              <div className="reader-context-actions">
                <button
                  className="reader-context-button"
                  type="button"
                  disabled
                  aria-hidden="true"
                  tabIndex={-1}
                >
                  <Icon name="search" size={16} />
                </button>
                <span className="reader-hamburger-wrapper">
                  <button
                    className="reader-context-button reader-hamburger-btn"
                    type="button"
                    disabled
                    aria-hidden="true"
                    tabIndex={-1}
                  >
                    <span className="hamburger-icon" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  </button>
                </span>
              </div>
            </div>
          </header>
        }
      >
        <BibleHeader
          locale={locale}
          setLocale={setLocale}
          pathname={pathname}
        />
      </Suspense>
    );
  }

  return (
    <header className="topbar">
      <Link
        className="brand brand-mark"
        to="/"
        aria-label="Gereja Yesus Sejati"
      >
        <img
          src={`${import.meta.env.BASE_URL}assets/gys-logo.png`}
          alt="Gereja Yesus Sejati"
        />
      </Link>
      <div className="topbar-actions">
        <button
          ref={searchTriggerRef}
          className="search-trigger"
          type="button"
          onClick={onOpenSearch}
          aria-label={translate(locale, "shell.searchAll")}
        >
          <Icon name="search" size={18} />
          <span>{translate(locale, "shell.search")}</span>
          <kbd>
            {typeof navigator !== "undefined" &&
            /Mac|iPhone|iPad|iPod/i.test(
              navigator.platform || navigator.userAgent,
            )
              ? "⌘K"
              : "Ctrl K"}
          </kbd>
        </button>
        <Select
          value={locale}
          onChange={setLocale}
          className="topbar-select language-select"
          animated
          label={translate(locale, "shell.language")}
          options={LOCALE_OPTIONS}
        />
        <Link
          className="topbar-appearance-button"
          to="/lainnya?section=appearance"
          aria-label={translate(locale, "more.categoryAppearance")}
          title={translate(locale, "more.categoryAppearance")}
        >
          <Icon name="sun" size={18} />
        </Link>
        <AccountMenu locale={locale} />
      </div>
    </header>
  );
});

function Shell({
  locale,
  localeRevision,
  setLocale,
  theme,
  setTheme,
}: ReturnType<typeof useAppSettings>) {
  useReadinessMarker("gys-shell-ready");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchLayerRef = useRef<HTMLDivElement>(null);
  const searchPresent = useMenuPresence(searchOpen, searchLayerRef);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    readSidebarCollapsed(
      typeof window === "undefined" ? undefined : window.localStorage,
    ),
  );
  // The rail animates its column width, which re-wraps the route behind it on
  // every frame. Sequencing the label fade against that motion (out first,
  // in after) keeps the change reading as one movement instead of a squeeze.
  const [sidebarAnimating, setSidebarAnimating] = useState(false);
  const sidebarTimerRef = useRef<number | undefined>(undefined);
  const toggleSidebar = useCallback(() => {
    setSidebarAnimating(true);
    setSidebarCollapsed((current) => !current);
    window.clearTimeout(sidebarTimerRef.current);
    sidebarTimerRef.current = window.setTimeout(
      () => setSidebarAnimating(false),
      220,
    );
  }, []);
  useEffect(() => () => window.clearTimeout(sidebarTimerRef.current), []);
  useEffect(() => {
    writeSidebarCollapsed(
      typeof window === "undefined" ? undefined : window.localStorage,
      sidebarCollapsed,
    );
  }, [sidebarCollapsed]);
  const location = useLocation();
  const isReaderRoute =
    location.pathname === "/bible" ||
    location.pathname === "/kidung" ||
    location.pathname.startsWith("/kidung/");
  useLayoutEffect(() => {
    const previous = history.scrollRestoration;
    history.scrollRestoration = "manual";
    return () => {
      history.scrollRestoration = previous;
    };
  }, []);
  // A tap into a hymn is a push; Back is a pop. Only a pop may reuse the
  // offset the reader left behind, so a forward navigation still starts at the
  // top and never inherits a stale position.
  const navigationType = useNavigationType();
  // The catalog's mode toggle rewrites the query with `replace`, so keying this
  // on the pathname keeps an offset discoverable after that rewrite. The base
  // path is stripped so the same route has one key whether the app is hosted at
  // `/` or under `/GYSApp-Tauri/` (the scroll listener below uses the URL, not
  // this state, and must agree with it).
  const scrollKey =
    location.pathname.replace(
      import.meta.env.BASE_URL.replace(/\/$/, ""),
      "",
    ) || "/";
  const scrollOffsets = useRef<Map<string, number>>(new Map());
  // Only a route this app has already committed may hand an offset back. A
  // synthetic pop to a page that was never rendered (or a forward jump) must
  // still start at the top, exactly like a push.
  const seenKeys = useRef<Set<string>>(new Set());
  // React Router stamps every entry it pushes with an index. Comparing it with
  // the index of the entry we were on is the only reliable signal that a pop is
  // a step BACK; a synthetic popstate (or a pop into history the app never
  // wrote) must behave like a forward navigation.
  const historyIndexRef = useRef<number | null>(null);
  // The scroll event that belongs to a navigation arrives after the URL has
  // already changed, so the URL cannot say which route the reader was on. Keep
  // the last value and let the route commit credit it to the outgoing key.
  const lastScrollRef = useRef(0);
  // A route transition scrolls to the top *after* the URL has already changed,
  // so the zero that follows a tap must not overwrite where the reader was.
  // Remember the last non-zero position and credit it to the route being left.
  const lastNonZeroRef = useRef(0);
  const scrollKeyRef = useRef(scrollKey);
  const restoredOffsetRef = useRef(0);
  // While a pop is being restored the incoming route legitimately scrolls to
  // 0 (and then walks down as rows append). Saving that transient value would
  // overwrite the offset the reader actually left behind.
  const restoringRef = useRef(false);
  // Declared before the restore effect below: the reset's own scroll event
  // lands a frame later and must be credited to the incoming route. Crediting
  // it to the outgoing one saved 0 and made an earlier attempt useless.
  useLayoutEffect(() => {
    const previous = scrollKeyRef.current;
    if (previous !== scrollKey && seenKeys.current.has(previous)) {
      scrollOffsets.current.set(
        previous,
        lastNonZeroRef.current || lastScrollRef.current || window.scrollY,
      );
    }
    if (previous !== scrollKey) {
      lastScrollRef.current = 0;
      lastNonZeroRef.current = 0;
      scrollKeyRef.current = scrollKey;
    }
  }, [scrollKey]);
  useEffect(() => {
    const base = import.meta.env.BASE_URL.replace(/\/$/, "");
    const keyAt = () =>
      window.location.pathname.replace(base, "").replace(/\/$/, "") || "/";
    const save = () => {
      const y = window.scrollY;
      lastScrollRef.current = y;
      if (y > 0) lastNonZeroRef.current = y;
      if (restoringRef.current) return;
      const key = scrollKeyRef.current;
      if (!seenKeys.current.has(key)) return;
      if (keyAt() !== key) {
        // The URL moved before the transition finished scrolling: this value
        // belongs to the route we are leaving, not the one being opened.
        scrollOffsets.current.set(key, lastNonZeroRef.current || y);
        return;
      }
      // A transition's own scroll-to-top lands as 0 for the incoming route;
      // storing it would make the next Back jump there. Only a real reading
      // position (or an offset we already own) is worth remembering.
      if (y > 0) scrollOffsets.current.set(key, y);
    };
    const captureBeforePop = () => {
      const y = window.scrollY;
      lastScrollRef.current = y;
      if (y > 0) lastNonZeroRef.current = y;
      if (restoringRef.current) return;
      const key = scrollKeyRef.current;
      if (y > 0 && seenKeys.current.has(key)) {
        scrollOffsets.current.set(key, y);
      }
    };
    window.addEventListener("scroll", save, { passive: true });
    window.addEventListener("popstate", captureBeforePop, true);
    return () => {
      window.removeEventListener("scroll", save);
      window.removeEventListener("popstate", captureBeforePop, true);
    };
  }, []);
  useLayoutEffect(() => {
    const raw = (window.history.state as { idx?: unknown } | null)?.idx;
    const index = typeof raw === "number" ? raw : null;
    const previousIndex = historyIndexRef.current;
    historyIndexRef.current = index;
    const steppedBack =
      navigationType === "POP" &&
      (index === null || previousIndex === null || index < previousIndex);
    const saved =
      steppedBack && seenKeys.current.has(scrollKey)
        ? scrollOffsets.current.get(scrollKey)
        : undefined;
    restoredOffsetRef.current = saved ?? 0;
    restoringRef.current = Boolean(saved);
    if (!saved) {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      return;
    }
    // The catalogue paints fourteen rows and appends the rest as the page
    // grows, so the height at the moment of the pop is only a fraction of the
    // place the reader left. Re-apply the offset whenever the document grows
    // and stop once it is reached (or after five seconds, on a shorter list).
    const target = saved;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      window.clearTimeout(timer);
      window.clearInterval(poll);
      window.removeEventListener("wheel", finish);
      window.removeEventListener("touchmove", finish);
      window.removeEventListener("keydown", finish);
      restoringRef.current = false;
    };
    const clamp = () =>
      Math.min(
        target,
        Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
      );
    let lastHeight = document.documentElement.scrollHeight;
    let stableTicks = 0;
    const observer = new ResizeObserver(() => {
      if (scrollKeyRef.current !== scrollKey) {
        finish();
        return;
      }
      window.scrollTo({ top: clamp(), left: 0, behavior: "instant" });
      if (window.scrollY >= target) finish();
    });
    // A page transition can disable window scrolling for a few frames, and a
    // resize observer says nothing when it re-enables. Poll alongside it, but
    // stop once the scrollHeight stabilizes so short pages do not poll for 5s.
    const poll = window.setInterval(() => {
      const nextHeight = document.documentElement.scrollHeight;
      if (window.scrollY >= target) {
        finish();
        return;
      }
      window.scrollTo({ top: clamp(), left: 0, behavior: "instant" });
      if (nextHeight === lastHeight) {
        stableTicks += 1;
        if (stableTicks >= 4) finish();
      } else {
        lastHeight = nextHeight;
        stableTicks = 0;
      }
    }, 150);
    const timer = window.setTimeout(finish, 5_000);
    window.scrollTo({ top: clamp(), left: 0, behavior: "instant" });
    if (window.scrollY >= target) {
      finish();
      return;
    }
    observer.observe(document.documentElement);
    // Stop chasing a saved offset as soon as the reader scrolls, types, or leaves.
    window.addEventListener("wheel", finish, { passive: true });
    window.addEventListener("touchmove", finish, { passive: true });
    window.addEventListener("keydown", finish, { passive: true });
    return finish;
  }, [scrollKey, navigationType]);
  // Declared after the restore effect so a pop checks the set before this
  // commit admits its own key.
  useLayoutEffect(() => {
    seenKeys.current.add(scrollKey);
  }, [scrollKey]);
  const firstRouteRef = useRef(true);
  useEffect(() => {
    // Data-backed pages paint a loader before their heading exists, and on a
    // slow link that can take seconds — observe the main surface instead of
    // guessing with a fixed number of animation frames.
    const main = document.getElementById("main-content");
    if (!main) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let focusFrame: number | undefined;
    let focusRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let observer: MutationObserver | null = null;
    const stop = () => {
      stopped = true;
      observer?.disconnect();
      observer = null;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
      focusFrame = undefined;
      if (focusRetryTimer !== undefined) clearTimeout(focusRetryTimer);
      focusRetryTimer = undefined;
    };
    const apply = () => {
      const heading = main.querySelector("h1");
      if (!heading) return false;
      document.title = routeTitle(heading.textContent);
      if (firstRouteRef.current) {
        firstRouteRef.current = false;
        return true;
      }
      // Back returns the reader mid-catalogue; focus belongs where they are
      // looking, not on a heading that has scrolled far off the top.
      if (restoredOffsetRef.current > 0) return true;
      // A direct reader or dialog may already have claimed focus while this
      // page was still painting its heading; moving it again would yank the
      // user out of the overlay they just opened.
      const overlayHoldsFocus = () => {
        const active = document.activeElement;
        return (
          active instanceof Element &&
          active.closest(
            '[role="dialog"], .literature-reader-panel, .media-surface',
          ) !== null
        );
      };
      // Focus after paint, and re-focus while the routed page re-renders: the
      // route view is keyed by path, so the heading element is replaced once
      // more on mount and would otherwise drop the focus we just moved.
      const focusWhenStable = (attempt = 0) => {
        if (stopped) return;
        focusFrame = requestAnimationFrame(() => {
          focusFrame = undefined;
          if (stopped || overlayHoldsFocus()) return;
          const focused = focusRouteHeading(main);
          if (!focused || document.activeElement === focused) return;
          if (attempt < 6) {
            focusRetryTimer = setTimeout(() => {
              focusRetryTimer = undefined;
              focusWhenStable(attempt + 1);
            }, 80);
          }
        });
      };
      focusWhenStable();
      return true;
    };
    if (apply()) return;
    observer = new MutationObserver(() => {
      if (apply()) stop();
    });
    observer.observe(main, { childList: true, subtree: true });
    timer = setTimeout(() => {
      apply();
      stop();
    }, 10_000);
    return stop;
  }, [location.pathname]);
  const mediaActivity = useSyncExternalStore(
    subscribeMediaActivity,
    getMediaActivitySnapshot,
  );
  const mediaVisible = mediaActivity.mediaVisible;
  const isAudioPlaying = mediaActivity.isAudioPlaying;
  const everActivated = mediaActivity.everActivated;
  useScreenWakeLock(location.pathname, isAudioPlaying);

  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback((restoreFocus = true) => {
    setSearchOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() =>
        searchTriggerRef.current?.focus({ preventScroll: true }),
      );
    }
  }, []);
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !["INPUT", "TEXTAREA", "SELECT"].includes(
          (event.target as HTMLElement | null)?.tagName ?? "",
        ) &&
        !(event.target as HTMLElement | null)?.isContentEditable &&
        !document.querySelector('[role="dialog"], [aria-modal="true"]')
      ) {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  const outletContext = useMemo(
    () => ({ locale, theme, setLocale, setTheme }),
    [locale, theme, setLocale, setTheme],
  );
  return (
    <div className={`app-frame${isReaderRoute ? " is-reader-route" : ""}`}>
      <a className="skip-link" href="#main-content">
        {translate(locale, "shell.skipContent")}
      </a>
      <Header
        locale={locale}
        localeRevision={localeRevision}
        setLocale={setLocale}
        onOpenSearch={openSearch}
        searchTriggerRef={searchTriggerRef}
        pathname={location.pathname}
      />
      <div
        className={`workspace${sidebarCollapsed ? " is-sidebar-collapsed" : ""}${sidebarAnimating ? " is-sidebar-animating" : ""}`}
      >
        <aside className="navigation-shell">
          <button
            className="sidebar-collapse-toggle"
            type="button"
            onClick={toggleSidebar}
            aria-expanded={!sidebarCollapsed}
            aria-label={
              sidebarCollapsed
                ? translate(locale, "shell.expandNavigation")
                : translate(locale, "shell.collapseNavigation")
            }
            title={
              sidebarCollapsed
                ? translate(locale, "shell.expandNavigation")
                : translate(locale, "shell.collapseNavigation")
            }
          >
            <span className="sidebar-toggle-glyph" aria-hidden="true">
              <Icon name="chevronLeft" size={16} />
            </span>
          </button>
          <Navigation locale={locale} localeRevision={localeRevision} />
          <div className="sidebar-media-anchor" aria-hidden="true" />
        </aside>
        <main className="main-content" id="main-content" tabIndex={-1}>
          <div
            className="route-view"
            key={
              /^\/kidung\/[^/]+$/.test(location.pathname) ||
              location.pathname === "/lainnya" ||
              location.pathname === "/more" ||
              location.pathname === "/bible" ||
              location.pathname === "/alkitab" ||
              location.pathname === "/iman"
                ? location.pathname
                : location.pathname === "/kidung"
                  ? `${location.pathname}?section=${new URLSearchParams(location.search).get("section") ?? ""}`
                  : `${location.pathname}${location.search}`
            }
          >
            <RouteErrorBoundary locale={locale}>
              <Suspense
                fallback={
                  <NonReaderRouteLoading
                    pathname={location.pathname}
                    locale={locale}
                  />
                }
              >
                <Outlet context={outletContext} />
              </Suspense>
            </RouteErrorBoundary>
          </div>
        </main>
      </div>
      {mediaVisible && (
        <Suspense fallback={null}>
          <MediaSurface locale={locale} />
        </Suspense>
      )}
      {searchPresent ? (
        <Suspense fallback={null}>
          <GlobalSearch
            locale={locale}
            open={searchOpen}
            layerRef={searchLayerRef}
            onClose={closeSearch}
            returnFocusRef={searchTriggerRef}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function RoutedApp() {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  useLayoutEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void import("./route-transitions.js")
      .then((module) => {
        if (active)
          dispose = module.installRouteTransitions((path, options) => {
            void navigateRef.current(path, options);
          });
      })
      .catch(() => undefined);
    return () => {
      active = false;
      dispose?.();
    };
  }, []);
  if (
    navigator.webdriver &&
    new URLSearchParams(window.location.search).get("__gys_shell_error") === "1"
  ) {
    throw new Error("Injected shell render error for E2E recovery coverage");
  }
  const settings = useAppSettings();
  const locale = settings.locale;
  const reminderLocale = useRef(locale);
  reminderLocale.current = locale;
  useEffect(() => {
    let active = true;
    let installed = false;
    let dispose: (() => void) | undefined;
    const ensureInstalled = () => {
      if (!active || installed) return;
      installed = true;
      void import("./daily-reminder.js")
        .then((module) => {
          if (active)
            dispose = module.installDailyReminder(() => reminderLocale.current);
        })
        .catch(() => {
          installed = false;
        });
    };
    try {
      if (window.localStorage.getItem("gys-reminder-time-v1")) {
        ensureInstalled();
      }
    } catch {
      // Restricted storage skips reminder scheduling.
    }
    window.addEventListener("gys-reminder-change", ensureInstalled);
    return () => {
      active = false;
      window.removeEventListener("gys-reminder-change", ensureInstalled);
      dispose?.();
    };
  }, []);
  useEffect(() => {
    // Every chord in the catalogue is verified against the lock file, so the
    // sync is ~250 requests. It only pays off for a reader who has opened the
    // songbook, and it must never run on a metered connection: on a first home
    // visit it used to compete with the page itself (measured: image requests
    // pushed from 1,9 dtk to 4,7 dtk).
    const connection = (
      navigator as Navigator & { connection?: StartupConnection }
    ).connection;
    if (
      !chordStartupSyncAllowed(
        window.localStorage,
        connection ? { connection } : {},
      )
    )
      return;
    let idle: number | undefined;
    let fallbackTimer: number | undefined;
    const timer = window.setTimeout(() => {
      const run = () => {
        void import("./chords.js")
          .then((module) => module.syncChordsOnStartup())
          .catch((error) => recordDiagnostic("info", "chord.sync", error));
      };
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(run, { timeout: 3000 });
      } else {
        fallbackTimer = window.setTimeout(run, 0);
      }
    }, 500);
    return () => {
      window.clearTimeout(timer);
      if (idle !== undefined && typeof window.cancelIdleCallback === "function")
        window.cancelIdleCallback(idle);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    };
  }, []);
  const everActivated = useSyncExternalStore(
    subscribeMediaActivity,
    () => getMediaActivitySnapshot().everActivated,
  );
  useEffect(() => {
    if (!everActivated) return;
    let active = true;
    const disposers: Array<() => void> = [];
    void Promise.all([
      import("./midi-queue.js"),
      import("./media-session.js"),
      import("./headphone-guard.js"),
    ])
      .then(([queueMod, sessionMod, guardMod]) => {
        if (!active) return;
        disposers.push(
          queueMod.installMidiQueueCoordinator(),
          sessionMod.installMediaSessionBridge(),
          guardMod.installHeadphoneDisconnectGuard(),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
      for (const dispose of disposers) dispose();
    };
  }, [everActivated]);
  // The welcome screen signs in through the same e-GYS call as the account
  // card; a failure leaves the screen open so the reader can still skip.
  const completeWelcomeLogin = useCallback(
    async (credential: string) => {
      const { getEgysProfile, saveEgysProfile, signInEgysWithGoogle } =
        await import("./egys.js");
      await signInEgysWithGoogle(credential);
      const profile = await getEgysProfile();
      if (!profile)
        throw new Error(translate(locale, "more.profileReadFailed"));
      saveEgysProfile(profile);
      settings.finishWelcome();
    },
    [locale, settings.finishWelcome],
  );
  if (!settings.onboarded) {
    return (
      <Suspense fallback={null}>
        <WelcomePage
          locale={locale}
          setLocale={settings.setLocale}
          onDone={settings.finishWelcome}
          onCredential={completeWelcomeLogin}
        />
      </Suspense>
    );
  }
  return (
    <Routes>
      <Route element={<Shell {...settings} />}>
        <Route path="/" element={<HomePage locale={locale} />} />
        <Route path="/sauh" element={<SauhPage locale={locale} />} />
        <Route path="/suara" element={<SuaraPage locale={locale} />} />
        <Route
          path="/suara/:postId"
          element={<SuaraDetailPage locale={locale} />}
        />
        <Route path="/bible" element={<BiblePage locale={locale} />} />
        <Route path="/kidung" element={<KidungPage locale={locale} />} />
        <Route
          path="/kidung/:songId"
          element={<KidungPage locale={locale} />}
        />
        <Route path="/iman" element={<FaithPage locale={locale} />} />
        <Route path="/literatur" element={<LiteraturePage locale={locale} />} />
        <Route
          path="/literatur/:itemId"
          element={<LiteratureDetailPage locale={locale} />}
        />
        <Route
          path="/literatur/:itemId/read"
          element={<LiteratureDetailPage locale={locale} />}
        />
        <Route
          path="/lainnya"
          element={
            <MorePage
              locale={locale}
              theme={settings.theme}
              setLocale={settings.setLocale}
              setTheme={settings.setTheme}
            />
          }
        />
        <Route path="/more" element={<Navigate to="/lainnya" replace />} />
        {/* The interface is Indonesian, so a typed or shared /alkitab link must
            reach the Bible reader instead of the not-found page. */}
        <Route path="/alkitab" element={<Navigate to="/bible" replace />} />
        <Route path="*" element={<NotFoundPage locale={locale} />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "")}>
        <RoutedApp />
      </BrowserRouter>
    </AppErrorBoundary>
  );
}
