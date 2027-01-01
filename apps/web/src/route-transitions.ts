import { transitionReader } from "./reader-transition.js";
import { isRouteWarm, preloadRoute } from "./route-preload.js";

const PRIMARY_ORDER = ["/", "/bible", "/kidung", "/iman", "/lainnya"];

let navigationGeneration = 0;
let navigationInFlight = false;
let navigationCommitted = false;
let navigationInFlightOwner = 0;
let lastDirection: -1 | 0 | 1 = 0;

const animatedViews = new WeakSet<Element>();
const PAGE_FADE_MS = 260;
const PAGE_FADE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const PRELOAD_BUDGET_MS = 180;

function primaryIndex(path: string): number {
  const clean = path.split(/[?#]/)[0] || "/";
  if (clean === "/") return 0;
  return PRIMARY_ORDER.findIndex(
    (entry, idx) =>
      idx > 0 && (clean === entry || clean.startsWith(`${entry}/`)),
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function routeView(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".main-content > .route-view");
}

function routeViewIsLoaded(view: Element): boolean {
  return !view.querySelector(":scope > .route-loading");
}

function animateRouteView(view: HTMLElement) {
  if (prefersReducedMotion()) return;
  view.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: PAGE_FADE_MS,
    easing: PAGE_FADE_EASING,
  });
  if (lastDirection !== 0) {
    const lead = view.querySelector<HTMLElement>(
      ":scope > .page > :first-child",
    );
    if (lead) {
      const offset = lastDirection * 12;
      lead.animate(
        [
          { transform: `translate3d(${offset}px, 0, 0)`, opacity: 0.72 },
          { transform: "translate3d(0, 0, 0)", opacity: 1 },
        ],
        {
          duration: 260,
          easing: PAGE_FADE_EASING,
        },
      );
    }
    lastDirection = 0;
  }
}

export type RouteNavigate = (
  path: string,
  options?: { replace?: boolean },
) => void;

export async function navigateSmooth(navigate: RouteNavigate, path: string) {
  const replace = navigationInFlight && navigationCommitted;
  if (!navigationInFlight) navigationCommitted = false;
  navigationInFlight = true;
  const current = ++navigationGeneration;
  navigationInFlightOwner = current;
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  const currentPath = location.pathname.replace(base, "") || "/";
  const fromIdx = primaryIndex(currentPath);
  const toIdx = primaryIndex(path);
  lastDirection =
    fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx
      ? toIdx > fromIdx
        ? 1
        : -1
      : 0;
  const origin = `${location.pathname}${location.search}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (isRouteWarm(path)) {
    void preloadRoute(path).catch(() => undefined);
  } else {
    await Promise.race([
      preloadRoute(path).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PRELOAD_BUDGET_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  if (current !== navigationGeneration) {
    if (navigationInFlightOwner === current) {
      navigationInFlight = false;
      navigationCommitted = false;
    }
    return;
  }
  if (`${location.pathname}${location.search}` !== origin) {
    if (navigationInFlightOwner === current) {
      navigationInFlight = false;
      navigationCommitted = false;
    }
    return;
  }
  await transitionReader(
    () => {
      if (current === navigationGeneration) {
        navigate(path, replace ? { replace: true } : undefined);
        navigationCommitted = true;
      }
    },
    "page",
    () => {
      if (current === navigationGeneration)
        window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    },
  ).finally(() => {
    if (navigationInFlightOwner === current) {
      navigationInFlight = false;
      navigationCommitted = false;
    }
  });
}

export function installRouteTransitions(navigate: RouteNavigate) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  const click = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const link =
      event.target instanceof Element
        ? event.target.closest<HTMLAnchorElement>("a[href]")
        : null;
    if (
      !link ||
      link.hasAttribute("download") ||
      (link.target && link.target !== "_self")
    )
      return;
    const url = new URL(link.href);
    if (
      url.origin !== location.origin ||
      (url.pathname !== base && !url.pathname.startsWith(`${base}/`))
    )
      return;
    if (url.pathname === location.pathname && url.search === location.search)
      return;
    event.preventDefault();
    void navigateSmooth(
      navigate,
      `${url.pathname.slice(base.length) || "/"}${url.search}${url.hash}`,
    );
  };
  document.addEventListener("click", click, true);
  const cancelPendingNavigation = () => {
    navigationGeneration++;
    navigationInFlight = false;
    navigationCommitted = false;
    navigationInFlightOwner = 0;
  };
  window.addEventListener("popstate", cancelPendingNavigation);
  document.documentElement.classList.add("has-route-transitions");

  const main = document.querySelector(".main-content");
  let viewObserver: MutationObserver | undefined;
  let observedView: HTMLElement | undefined;
  const checkView = () => {
    const view = routeView();
    if (!view) return;
    if (document.documentElement.classList.contains("is-reader-transition")) {
      animatedViews.add(view);
      viewObserver?.disconnect();
      observedView = undefined;
      return;
    }
    if (animatedViews.has(view)) return;
    if (!routeViewIsLoaded(view)) {
      if (observedView !== view) {
        viewObserver?.disconnect();
        observedView = view;
        viewObserver = new MutationObserver(checkView);
        viewObserver.observe(view, { childList: true, subtree: false });
      }
      return;
    }
    viewObserver?.disconnect();
    observedView = undefined;
    animatedViews.add(view);
    animateRouteView(view);
  };
  const observer = new MutationObserver(checkView);
  if (main) observer.observe(main, { childList: true, subtree: false });
  checkView();
  return () => {
    navigationGeneration++;
    observer.disconnect();
    viewObserver?.disconnect();
    document.documentElement.classList.remove("has-route-transitions");
    document.removeEventListener("click", click, true);
    window.removeEventListener("popstate", cancelPendingNavigation);
  };
}
