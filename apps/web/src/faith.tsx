import { PdfReader as FaithPdfReader } from "./pdf-reader-loader.js";
import { transitionReader } from "./reader-transition.js";
import { LoadingProgress } from "./loading-progress.js";
import {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "react-router-dom";
import { translate, type Locale } from "./i18n.js";
import { Icon } from "./icons.js";
import { isTauriShell } from "./native-platform.js";
import { bffPdfUrl } from "./pdf-source.js";
import { installReadingZoom } from "./reading-zoom.js";
import {
  getCachedFaithPack,
  loadFaithPack,
  type FaithPack,
  type FaithItem,
} from "./faith-payloads.js";

import { rememberDialogOpener, useDialogFocus } from "./dialog-focus.js";

type FaithPdfProgress = {
  page: number;
  totalPages: number;
  percent: number;
  lastOpenedAt: string;
};

/**
 * “Baca lebih lanjut” opens the matching TJC Dasar Kepercayaan doctrine PDF
 * (sumber resmi tjc.org), dirender dengan viewer PDF yang sama seperti
 * Literatur — bukan teks mentah.
 */
const DK_READ_MORE = new Map<string, { pdf: string; source: string }>([
  [
    "1",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Yesus-Kristus.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-yesus-kristus/",
    },
  ],
  [
    "2",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Alkitab.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-alkitab/",
    },
  ],
  [
    "3",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Gereja.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-gereja/",
    },
  ],
  [
    "4",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Baptisan.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-baptisan/",
    },
  ],
  [
    "5",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Roh-Kudus.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-rohkudus/",
    },
  ],
  [
    "6",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Basuh-Kaki.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-basuhkaki/",
    },
  ],
  [
    "7",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Perjamuan-Kudus.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-pk/",
    },
  ],
  [
    "8",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Hari-Sabat.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-sabat/",
    },
  ],
  [
    "9",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Keselamatan.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-keselamatan/",
    },
  ],
  [
    "10",
    {
      pdf: "https://tjcorguploads.s3.amazonaws.com/tjcorg/wp-content/uploads/sites/43/2019/10/Kedatangan-Kristus.pdf",
      source: "https://tjc.org/id/dasar-kepercayaan/dk-kedatangan-kristus/",
    },
  ],
]);

function faithPdfUrl(sourceUrl: string): string {
  const filename = new URL(sourceUrl).pathname.split("/").at(-1)!;
  if (isTauriShell()) {
    return `https://raw.githubusercontent.com/gyspnk/GYSApp-Tauri/main/apps/web/public/assets/faith/${filename}`;
  }
  return `${import.meta.env.BASE_URL}assets/faith/${filename}`;
}

const PDF_PROGRESS_PREFIX = "gys-faith-pdf-";

function readFaithPdfProgress(number: string): FaithPdfProgress | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(`${PDF_PROGRESS_PREFIX}${number}`);
    if (!raw) return undefined;
    const value: unknown = JSON.parse(raw);
    if (
      value &&
      typeof value === "object" &&
      typeof (value as { page?: unknown }).page === "number" &&
      typeof (value as { totalPages?: unknown }).totalPages === "number" &&
      typeof (value as { percent?: unknown }).percent === "number"
    ) {
      const progress = value as FaithPdfProgress;
      return progress.percent > 0 && progress.page > 0 ? progress : undefined;
    }
  } catch {
    // ignore corrupt storage
  }
  return undefined;
}

function writeFaithPdfProgress(
  number: string,
  progress: FaithPdfProgress,
): void {
  try {
    window.localStorage.setItem(
      `${PDF_PROGRESS_PREFIX}${number}`,
      JSON.stringify(progress),
    );
  } catch {
    // ignore quota/private mode
  }
}

