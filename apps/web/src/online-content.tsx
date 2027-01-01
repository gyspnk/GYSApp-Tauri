import type { CSSProperties } from "react";
import { LoadingProgress } from "./loading-progress.js";
import { Icon } from "./icons.js";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useParams } from "react-router-dom";
import type { SauhPost, SuaraSejatiPost } from "@gys/contracts";
import { prefersSmallImages } from "./network-hints.js";
import { translate, type Locale } from "./i18n.js";
import {
  fetchSauh,
  getCachedSauh,
  selectTodaySauh,
  subscribeSauh,
} from "./sauh.js";
import { fetchSuara, getCachedSuara, subscribeSuara } from "./suara.js";
import { Select } from "./select.js";
import { sortSuaraPosts, type SuaraSort } from "./suara-sort.js";
import { fetchOnlineArticle, getCachedArticle } from "./online-article.js";
import { recordDiagnostic } from "./diagnostics.js";
import { LazyImage } from "./lazy-image.js";
import { ArticleProgress } from "./article-progress.js";

function Paragraphs({ text }: { text: string }) {
  return (
    <div className="online-article-body">
      {text
        .split(/\n+/)
        .map((paragraph) => paragraph.trim())
        .filter(Boolean)
        .map((paragraph, index) => (
          <p key={`${index}-${paragraph.slice(0, 16)}`}>{paragraph}</p>
        ))}
    </div>
  );
}

function isSuaraByline(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > 180) return false;
  if (/^["“'‘]/.test(trimmed) && /["”'’]$/.test(trimmed)) {
    return /Gereja|Sdr\.|Sdri\.|Jemaat|cabang/i.test(trimmed);
  }
  return /Gereja.*cabang|Sdr\.|Sdri\./i.test(trimmed) && trimmed.length < 140;
}

export function stripQuotationMarks(text: string): string {
  return text
    .trim()
    .replace(/^["“'‘]+/, "")
    .replace(/["”'’]+$/, "")
    .trim();
}

function renderSuaraInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const verseRe = /(\([^)]*\d+:\d+[^)]*\))/g;
  const parts = text.split(verseRe);
  let key = 0;
  for (const part of parts) {
    if (!part) continue;
    if (/^\([^)]*\d+:\d+[^)]*\)$/.test(part)) {
      nodes.push(
        <span key={`v-${key++}`} className="suara-verse-ref">
          {part}
        </span>,
      );
      continue;
    }
    const quoteRe = /(“[^”]*”|"[^"]*"|‘[^’]*’|'[^']*')/g;
    const quoteParts = part.split(quoteRe);
    for (const q of quoteParts) {
      if (!q) continue;
      if (/^(“[^”]*”|"[^"]*"|‘[^’]*’|'[^']*')$/.test(q)) {
        nodes.push(
          <em key={`q-${key++}`} className="suara-quote">
            {q}
          </em>,
        );
      } else {
        nodes.push(q);
      }
    }
  }
  return nodes;
}

function SuaraParagraphs({ text }: { text: string }) {
  const paragraphs = text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return null;
  const first = paragraphs[0] ?? "";
  const hasByline = isSuaraByline(first);
  const bodyParas = hasByline ? paragraphs.slice(1) : paragraphs;
  return (
    <div className="online-article-body suara-article-body">
      {hasByline && (
        <p className="online-article-byline">{stripQuotationMarks(first)}</p>
      )}
      {bodyParas.map((paragraph, index) => (
        <p key={`${index}-${paragraph.slice(0, 16)}`}>
          {renderSuaraInline(paragraph)}
        </p>
      ))}
    </div>
  );
}

function estimateReadMinutes(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 190));
}

const ARTICLE_FONT_SCALE_KEY = "gys-article-font-scale";

function readArticleFontScale(): number {
  if (typeof window === "undefined") return 1;
  try {
    const parsed = Number(window.localStorage.getItem(ARTICLE_FONT_SCALE_KEY));
    if (Number.isFinite(parsed) && parsed >= 0.85 && parsed <= 1.4) {
      return Number(parsed.toFixed(2));
    }
  } catch {
    // ignore storage errors
  }
  return 1;
}

function writeArticleFontScale(scale: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ARTICLE_FONT_SCALE_KEY, String(scale));
  } catch {
    // ignore storage errors
  }
}

