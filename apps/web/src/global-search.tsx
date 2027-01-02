import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { useNavigate } from "react-router-dom";
import {
  HymnCatalogEntrySchema,
  LiteratureCatalogSchema,
  SauhPostSchema,
  SuaraSejatiFeedSchema,
  type LiteratureCatalog,
  type LiteratureCategory,
  type HymnCatalogEntry,
  type SauhPost,
  type SuaraSejatiFeed,
} from "@gys/contracts";
import { translate, type Locale } from "./i18n.js";
import { Icon, type IconName } from "./icons.js";
import { recordDiagnostic } from "./diagnostics.js";
import {
  literatureCategoryLabel,
  literatureCategoryLabels,
} from "./literature-catalog.js";
import {
  bibleBookNames,
  bibleVerseEntries,
  loadBiblePack,
  type BibleSearchEntry,
} from "./global-bible-search.js";
import { BibleSearchClient } from "./bible-search.js";
import { readSavedVersion } from "./bible-reader-storage.js";
import { loadInstalledDistributedHymnCatalog } from "./distributed-hymnals.js";
import { getDistributedAssetManager } from "./distributed-asset-manager.js";
import { withRequestDeadline } from "./request-deadline.js";

/** How long the optional BFF refresh may delay the bundled search index. */
const ONLINE_REFRESH_DEADLINE_MS = 3_000;

type SearchKind = "hymn" | "literature" | "faith" | "sauh" | "suara" | "bible";
type SearchEntry = {
  id: string;
  kind: SearchKind;
  title: string;
  detail: string;
  searchText: string;
  searchTextLower: string;
  href?: string;
  external?: boolean;
};

type FaithPack = {
  faith: Array<{
    language: string;
    content: Array<{ number: string; text: string }>;
  }>;
};

let indexPromise: Promise<SearchEntry[]> | undefined;

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

async function readJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    cache: "force-cache",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`Search source failed: ${response.status}`);
  return (await response.json()) as T;
}

function faithEntries(value: unknown): SearchEntry[] {
  if (!value || typeof value !== "object") return [];
  const faith = (value as FaithPack).faith;
  if (!Array.isArray(faith)) return [];
  return faith.flatMap((group) =>
    Array.isArray(group.content)
      ? group.content.map((item) => {
          const searchText = `${item.number} ${item.text}`;
          return {
            id: `${group.language}-${item.number}`,
            kind: "faith" as const,
            title: item.number,
            detail: group.language,
            searchText,
            searchTextLower: searchText.toLowerCase(),
            href: `/iman?item=${encodeURIComponent(item.number)}`,
          };
        })
      : [],
  );
}

function createIndex(
  hymns: HymnCatalogEntry[],
  literature: LiteratureCatalog,
  faith: unknown,
  sauh: SauhPost[],
  suara: SuaraSejatiFeed,
): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const hymn of hymns) {
    const searchText = `${hymn.number} ${hymn.title} ${hymn.lyrics}`;
    entries.push({
      id: hymn.id,
      kind: "hymn",
      title: `${String(hymn.number).padStart(3, "0")} · ${hymn.title}`,
      detail: hymn.book,
      searchText,
      searchTextLower: searchText.toLowerCase(),
      href: `/kidung/${hymn.id}`,
    });
  }
  for (const item of literature.items) {
    const searchText = `${item.title} ${item.description} ${item.category}`;
    entries.push({
      id: item.id,
      kind: "literature",
      title: item.title,
      detail: item.category,
      searchText,
      searchTextLower: searchText.toLowerCase(),
      href: `/literatur/${encodeURIComponent(item.id)}`,
    });
  }
  entries.push(...faithEntries(faith));
  for (const item of sauh) {
    const searchText = `${item.title} ${item.reference ?? ""} ${item.verse ?? ""} ${item.body}`;
    entries.push({
      id: item.id,
      kind: "sauh",
      title: item.title,
      detail: `Sauh Bagi Jiwa${item.reference ? ` · ${item.reference}` : ""}`,
      searchText,
      searchTextLower: searchText.toLowerCase(),
      href: "/sauh",
    });
  }
  for (const item of suara.items) {
    const searchText = `${item.title} ${item.excerpt}`;
    entries.push({
      id: item.id,
      kind: "suara",
      title: item.title,
      detail: "Suara Sejati",
      searchText,
      searchTextLower: searchText.toLowerCase(),
      href: `/suara/${encodeURIComponent(item.id)}`,
    });
  }
  return entries;
}

const indexListeners = new Set<(entries: SearchEntry[]) => void>();
let latestIndexEntries: SearchEntry[] | undefined;

