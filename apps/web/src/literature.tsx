import {
  PdfReader as LiteraturePdfReader,
  preloadPdfReader,
} from "./pdf-reader-loader.js";
import { ArticleProgress, ProgressSaveNotice } from "./article-progress.js";
import { navigateSmooth } from "./route-transitions.js";
import { transitionReader } from "./reader-transition.js";
import { preloadRoute } from "./route-preload.js";
import { LoadingProgress } from "./loading-progress.js";
import {
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Link,
  useNavigate,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { createPortal } from "react-dom";
import {
  type AssetManifestItem,
  type LiteratureCategory,
  type LiteratureItem,
} from "@gys/contracts";
import { translate, type Locale } from "./i18n.js";
import { Icon } from "./icons.js";
import { Select } from "./select.js";
import { isFavorite, subscribeFavorites, toggleFavorite } from "./favorites.js";
import { assetStore } from "./asset-store.js";
import { fetchOnlineArticle, getCachedArticle } from "./online-article.js";
import { LazyImage } from "./lazy-image.js";
import { bffPdfUrl } from "./pdf-source.js";
import {
  getRecentLiteratureIds,
  isLiteratureProgressCompatible,
  isResumeLocationValid,
  literaturePagePercent,
  literatureResourceVersion,
  readLiteratureProgress,
  removeLiteratureProgress,
  saveLiteratureProgress,
  subscribeLiteratureProgress,
  type LiteratureLocation,
  type LiteratureProgress,
} from "./literature-progress.js";
import { recordDiagnostic } from "./diagnostics.js";
import { rememberDialogOpener, useDialogFocus } from "./dialog-focus.js";

import {
  getCachedIssuePdfUrl,
  resolveIssuePdfUrl,
} from "./literature-pdf-source.js";

function validateLiteraturePdf(bytes: Uint8Array): void {
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-")
    throw new Error("Downloaded resource is not a PDF");
}

const CACHED_PDF_READ_TIMEOUT = 4_000;

async function readCachedLiteraturePdf(
  asset: AssetManifestItem,
): Promise<Uint8Array | undefined> {
  const bytes = await assetStore.get(asset);
  if (!bytes) return undefined;
  try {
    validateLiteraturePdf(bytes);
    return bytes;
  } catch {
    await assetStore.remove(asset);
    return undefined;
  }
}

import { withDeadline } from "./with-deadline.js";
import { shouldAutoCachePdf } from "./pdf-auto-cache.js";
import { fetchPdfTotalBytes } from "./pdf-remote-size.js";

import {
  getCachedLiteratureCatalog,
  fetchLiteratureCatalog,
  literatureCategoryLabels,
  literatureCategoryLabel as categoryLabel,
  conciseLiteratureTitle,
} from "./literature-catalog.js";

export { fetchLiteratureCatalog, literatureCategoryLabels };

const labels = literatureCategoryLabels;
const categoryOrder: LiteratureCategory[] = [
  "kesaksian",
  "warta",
  "pelita-kecil",
  "panduan",
  "renungan",
  "buku",
  "pujian",
];
const formatKeys: Record<LiteratureItem["format"], string> = {
  article: "literature.format.article",
  issue: "literature.format.issue",
  pdf: "literature.format.pdf",
};

function formatLabel(locale: Locale, format: LiteratureItem["format"]) {
  return translate(locale, formatKeys[format]);
}

function literatureHref(item: LiteratureItem): string {
  const directRead = item.format === "pdf" || item.format === "issue";
  return `/literatur/${encodeURIComponent(item.id)}${directRead ? "?read=1" : ""}`;
}

function literatureRowAction(
  item: LiteratureItem,
  progress: LiteratureProgress | undefined,
  locale: Locale,
): string {
  if (item.format === "article")
    return translate(locale, "literature.openReading");
  if (progress?.location?.kind === "page") {
    return translate(locale, "literature.resumePage", {
      page: progress.location.page,
    });
  }
  return translate(locale, "literature.readPdf");
}

type CatalogState =
  | { status: "loading" }
  | { status: "ready"; items: LiteratureItem[] }
  | { status: "error" };

function useLiteratureCatalog() {
  const [state, setState] = useState<CatalogState>(() => {
    const items = getCachedLiteratureCatalog();
    return items ? { status: "ready", items } : { status: "loading" };
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void fetchLiteratureCatalog(controller.signal)
      .then((items) => setState({ status: "ready", items }))
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: "error" });
      });
    return () => controller.abort();
  }, [attempt]);
  return {
    state,
    retry: () => {
      setState({ status: "loading" });
      setAttempt((value) => value + 1);
    },
  };
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(locale: Locale): Intl.DateTimeFormat {
  const key = locale === "id" ? "id-ID" : locale;
  let fmt = dateFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(key, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    dateFormatters.set(key, fmt);
  }
  return fmt;
}

function dateLabel(value: string | undefined, locale: Locale) {
  if (!value) return translate(locale, "literature.dateArchived");
  try {
    return getDateFormatter(locale).format(new Date(value));
  } catch {
    return translate(locale, "literature.archiveLabel");
  }
}