function useArticleFontScale(): [number, (next: number) => void] {
  const [scale, setScale] = useState<number>(readArticleFontScale);
  const update = useCallback((next: number) => {
    const clamped = Math.min(1.4, Math.max(0.85, Number(next.toFixed(2))));
    setScale(clamped);
    writeArticleFontScale(clamped);
  }, []);
  return [scale, update];
}

function toolbarLabels(locale: Locale) {
  if (locale === "en") {
    return {
      group: "Text size",
      smaller: "Decrease text size",
      larger: "Increase text size",
      reset: "Reset text size",
      copy: "Copy link",
      copied: "Link copied",
      minUnit: "min",
    };
  }
  if (locale === "zh") {
    return {
      group: "字体大小",
      smaller: "缩小字体",
      larger: "放大字体",
      reset: "重置字体大小",
      copy: "复制链接",
      copied: "已复制链接",
      minUnit: "分钟",
    };
  }
  return {
    group: "Ukuran teks",
    smaller: "Perkecil teks",
    larger: "Perbesar teks",
    reset: "Kembalikan ukuran teks normal",
    copy: "Salin tautan",
    copied: "Tautan disalin",
    minUnit: "mnt",
  };
}

function ArticleReaderToolbar({
  locale,
  backTo,
  backLabel,
  fontScale,
  onFontScaleChange,
  readMinutes,
  shareUrl,
}: {
  locale: Locale;
  backTo: string;
  backLabel: string;
  fontScale: number;
  onFontScaleChange: (next: number) => void;
  readMinutes?: number | undefined;
  shareUrl?: string | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const labels = toolbarLabels(locale);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyLink = () => {
    if (!shareUrl || typeof navigator === "undefined" || !navigator.clipboard)
      return;
    void navigator.clipboard
      .writeText(shareUrl)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== undefined) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopied(false);
          timerRef.current = undefined;
        }, 1800);
      })
      .catch(() => undefined);
  };
  return (
    <div className="detail-back reader-utility-bar">
      <Link className="reader-back-pill" to={backTo}>
        <Icon name="chevronLeft" size={16} />
        <span>{backLabel}</span>
      </Link>
      <div className="reader-utility-controls">
        {readMinutes !== undefined && (
          <span className="reader-time-pill">
            ~{readMinutes} {labels.minUnit}
          </span>
        )}
        <div
          className="reader-font-stepper"
          role="group"
          aria-label={labels.group}
        >
          <button
            type="button"
            className="icon-button reader-tool-btn"
            aria-label={labels.smaller}
            title={labels.smaller}
            disabled={fontScale <= 0.85}
            onClick={() => onFontScaleChange(fontScale - 0.1)}
          >
            <Icon name="textDecrease" size={16} />
          </button>
          <button
            type="button"
            className="reader-font-scale-btn"
            aria-label={labels.reset}
            title={labels.reset}
            disabled={fontScale === 1}
            onClick={() => onFontScaleChange(1)}
          >
            {Math.round(fontScale * 100)}%
          </button>
          <button
            type="button"
            className="icon-button reader-tool-btn"
            aria-label={labels.larger}
            title={labels.larger}
            disabled={fontScale >= 1.4}
            onClick={() => onFontScaleChange(fontScale + 0.1)}
          >
            <Icon name="textIncrease" size={16} />
          </button>
        </div>
        {shareUrl && (
          <button
            type="button"
            className="icon-button reader-tool-btn"
            aria-label={copied ? labels.copied : labels.copy}
            title={copied ? labels.copied : labels.copy}
            onClick={copyLink}
          >
            <Icon name={copied ? "checkCircle" : "copy"} size={16} />
          </button>
        )}
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {copied ? labels.copied : ""}
      </span>
      {copied && (
        <div className="toast" role="status">
          {labels.copied}
        </div>
      )}
    </div>
  );
}

function SourceLink({ href, label }: { href: string; label: string }) {
  return (
    <a className="quiet-button" href={href} target="_blank" rel="noreferrer">
      {label}
    </a>
  );
}

