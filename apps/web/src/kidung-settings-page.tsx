import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { translate, type Locale } from "./i18n.js";
import { Select } from "./select.js";
import {
  readHymnViewerPrefs,
  setDefaultPdfLayout,
  writeHymnViewerPrefs,
  type HymnViewerPrefs,
} from "./hymn-viewer-prefs.js";
import {
  getMidiPlaylist,
  subscribeMidiPlaylist,
  updateMidiPlaylistOptions,
} from "./midi-playlist.js";
import {
  readNaturalChordPreference,
  writeNaturalChordPreference,
} from "./hymn-preferences.js";
import {
  CHORD_FILL_PRESETS,
  CHORD_THEME_PRESETS,
  DEFAULT_CHORD_UI_PREFS,
  chordFillPaint,
  chordSurface,
  chordTextPaint,
  readChordUiPrefs,
  subscribeChordSurface,
  subscribeChordUiPrefs,
  writeChordUiPrefs,
  type ChordUiPrefs,
} from "./chord-ui-prefs.js";
import { midiPlayer } from "./midi-player.js";

export function HymnSettingsPanel({ locale }: { locale: Locale }) {
  const playlist = useSyncExternalStore(
    subscribeMidiPlaylist,
    getMidiPlaylist,
    getMidiPlaylist,
  );
  const [compactPlayer, setCompactPlayer] = useState(
    () =>
      typeof window !== "undefined" &&
      localStorage.getItem("gys-media-minimized") === "1",
  );
  const [naturalChords, setNaturalChords] = useState(() =>
    readNaturalChordPreference(),
  );
  const [chordUiPrefs, setChordUiPrefs] = useState<ChordUiPrefs>(() =>
    readChordUiPrefs(),
  );
  const surface = useSyncExternalStore(
    subscribeChordSurface,
    () => chordSurface(),
    () => "light" as const,
  );
  useEffect(
    () => subscribeChordUiPrefs(() => setChordUiPrefs(readChordUiPrefs())),
    [],
  );
  const updateChordUiPrefs = (patch: Partial<ChordUiPrefs>) => {
    setChordUiPrefs((current) => writeChordUiPrefs({ ...current, ...patch }));
  };
  const previewAccent = "var(--blue)";
  const previewTextColor = chordTextPaint(chordUiPrefs, previewAccent, surface);
  const previewFillColor = chordFillPaint(chordUiPrefs, previewAccent, surface);
  const previewPaddingX = `${(0.32 * chordUiPrefs.fillPaddingPercent) / 100}em`;
  const previewPaddingY = `${(0.08 * chordUiPrefs.fillPaddingPercent) / 100}em`;
  const previewOpacity =
    chordUiPrefs.fill === "none" ? 0 : chordUiPrefs.fillOpacityPercent / 100;
  const [viewPrefs, setViewPrefs] = useState<HymnViewerPrefs>(() =>
    readHymnViewerPrefs(),
  );
  const [defaultPdfLayout, setDefaultPdfLayoutState] = useState<
    "single" | "double" | "vertical"
  >(() => {
    const prefs = readHymnViewerPrefs();
    return prefs.defaultTwoPage
      ? "double"
      : prefs.defaultVerticalScroll
        ? "vertical"
        : "single";
  });
  const applyViewPrefs = (next: HymnViewerPrefs) => {
    setViewPrefs(next);
    writeHymnViewerPrefs(next);
  };
  const setPlayerPreference = (next: boolean) => {
    setCompactPlayer(next);
    if (typeof window !== "undefined") {
      localStorage.setItem("gys-media-minimized", next ? "1" : "0");
      window.dispatchEvent(new Event("gys-media-preference-change"));
    }
  };
  return (
    <div className="kidung-settings-layout">
      <section
        className="kidung-settings-section"
        aria-labelledby="kidung-player-heading"
      >
        <h2 id="kidung-player-heading">
          {translate(locale, "kidung.settingsMidiPlayer")}
        </h2>
        <label className="kidung-settings-switch">
          <input
            type="checkbox"
            checked={compactPlayer}
            onChange={(event) => setPlayerPreference(event.target.checked)}
          />
          <span>
            <strong>{translate(locale, "kidung.settingsCompactPlayer")}</strong>
          </span>
        </label>
        <div className="kidung-settings-controls">
          <Select
            value={playlist.crossfadeMs}
            onChange={(value) =>
              updateMidiPlaylistOptions({ crossfadeMs: value })
            }
            label={translate(locale, "kidung.settingsCrossfade")}
            options={[
              {
                value: 0,
                label: translate(locale, "kidung.settingsCrossfade.off"),
              },
              {
                value: 2000,
                label: translate(locale, "kidung.settingsCrossfade.gentle"),
              },
              {
                value: 3000,
                label: translate(locale, "kidung.settingsCrossfade.gapless"),
              },
              {
                value: 5000,
                label: translate(locale, "kidung.settingsCrossfade.dramatic"),
              },
            ]}
          />
        </div>
        <label className="kidung-settings-switch">
          <input
            type="checkbox"
            checked={naturalChords}
            onChange={(event) => {
              const next = event.target.checked;
              setNaturalChords(next);
              writeNaturalChordPreference(next);
              void import("./hymn-pdf-meta.js")
                .then(({ getHymnPdfMeta, resolveHymnMidiDefaults }) => {
                  const songId = midiPlayer.snapshot().songId;
                  const defaults = resolveHymnMidiDefaults(
                    songId ? getHymnPdfMeta(songId) : undefined,
                    readNaturalChordPreference(),
                  );
                  return midiPlayer.applyTransposeDefault(defaults.transpose);
                })
                .catch(() => undefined);
            }}
          />
          <span>
            <strong>{translate(locale, "kidung.settingsNaturalChords")}</strong>
            <small>
              {translate(locale, "kidung.settingsNaturalChordsDescription")}
            </small>
          </span>
        </label>
        <label className="kidung-settings-switch">
          <input
            type="checkbox"
            checked={viewPrefs.preloadEnabled}
            onChange={(event) =>
              applyViewPrefs({
                ...viewPrefs,
                preloadEnabled: event.target.checked,
              })
            }
          />
          <span>
            <strong>{translate(locale, "kidung.settingsPreloadNext")}</strong>
          </span>
        </label>
        <div className="kidung-settings-controls">
          <Select
            value={defaultPdfLayout}
            onChange={(value) => {
              setDefaultPdfLayout(value);
              setDefaultPdfLayoutState(value);
            }}
            label={translate(locale, "kidung.settingsPdfLayout")}
            options={[
              {
                value: "single",
                label: translate(locale, "kidung.settingsPdfSingle"),
              },
              {
                value: "double",
                label: translate(locale, "kidung.settingsPdfDouble"),
              },
              {
                value: "vertical",
                label: translate(locale, "kidung.settingsPdfVertical"),
              },
            ]}
          />
        </div>
        <div className="kidung-settings-queue-row">
          <span>{translate(locale, "kidung.settingsSavedPlaylist")}</span>
          <strong>
            {translate(locale, "kidung.settingsSongCount", {
              count: playlist.items.length,
            })}
          </strong>
        </div>
        <Link className="text-button" to="/kidung?section=playlist">
          {translate(locale, "kidung.settingsManagePlaylist")}
        </Link>
      </section>
      <section
        className="kidung-settings-section"
        aria-labelledby="kidung-chord-heading"
      >
        <div className="kidung-settings-disclosure is-flat">
          <div className="kidung-settings-disclosure-heading">
            <h2 id="kidung-chord-heading">
              {translate(locale, "kidung.settingsChordAppearance")}
            </h2>
            <button
              type="button"
              className="text-button"
              onClick={() => updateChordUiPrefs(DEFAULT_CHORD_UI_PREFS)}
            >
              {translate(locale, "kidung.settingsResetChord")}
            </button>
          </div>
          <div
            className="kidung-chord-preview"
            aria-label={translate(locale, "kidung.settingsChordPreview")}
          >
            <div className="kidung-chord-preview-line">
              <span className="kidung-chord-preview-word">
                <span
                  className="kidung-chord-preview-marker"
                  style={{
                    color: previewTextColor,
                    background:
                      chordUiPrefs.fill === "none"
                        ? "transparent"
                        : `color-mix(in srgb, ${previewFillColor} ${Math.round(previewOpacity * 100)}%, transparent)`,
                    fontSize: `${(0.82 * chordUiPrefs.fontOverridePercent) / 100}em`,
                    padding: `${previewPaddingY} ${previewPaddingX}`,
                  }}
                >
                  C
                </span>
                <span>Kudus,</span>
              </span>
              <span className="kidung-chord-preview-word">
                <span
                  className="kidung-chord-preview-marker"
                  style={{
                    color: previewTextColor,
                    background:
                      chordUiPrefs.fill === "none"
                        ? "transparent"
                        : `color-mix(in srgb, ${previewFillColor} ${Math.round(previewOpacity * 100)}%, transparent)`,
                    fontSize: `${(0.82 * chordUiPrefs.fontOverridePercent) / 100}em`,
                    padding: `${previewPaddingY} ${previewPaddingX}`,
                  }}
                >
                  F
                </span>
                <span>kudus, kudus,</span>
              </span>
              <span className="kidung-chord-preview-word">
                <span
                  className="kidung-chord-preview-marker"
                  style={{
                    color: previewTextColor,
                    background:
                      chordUiPrefs.fill === "none"
                        ? "transparent"
                        : `color-mix(in srgb, ${previewFillColor} ${Math.round(previewOpacity * 100)}%, transparent)`,
                    fontSize: `${(0.82 * chordUiPrefs.fontOverridePercent) / 100}em`,
                    padding: `${previewPaddingY} ${previewPaddingX}`,
                  }}
                >
                  G
                </span>
                <span>Allah Yang Kuasa!</span>
              </span>
            </div>
          </div>
          <div className="kidung-settings-controls">
            <label className="kidung-settings-switch">
              <input
                type="checkbox"
                checked={chordUiPrefs.syncThemeWithAccent}
                onChange={(event) =>
                  updateChordUiPrefs({
                    syncThemeWithAccent: event.target.checked,
                  })
                }
              />
              <span>
                <strong>
                  {translate(locale, "kidung.settingsSyncChordTheme")}
                </strong>
              </span>
            </label>
            <div
              className="chord-ui-palette"
              role="group"
              aria-label={translate(locale, "kidung.settingsChordThemeGroup")}
            >
              {CHORD_THEME_PRESETS.map((preset) => {
                const colorLabel = translate(
                  locale,
                  `kidung.chordColor.${preset.key}`,
                );
                return (
                  <button
                    key={preset.key}
                    type="button"
                    className={`chord-ui-swatch${chordUiPrefs.theme === preset.key ? " is-selected" : ""}${chordUiPrefs.syncThemeWithAccent ? " is-disabled" : ""}`}
                    disabled={chordUiPrefs.syncThemeWithAccent}
                    style={{ background: preset.color }}
                    aria-pressed={chordUiPrefs.theme === preset.key}
                    aria-label={translate(
                      locale,
                      "kidung.settingsChordThemeSwatch",
                      { color: colorLabel },
                    )}
                    title={colorLabel}
                    onClick={() => updateChordUiPrefs({ theme: preset.key })}
                  />
                );
              })}
            </div>
            <label className="chord-ui-slider">
              <span>
                {translate(locale, "kidung.settingsFontSize", {
                  percent: chordUiPrefs.fontOverridePercent,
                })}
              </span>
              <input
                type="range"
                min={80}
                max={180}
                step={5}
                value={chordUiPrefs.fontOverridePercent}
                onChange={(event) =>
                  updateChordUiPrefs({
                    fontOverridePercent: Number(event.target.value),
                  })
                }
              />
            </label>
            <Select
              value={chordUiPrefs.fill}
              onChange={(value) =>
                updateChordUiPrefs({
                  fill: value as "none" | "soft" | "solid",
                })
              }
              label={translate(locale, "kidung.settingsFillStyle")}
              options={[
                {
                  value: "none",
                  label: translate(locale, "kidung.settingsFillNone"),
                },
                {
                  value: "soft",
                  label: translate(locale, "kidung.settingsFillSoft"),
                },
                {
                  value: "solid",
                  label: translate(locale, "kidung.settingsFillSolid"),
                },
              ]}
            />
            {chordUiPrefs.fill !== "none" && (
              <>
                <label className="kidung-settings-switch">
                  <input
                    type="checkbox"
                    checked={chordUiPrefs.syncFillWithAccent}
                    onChange={(event) =>
                      updateChordUiPrefs({
                        syncFillWithAccent: event.target.checked,
                      })
                    }
                  />
                  <span>
                    <strong>
                      {translate(locale, "kidung.settingsSyncChordFill")}
                    </strong>
                  </span>
                </label>
                <div
                  className="chord-ui-palette"
                  role="group"
                  aria-label={translate(
                    locale,
                    "kidung.settingsChordFillGroup",
                  )}
                >
                  {CHORD_FILL_PRESETS.map((preset) => {
                    const colorLabel = translate(
                      locale,
                      `kidung.chordColor.${preset.key}`,
                    );
                    return (
                      <button
                        key={preset.key}
                        type="button"
                        className={`chord-ui-swatch is-fill${chordUiPrefs.fillColor === preset.key ? " is-selected" : ""}${chordUiPrefs.syncFillWithAccent ? " is-disabled" : ""}`}
                        disabled={chordUiPrefs.syncFillWithAccent}
                        style={{ background: preset.color }}
                        aria-pressed={chordUiPrefs.fillColor === preset.key}
                        aria-label={translate(
                          locale,
                          "kidung.settingsChordFillSwatch",
                          { color: colorLabel },
                        )}
                        title={colorLabel}
                        onClick={() =>
                          updateChordUiPrefs({ fillColor: preset.key })
                        }
                      />
                    );
                  })}
                </div>
                <label className="chord-ui-slider">
                  <span>
                    {translate(locale, "kidung.settingsOpacity", {
                      percent: chordUiPrefs.fillOpacityPercent,
                    })}
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={chordUiPrefs.fillOpacityPercent}
                    onChange={(event) =>
                      updateChordUiPrefs({
                        fillOpacityPercent: Number(event.target.value),
                      })
                    }
                  />
                </label>
                <label className="chord-ui-slider">
                  <span>
                    {translate(locale, "kidung.settingsPadding", {
                      percent: chordUiPrefs.fillPaddingPercent,
                    })}
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={400}
                    step={10}
                    value={chordUiPrefs.fillPaddingPercent}
                    onChange={(event) =>
                      updateChordUiPrefs({
                        fillPaddingPercent: Number(event.target.value),
                      })
                    }
                  />
                </label>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
