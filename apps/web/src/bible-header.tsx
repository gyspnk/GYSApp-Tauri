import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { translate, type Locale } from "./i18n.js";
import { midiPlayer } from "./midi-player.js";
import { speechPlayer } from "./speech-player.js";
import { playMidiPlaylistItem } from "./midi-queue.js";
import { getMidiPlaylist, subscribeMidiPlaylist } from "./midi-playlist.js";

function isSpeechEnginePreference(
  value: string,
): value is "auto" | "edge" | "local" {
  return value === "auto" || value === "edge" || value === "local";
}
import {
  getCustomEdgeEndpoint,
  isEdgeSpeechConfigured,
  setCustomEdgeEndpoint,
} from "./edge-speech.js";
import { recordDiagnostic } from "./diagnostics.js";
import { Select } from "./select.js";
import { Icon } from "./icons.js";
import { useBibleHeaderState } from "./bible-header-store.js";
import { useMenuPresence } from "./use-menu-presence.js";
import { useDialogFocus } from "./dialog-focus.js";
import { createSnapshotSelector } from "./snapshot-selector.js";

const readMidiHeaderState = createSnapshotSelector(
  midiPlayer.snapshot,
  ({ status, songId }) => ({ status, songId }),
);
const readSpeechHeaderState = createSnapshotSelector(
  speechPlayer.snapshot,
  ({
    playerOpen,
    engine,
    voices,
    edgeVoices,
    voiceId,
    rate,
    pitch,
    volume,
  }) => ({
    playerOpen,
    engine,
    voices,
    edgeVoices,
    voiceId,
    rate,
    pitch,
    volume,
  }),
);