export function SauhPage({ locale }: { locale: Locale }) {
  const [fontScale, setFontScale] = useArticleFontScale();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; post: SauhPost }
    | { status: "empty" }
    | { status: "error"; message: string }
  >(() => {
    const cached = getCachedSauh();
    const [post] = cached ? selectTodaySauh(cached) : [];
    return post ? { status: "ready", post } : { status: "loading" };
  });

  const load = useCallback((signal?: AbortSignal) => {
    const cached = getCachedSauh();
    const [cachedPost] = cached ? selectTodaySauh(cached) : [];
    if (!cachedPost) setState({ status: "loading" });
    void fetchSauh(signal)
      .then(([post]) => {
        if (signal?.aborted) return;
        if (!post) {
          setState({ status: "empty" });
          return;
        }
        setState({ status: "ready", post });
      })
      .catch((error: unknown) => {
        if (signal?.aborted) return;
        recordDiagnostic("warn", "content.sauh", error);
        setState({
          status: "error",
          message:
            error instanceof Error
              ? error.message
              : "Sauh Bagi Jiwa belum tersedia",
        });
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    const unsubscribe = subscribeSauh((items) => {
      const [post] = selectTodaySauh(items);
      setState(post ? { status: "ready", post } : { status: "empty" });
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [load]);

  return (
    <div className="page online-content-page sauh-page" data-testid="sauh-page">
      <ArticleReaderToolbar
        locale={locale}
        backTo="/"
        backLabel={translate(locale, "sauh.backHomePlain")}
        fontScale={fontScale}
        onFontScaleChange={setFontScale}
        readMinutes={
          state.status === "ready"
            ? estimateReadMinutes(
                `${state.post.verse ?? ""} ${state.post.body}`,
              )
            : undefined
        }
        shareUrl={state.status === "ready" ? state.post.url : undefined}
      />
      {state.status !== "ready" && <h1>{translate(locale, "sauh.title")}</h1>}
      {state.status === "ready" && (
        <ArticleProgress
          key={`${state.post.id}:${state.post.updatedAt}`}
          id={`article:sauh:${state.post.id}`}
          resourceVersion={state.post.updatedAt}
          locale={locale}
        />
      )}
      <article
        className={`online-article-card editorial-reader-card sauh-article${state.status === "ready" ? " has-image" : ""}`}
        data-sauh-status={state.status}
        style={{ "--article-font-scale": fontScale } as CSSProperties}
      >
        {state.status === "loading" && (
          <div className="sauh-inline-loading" role="status" aria-live="polite">
            <LoadingProgress label={translate(locale, "sauh.loadingTitle")} />
            <span className="sr-only">
              {translate(locale, "sauh.loadingBody")}
            </span>
          </div>
        )}
        {(state.status === "empty" || state.status === "error") && (
          <div
            className="sauh-inline-error"
            role={state.status === "error" ? "alert" : "status"}
          >
            <strong>{translate(locale, "sauh.unavailableTitle")}</strong>
            <span>{translate(locale, "sauh.unavailableBody")}</span>
            <div className="detail-actions">
              <button
                className="quiet-button"
                type="button"
                onClick={() => load()}
              >
                {translate(locale, "sauh.retry")}
              </button>
              <a
                className="quiet-button"
                href="https://tjc.org/id/category/sauh-bagi-jiwa/"
                target="_blank"
                rel="noopener noreferrer"
              >
                {translate(locale, "sauh.officialSource")}
              </a>
            </div>
          </div>
        )}
        {state.status === "ready" && (
          <>
            <p className="date-line">
              {translate(locale, "sauh.title")} ·{" "}
              {translate(locale, "sauh.today")}
            </p>
            <h1>{state.post.title}</h1>
            <LazyImage
              locale={locale}
              className="online-article-image"
              wrapperClassName="sauh-article-image-wrap"
              src={state.post.imageUrl}
              imageSrcSet={state.post.imageSrcSet}
              sizes="(min-width: 960px) 900px, (min-width: 600px) 512px, calc(100vw - 26px)"
              preferSmall={prefersSmallImages()}
              fallbackTitle={state.post.title}
              fallbackCategory={translate(
                locale,
                "literature.category.renungan",
              )}
              alt={translate(locale, "sauh.imageAlt", {
                title: state.post.title,
              })}
              loading="eager"
              fetchPriority="high"
            />
            {state.post.reference && (
              <p className="online-article-reference">{state.post.reference}</p>
            )}
            {state.post.verse && <blockquote>“{state.post.verse}”</blockquote>}
            <Paragraphs text={state.post.body} />
            <div className="detail-actions">
              <SourceLink
                href={state.post.url}
                label={translate(locale, "sauh.officialSource")}
              />
              <Link className="quiet-button" to="/">
                {translate(locale, "sauh.backHomePlain")}
              </Link>
            </div>
          </>
        )}
      </article>
    </div>
  );
}

export function SuaraPage({ locale }: { locale: Locale }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SuaraSort>("recent");
  const [visibleCount, setVisibleCount] = useState(18);
  const searchRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; posts: SuaraSejatiPost[] }
    | { status: "error" }
  >(() => {
    const cached = getCachedSuara();
    return cached && cached.length
      ? { status: "ready", posts: cached }
      : { status: "loading" };
  });
  const load = (signal?: AbortSignal) => {
    const cached = getCachedSuara();
    if (!cached || !cached.length) setState({ status: "loading" });
    void fetchSuara(signal)
      .then((posts) => {
        if (!signal?.aborted) setState({ status: "ready", posts });
      })
      .catch(() => {
        if (!signal?.aborted) setState({ status: "error" });
      });
  };
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, []);
  useEffect(
    () =>
      subscribeSuara((posts) => {
        if (posts.length) setState({ status: "ready", posts });
      }),
    [],
  );
  const deferredQuery = useDeferredValue(query);
  const normalizedQuery = deferredQuery.trim().toLocaleLowerCase(locale);
  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale === "id" ? "id-ID" : locale, {
        day: "numeric",
        month: "short",
        year: "numeric",
      }),
    [locale],
  );
  const visiblePosts = useMemo(() => {
    if (state.status !== "ready") return [];
    const filtered = normalizedQuery
      ? state.posts.filter((post) =>
          `${post.title} ${post.excerpt}`
            .toLocaleLowerCase(locale)
            .includes(normalizedQuery),
        )
      : state.posts;
    return sortSuaraPosts(filtered, sort);
  }, [locale, normalizedQuery, sort, state]);
  const pagedPosts = useMemo(
    () => visiblePosts.slice(0, visibleCount),
    [visibleCount, visiblePosts],
  );
  useEffect(() => {
    setVisibleCount(18);
  }, [normalizedQuery, sort]);
  return (
    <div
      className="page online-content-page suara-page"
      data-testid="suara-page"
    >
      <section className="page-intro">
        {/* No back link: Literatur and Iman are reached the same way and open
            straight on their title, so a breadcrumb here pushed this heading
            48 px lower than its siblings. Beranda stays in the navigation. */}
        <h1>{translate(locale, "suara.title")}</h1>
      </section>
      {state.status === "ready" && state.posts.length > 0 && (
        <section
          className="catalog-search"
          aria-label={translate(locale, "catalog.searchSuara")}
        >
          <div className="suara-toolbar">
            <label className="search-field">
              <span className="sr-only">
                {translate(locale, "catalog.searchSuara")}
              </span>
              <Icon name="search" size={18} />
              <input
                type="search"
                ref={searchRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={translate(locale, "catalog.searchPlaceholder")}
              />
            </label>
            <Select
              value={sort}
              onChange={setSort}
              label={translate(locale, "suara.sortLabel")}
              options={[
                {
                  value: "recent",
                  label: translate(locale, "suara.sortRecent"),
                },
                {
                  value: "oldest",
                  label: translate(locale, "suara.sortOldest"),
                },
                {
                  value: "title",
                  label: translate(locale, "suara.sortTitle"),
                },
              ]}
            />
          </div>
          <div className="catalog-filter-status">
            <span role="status">
              {translate(locale, "catalog.resultCount", {
                count: visiblePosts.length,
              })}
            </span>
            {query && (
              <button
                className="quiet-button"
                type="button"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                {translate(locale, "catalog.reset")}
              </button>
            )}
          </div>
          {visiblePosts.length === 0 && (
            <div className="empty-state">
              <strong>{translate(locale, "suara.searchEmptyTitle")}</strong>
              <span>{translate(locale, "suara.searchEmptyBody")}</span>
              <button
                className="quiet-button"
                type="button"
                onClick={() => setQuery("")}
              >
                {translate(locale, "catalog.resetEmpty")}
              </button>
            </div>
          )}
        </section>
      )}
      {state.status === "loading" && (
        <div className="loading-panel" role="status">
          <LoadingProgress label={translate(locale, "suara.loading")} />
        </div>
      )}
      {state.status === "error" && (
        <div className="error-panel" role="alert">
          <strong>{translate(locale, "suara.errorTitle")}</strong>
          <span>{translate(locale, "suara.errorBody")}</span>
          <button className="quiet-button" type="button" onClick={() => load()}>
            {translate(locale, "suara.retry")}
          </button>
        </div>
      )}
      {state.status === "ready" && state.posts.length === 0 && (
        <div className="empty-panel" role="status">
          <strong>{translate(locale, "suara.emptyTitle")}</strong>
          <span>{translate(locale, "suara.emptyBody")}</span>
          <button className="quiet-button" type="button" onClick={() => load()}>
            {translate(locale, "suara.retry")}
          </button>
        </div>
      )}
      {state.status === "ready" && state.posts.length > 0 && (
        <>
          <div className="suara-library-grid">
            {pagedPosts.map((post, index) => (
              <Link
                className="suara-library-item"
                key={post.id}
                style={
                  {
                    "--row-index": Math.min(index, 11),
                  } as CSSProperties
                }
                to={`/suara/${encodeURIComponent(post.id)}`}
              >
                <div className="suara-card-media">
                  <LazyImage
                    locale={locale}
                    className="suara-thumb-img"
                    wrapperClassName="suara-library-thumb"
                    src={post.imageUrl}
                    fallbackTitle={post.title}
                    fallbackCategoryKey="kesaksian"
                    fallbackCategory={translate(locale, "home.testimony")}
                    alt={translate(locale, "suara.coverAlt", {
                      title: post.title,
                    })}
                    loading={index < 4 ? "eager" : "lazy"}
                    fetchPriority={index === 0 ? "high" : "auto"}
                  />
                  <div className="suara-media-overlay" />
                </div>
                <div className="suara-card-content">
                  <span className="suara-date">
                    {dateFormatter.format(new Date(post.publishedAt))}
                  </span>
                  <strong>{post.title}</strong>
                  <small>{post.excerpt}</small>
                </div>
              </Link>
            ))}
          </div>
          {visibleCount < visiblePosts.length && (
            <button
              className="secondary-button literature-more"
              type="button"
              onClick={() => setVisibleCount((count) => count + 18)}
            >
              {translate(locale, "literature.loadMore", {
                count: Math.min(18, visiblePosts.length - visibleCount),
              })}
            </button>
          )}
        </>
      )}
    </div>
  );
}

type SuaraState =
  | { status: "loading" }
  | {
      status: "ready";
      post: SuaraSejatiPost;
      body?: string;
      previewOnly?: boolean;
      contentPending?: boolean;
    }
  | { status: "missing" }
  | { status: "error"; post?: SuaraSejatiPost; message: string };

export function SuaraDetailPage({ locale }: { locale: Locale }) {
  const { postId } = useParams();
  const [fontScale, setFontScale] = useArticleFontScale();
  const [state, setState] = useState<SuaraState>(() => {
    const post = getCachedSuara()?.find((item) => item.id === postId);
    const article = post && getCachedArticle(post.url);
    return post
      ? {
          status: "ready",
          post,
          body: article?.body ?? post.excerpt,
          contentPending: !article,
        }
      : { status: "loading" };
  });

  const load = () => {
    const controller = new AbortController();
    if (!getCachedSuara()?.some((item) => item.id === postId))
      setState({ status: "loading" });
    void (async () => {
      const posts = await fetchSuara(controller.signal);
      let post = posts.find((item) => item.id === postId);
      if (!post) {
        if (!controller.signal.aborted) setState({ status: "missing" });
        return;
      }
      if (controller.signal.aborted) return;
      const cached = getCachedArticle(post.url);
      setState({
        status: "ready",
        post,
        body: cached?.body ?? post.excerpt,
        contentPending: !cached,
      });
      try {
        const article = await fetchOnlineArticle(post.url, controller.signal);
        if (controller.signal.aborted) return;
        post = getCachedSuara()?.find((item) => item.id === postId) ?? post;
        setState({ status: "ready", post, body: article.body });
      } catch (error) {
        if (controller.signal.aborted) return;
        recordDiagnostic("warn", "content.article", error);
        post = getCachedSuara()?.find((item) => item.id === postId) ?? post;
        if (post.excerpt) {
          setState({
            status: "ready",
            post,
            body: post.excerpt,
            previewOnly: true,
          });
        } else {
          setState({
            status: "error",
            post,
            message:
              error instanceof Error
                ? error.message
                : "Artikel belum dapat dimuat di aplikasi",
          });
        }
      }
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      recordDiagnostic("error", "content.feed", error);
      setState({
        status: "error",
        message:
          error instanceof Error
            ? error.message
            : "Suara Sejati belum tersedia",
      });
    });
    return () => controller.abort();
  };

  useEffect(load, [postId]);
  useEffect(
    () =>
      subscribeSuara((posts) =>
        setState((current) => {
          if (current.status !== "ready") return current;
          const post = posts.find((item) => item.id === current.post.id);
          return post
            ? {
                ...current,
                post,
                ...(current.previewOnly ? { body: post.excerpt } : {}),
              }
            : current;
        }),
      ),
    [],
  );

  return (
    <div
      className="page online-content-page suara-detail-page"
      data-testid="suara-detail-page"
    >
      {state.status !== "missing" && (
        <ArticleReaderToolbar
          locale={locale}
          backTo="/suara"
          backLabel={translate(locale, "suara.backCollection")}
          fontScale={fontScale}
          onFontScaleChange={setFontScale}
          readMinutes={
            state.status === "ready"
              ? estimateReadMinutes(state.body ?? state.post.excerpt)
              : undefined
          }
          shareUrl={state.status === "ready" ? state.post.url : undefined}
        />
      )}
      {(state.status === "loading" || state.status === "error") && (
        <h1 className="sr-only">{translate(locale, "suara.title")}</h1>
      )}
      {state.status === "loading" && (
        <div className="loading-panel" role="status">
          <LoadingProgress label={translate(locale, "suara.detailLoading")} />
        </div>
      )}
      {state.status === "missing" && (
        <section
          className="route-recovery"
          role="status"
          aria-live="polite"
          aria-labelledby="suara-detail-missing-title"
        >
          <div className="route-recovery-mark" aria-hidden="true">
            <Icon name="faith" size={25} />
          </div>
          <h1 id="suara-detail-missing-title">
            {translate(locale, "suara.detailNotFound")}
          </h1>
          <p>{translate(locale, "suara.detailNotFoundBody")}</p>
          <Link className="primary-button" to="/suara">
            {translate(locale, "suara.backCollection")}
          </Link>
        </section>
      )}
      {state.status === "error" && (
        <div className="error-panel" role="alert">
          <strong>
            {state.post?.title ?? translate(locale, "suara.detailErrorTitle")}
          </strong>
          <span>{translate(locale, "suara.detailErrorBody")}</span>
          {state.post && <Paragraphs text={state.post.excerpt} />}
          {state.post && (
            <SourceLink
              href={state.post.url}
              label={translate(locale, "suara.officialSource")}
            />
          )}
          <button
            className="quiet-button"
            type="button"
            onClick={() => {
              void load();
            }}
          >
            {translate(locale, "suara.detailRetry")}
          </button>
        </div>
      )}
      {state.status === "ready" && (
        <ArticleProgress
          key={`${state.post.id}:${state.post.publishedAt}`}
          id={`article:suara:${state.post.id}`}
          resourceVersion={state.post.publishedAt}
          locale={locale}
          ready={!state.contentPending}
        />
      )}
      {state.status === "ready" && (
        <article
          className="online-article-card editorial-reader-card suara-article-card"
          data-preview={state.previewOnly ? "true" : undefined}
          style={{ "--article-font-scale": fontScale } as CSSProperties}
        >
          <p className="date-line">
            {translate(locale, "suara.title")} ·{" "}
            {new Date(state.post.publishedAt).toLocaleDateString(locale)}
          </p>
          <h1>{state.post.title}</h1>
          <LazyImage
            locale={locale}
            className="online-article-image"
            wrapperClassName="suara-article-image-wrap"
            src={state.post.imageUrl}
            fallbackTitle={state.post.title}
            fallbackCategoryKey="kesaksian"
            fallbackCategory={translate(locale, "home.testimony")}
            alt={translate(locale, "suara.detailCoverAlt", {
              title: state.post.title,
            })}
            loading="eager"
            fetchPriority="high"
          />
          {state.previewOnly && (
            <aside className="reader-preview-note" role="status">
              <p>{translate(locale, "suara.previewOnly")}</p>
              <button className="quiet-button" type="button" onClick={load}>
                {translate(locale, "suara.detailRetry")}
              </button>
            </aside>
          )}
          {state.contentPending && (
            <LoadingProgress label={translate(locale, "suara.loading")} />
          )}
          <SuaraParagraphs text={state.body ?? state.post.excerpt} />
          <div className="detail-actions">
            <SourceLink
              href={state.post.url}
              label={translate(locale, "suara.officialSource")}
            />
            <Link className="quiet-button" to="/suara">
              {translate(locale, "suara.backCollection")}
            </Link>
          </div>
        </article>
      )}
    </div>
  );
}