export function FaithPage({ locale }: { locale: Locale }) {
  const pageRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (pageRef.current) return installReadingZoom(pageRef.current);
  }, []);
  const [searchParams] = useSearchParams();
  const [pack, setPack] = useState<FaithPack | undefined>(getCachedFaithPack);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  // Seperti Alkitab: tidak ada seleksi otomatis — user memilih sendiri.
  const [selected, setSelected] = useState<string>(
    () => searchParams.get("item") ?? "",
  );
  const [isModalClosing, setIsModalClosing] = useState(false);
  const [notePopupOpen, setNotePopupOpen] = useState(false);
  const [isNoteClosing, setIsNoteClosing] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteRevision, setNoteRevision] = useState(0);
  const [notice, setNotice] = useState("");
  const [pdfRead, setPdfRead] = useState<
    { number: string; title: string; url: string } | undefined
  >(undefined);
  const [pdfProgress, setPdfProgress] = useState<FaithPdfProgress | undefined>(
    undefined,
  );
  const pdfDialogRef = useRef<HTMLDivElement | null>(null);
  const pdfOpenerRef = useRef<HTMLElement | null>(null);
  const faithModalRef = useRef<HTMLDivElement | null>(null);
  const faithOpenerRef = useRef<HTMLElement | null>(null);
  const noteDialogRef = useRef<HTMLDivElement | null>(null);
  const noteOpenerRef = useRef<HTMLElement | null>(null);
  const pdfSourcesRef = useRef<HTMLDetailsElement | null>(null);
  const modalCloseTimerRef = useRef<number | undefined>(undefined);
  const noteCloseTimerRef = useRef<number | undefined>(undefined);
  const flashTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!pdfRead) return;
    const onPointerDown = (event: PointerEvent) => {
      const details = pdfSourcesRef.current;
      if (!details?.open) return;
      if (event.target instanceof Node && !details.contains(event.target)) {
        details.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const details = pdfSourcesRef.current;
      if (!details?.open) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      details.querySelector<HTMLElement>("summary")?.focus({
        preventScroll: true,
      });
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pdfRead]);

  useEffect(() => {
    return () => {
      if (modalCloseTimerRef.current !== undefined) {
        window.clearTimeout(modalCloseTimerRef.current);
      }
      if (noteCloseTimerRef.current !== undefined) {
        window.clearTimeout(noteCloseTimerRef.current);
      }
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  const closeModal = () => {
    if (isModalClosing) return;
    if (modalCloseTimerRef.current !== undefined) {
      window.clearTimeout(modalCloseTimerRef.current);
      modalCloseTimerRef.current = undefined;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setSelected("");
      setIsModalClosing(false);
      return;
    }
    setIsModalClosing(true);
    modalCloseTimerRef.current = window.setTimeout(() => {
      setSelected("");
      setIsModalClosing(false);
      modalCloseTimerRef.current = undefined;
    }, 200);
  };

  const closeNote = () => {
    if (isNoteClosing) return;
    if (noteCloseTimerRef.current !== undefined) {
      window.clearTimeout(noteCloseTimerRef.current);
      noteCloseTimerRef.current = undefined;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setNotePopupOpen(false);
      setIsNoteClosing(false);
      return;
    }
    setIsNoteClosing(true);
    noteCloseTimerRef.current = window.setTimeout(() => {
      setNotePopupOpen(false);
      setIsNoteClosing(false);
      noteCloseTimerRef.current = undefined;
    }, 200);
  };

  useEffect(() => {
    let active = true;
    void loadFaithPack()
      .then((data) => {
        if (active) setPack(data);
      })
      .catch(() => {
        if (active) setPack({ faith: [] });
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  const group =
    pack?.faith.find(
      (candidate) => candidate.language === locale.toUpperCase(),
    ) ?? pack?.faith[0];
  const items = group?.content ?? [];
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return items.filter(
      (item) =>
        !normalized ||
        `${item.number} ${item.text}`.toLocaleLowerCase().includes(normalized),
    );
  }, [items, query]);
  const active = items.find((item) => item.number === selected);
  // A layer on top owns modality. Leaving aria-modal on the sheet underneath
  // would announce two modal dialogs at once.
  const sheetCovered = Boolean(pdfRead) || notePopupOpen;
  // The PDF position belongs to the sheet, next to the button that resumes it:
  // in the row it competed with the statement for the reader's attention.
  const activeProgress = active
    ? readFaithPdfProgress(active.number)
    : undefined;

  const noteKey = (number: string) => `gys-faith-note-${number}`;
  const readNote = (number: string) => {
    try {
      return localStorage.getItem(noteKey(number)) ?? "";
    } catch {
      return "";
    }
  };
  const savedNotes = useMemo(
    () =>
      items
        .map((item) => ({
          item,
          text: readNote(item.number),
        }))
        .filter((entry) => Boolean(entry.text.trim())),
    [items, noteRevision],
  );
  const hasNote = (number: string) => Boolean(readNote(number).trim());

  // Klik pokok yang sama lagi → deselect (persis pola ayat di Alkitab).
  const toggleSelected = (number: string) => {
    setSelected((current) => (current === number ? "" : number));
  };

  const flash = (message: string) => {
    setNotice(message);
    if (flashTimerRef.current !== undefined) {
      window.clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = window.setTimeout(() => {
      setNotice("");
      flashTimerRef.current = undefined;
    }, 2400);
  };
  const share = async () => {
    if (!active) return;
    const title = group?.title ?? translate(locale, "nav.iman");
    const text = `${title} ${active.number}\n${active.text}`;
    try {
      if (navigator.share) await navigator.share({ title, text });
      else {
        await navigator.clipboard?.writeText(text);
        flash(translate(locale, "faith.shareDone"));
      }
    } catch {
      flash(translate(locale, "faith.shareCancelled"));
    }
  };
  const copySection = async () => {
    if (!active) return;
    await navigator.clipboard?.writeText(
      `${group?.title ?? translate(locale, "nav.iman")} ${active.number}\n${active.text}`,
    );
    flash(translate(locale, "faith.copyDone"));
  };

  const openNote = () => {
    if (!active) return;
    setNoteDraft(readNote(active.number));
    setNotePopupOpen(true);
  };
  const saveNote = () => {
    if (!active) return;
    try {
      localStorage.setItem(noteKey(active.number), noteDraft.trim());
    } catch {
      // Storage may be unavailable or full.
    }
    setNoteRevision((revision) => revision + 1);
    flash(translate(locale, "faith.noteSaved"));
    closeNote();
  };
  const deleteNote = (number: string) => {
    try {
      localStorage.removeItem(noteKey(number));
    } catch {
      // Storage may be unavailable.
    }
    setNoteRevision((revision) => revision + 1);
    if (active?.number === number) setNoteDraft("");
  };
  const openOtherNote = (number: string) => {
    setSelected(number);
    const item = items.find((candidate) => candidate.number === number);
    setNoteDraft(readNote(number));
    if (item) setNotePopupOpen(true);
  };

  const openFaithPdf = (item: FaithItem, trigger?: HTMLElement | null) => {
    const entry = DK_READ_MORE.get(item.number);
    if (!entry) return;
    rememberDialogOpener(pdfOpenerRef, trigger);
    transitionReader(() => {
      setPdfProgress(readFaithPdfProgress(item.number));
      setPdfRead({
        number: item.number,
        title: translate(locale, "faith.pdfTitle", {
          title: entry.pdf
            .split("/")
            .at(-1)!
            .replace(/\.pdf$/i, "")
            .replaceAll("-", " "),
        }),
        url: entry.pdf,
      });
    });
  };
  const openReadMore = (trigger?: HTMLElement | null) => {
    // The sheet stays underneath the reader, so its own trigger remains the
    // place to return to when the reader closes.
    if (active) openFaithPdf(active, trigger);
  };
  const closeReadMore = () => {
    transitionReader(() => {
      setPdfRead(undefined);
      setPdfProgress(undefined);
    });
  };

  useDialogFocus({
    open: Boolean(pdfRead),
    dialogRef: pdfDialogRef,
    openerRef: pdfOpenerRef,
    onClose: closeReadMore,
    initialFocusSelector: ".faith-pdf-close",
  });
  // The belief sheet and its note editor are dialogs too: Escape has to close
  // them and focus has to return to the row, exactly as the PDF reader does.
  // Only the topmost sheet stays armed so one Escape closes one layer.
  useDialogFocus({
    open: Boolean(active) && !notePopupOpen,
    present: Boolean(active),
    dialogRef: faithModalRef,
    openerRef: faithOpenerRef,
    onClose: closeModal,
    initialFocusSelector: ".faith-selection-close",
  });
  useDialogFocus({
    open: notePopupOpen,
    dialogRef: noteDialogRef,
    openerRef: noteOpenerRef,
    onClose: closeNote,
    initialFocusSelector: ".bible-notes-close",
  });

  const onPageChange = (page: number, totalPages: number) => {
    if (!pdfRead || totalPages < 1) return;
    const next: FaithPdfProgress = {
      page,
      totalPages,
      percent: Math.max(
        0,
        Math.min(100, Math.round((page / totalPages) * 100)),
      ),
      lastOpenedAt: new Date().toISOString(),
    };
    writeFaithPdfProgress(pdfRead.number, next);
    setPdfProgress(next);
  };

  return (
    <div
      className="page faith-page"
      ref={pageRef}
      inert={notePopupOpen ? true : undefined}
    >
      {/* No hero header: the owner asked for the creed to open straight into
          its search field and rows, so the title stays for screen readers. */}
      <h1 className="sr-only">
        {group?.title ?? translate(locale, "nav.iman")}
      </h1>
      {!pack && (
        <div className="loading-panel" role="status">
          <LoadingProgress label={translate(locale, "faith.loading")} />
        </div>
      )}
      {pack && !group && (
        <div className="error-panel" role="alert">
          <strong>{translate(locale, "faith.unavailable")}</strong>
          <span>{translate(locale, "common.errorBody")}</span>
          <button
            className="primary-button"
            type="button"
            onClick={() => {
              setPack(undefined);
              setAttempt((value) => value + 1);
            }}
          >
            {translate(locale, "home.retry")}
          </button>
        </div>
      )}
      {group && (
        <section className="faith-stack" aria-label={group.title}>
          <div className="faith-search-bar" role="search">
            <Icon name="search" size={18} className="faith-search-icon" />
            <input
              ref={searchRef}
              id="faith-query"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={translate(locale, "faith.searchPlaceholder")}
              aria-label={translate(locale, "faith.search")}
            />
            {query && (
              <button
                className="faith-search-clear"
                type="button"
                aria-label={translate(locale, "faith.clearSearch")}
                title={translate(locale, "faith.clearSearch")}
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <Icon name="cancel" size={16} />
              </button>
            )}
          </div>
          {query.trim() !== "" && (
            <p className="faith-result-count" role="status">
              {translate(locale, "faith.resultCount", {
                count: filtered.length,
                total: items.length,
              })}
            </p>
          )}
          {filtered.length === 0 && (
            <div className="faith-empty">
              <p>{translate(locale, "faith.empty")}</p>
              <button
                className="secondary-button"
                type="button"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                {translate(locale, "faith.clearSearch")}
              </button>
            </div>
          )}
          <div
            className="faith-rows"
            role="list"
            aria-label={translate(locale, "faith.list")}
          >
            {filtered.map((item, index) => {
              const isActive = item.number === active?.number;
              const note = hasNote(item.number);
              return (
                <div
                  className="faith-row-item"
                  role="listitem"
                  style={{ "--row-index": Math.min(index, 9) } as CSSProperties}
                  key={item.number}
                >
                  {/* The whole row is the one action: it opens the topic sheet,
                      which holds the PDF entry point. The number and statement
                      are inside the button, so the tap target covers both. */}
                  <button
                    className={`faith-row${isActive ? " is-selected" : ""}`}
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={isActive}
                    aria-label={translate(locale, "faith.noteLabel", {
                      number: item.number,
                    })}
                    onClick={() => toggleSelected(item.number)}
                  >
                    <span className="faith-number" aria-hidden="true">
                      {item.number.padStart(2, "0")}
                    </span>
                    <span className="faith-row-copy">
                      <span className="faith-statement">{item.text}</span>
                      {note && (
                        <span className="faith-row-status">
                          <span className="faith-row-note">
                            <Icon name="bookmark" size={14} />
                            {translate(locale, "faith.hasNote")}
                          </span>
                        </span>
                      )}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>

          {active &&
            createPortal(
              <div
                ref={faithModalRef}
                className={`faith-modal-backdrop${isModalClosing ? " is-closing" : ""}`}
                role="dialog"
                aria-modal={sheetCovered ? undefined : "true"}
                aria-label={translate(locale, "faith.topic", {
                  number: active.number,
                })}
                onClick={closeModal}
              >
                <div
                  className="faith-modal"
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="faith-modal-header">
                    <strong>
                      {translate(locale, "faith.topic", {
                        number: active.number,
                      })}
                    </strong>
                    <button
                      className="faith-selection-close"
                      type="button"
                      aria-label={translate(locale, "faith.closeTopic")}
                      onClick={closeModal}
                    >
                      ×
                    </button>
                  </div>
                  <p className="faith-copy">{active.text}</p>
                  <div className="faith-modal-actions">
                    <button
                      className="quiet-button"
                      type="button"
                      onClick={() => void copySection()}
                    >
                      {translate(locale, "faith.copySection")}
                    </button>
                    {typeof navigator !== "undefined" &&
                      typeof navigator.share === "function" && (
                        <button
                          className="quiet-button"
                          type="button"
                          onClick={share}
                        >
                          {translate(locale, "faith.copyShare")}
                        </button>
                      )}
                    <button
                      className={`quiet-button${hasNote(active.number) ? " has-note" : ""}`}
                      type="button"
                      onClick={openNote}
                    >
                      {translate(locale, "faith.note")}
                      {hasNote(active.number) ? " ✓" : ""}
                    </button>
                    {DK_READ_MORE.has(active.number) && (
                      <span className="faith-read-more-wrap">
                        <button
                          className="primary-button faith-read-more"
                          type="button"
                          onPointerEnter={() =>
                            void import("./pdf.js").catch(() => undefined)
                          }
                          onFocus={() =>
                            void import("./pdf.js").catch(() => undefined)
                          }
                          onClick={(event) => openReadMore(event.currentTarget)}
                        >
                          {translate(locale, "faith.readMore")}
                        </button>
                        {activeProgress && (
                          <span className="faith-read-more-progress">
                            {translate(locale, "faith.resumeProgress", {
                              page: activeProgress.page,
                              percent: activeProgress.percent,
                            })}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                </div>
              </div>,
              document.body,
            )}
        </section>
      )}

      {notePopupOpen &&
        createPortal(
          <div
            ref={noteDialogRef}
            className={`bible-notes-backdrop faith-notes${isNoteClosing ? " is-closing" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-label={translate(locale, "faith.notesDialog")}
            onClick={closeNote}
          >
            <div
              className="bible-notes-modal"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="bible-notes-header">
                <div>
                  <strong>
                    {active
                      ? translate(locale, "faith.topic", {
                          number: active.number,
                        })
                      : translate(locale, "faith.note")}
                  </strong>
                </div>
                <span className="bible-notes-count">
                  {translate(locale, "faith.noteCount", {
                    count: savedNotes.length,
                  })}
                </span>
                <button
                  className="bible-notes-close"
                  type="button"
                  aria-label={translate(locale, "faith.closeNotes")}
                  onClick={closeNote}
                >
                  ×
                </button>
              </div>
              <div className="bible-notes-body">
                {active && (
                  <div className="bible-selection-panel">
                    <strong>{active.text.split(/[.!?]/)[0]}</strong>
                    <label className="bible-note-field">
                      <span>{translate(locale, "faith.note")}</span>
                      <textarea
                        value={noteDraft}
                        rows={4}
                        onChange={(event) => setNoteDraft(event.target.value)}
                        placeholder={translate(locale, "faith.notePlaceholder")}
                      />
                    </label>
                    <div className="faith-note-actions">
                      <button
                        className="primary-button"
                        type="button"
                        onClick={saveNote}
                      >
                        {translate(locale, "faith.saveNote")}
                      </button>
                      {noteDraft.trim() && (
                        <button
                          className="text-button"
                          type="button"
                          onClick={() => {
                            setNoteDraft("");
                            deleteNote(active.number);
                          }}
                        >
                          {translate(locale, "faith.deleteNote")}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="bible-notes-section-label">
                  <span>{translate(locale, "faith.savedNotes")}</span>
                </div>
                {savedNotes.length > 0 ? (
                  <div className="bible-notes-list">
                    {savedNotes.map((entry) => (
                      <div className="bible-notes-item" key={entry.item.number}>
                        <button
                          className="bible-notes-item-open"
                          type="button"
                          onClick={() => openOtherNote(entry.item.number)}
                        >
                          <strong>
                            {translate(locale, "faith.topic", {
                              number: entry.item.number,
                            })}{" "}
                            · {entry.item.text.split(/[.!?]/)[0]}
                          </strong>
                          <span>{entry.text}</span>
                        </button>
                        <button
                          className="bible-notes-item-delete"
                          type="button"
                          aria-label={translate(
                            locale,
                            "faith.deleteNoteLabel",
                            {
                              number: entry.item.number,
                            },
                          )}
                          onClick={() => deleteNote(entry.item.number)}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="bible-side-empty">
                    {translate(locale, "faith.noNotes")}
                  </p>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {pdfRead &&
        createPortal(
          <div
            className="faith-pdf-backdrop"
            ref={pdfDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={pdfRead.title}
            onClick={closeReadMore}
          >
            <div
              className="faith-pdf-overlay"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="faith-pdf-head">
                <div className="faith-pdf-title">
                  <strong>{pdfRead.title}</strong>
                </div>
                {pdfProgress && (
                  <span className="faith-pdf-stats sr-only">
                    {translate(locale, "faith.pdfStats", {
                      page: pdfProgress.page,
                      totalPages: pdfProgress.totalPages,
                      percent: pdfProgress.percent,
                      date: new Date(
                        pdfProgress.lastOpenedAt,
                      ).toLocaleDateString(locale),
                    })}
                  </span>
                )}
                <div className="faith-pdf-head-actions">
                  <details ref={pdfSourcesRef} className="faith-pdf-sources">
                    <summary
                      aria-label={translate(locale, "faith.openOfficialSource")}
                    >
                      <Icon name="more" size={20} />
                    </summary>
                    <div className="faith-pdf-source-menu">
                      {" "}
                      <a
                        className="quiet-button"
                        href={pdfRead.url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {translate(locale, "faith.pdfOfficial")}
                      </a>
                      {DK_READ_MORE.get(pdfRead.number)?.source && (
                        <a
                          className="quiet-button"
                          href={DK_READ_MORE.get(pdfRead.number)?.source}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {translate(locale, "faith.openOfficialSource")}
                        </a>
                      )}
                    </div>
                  </details>
                  <button
                    className="bible-notes-close faith-pdf-close"
                    type="button"
                    aria-label={translate(locale, "faith.closeReading")}
                    title={translate(locale, "faith.closeReading")}
                    onClick={closeReadMore}
                  >
                    <Icon name="cross" size={20} />
                  </button>
                </div>
              </div>
              <progress
                className="faith-pdf-progress"
                value={pdfProgress?.percent ?? 0}
                max={100}
                aria-label={translate(locale, "faith.progressLabel", {
                  percent: pdfProgress?.percent ?? 0,
                })}
              />
              <div className="faith-pdf-body">
                <Suspense
                  fallback={
                    <div className="loading-panel" role="status">
                      <LoadingProgress
                        label={translate(locale, "faith.loadingPdfViewer")}
                      />
                    </div>
                  }
                >
                  <FaithPdfReader
                    src={faithPdfUrl(pdfRead.url)}
                    {...(isTauriShell()
                      ? { fallbackSrc: bffPdfUrl(pdfRead.url) }
                      : {})}
                    initialPage={pdfProgress?.page ?? 1}
                    locale={locale}
                    title={pdfRead.title}
                    progressKey={`faith:dk-${pdfRead.number}`}
                    onPageChange={onPageChange}
                  />
                </Suspense>
              </div>
            </div>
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