function emitIndexUpdate(entries: SearchEntry[]) {
  latestIndexEntries = entries;
  for (const listener of indexListeners) listener(entries);
}

async function loadSearchIndex(): Promise<SearchEntry[]> {
  const base = import.meta.env.VITE_BFF_BASE_URL?.trim().replace(/\/$/, "");
  const staticBase = import.meta.env.BASE_URL;
  const [hymnResult, literatureResult, faithResult, sauhResult, suaraResult] =
    await Promise.allSettled([
      readJson<{ items: unknown[] }>(`${staticBase}offline/hymn-catalog.json`),
      readJson<LiteratureCatalog>(`${staticBase}offline/literature.json`),
      readJson<FaithPack>(`${staticBase}offline/faith.json`),
      readJson<{ items: unknown[] }>(`${staticBase}offline/sauh.json`),
      readJson<SuaraSejatiFeed>(`${staticBase}offline/suara-sejati.json`),
    ]);
  const hymns =
    hymnResult.status === "fulfilled"
      ? hymnResult.value.items.flatMap((item) => {
          const parsed = HymnCatalogEntrySchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
  hymns.push(
    ...(await loadInstalledDistributedHymnCatalog(
      getDistributedAssetManager().getStore(),
    ).catch(() => [])),
  );
  const literature =
    literatureResult.status === "fulfilled"
      ? LiteratureCatalogSchema.parse(literatureResult.value)
      : {
          source: "tjc.org" as const,
          generatedAt: new Date(0).toISOString(),
          items: [],
        };
  const faith =
    faithResult.status === "fulfilled" ? faithResult.value : undefined;
  const sauh =
    sauhResult.status === "fulfilled"
      ? sauhResult.value.items.flatMap((item) => {
          const parsed = SauhPostSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
  const suara =
    suaraResult.status === "fulfilled"
      ? SuaraSejatiFeedSchema.parse(suaraResult.value)
      : {
          source: "tjc.org" as const,
          generatedAt: new Date(0).toISOString(),
          items: [],
        };

  const baseline = createIndex(hymns, literature, faith, sauh, suara);
  latestIndexEntries = baseline;

  // Return bundled/cached data immediately and merge online updates in the
  // background so opening search never waits up to 3s for BFF round trips.
  if (base && typeof navigator !== "undefined" && navigator.onLine) {
    const refresh = <T,>(path: string) =>
      withRequestDeadline(
        (signal) => readJson<T>(`${base}${path}`, signal),
        ONLINE_REFRESH_DEADLINE_MS,
      );
    void Promise.allSettled([
      refresh<LiteratureCatalog>("/api/v1/content/literature"),
      refresh<{ items: unknown[] }>("/api/v1/content/sauh"),
      refresh<SuaraSejatiFeed>("/api/v1/content/suara-sejati"),
    ]).then((online) => {
      const freshLiterature =
        online[0]?.status === "fulfilled"
          ? LiteratureCatalogSchema.safeParse(online[0].value)
          : undefined;
      const freshSauh =
        online[1]?.status === "fulfilled" &&
        Array.isArray(online[1].value.items)
          ? online[1].value.items.flatMap((item) => {
              const parsed = SauhPostSchema.safeParse(item);
              return parsed.success ? [parsed.data] : [];
            })
          : undefined;
      const freshSuara =
        online[2]?.status === "fulfilled"
          ? SuaraSejatiFeedSchema.safeParse(online[2].value)
          : undefined;
      if (
        !freshLiterature?.success &&
        !freshSauh?.length &&
        !freshSuara?.success
      ) {
        return;
      }
      const merged = createIndex(
        hymns,
        freshLiterature?.success ? freshLiterature.data : literature,
        faith,
        freshSauh ?? sauh,
        freshSuara?.success ? freshSuara.data : suara,
      );
      indexPromise = Promise.resolve(merged);
      emitIndexUpdate(merged);
    });
  }
  return baseline;
}

function ensureIndex() {
  if (latestIndexEntries) return Promise.resolve(latestIndexEntries);
  indexPromise ??= loadSearchIndex().catch((error) => {
    indexPromise = undefined;
    throw error;
  });
  return indexPromise;
}

const resultIcons: Record<SearchKind, IconName> = {
  hymn: "music",
  literature: "file",
  faith: "faith",
  sauh: "book",
  suara: "heart",
  bible: "bible",
};

export function GlobalSearch({
  locale,
  open,
  onClose,
  returnFocusRef,
  layerRef,
}: {
  locale: Locale;
  open: boolean;
  onClose: (restoreFocus?: boolean) => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
  layerRef?: RefObject<HTMLDivElement | null>;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">(
    "idle",
  );
  const [entries, setEntries] = useState<SearchEntry[]>([]);
  const [bibleEntries, setBibleEntries] = useState<BibleSearchEntry[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const bibleClientRef = useRef<BibleSearchClient | undefined>(undefined);
  const bibleSequenceRef = useRef(0);
  const deferredQuery = useDeferredValue(query);

  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const suppressRestoreFocusRef = useRef(false);

  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const opener = openerRef.current;
        openerRef.current = null;
        if (suppressRestoreFocusRef.current) {
          suppressRestoreFocusRef.current = false;
          return;
        }
        window.requestAnimationFrame(() => {
          const active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            active !== document.body &&
            active.closest('[role="dialog"], [aria-modal="true"]')
          ) {
            return;
          }
          if (opener?.isConnected) {
            opener.focus({ preventScroll: true });
          }
        });
      }
      return;
    }
    wasOpenRef.current = true;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      openerRef.current = active;
    }
    let cancelled = false;
    setQuery("");
    setStatus("loading");
    const onIndexUpdate = (nextEntries: SearchEntry[]) => {
      if (cancelled) return;
      setEntries(nextEntries);
      setStatus("ready");
    };
    indexListeners.add(onIndexUpdate);
    void ensureIndex()
      .then((value) => {
        if (cancelled) return;
        setEntries(value);
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
    const timer = window.setTimeout(() => inputRef.current?.focus(), 40);
    return () => {
      cancelled = true;
      indexListeners.delete(onIndexUpdate);
      window.clearTimeout(timer);
    };
  }, [open]);

  useEffect(() => {
    let cancelled = false;
    const onAssetsChanged = () => {
      latestIndexEntries = undefined;
      indexPromise = undefined;
      if (!open) return;
      setStatus("loading");
      void ensureIndex()
        .then((value) => {
          if (cancelled) return;
          setEntries(value);
          setStatus("ready");
        })
        .catch(() => {
          if (!cancelled) setStatus("error");
        });
    };
    window.addEventListener("gys-distributed-assets-change", onAssetsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(
        "gys-distributed-assets-change",
        onAssetsChanged,
      );
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter(
        (element) =>
          !element.hidden &&
          element.getClientRects().length > 0 &&
          element.getAttribute("aria-hidden") !== "true",
      );
      if (!focusable.length) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (
        !event.shiftKey &&
        (active === last || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  // The Bible index is heavy, so it is loaded on demand and searched through
  // the same worker-backed client as the Bible screen. A stale search result
  // (query changed, modal closed, or a newer request superseded this one) is
  // discarded before it can reach the result list.
  useEffect(() => {
    const normalized = deferredQuery.trim();
    if (!open || normalized.length < 2) {
      setBibleEntries([]);
      return;
    }
    let cancelled = false;
    const sequence = ++bibleSequenceRef.current;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const pack = await loadBiblePack();
          if (cancelled || sequence !== bibleSequenceRef.current) return;
          const client =
            bibleClientRef.current ??
            new BibleSearchClient(pack.verses, undefined, bibleBookNames(pack));
          bibleClientRef.current = client;
          const verses = await client.search(normalized);
          if (cancelled || sequence !== bibleSequenceRef.current) return;
          setBibleEntries(bibleVerseEntries(pack, verses, readSavedVersion()));
        } catch (error: unknown) {
          if (!cancelled) recordDiagnostic("warn", "search.bible", error);
        }
      })();
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [deferredQuery, open]);

  useEffect(
    () => () => {
      bibleSequenceRef.current += 1;
      bibleClientRef.current?.dispose();
      bibleClientRef.current = undefined;
    },
    [],
  );

  const results = useMemo(() => {
    const normalized = deferredQuery.trim().toLowerCase();
    if (normalized.length < 2) return [];
    return entries
      .filter((entry) => entry.searchTextLower.includes(normalized))
      .slice(0, 30);
  }, [deferredQuery, entries]);

  // Curated title matches stay first; verse-level Bible matches are appended
  // so the existing hymn-first navigation contract keeps its behavior.
  const mergedResults = useMemo(
    () => (bibleEntries.length ? [...results, ...bibleEntries] : results),
    [results, bibleEntries],
  );

  const searchStatus = useMemo(() => {
    if (status === "loading") return translate(locale, "search.loading");
    if (status !== "ready") return "";
    const normalized = deferredQuery.trim();
    // Keep the polite live region mounted with a real sentence: assistive
    // technology needs a stable node, and an empty one is invisible.
    if (normalized.length < 2) {
      return "";
    }
    if (!mergedResults.length) {
      return translate(locale, "search.empty", { query: normalized });
    }
    return translate(locale, "search.resultCount", {
      count: mergedResults.length.toLocaleString(locale),
      query: normalized,
    });
  }, [deferredQuery, locale, mergedResults.length, status]);

  const submit = (event: FormEvent<HTMLFormElement>) => event.preventDefault();
  const openResult = (entry: SearchEntry | BibleSearchEntry) => {
    suppressRestoreFocusRef.current = true;
    onClose(false);
    if (entry.href) navigate(entry.href);
  };

  return (
    <div
      ref={layerRef}
      className="search-backdrop"
      data-menu-open={open}
      inert={!open}
      aria-hidden={!open}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="global-search"
        role="dialog"
        aria-modal="true"
        aria-labelledby="global-search-title"
        aria-busy={status === "loading"}
      >
        <div className="global-search-heading">
          <div>
            <h2 id="global-search-title">
              {translate(locale, "search.title")}
            </h2>
          </div>
          <button
            className="icon-button global-search-close"
            type="button"
            onClick={() => {
              onClose();
              returnFocusRef?.current?.focus({ preventScroll: true });
            }}
            aria-label={translate(locale, "search.close")}
            title={`${translate(locale, "search.close")} (Esc)`}
          >
            <Icon name="cancel" size={20} />
          </button>
        </div>
        <form
          onSubmit={(event) => {
            submit(event);
            const first = mergedResults[0];
            if (first) openResult(first);
          }}
          role="search"
          className="global-search-form"
        >
          <label className="sr-only" htmlFor="global-search-input">
            {translate(locale, "search.label")}
          </label>
          <Icon name="search" size={18} className="global-search-input-icon" />
          <input
            ref={inputRef}
            type="search"
            id="global-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              const buttons =
                dialogRef.current?.querySelectorAll<HTMLButtonElement>(
                  ".global-search-result",
                );
              if (!buttons?.length) return;
              event.preventDefault();
              const target =
                event.key === "ArrowDown"
                  ? buttons[0]
                  : buttons[buttons.length - 1];
              target?.focus();
            }}
            placeholder={translate(locale, "search.placeholder")}
            autoComplete="off"
          />
        </form>
        <p
          id="global-search-status"
          className={`global-search-status${searchStatus ? "" : " sr-only"}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {searchStatus}
        </p>
        {status === "error" && (
          <div
            id="global-search-error"
            className="global-search-status is-error"
            role="alert"
            aria-live="assertive"
            aria-atomic="true"
          >
            <strong>{translate(locale, "search.errorTitle")}</strong>
            <span>{translate(locale, "search.error")}</span>
            <button
              className="quiet-button"
              type="button"
              onClick={() => {
                setStatus("loading");
                void ensureIndex()
                  .then((value) => {
                    setEntries(value);
                    setStatus("ready");
                  })
                  .catch(() => setStatus("error"));
              }}
            >
              {translate(locale, "search.reload")}
            </button>
          </div>
        )}
        {mergedResults.length > 0 && (
          <ul
            className="global-search-results"
            aria-label={translate(locale, "search.results")}
          >
            {mergedResults.map((entry, idx) => (
              <li key={`${entry.kind}-${entry.id}`}>
                <button
                  type="button"
                  className="global-search-result"
                  data-kind={entry.kind}
                  onClick={() => openResult(entry)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowDown" && event.key !== "ArrowUp")
                      return;
                    const buttons =
                      dialogRef.current?.querySelectorAll<HTMLButtonElement>(
                        ".global-search-result",
                      );
                    if (!buttons?.length) return;
                    event.preventDefault();
                    if (event.key === "ArrowDown") {
                      const next = buttons[idx + 1] ?? buttons[0];
                      next?.focus();
                    } else if (idx === 0) {
                      inputRef.current?.focus();
                    } else {
                      buttons[idx - 1]?.focus();
                    }
                  }}
                >
                  <span className="search-result-mark" aria-hidden="true">
                    <Icon name={resultIcons[entry.kind]} size={18} />
                  </span>
                  <span>
                    <strong>
                      {entry.kind === "faith"
                        ? translate(locale, "faith.topic", {
                            number: entry.id.split("-").at(-1) ?? "",
                          })
                        : entry.title}
                    </strong>
                    <small>
                      {entry.kind === "hymn"
                        ? `${translate(locale, "nav.kidung")} · ${entry.detail}`
                        : entry.kind === "literature"
                          ? `${translate(locale, "literature.title")} · ${
                              Object.hasOwn(
                                literatureCategoryLabels,
                                entry.detail,
                              )
                                ? literatureCategoryLabel(
                                    locale,
                                    entry.detail as LiteratureCategory | "all",
                                  )
                                : entry.detail
                            }`
                          : entry.detail}
                    </small>
                  </span>
                  <Icon name="chevronRight" size={18} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