export function BibleHeader({
  locale,
  setLocale,
  pathname,
}: {
  locale: Locale;
  setLocale: (value: Locale) => void;
  pathname: string;
}) {
  const isBibleRoute = pathname === "/bible";
  const location = useLocation();
  const bibleHeader = useBibleHeaderState();
  const [hamburgerOpen, setHamburgerOpen] = useState(false);
  const hamburgerRef = useRef<HTMLDivElement>(null);
  const hamburgerBtnRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerPresent = useMenuPresence(hamburgerOpen, drawerRef);
  useDialogFocus({
    open: hamburgerOpen,
    present: drawerPresent,
    dialogRef: drawerRef,
    openerRef: hamburgerBtnRef,
    onClose: () => setHamburgerOpen(false),
    initialFocusSelector: ".hamburger-drawer-close",
  });
  const speechControlsRef = useRef<HTMLDivElement>(null);
  const speechControlsPresent = useMenuPresence(
    Boolean(bibleHeader?.speechControlsOpen),
    speechControlsRef,
  );
  const shouldOpenAudioSettings =
    isBibleRoute &&
    new URLSearchParams(location.search).get("settings") === "audio";

  const midiSnapshot = useSyncExternalStore(
    midiPlayer.subscribe,
    readMidiHeaderState,
    readMidiHeaderState,
  );
  const midiPlaylist = useSyncExternalStore(
    subscribeMidiPlaylist,
    getMidiPlaylist,
    getMidiPlaylist,
  );
  const isMidiPlaying = midiSnapshot.status === "playing";
  const queuedMidiItem =
    midiPlaylist.items[midiPlaylist.currentIndex] ?? midiPlaylist.items[0];

  const speechSnapshot = useSyncExternalStore(
    speechPlayer.subscribe,
    readSpeechHeaderState,
    readSpeechHeaderState,
  );

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        hamburgerRef.current &&
        !hamburgerRef.current.contains(target) &&
        !drawerRef.current?.contains(target)
      ) {
        setHamburgerOpen(false);
      }
    };
    if (hamburgerOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [hamburgerOpen]);

  useEffect(() => {
    if (shouldOpenAudioSettings && bibleHeader) setHamburgerOpen(true);
  }, [bibleHeader, shouldOpenAudioSettings]);

  const handleToggleMidi = () => {
    if (isMidiPlaying) {
      void midiPlayer.pause().catch(() => undefined);
    } else if (midiSnapshot.songId) {
      void midiPlayer.play().catch(() => undefined);
    } else if (queuedMidiItem) {
      void playMidiPlaylistItem(queuedMidiItem.songId).catch((error) =>
        recordDiagnostic("warn", "midi.header-play", error),
      );
    }
  };

  return (
    <header className="topbar is-reader-context">
      <div className="reader-context-bar">
        <div className="reader-context-left">
          {isBibleRoute && bibleHeader?.active ? (
            <>
              <button
                className="reader-context-book-picker quick-nav-handle"
                type="button"
                onClick={(event) =>
                  bibleHeader.onOpenPicker(event.currentTarget)
                }
                onPointerDown={bibleHeader.startQuickNav}
                onKeyDown={bibleHeader.quickNavKeyDown}
                aria-label={translate(locale, "bible.bookPickerAria")}
                title={translate(locale, "bible.pickBookChapter")}
              >
                <Icon name="book" size={16} />
                <strong className="picker-book-title">
                  {bibleHeader.bookName} {bibleHeader.chapter}
                </strong>
                <span className="picker-chevron">
                  <Icon name="chevronDown" size={12} />
                </span>
              </button>

              <div className="reader-version-select-wrap">
                <Select
                  value={bibleHeader.versionCode}
                  onChange={bibleHeader.onSelectVersion}
                  className="topbar-select reader-context-select version-select"
                  label={translate(
                    locale,
                    bibleHeader.splitView
                      ? "bible.versionOne"
                      : "bible.version",
                  )}
                  options={bibleHeader.versionOptions}
                />
                {bibleHeader.splitView &&
                  bibleHeader.secondaryVersionCode &&
                  bibleHeader.onSelectSecondaryVersion && (
                    <Select
                      value={bibleHeader.secondaryVersionCode}
                      onChange={bibleHeader.onSelectSecondaryVersion}
                      className="topbar-select reader-context-select version-select secondary-version-select"
                      label={translate(locale, "bible.versionTwo")}
                      options={bibleHeader.versionOptions}
                    />
                  )}
              </div>
            </>
          ) : (
            /* The bar paints its controls on the first frame, before the pack
               has published a book: the owner saw "Bacaan / Alkitab" text
               appear and then get replaced by the buttons. The same shapes
               render disabled instead, so nothing moves when the data lands. */
            <>
              <button
                className="reader-context-book-picker quick-nav-handle"
                type="button"
                disabled
                aria-hidden="true"
                tabIndex={-1}
              >
                <Icon name="book" size={16} />
                <span className="picker-chevron">
                  <Icon name="chevronDown" size={12} />
                </span>
              </button>
              <div className="reader-version-select-wrap">
                <span
                  className="reader-context-select-placeholder"
                  aria-hidden="true"
                />
              </div>
            </>
          )}
        </div>

        <div className="reader-context-actions">
          {isBibleRoute && bibleHeader?.active ? (
            <>
              <button
                className="reader-context-button reader-search-btn"
                type="button"
                aria-label={translate(locale, "bible.pickerSearchTitle")}
                title={translate(locale, "bible.pickerSearchTitle")}
                onClick={(event) =>
                  bibleHeader.onOpenPicker(event.currentTarget)
                }
              >
                <Icon name="search" size={16} />
              </button>
              {bibleHeader.speechAvailable && (
                <button
                  className={`reader-context-button reader-speech-btn${bibleHeader.speaking ? " is-speaking" : ""}`}
                  type="button"
                  onClick={bibleHeader.onToggleSpeech}
                  aria-label={
                    bibleHeader.speechStatus === "paused"
                      ? translate(locale, "bible.resumeReading")
                      : bibleHeader.speechStatus === "speaking"
                        ? translate(locale, "bible.pauseReading")
                        : bibleHeader.speaking
                          ? translate(locale, "bible.stopReading")
                          : translate(locale, "bible.readAloud")
                  }
                  title={
                    bibleHeader.speechStatus === "paused"
                      ? translate(locale, "bible.resumeReading")
                      : bibleHeader.speechStatus === "speaking"
                        ? translate(locale, "bible.pauseReading")
                        : translate(
                            locale,
                            bibleHeader.speaking
                              ? "bible.stopChapter"
                              : "bible.readChapter",
                          )
                  }
                >
                  <Icon
                    name={
                      bibleHeader.speechStatus === "speaking"
                        ? "pause"
                        : bibleHeader.speechStatus === "paused"
                          ? "play"
                          : bibleHeader.speaking
                            ? "stop"
                            : "play"
                    }
                    size={16}
                  />
                </button>
              )}

              {/* Hamburger menu di paling kanan */}
              <div
                className="reader-hamburger-wrapper"
                ref={hamburgerRef}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.defaultPrevented) return;
                  event.preventDefault();
                  setHamburgerOpen(false);
                  hamburgerRef.current
                    ?.querySelector<HTMLButtonElement>(".reader-hamburger-btn")
                    ?.focus({ preventScroll: true });
                }}
              >
                <button
                  ref={hamburgerBtnRef}
                  className={`reader-context-button reader-hamburger-btn${hamburgerOpen ? " is-active" : ""}`}
                  type="button"
                  aria-expanded={hamburgerOpen}
                  aria-label={translate(locale, "bible.menu")}
                  title={translate(locale, "bible.menu")}
                  onClick={() => setHamburgerOpen((v) => !v)}
                >
                  <span className="hamburger-icon" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                </button>
                {drawerPresent &&
                  typeof document !== "undefined" &&
                  createPortal(
                    <>
                      <div
                        className="reader-hamburger-backdrop"
                        data-menu-open={hamburgerOpen}
                        onClick={() => setHamburgerOpen(false)}
                        aria-hidden="true"
                      />
                      <div
                        ref={drawerRef}
                        className="reader-hamburger-drawer"
                        data-menu-open={hamburgerOpen}
                        inert={!hamburgerOpen}
                        aria-hidden={!hamburgerOpen}
                        role="dialog"
                        aria-modal="true"
                        tabIndex={-1}
                        aria-label={translate(locale, "bible.menuTitle")}
                      >
                        <div className="hamburger-drawer-header">
                          <div className="hamburger-drawer-title">
                            <Icon name="book" size={16} />
                            <strong>
                              {translate(locale, "bible.menuTitle")}
                            </strong>
                          </div>
                          <button
                            className="hamburger-drawer-close"
                            type="button"
                            onClick={() => setHamburgerOpen(false)}
                            aria-label={translate(locale, "bible.closeMenu")}
                            title={translate(locale, "bible.closeMenu")}
                          >
                            ✕
                          </button>
                        </div>

                        <div className="hamburger-drawer-body">
                          <div className="hamburger-section">
                            <div className="hamburger-group">
                              <button
                                className="hamburger-item"
                                type="button"
                                onClick={() => {
                                  bibleHeader.onOpenNotes();
                                  setHamburgerOpen(false);
                                }}
                              >
                                <div className="hamburger-item-icon">
                                  <Icon name="bookmark" size={16} />
                                </div>
                                <div className="hamburger-item-text">
                                  <strong>
                                    {translate(locale, "bible.notes")}
                                  </strong>
                                </div>
                              </button>
                            </div>
                          </div>

                          {/* Section 1: Typography */}
                          <div className="hamburger-card">
                            <div className="hamburger-card-header">
                              <span className="hamburger-section-label">
                                {translate(locale, "bible.textSize")}
                              </span>
                            </div>
                            <div className="hamburger-typography-stepper">
                              <button
                                type="button"
                                className="typography-step-btn"
                                onClick={bibleHeader.onDecreaseFontSize}
                                disabled={
                                  bibleHeader.fontSize <=
                                  bibleHeader.minFontSize
                                }
                                aria-label={translate(
                                  locale,
                                  "common.decreaseText",
                                )}
                              >
                                <span className="step-label">A−</span>
                                <small>
                                  {translate(locale, "bible.small")}
                                </small>
                              </button>
                              <div
                                className="typography-size-indicator"
                                aria-live="polite"
                              >
                                <strong>{bibleHeader.fontSize}</strong>
                                <small>px</small>
                              </div>
                              <button
                                type="button"
                                className="typography-step-btn"
                                onClick={bibleHeader.onIncreaseFontSize}
                                disabled={
                                  bibleHeader.fontSize >=
                                  bibleHeader.maxFontSize
                                }
                                aria-label={translate(
                                  locale,
                                  "common.increaseText",
                                )}
                              >
                                <span className="step-label">A+</span>
                                <small>
                                  {translate(locale, "bible.large")}
                                </small>
                              </button>
                            </div>
                          </div>

                          {/* Section 2: Mode Tampilan */}
                          <div className="hamburger-section">
                            <span className="hamburger-section-label">
                              {translate(locale, "bible.viewMode")}
                            </span>
                            <div className="hamburger-group">
                              <button
                                className={`hamburger-item${bibleHeader.splitView ? " is-active" : ""}`}
                                type="button"
                                role="switch"
                                aria-checked={bibleHeader.splitView}
                                onClick={() => {
                                  bibleHeader.onToggleSplitView();
                                }}
                              >
                                <div className="hamburger-item-icon">
                                  <Icon name="columns" size={16} />
                                </div>
                                <div className="hamburger-item-text">
                                  <strong>
                                    {translate(locale, "bible.splitView")}
                                  </strong>
                                </div>
                                <div
                                  className={`hamburger-switch ${bibleHeader.splitView ? "is-on" : ""}`}
                                  aria-hidden="true"
                                >
                                  <span className="switch-thumb" />
                                </div>
                              </button>

                              {bibleHeader.splitView && (
                                <button
                                  className={`hamburger-item${bibleHeader.syncScroll ? " is-active" : ""}`}
                                  type="button"
                                  role="switch"
                                  aria-checked={bibleHeader.syncScroll}
                                  onClick={() =>
                                    bibleHeader.onToggleSyncScroll()
                                  }
                                >
                                  <div className="hamburger-item-icon">
                                    <Icon name="arrow" size={16} />
                                  </div>
                                  <div className="hamburger-item-text">
                                    <strong>
                                      {translate(locale, "bible.syncScroll")}
                                    </strong>
                                  </div>
                                  <div
                                    className={`hamburger-switch ${bibleHeader.syncScroll ? "is-on" : ""}`}
                                    aria-hidden="true"
                                  >
                                    <span className="switch-thumb" />
                                  </div>
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Section 3: Audio Alkitab Suara */}
                          <div className="hamburger-section">
                            <span className="hamburger-section-label">
                              {translate(locale, "bible.audioBible")}
                            </span>
                            <div className="hamburger-group">
                              <button
                                className={`hamburger-item${speechSnapshot.playerOpen || bibleHeader.speaking ? " is-active" : ""}`}
                                type="button"
                                disabled={!bibleHeader.speechAvailable}
                                onClick={() => {
                                  bibleHeader.onToggleSpeech();
                                  setHamburgerOpen(false);
                                }}
                              >
                                <div className="hamburger-item-icon">
                                  <Icon
                                    name={
                                      speechSnapshot.playerOpen ||
                                      bibleHeader.speaking
                                        ? "bible"
                                        : "play"
                                    }
                                    size={16}
                                  />
                                </div>
                                <div className="hamburger-item-text">
                                  <strong>
                                    {translate(locale, "bible.audioPlayer")}
                                  </strong>
                                </div>
                                <span
                                  className={`hamburger-badge ${speechSnapshot.playerOpen || bibleHeader.speaking ? "is-playing" : ""}`}
                                >
                                  {speechSnapshot.playerOpen ||
                                  bibleHeader.speaking
                                    ? translate(locale, "bible.active")
                                    : translate(
                                        locale,
                                        "bible.showAudioPlayer",
                                      )}
                                </span>
                              </button>

                              <button
                                className={`hamburger-item speech-settings-toggle${bibleHeader.speechControlsOpen ? " is-active" : ""}`}
                                type="button"
                                aria-expanded={bibleHeader.speechControlsOpen}
                                onClick={bibleHeader.onToggleSpeechControls}
                              >
                                <div className="hamburger-item-icon">
                                  <Icon name="settings" size={16} />
                                </div>
                                <div className="hamburger-item-text">
                                  <strong>
                                    {translate(locale, "bible.audioSettings")}
                                  </strong>
                                </div>
                                <div className="hamburger-expand-badge">
                                  <Icon
                                    name={
                                      bibleHeader.speechControlsOpen
                                        ? "chevronUp"
                                        : "chevronDown"
                                    }
                                    size={16}
                                  />
                                </div>
                              </button>
                            </div>

                            {/* Pengaturan Detail Alkitab Suara */}
                            {speechControlsPresent && (
                              <div
                                ref={speechControlsRef}
                                className="drawer-speech-motion"
                                data-menu-open={bibleHeader.speechControlsOpen}
                                inert={!bibleHeader.speechControlsOpen}
                                aria-hidden={!bibleHeader.speechControlsOpen}
                              >
                                <div className="drawer-speech-card">
                                  <label className="drawer-speech-row">
                                    <span>
                                      {translate(locale, "bible.engine")}
                                    </span>
                                    <select
                                      className="drawer-speech-select"
                                      value={speechSnapshot.engine}
                                      onChange={(event) => {
                                        if (
                                          isSpeechEnginePreference(
                                            event.target.value,
                                          )
                                        ) {
                                          speechPlayer.setEngine(
                                            event.target.value,
                                          );
                                        }
                                      }}
                                    >
                                      <option value="auto">
                                        {translate(locale, "bible.autoTts")}
                                      </option>
                                      <option
                                        value="edge"
                                        disabled={!isEdgeSpeechConfigured()}
                                      >
                                        {translate(
                                          locale,
                                          "bible.edgeOnlineTts",
                                        )}
                                      </option>
                                      <option value="local">
                                        {translate(locale, "bible.localTts")}
                                      </option>
                                    </select>
                                  </label>

                                  <p className="drawer-speech-link">
                                    <Link to="/lainnya?section=audio">
                                      {translate(
                                        locale,
                                        "bible.audioSettingsLink",
                                      )}
                                    </Link>
                                  </p>

                                  {import.meta.env.DEV &&
                                    speechSnapshot.engine === "edge" && (
                                      <label className="drawer-speech-row">
                                        <span className="drawer-speech-label">
                                          {translate(
                                            locale,
                                            "bible.gatewayEndpoint",
                                          )}{" "}
                                          ({translate(locale, "bible.optional")}
                                          )
                                        </span>
                                        <input
                                          type="url"
                                          className="drawer-speech-input"
                                          placeholder={translate(
                                            locale,
                                            "bible.edgeEndpointPlaceholder",
                                          )}
                                          defaultValue={getCustomEdgeEndpoint()}
                                          onBlur={(e) => {
                                            setCustomEdgeEndpoint(
                                              e.target.value,
                                            );
                                            void speechPlayer.loadVoices();
                                          }}
                                        />
                                      </label>
                                    )}

                                  <div className="drawer-speech-row">
                                    <div className="drawer-speech-row-header">
                                      <span className="drawer-speech-label">
                                        {translate(locale, "bible.volume")}
                                      </span>
                                      <span className="drawer-speech-val">
                                        {Math.round(
                                          speechSnapshot.volume * 100,
                                        )}
                                        %
                                      </span>
                                    </div>
                                    <input
                                      type="range"
                                      className="drawer-speech-range"
                                      aria-label={translate(
                                        locale,
                                        "bible.voiceVolume",
                                      )}
                                      min="0"
                                      max="1"
                                      step="0.05"
                                      value={speechSnapshot.volume}
                                      onChange={(e) =>
                                        speechPlayer.setVolume(
                                          Number(e.target.value),
                                        )
                                      }
                                    />
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>

                          {/* Section 4: languages stay switchable here because the
                              reader has its own top bar; the theme keeps its one
                              home in Settings, so the drawer links there. */}
                          <div className="hamburger-section">
                            <span className="hamburger-section-label">
                              {translate(locale, "more.appearance")}
                            </span>
                            <div
                              className="hamburger-group"
                              style={{ padding: "12px 14px" }}
                            >
                              <Select
                                value={locale}
                                onChange={setLocale}
                                className="topbar-select"
                                label={translate(locale, "shell.language")}
                                options={[
                                  { value: "id", label: "ID" },
                                  { value: "en", label: "EN" },
                                  { value: "zh", label: "中文" },
                                ]}
                              />
                            </div>
                            <p className="drawer-speech-link">
                              <Link to="/lainnya?section=appearance">
                                {translate(
                                  locale,
                                  "bible.appearanceSettingsLink",
                                )}
                              </Link>
                            </p>
                          </div>
                        </div>
                      </div>
                    </>,
                    document.body,
                  )}
              </div>
            </>
          ) : (
            <>
              {isBibleRoute ? (
                <button
                  className="reader-context-button"
                  type="button"
                  disabled
                  aria-hidden="true"
                  tabIndex={-1}
                >
                  <Icon name="search" size={16} />
                </button>
              ) : null}
              <button
                className={`reader-context-button reader-midi-btn${isMidiPlaying ? " is-active" : ""}`}
                type="button"
                onClick={handleToggleMidi}
                aria-label={translate(locale, "bible.musicPlayer")}
                title={translate(locale, "bible.musicPlayer")}
              >
                <Icon name="music" size={16} />
              </button>
              {isBibleRoute ? (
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
              ) : null}
            </>
          )}
        </div>
      </div>
    </header>
  );
}