function Cover({
  locale,
  item,
  compact = false,
  loading = "lazy",
  fetchPriority,
  fallbackCategory,
  coverAlt,
}: {
  locale: Locale;
  item: LiteratureItem;
  compact?: boolean;
  loading?: "eager" | "lazy";
  fetchPriority?: "high" | "low" | "auto";
  fallbackCategory?: string;
  coverAlt?: string;
}) {
  return (
    <LazyImage
      locale={locale}
      wrapperClassName={`literature-cover${compact ? " is-compact" : ""}${item.imageUrl ? "" : " is-coverless"}`}
      src={item.imageUrl}
      fallbackTitle={item.title}
      fallbackCategoryKey={item.category}
      fallbackCategory={fallbackCategory ?? labels[item.category]}
      alt={coverAlt ?? `Sampul ${item.title}`}
      loading={loading}
      fetchPriority={fetchPriority}
    />
  );
}

export function LiteraturePage({ locale }: { locale: Locale }) {
  const searchRef = useRef<HTMLInputElement>(null);
  const { state: catalogState, retry: retryCatalog } = useLiteratureCatalog();
  const items = catalogState.status === "ready" ? catalogState.items : [];
  const status = catalogState.status;
  const [category, setCategory] = useState<LiteratureCategory | "all">("all");
  const [sort, setSort] = useState<"recent" | "title">("recent");
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(40);
  const deferredQuery = useDeferredValue(query);
  const [progressRevision, setProgressRevision] = useState(0);

  useEffect(
    () =>
      subscribeLiteratureProgress(() =>
        setProgressRevision((value) => value + 1),
      ),
    [],
  );

  useEffect(() => setVisibleCount(40), [category, deferredQuery, sort]);

  const availableCategories = useMemo(
    () =>
      categoryOrder.filter((value) =>
        items.some((item) => item.category === value),
      ),
    [items],
  );
  const filtered = useMemo(() => {
    const normalized = deferredQuery.trim().toLocaleLowerCase(locale);
    return items
      .filter(
        (item) =>
          (category === "all" || item.category === category) &&
          (!normalized ||
            `${item.title} ${item.description} ${categoryLabel(locale, item.category)}`
              .toLocaleLowerCase(locale)
              .includes(normalized)),
      )
      .sort((left, right) => {
        if (sort === "title")
          return left.title.localeCompare(right.title, locale);
        return (right.publishedAt ?? right.updatedAt).localeCompare(
          left.publishedAt ?? left.updatedAt,
        );
      });
  }, [category, deferredQuery, items, locale, sort]);
  const featured = useMemo(
    () =>
      items
        .filter((item) => item.format !== "pdf")
        .sort((left, right) =>
          (right.publishedAt ?? right.updatedAt).localeCompare(
            left.publishedAt ?? left.updatedAt,
          ),
        )
        .slice(0, 6),
    [items],
  );
  const grouped = useMemo(() => {
    if (category !== "all") return [{ category, items: filtered }];
    return availableCategories
      .map((value) => ({
        category: value,
        items: filtered.filter((item) => item.category === value),
      }))
      .filter((group) => group.items.length);
  }, [availableCategories, category, filtered]);
  const visibleItems =
    category === "all" ? filtered : filtered.slice(0, visibleCount);
  const progressMap = useMemo(
    () =>
      readLiteratureProgress(
        new Map(
          items.map((item) => [
            item.id,
            literatureResourceVersion(item.publishedAt),
          ]),
        ),
      ),
    [items, progressRevision],
  );
  const recentItems = useMemo(
    () =>
      getRecentLiteratureIds(12)
        .map((id) => items.find((item) => item.id === id))
        .filter((item): item is LiteratureItem => Boolean(item)),
    [items, progressRevision],
  );

  return (
    <div className="page literature-page">
      <section className="page-intro literature-intro">
        {/* The title alone: the eyebrow repeated the navigation label, and the
            badge repeated the result count the filter row already states. */}
        <h1>{translate(locale, "literature.title")}</h1>
      </section>

      <section
        className="literature-toolbar"
        aria-label={translate(locale, "literature.filter")}
      >
        <label className="search-field">
          <span className="sr-only">
            {translate(locale, "literature.search")}
          </span>
          <Icon name="search" size={18} />
          <input
            type="search"
            ref={searchRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={translate(locale, "literature.searchPlaceholder")}
          />
        </label>
        <div
          role="group"
          className="literature-category-chips"
          aria-label={translate(locale, "literature.categoryLabel")}
        >
          {(["all", ...availableCategories] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="literature-category-chip"
              aria-pressed={category === value}
              onClick={() => setCategory(value)}
            >
              {categoryLabel(locale, value)}
            </button>
          ))}
        </div>
        <Select
          value={sort}
          onChange={setSort}
          label={translate(locale, "literature.sortLabel")}
          options={[
            {
              value: "recent",
              label: translate(locale, "literature.sortRecent"),
            },
            {
              value: "title",
              label: translate(locale, "literature.sortTitle"),
            },
          ]}
        />
      </section>

      <div className="catalog-filter-status">
        {status === "ready" && (
          <>
            <span role="status">
              {translate(locale, "catalog.resultCount", {
                count: filtered.length,
              })}
            </span>
            {(query || category !== "all") && (
              <button
                className="quiet-button"
                type="button"
                onClick={() => {
                  setQuery("");
                  setCategory("all");
                  searchRef.current?.focus();
                }}
              >
                {translate(locale, "catalog.reset")}
              </button>
            )}
          </>
        )}
      </div>
      {status === "ready" &&
        featured.length > 0 &&
        !query &&
        category === "all" && (
          <section
            className="literature-featured"
            aria-labelledby="literature-featured-title"
          >
            <div className="section-title-row">
              <h2 id="literature-featured-title">
                {translate(locale, "literature.latest")}
              </h2>
              <span>
                {translate(locale, "literature.featuredCount", {
                  count: featured.length,
                })}
              </span>
            </div>
            <div className="literature-shelf">
              {featured.map((item, index) => (
                <Link
                  className="literature-shelf-item"
                  style={{ "--row-index": Math.min(index, 7) } as CSSProperties}
                  to={literatureHref(item)}
                  onPointerEnter={() =>
                    void preloadRoute(literatureHref(item)).catch(
                      () => undefined,
                    )
                  }
                  onFocus={() =>
                    void preloadRoute(literatureHref(item)).catch(
                      () => undefined,
                    )
                  }
                  key={item.id}
                >
                  <Cover
                    locale={locale}
                    item={item}
                    compact
                    fallbackCategory={categoryLabel(locale, item.category)}
                    coverAlt={translate(locale, "home.coverAlt", {
                      title: item.title,
                    })}
                    loading={index < 3 ? "eager" : "lazy"}
                    fetchPriority={index === 0 ? "high" : "auto"}
                  />
                  <span>
                    <strong>{conciseLiteratureTitle(item.title)}</strong>
                    <small>
                      {categoryLabel(locale, item.category)} ·{" "}
                      {dateLabel(item.publishedAt, locale)}
                    </small>
                  </span>
                </Link>
              ))}
            </div>
          </section>
        )}

      {status === "ready" &&
        recentItems.length > 0 &&
        !deferredQuery &&
        category === "all" && (
          <section
            className="literature-recent"
            aria-labelledby="literature-recent-title"
          >
            <div className="section-title-row">
              <div>
                <p className="date-line">
                  {translate(locale, "literature.thisDevice")}
                </p>
                <h2 id="literature-recent-title">
                  {translate(locale, "literature.lastViewed")}
                </h2>
              </div>
              <span>
                {translate(locale, "literature.readingCount", {
                  count: recentItems.length,
                })}
              </span>
            </div>
            <div className="literature-recent-list">
              {recentItems.map((item) => {
                const entry = progressMap[item.id];
                const percent = entry?.percent ?? 0;
                return (
                  <div className="literature-recent-item" key={item.id}>
                    <Link
                      className="literature-recent-link"
                      to={literatureHref(item)}
                      onPointerEnter={() =>
                        void preloadRoute(literatureHref(item)).catch(
                          () => undefined,
                        )
                      }
                      onFocus={() =>
                        void preloadRoute(literatureHref(item)).catch(
                          () => undefined,
                        )
                      }
                    >
                      <Cover
                        locale={locale}
                        item={item}
                        compact
                        fallbackCategory={categoryLabel(locale, item.category)}
                        coverAlt={translate(locale, "home.coverAlt", {
                          title: item.title,
                        })}
                      />
                      <span>
                        <strong>{conciseLiteratureTitle(item.title)}</strong>
                        <small>
                          {percent > 0
                            ? translate(locale, "literature.percentComplete", {
                                percent,
                              })
                            : translate(locale, "literature.notStarted")}{" "}
                          ·{" "}
                          {entry?.lastOpenedAt
                            ? new Date(entry.lastOpenedAt).toLocaleDateString(
                                locale,
                              )
                            : translate(locale, "literature.justOpened")}
                        </small>
                        <progress
                          value={percent}
                          max={100}
                          aria-label={translate(
                            locale,
                            "literature.progressAria",
                            {
                              title: item.title,
                            },
                          )}
                        />
                      </span>
                      <span aria-hidden="true">›</span>
                    </Link>
                    <button
                      className="literature-recent-remove"
                      type="button"
                      aria-label={translate(locale, "literature.removeRecent", {
                        title: item.title,
                      })}
                      title={translate(locale, "literature.removeFromRecent")}
                      onClick={() => {
                        removeLiteratureProgress(item.id);
                        setProgressRevision((r) => r + 1);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

      {status === "loading" && (
        <>
          {/* Reserve the shelf so the sections below it do not jump when the
              catalogue lands. Only while the catalogue is actually loading:
              a failed load paints its own card, and a skeleton above it made
              the page look busy while the reader waited for it to finish. */}
          <section
            className="literature-featured is-loading"
            aria-hidden="true"
          >
            <div className="section-title-row">
              <div>
                <p className="date-line">
                  {translate(locale, "literature.officialCollection")}
                </p>
                <h2>{translate(locale, "literature.latest")}</h2>
              </div>
            </div>
            <div className="literature-shelf">
              {[0, 1, 2, 3].map((index) => (
                <div className="literature-shelf-item" key={index}>
                  {/* Same boxes as a real card: the compact cover, a title
                      that reserves three lines and a meta line. Only the ink
                      is missing, so the shelf cannot change height when the
                      catalogue lands. */}
                  <span className="literature-cover is-compact literature-cover-skeleton" />
                  <span>
                    <strong>{"\u00a0"}</strong>
                    <small>{"\u00a0"}</small>
                  </span>
                </div>
              ))}
            </div>
          </section>
          <span className="sr-only" role="status">
            <LoadingProgress label={translate(locale, "literature.loading")} />
          </span>
        </>
      )}
      {status === "error" && (
        <div className="error-panel" role="alert">
          <strong>{translate(locale, "literature.errorTitle")}</strong>
          <span>{translate(locale, "common.errorBody")}</span>
          <button
            className="primary-button"
            type="button"
            onClick={retryCatalog}
          >
            {translate(locale, "home.retry")}
          </button>
        </div>
      )}
      {status === "ready" && !filtered.length && (
        <div className="empty-state">
          <strong>{translate(locale, "literature.emptyTitle")}</strong>
          <span>{translate(locale, "literature.emptyBody")}</span>
          {/* The copy tells the reader to change the keyword or the filter, so
              the card has to offer that: a dead end with instructions is worse
              than no instructions. */}
          <button
            className="quiet-button"
            type="button"
            onClick={() => {
              setQuery("");
              setCategory("all");
            }}
          >
            {translate(locale, "catalog.resetEmpty")}
          </button>
        </div>
      )}

      <div className="literature-sections">
        {grouped.map((group) => {
          const previewLimit = 9;
          const isPreviewCapped =
            category === "all" &&
            !deferredQuery.trim() &&
            group.items.length > previewLimit;
          const groupItems =
            category === "all"
              ? isPreviewCapped
                ? group.items.slice(0, previewLimit)
                : group.items
              : visibleItems;
          return (
            <section className="literature-section" key={group.category}>
              <div className="section-title-row">
                <div>
                  <p className="date-line">
                    {translate(locale, "literature.officialCollection")}
                  </p>
                  <h2>{categoryLabel(locale, group.category)}</h2>
                </div>
                <div className="literature-section-meta">
                  <span>
                    {translate(locale, "literature.itemCount", {
                      count: group.items.length,
                    })}
                  </span>
                  {isPreviewCapped && (
                    <button
                      type="button"
                      className="text-button literature-section-all"
                      onClick={() => setCategory(group.category)}
                    >
                      {categoryLabel(locale, group.category)} ›
                    </button>
                  )}
                </div>
              </div>
              <div className="literature-list">
                {groupItems.map((item, index) => (
                  <Link
                    className="literature-row"
                    style={
                      { "--row-index": Math.min(index, 11) } as CSSProperties
                    }
                    to={literatureHref(item)}
                    onPointerEnter={() =>
                      void preloadRoute(literatureHref(item)).catch(
                        () => undefined,
                      )
                    }
                    onFocus={() =>
                      void preloadRoute(literatureHref(item)).catch(
                        () => undefined,
                      )
                    }
                    key={item.id}
                  >
                    <Cover
                      locale={locale}
                      item={item}
                      fallbackCategory={categoryLabel(locale, item.category)}
                      coverAlt={translate(locale, "home.coverAlt", {
                        title: item.title,
                      })}
                    />
                    <span className="literature-copy">
                      <strong>{conciseLiteratureTitle(item.title)}</strong>
                      <small>
                        {formatLabel(locale, item.format)} ·{" "}
                        {dateLabel(item.publishedAt, locale)}
                      </small>
                      <em>
                        {literatureRowAction(
                          item,
                          progressMap[item.id],
                          locale,
                        )}
                      </em>
                    </span>
                    <span className="literature-arrow" aria-hidden="true">
                      ›
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          );
        })}
      </div>
      {category !== "all" && visibleCount < filtered.length && (
        <button
          className="secondary-button literature-more"
          type="button"
          onClick={() => setVisibleCount((count) => count + 40)}
        >
          {translate(locale, "literature.loadMore", { count: 40 })}
        </button>
      )}
    </div>
  );
}

function itemFromRoute(items: LiteratureItem[], encodedId: string | undefined) {
  if (!encodedId) return undefined;
  try {
    const id = decodeURIComponent(encodedId);
    return items.find((item) => item.id === id);
  } catch {
    return undefined;
  }
}

export function LiteratureDetailPage({ locale }: { locale: Locale }) {
  const { itemId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const directRead = searchParams.get("read") === "1";
  const directArticleRead = useLocation().pathname.endsWith("/read");
  const { state: catalogState, retry: retryCatalog } = useLiteratureCatalog();
  const item =
    catalogState.status === "ready"
      ? itemFromRoute(catalogState.items, itemId)
      : undefined;
  const [progress, setProgress] = useState<LiteratureProgress>();
  const progressRef = useRef<LiteratureProgress | undefined>(undefined);
  const [favorite, setFavorite] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState<
    "idle" | "checking" | "downloading" | "ready" | "error"
  >("idle");
  const [notice, setNotice] = useState("");
  const [readerOpen, setReaderOpen] = useState(false);
  const [pdfData, setPdfData] = useState<Uint8Array>();
  const [preparedAsset, setPreparedAsset] = useState<AssetManifestItem>();
  const readerDialogRef = useRef<HTMLDivElement | null>(null);
  const readerOpenerRef = useRef<HTMLElement | null>(null);
  const closeReader = () => {
    if (directRead) {
      transitionReader(() => navigate("/literatur"));
      return;
    }
    transitionReader(() => setReaderOpen(false));
  };
  const [articleStatus, setArticleStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [articleBody, setArticleBody] = useState<string>();
  const resourceVersion = literatureResourceVersion(item?.publishedAt);
  const [sourceAttempt, setSourceAttempt] = useState(0);
  const [issueSource, setIssueSource] = useState<{
    source: string;
    url?: string;
  }>(() => ({
    source: item?.url ?? "",
    ...(item?.format === "issue" && getCachedIssuePdfUrl(item.url)
      ? { url: getCachedIssuePdfUrl(item.url)! }
      : {}),
  }));
  const [issuePdfStatus, setIssuePdfStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  useEffect(() => {
    if (item?.format !== "issue") {
      setIssueSource({ source: "" });
      setIssuePdfStatus("idle");
      return;
    }
    let cancelled = false;
    const cached = getCachedIssuePdfUrl(item.url);
    setIssueSource({ source: item.url, ...(cached ? { url: cached } : {}) });
    setIssuePdfStatus(cached ? "ready" : "loading");
    void resolveIssuePdfUrl(item.url).then((url) => {
      if (cancelled) return;
      setIssueSource({ source: item.url, ...(url ? { url } : {}) });
      setIssuePdfStatus(url ? "ready" : "error");
    });
    return () => {
      cancelled = true;
    };
  }, [item?.id, item?.url, item?.format, sourceAttempt]);
  const actualPdfUrl =
    item?.format === "pdf"
      ? item.url
      : item?.format === "issue"
        ? issueSource.source === item.url
          ? issueSource.url
          : undefined
        : undefined;
  const isPdfItem = item?.format === "pdf" || item?.format === "issue";
  const isPdfUnavailable =
    isPdfItem &&
    item?.format === "issue" &&
    issueSource.source === item.url &&
    issuePdfStatus === "error";
  const pdfSourceUrl = actualPdfUrl ? bffPdfUrl(actualPdfUrl) : undefined;
  const pdfAsset = useMemo(
    () =>
      item && isPdfItem && actualPdfUrl
        ? {
            id: `literature-pdf:${item.id}`,
            kind: "pdf" as const,
            source: "remote" as const,
            path: pdfSourceUrl ?? actualPdfUrl,
            url: pdfSourceUrl ?? actualPdfUrl,
            version: resourceVersion,
            status: "remote" as const,
            lastUpdated: resourceVersion,
          }
        : undefined,
    [item?.id, actualPdfUrl, isPdfItem, pdfSourceUrl, resourceVersion],
  );
  const pdfAssetRef = useRef(pdfAsset);
  pdfAssetRef.current = pdfAsset;

  useEffect(() => {
    setReaderOpen(false);
    if (!item) return;
    const existing = readLiteratureProgress(
      new Map([[item.id, resourceVersion]]),
    )[item.id];
    const validExisting = isLiteratureProgressCompatible(existing, item)
      ? existing
      : undefined;
    const opened: LiteratureProgress = {
      version: 2,
      percent: validExisting?.percent ?? 0,
      updatedAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString(),
      resourceVersion,
      ...(validExisting?.location ? { location: validExisting.location } : {}),
      ...(validExisting?.furthestLocation
        ? { furthestLocation: validExisting.furthestLocation }
        : {}),
      ...(validExisting?.completed ? { completed: true } : {}),
      ...(validExisting?.downloadedAt
        ? { downloadedAt: validExisting.downloadedAt }
        : {}),
    };
    const saved = saveLiteratureProgress(item.id, opened);
    setProgress(saved);
    progressRef.current = saved;
    setFavorite(isFavorite("literature", item.id));
    setArticleStatus("idle");
    setArticleBody(undefined);
  }, [item?.id, resourceVersion]);

  // Load the viewer concurrently with issue metadata and offline storage.
  useEffect(() => {
    if (isPdfItem) void preloadPdfReader().catch(() => undefined);
  }, [isPdfItem]);

  useEffect(() => {
    let cancelled = false;
    setPdfData(undefined);
    setPreparedAsset(undefined);
    setDownloadStatus(pdfAsset ? "checking" : "idle");
    if (pdfAsset) {
      void withDeadline(
        readCachedLiteraturePdf(pdfAsset),
        CACHED_PDF_READ_TIMEOUT,
        undefined,
      )
        .catch(() => undefined)
        .then((data) => {
          if (cancelled) return;
          setPdfData(data);
          setPreparedAsset(pdfAsset);
          setDownloadStatus(data ? "ready" : "idle");
        });
    }
    return () => {
      cancelled = true;
    };
  }, [pdfAsset]);

  useEffect(() => {
    progressRef.current = progress;
  }, [progress]);

  useEffect(() => {
    return subscribeLiteratureProgress(() => {
      if (!item) return;
      const next = readLiteratureProgress(
        new Map([[item.id, resourceVersion]]),
      )[item.id];
      if (next) {
        progressRef.current = next;
        setProgress(next);
      } else {
        progressRef.current = undefined;
        setProgress(undefined);
      }
    });
  }, [item, resourceVersion]);

  useEffect(() => {
    if (!item) return;
    return subscribeFavorites(() => {
      setFavorite(isFavorite("literature", item.id));
    });
  }, [item]);

  const noticeTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(noticeTimerRef.current), []);

  const flash = (message: string) => {
    window.clearTimeout(noticeTimerRef.current);
    setNotice(message);
    noticeTimerRef.current = window.setTimeout(() => setNotice(""), 2600);
  };

  const updateProgress = useCallback(
    (percent: number, location?: LiteratureLocation, completed = false) => {
      if (!item) return;
      const current = progressRef.current;
      const now = new Date().toISOString();
      const nextLocation = location ?? current?.location;
      const next: LiteratureProgress = {
        version: 2,
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        updatedAt: now,
        lastOpenedAt: now,
        resourceVersion,
        ...(nextLocation ? { location: nextLocation } : {}),
        ...(current?.downloadedAt
          ? { downloadedAt: current.downloadedAt }
          : {}),
        ...(completed ? { completed: true } : {}),
      };
      const saved = saveLiteratureProgress(item.id, next);
      progressRef.current = saved;
      setProgress(saved);
    },
    [item, resourceVersion],
  );

  useEffect(() => {
    if (!directArticleRead || !item || item.format !== "article") return;
    const controller = new AbortController();
    const cached = getCachedArticle(item.url);
    setArticleBody(cached?.body);
    setArticleStatus(cached ? "ready" : "loading");
    void fetchOnlineArticle(item.url, controller.signal)
      .then((article) => {
        if (controller.signal.aborted) return;
        setArticleBody(article.body);
        setArticleStatus("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setArticleStatus("error");
      });
    return () => controller.abort();
  }, [directArticleRead, item?.id, item?.url, sourceAttempt]);

  const onPageChange = useCallback(
    (page: number, totalPages: number) => {
      if (!item || totalPages < 1) return;
      const percent = literaturePagePercent(page, totalPages);
      updateProgress(
        percent,
        { kind: "page", page, totalPages },
        page >= totalPages,
      );
    },
    [item, updateProgress],
  );

  const openArticle = () => {
    if (item?.format === "article")
      void navigateSmooth(
        navigate,
        `/literatur/${encodeURIComponent(item.id)}/read`,
      );
  };

  const openReader = (trigger?: HTMLElement | null) => {
    if (!isPdfItem) return;
    rememberDialogOpener(readerOpenerRef, trigger);
    transitionReader(() => setReaderOpen(true));
  };
  const showReader = isPdfItem && (readerOpen || directRead);
  useDialogFocus({
    open: showReader,
    dialogRef: readerDialogRef,
    openerRef: readerOpenerRef,
    onClose: closeReader,
    initialFocusSelector: ".literature-pdf-close",
  });

  const toggle = () => {
    if (!item) return;
    const next = toggleFavorite({
      kind: "literature",
      id: item.id,
      title: item.title,
    });
    setFavorite(next);
    flash(
      translate(
        locale,
        next ? "literature.favoriteSaved" : "literature.favoriteRemoved",
      ),
    );
  };

  const download = async () => {
    if (!item || !pdfAsset) return;
    setDownloadStatus("downloading");
    try {
      const data = await assetStore.download(
        pdfAsset,
        undefined,
        validateLiteraturePdf,
      );
      if (pdfAssetRef.current !== pdfAsset) return;
      setPdfData(data);
      const current = progressRef.current;
      const next: LiteratureProgress = {
        version: 2,
        percent: current?.percent ?? 0,
        updatedAt: current?.updatedAt ?? new Date().toISOString(),
        lastOpenedAt: new Date().toISOString(),
        resourceVersion,
        ...(current?.location ? { location: current.location } : {}),
        downloadedAt: new Date().toISOString(),
        ...(current?.completed ? { completed: true } : {}),
      };
      const saved = saveLiteratureProgress(item.id, next);
      progressRef.current = saved;
      setProgress(saved);
      setDownloadStatus("ready");
      flash(translate(locale, "literature.pdfSaved"));
    } catch {
      setDownloadStatus("error");
      flash(translate(locale, "literature.pdfSaveError"));
    }
  };

  const pdfAutoCacheStarted = useRef(false);
  // A PDF that already rendered from the network is saved in the background so
  // the next open is local (and works offline); large files and data-saver
  // links keep using the explicit download button.
  const autoCachePdf = () => {
    if (!pdfAsset || pdfAutoCacheStarted.current) return;
    const connection = (
      navigator as Navigator & {
        connection?: { saveData?: boolean; effectiveType?: string };
      }
    ).connection;
    if (
      !shouldAutoCachePdf({
        data: pdfData,
        saveData: connection?.saveData,
        effectiveType: connection?.effectiveType,
      })
    )
      return;
    pdfAutoCacheStarted.current = true;
    void (async () => {
      const bytes = await fetchPdfTotalBytes(pdfAsset.url);
      if (
        !shouldAutoCachePdf({
          data: pdfData,
          saveData: connection?.saveData,
          effectiveType: connection?.effectiveType,
          bytes,
          cachedBytes: assetStore.stats().bytes,
        })
      ) {
        pdfAutoCacheStarted.current = false;
        return;
      }
      try {
        await assetStore.download(pdfAsset, undefined, validateLiteraturePdf);
        if (pdfAssetRef.current === pdfAsset) setDownloadStatus("ready");
      } catch {
        pdfAutoCacheStarted.current = false;
      }
    })();
  };

  const resumePage =
    progress?.location?.kind === "page" &&
    isResumeLocationValid(
      progress.location,
      resourceVersion,
      undefined,
      progress.resourceVersion,
    )
      ? progress.location.page
      : 1;
  const resumeScrollRatio =
    progress?.location?.kind === "scroll" &&
    isResumeLocationValid(
      progress.location,
      resourceVersion,
      undefined,
      progress.resourceVersion,
    )
      ? progress.location.ratio
      : undefined;

  if (catalogState.status === "loading")
    return (
      <div className="page">
        <div className="loading-panel" role="status">
          <LoadingProgress
            label={translate(locale, "literature.detailLoading")}
          />
        </div>
      </div>
    );
  if (catalogState.status === "error")
    return (
      <div className="page">
        <section
          className="route-recovery"
          role="status"
          aria-live="polite"
          aria-labelledby="literature-detail-error-title"
        >
          <div className="route-recovery-mark" aria-hidden="true">
            <Icon name="book" size={25} />
          </div>
          <h1 id="literature-detail-error-title">
            {translate(locale, "literature.errorTitle")}
          </h1>
          <p>{translate(locale, "common.errorBody")}</p>
          <button
            className="primary-button"
            type="button"
            onClick={retryCatalog}
          >
            {translate(locale, "home.retry")}
          </button>
        </section>
      </div>
    );
  if (!item)
    return (
      <div className="page">
        <section
          className="route-recovery"
          role="status"
          aria-live="polite"
          aria-labelledby="literature-detail-missing-title"
        >
          <div className="route-recovery-mark" aria-hidden="true">
            <Icon name="book" size={25} />
          </div>
          <h1 id="literature-detail-missing-title">
            {translate(locale, "literature.detailNotFound")}
          </h1>
          <p>{translate(locale, "literature.detailNotFoundBody")}</p>
          <Link className="primary-button" to="/literatur">
            {translate(locale, "literature.backToCatalog")}
          </Link>
        </section>
      </div>
    );
  if (directArticleRead && item.format === "article")
    return (
      <div className="page online-content-page literature-article-page">
        <div className="detail-back">
          <Link className="text-button" to="/literatur">
            ← {translate(locale, "literature.backToLiterature")}
          </Link>
        </div>
        <ArticleProgress
          key={`${item.id}:${resourceVersion}`}
          id={item.id}
          resourceVersion={resourceVersion}
          locale={locale}
          ready={articleStatus === "ready"}
        />
        <section
          className="online-article-card literature-article-reader"
          data-testid="literature-article-reader"
          aria-label={translate(locale, "literature.articleReaderTitle", {
            title: item.title,
          })}
        >
          <h1>{item.title}</h1>
          {articleStatus === "loading" && (
            <LoadingProgress
              label={translate(locale, "literature.articleLoading")}
            />
          )}
          {articleStatus === "error" && (
            <div className="error-panel" role="alert">
              <strong>
                {translate(locale, "literature.articleErrorTitle")}
              </strong>
              <span>{translate(locale, "literature.articleErrorBody")}</span>
              <button
                type="button"
                className="quiet-button"
                onClick={() => setSourceAttempt((value) => value + 1)}
              >
                {translate(locale, "literature.retry")}
              </button>
            </div>
          )}
          {articleStatus === "ready" && (
            <article className="online-article-body">
              {articleBody
                ?.split(/\n+/)
                .map((paragraph) => paragraph.trim())
                .filter(Boolean)
                .map((paragraph, index) => (
                  <p key={index}>{paragraph}</p>
                ))}
            </article>
          )}
        </section>
      </div>
    );
  const itemCategoryLabel = categoryLabel(locale, item.category);
  const progressPercent = progress?.percent ?? 0;
  const hasResume = Boolean(progress?.location || progressPercent > 0);
  return (
    <div
      className={`page literature-detail-page${directRead && isPdfItem ? " is-direct-reader" : ""}`}
      data-testid="literature-detail"
    >
      <div className="detail-back">
        <Link className="text-button" to="/literatur">
          ← {translate(locale, "literature.backToLiterature")}
        </Link>
      </div>
      <section className="literature-detail-hero">
        <Cover
          locale={locale}
          item={item}
          fallbackCategory={itemCategoryLabel}
          loading="eager"
          fetchPriority="high"
        />
        <div className="literature-detail-copy">
          <p className="date-line">{itemCategoryLabel}</p>
          <h1>{item.title}</h1>
          {item.description && <p className="intro-copy">{item.description}</p>}
          <div className="literature-detail-meta">
            <span>{formatLabel(locale, item.format)}</span>
            <span>{dateLabel(item.publishedAt, locale)}</span>
          </div>
          <div className="detail-actions">
            {isPdfItem ? (
              <button
                className="primary-button"
                type="button"
                onPointerEnter={() =>
                  void preloadPdfReader().catch(() => undefined)
                }
                onFocus={() => void preloadPdfReader().catch(() => undefined)}
                onClick={(event) => openReader(event.currentTarget)}
              >
                {isPdfUnavailable
                  ? translate(locale, "literature.pdfUnavailable")
                  : hasResume
                    ? translate(locale, "literature.resumeReading")
                    : translate(locale, "literature.readInApp")}
              </button>
            ) : (
              <button
                className="primary-button"
                type="button"
                onClick={() => void openArticle()}
              >
                {hasResume
                  ? translate(locale, "literature.resumeReading")
                  : translate(locale, "literature.readInApp")}
              </button>
            )}
            <a
              className="quiet-button"
              href={actualPdfUrl ?? item.url}
              target="_blank"
              rel="noreferrer"
            >
              {translate(
                locale,
                isPdfItem
                  ? "literature.officialPdf"
                  : "literature.officialSource",
              )}
            </a>
            <button
              className="quiet-button"
              type="button"
              onClick={toggle}
              aria-pressed={favorite}
            >
              {translate(
                locale,
                favorite ? "literature.favorite" : "literature.saveFavorite",
              )}
            </button>
          </div>
        </div>
      </section>
      {isPdfUnavailable && (
        <div className="error-panel literature-reader-error" role="alert">
          <strong>{translate(locale, "literature.pdfUnavailableTitle")}</strong>
          <span>{translate(locale, "literature.pdfUnavailableBody")}</span>
          {/* The card used to end in a sentence, so the only way out was the
              back button in the shell. Retrying is the action it names. */}
          <button
            className="quiet-button"
            type="button"
            onClick={() => setSourceAttempt((attempt) => attempt + 1)}
          >
            {translate(locale, "pdf.retry")}
          </button>
        </div>
      )}
      <section className="literature-reading-panel">
        <div className="section-title-row">
          <div>
            <p className="date-line">
              {translate(locale, "literature.deviceSection")}
            </p>
            <h2>
              {hasResume
                ? translate(locale, "literature.resumeReading")
                : translate(locale, "literature.startReading")}
            </h2>
          </div>
          <span>{progressPercent}%</span>
        </div>
        <progress
          value={progressPercent}
          max={100}
          aria-label={translate(locale, "literature.progressAriaDetail", {
            percent: progressPercent,
          })}
        />
        <details
          className="literature-reading-tools"
          open={!directRead || !isPdfItem}
        >
          <summary>{translate(locale, "literature.manageProgress")}</summary>
          <div className="literature-progress-actions">
            {isPdfItem && (
              <button
                className="quiet-button"
                type="button"
                onClick={(event) => openReader(event.currentTarget)}
              >
                {hasResume
                  ? translate(locale, "literature.resumeFromPage", {
                      page: resumePage,
                    })
                  : translate(locale, "literature.openPdf")}
              </button>
            )}
            <button
              className="quiet-button"
              type="button"
              onClick={() => updateProgress(Math.max(1, progressPercent))}
            >
              {translate(locale, "literature.markOpened")}
            </button>
            <button
              className="quiet-button"
              type="button"
              onClick={() => updateProgress(100, progress?.location, true)}
            >
              {translate(locale, "literature.markComplete")}
            </button>
            {isPdfItem && (
              <>
                <button
                  className="quiet-button"
                  type="button"
                  onClick={() => void download()}
                  disabled={downloadStatus === "downloading"}
                >
                  {downloadStatus === "downloading"
                    ? translate(locale, "literature.downloading")
                    : downloadStatus === "ready"
                      ? translate(locale, "literature.updateOfflinePdf")
                      : translate(locale, "literature.downloadPdf")}
                </button>
                {downloadStatus === "ready" && (
                  <button
                    className="quiet-button"
                    type="button"
                    onClick={(event) => openReader(event.currentTarget)}
                  >
                    {translate(locale, "literature.openOffline")}
                  </button>
                )}
              </>
            )}
            {!isPdfItem && resumeScrollRatio !== undefined && (
              <button
                className="quiet-button"
                type="button"
                onClick={openArticle}
              >
                {translate(locale, "literature.returnToPosition", {
                  percent: Math.round(resumeScrollRatio * 100),
                })}
              </button>
            )}
          </div>
        </details>
        <ProgressSaveNotice id={item.id} locale={locale} />
        {(progress?.location?.kind === "page" ||
          Boolean(progress?.lastOpenedAt)) && (
          <small className="literature-progress-note">
            {progress?.location?.kind === "page" &&
              translate(locale, "literature.lastPage", {
                page: progress.location.page,
                totalPages: progress.location.totalPages,
              })}
            {progress?.lastOpenedAt
              ? ` ${translate(locale, "literature.lastOpened", {
                  date: new Date(progress.lastOpenedAt).toLocaleDateString(
                    locale,
                  ),
                })}`
              : null}
          </small>
        )}
      </section>
      {showReader &&
        createPortal(
          <div
            className="literature-pdf-backdrop"
            ref={readerDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={translate(locale, "literature.pdfReaderTitle", {
              title: item.title,
            })}
            onClick={closeReader}
          >
            <section
              className="literature-pdf-overlay"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="literature-reader-panel">
                <div className="section-title-row">
                  <h2>{item.title}</h2>
                  <div className="literature-pdf-head-actions">
                    <a
                      className="text-button literature-pdf-source-link"
                      href={actualPdfUrl ?? item.url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={translate(locale, "literature.officialPdf")}
                      title={translate(locale, "literature.officialPdf")}
                    >
                      <Icon name="file" size={16} />
                      <span className="sr-only">
                        {translate(locale, "literature.officialPdf")}
                      </span>
                    </a>
                    <button
                      className="text-button literature-pdf-close"
                      type="button"
                      onClick={closeReader}
                      aria-label={translate(locale, "literature.closeReader")}
                      title={translate(locale, "literature.closeReader")}
                    >
                      <Icon name="cross" size={16} />
                      <span className="sr-only">
                        {translate(locale, "literature.closeReader")}
                      </span>
                    </button>
                  </div>
                </div>
                <ProgressSaveNotice id={item.id} locale={locale} />
                {isPdfUnavailable ? (
                  <div
                    className="literature-pdf-preparing error-panel"
                    role="alert"
                  >
                    <strong>
                      {translate(locale, "literature.pdfUnavailableTitle")}
                    </strong>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => setSourceAttempt((attempt) => attempt + 1)}
                    >
                      {translate(locale, "pdf.retry")}
                    </button>
                  </div>
                ) : pdfSourceUrl && preparedAsset === pdfAsset ? (
                  <Suspense
                    fallback={
                      <div className="literature-pdf-preparing">
                        <LoadingProgress
                          label={translate(
                            locale,
                            "literature.pdfViewerLoading",
                          )}
                        />
                      </div>
                    }
                  >
                    <LiteraturePdfReader
                      src={pdfSourceUrl}
                      {...(pdfData ? { data: pdfData } : {})}
                      initialPage={resumePage}
                      locale={locale}
                      title={item.title}
                      progressKey={`literature:${item.id}:${resourceVersion}`}
                      onPageChange={onPageChange}
                      onDocumentReady={autoCachePdf}
                    />
                  </Suspense>
                ) : (
                  <div className="literature-pdf-preparing" role="status">
                    <LoadingProgress
                      label={translate(locale, "literature.preparePdf")}
                    />
                  </div>
                )}
              </div>
            </section>
          </div>,
          document.body,
        )}
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
    </div>
  );
}
