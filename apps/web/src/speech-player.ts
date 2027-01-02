import { SpeechOrchestrator } from "@gys/domain/speech";
import type {
  SpeechEnginePreference,
  SpeechProvider,
  SpeechVoice,
} from "@gys/contracts";
import { BrowserSpeechProvider } from "./browser-speech.js";
import { resolveSpeechVoiceForText } from "./bible-language.js";
import {
  persistSpeechSettings,
  readSpeechSettings,
} from "./speech-settings.js";
import { recordDiagnostic } from "./diagnostics.js";
import { reportSpeechActivity } from "./media-activity-bus.js";

export type SpeechContext = { path: string; label: string };
export type SpeechQueueItem = {
  id: string;
  text: string;
  context?: SpeechContext;
  /** Optional explicit BCP-47 language hint for this queue item. */
  languageTag?: string;
  /** Runtime-resolved voice. Callers normally leave this undefined. */
  voiceId?: string;
};
export type { SpeechEnginePreference } from "@gys/contracts";

export function speechProvidersForEngine(
  engine: SpeechEnginePreference,
  edgeProvider: SpeechProvider,
  systemProvider: SpeechProvider,
  localProvider: SpeechProvider,
): SpeechProvider[] {
  if (engine === "local") return [localProvider];
  // Edge is a cloud voice; a network or quota failure must not leave the
  // reader silent, so every non-local engine ends with on-device speech.
  return [edgeProvider, systemProvider, localProvider];
}

export type SpeechSnapshot = {
  status: "idle" | "loading" | "speaking" | "paused" | "error";
  currentIndex: number;
  total: number;
  playerOpen?: boolean;
  providerId?: string;
  offline?: boolean;
  voices: SpeechVoice[];
  edgeVoices?: SpeechVoice[];
  voiceId?: string;
  activeLanguageTag?: string | undefined;
  activeVoiceId?: string | undefined;
  rate: number;
  pitch: number;
  volume: number;
  available: boolean;
  engine: SpeechEnginePreference;
  context: SpeechContext | undefined;
  error?: string | undefined;
};

const initial: SpeechSnapshot = {
  status: "idle",
  currentIndex: -1,
  total: 0,
  playerOpen: false,
  voices: [],
  edgeVoices: [],
  rate: 0.9,
  pitch: 1,
  volume: 1,
  available: false,
  engine: "auto",
  context: undefined,
};

function initialSpeechState(): SpeechSnapshot {
  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    return { ...initial };
  }
  try {
    const saved = readSpeechSettings(localStorage);
    return {
      ...initial,
      engine: saved.engine,
      rate: saved.rate,
      pitch: saved.pitch,
      volume: saved.volume,
      ...(saved.voiceId ? { voiceId: saved.voiceId } : {}),
    };
  } catch {
    return { ...initial };
  }
}

class BrowserSpeechSession {
  private readonly browserProvider = new BrowserSpeechProvider();
  private readonly localSpeechProvider = new BrowserSpeechProvider(true);
  private edgeFallbackRefreshed = false;
  private edgeModule: typeof import("./edge-speech.js") | undefined;
  private edgeLoadPromise:
    Promise<typeof import("./edge-speech.js") | undefined> | undefined;
  private edgeProviderInstance:
    import("./edge-speech.js").EdgeSpeechProvider | undefined;
  private orchestrator = new SpeechOrchestrator([
    this.browserProvider,
    this.localSpeechProvider,
  ]);

  private async ensureEdge(): Promise<
    | {
        module: typeof import("./edge-speech.js");
        provider: import("./edge-speech.js").EdgeSpeechProvider;
      }
    | undefined
  > {
    if (this.edgeModule && this.edgeProviderInstance) {
      return { module: this.edgeModule, provider: this.edgeProviderInstance };
    }
    this.edgeLoadPromise ??= import("./edge-speech.js").catch(() => undefined);
    const mod = await this.edgeLoadPromise;
    if (!mod) {
      this.edgeLoadPromise = undefined;
      return undefined;
    }
    this.edgeModule = mod;
    this.edgeProviderInstance ??= new mod.EdgeSpeechProvider();
    return { module: mod, provider: this.edgeProviderInstance };
  }

  private async pauseMidi(): Promise<void> {
    await import("./midi-player.js")
      .then(({ midiPlayer }) => midiPlayer.pause())
      .catch(() => undefined);
  }
  private queue: SpeechQueueItem[] = [];
  private abortController: AbortController | undefined;
  private playbackGeneration = 0;
  private actionGeneration = 0;
  private voiceLoadGeneration = 0;
  private availabilityGeneration = 0;
  private state: SpeechSnapshot = initialSpeechState();
  private readonly listeners = new Set<() => void>();
  private warmed = false;

  public snapshot = (): SpeechSnapshot => this.state;
  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  public warm(): void {
    if (this.warmed || typeof window === "undefined") return;
    this.warmed = true;
    void this.loadVoices();
  }

  private prefetchQueueItem(item: SpeechQueueItem | undefined): void {
    if (!item || this.state.engine === "local") return;
    const resolved = item.voiceId
      ? { languageTag: item.languageTag, voiceId: item.voiceId }
      : resolveSpeechVoiceForText(
          this.voicesForEngine(this.state.engine),
          this.state.voiceId,
          item.text,
          item.languageTag,
        );
    if (!this.edgeProviderInstance) return;
    this.edgeProviderInstance.prefetch(item.text, {
      rate: this.state.rate,
      pitch: this.state.pitch,
      volume: this.state.volume,
      ...(resolved.languageTag ? { languageTag: resolved.languageTag } : {}),
      ...(resolved.voiceId ? { voiceId: resolved.voiceId } : {}),
    });
  }

  public async loadVoices(): Promise<void> {
    if (typeof window === "undefined") return;
    const generation = ++this.voiceLoadGeneration;
    try {
      const saved = readSpeechSettings(localStorage);
      const engine: SpeechEnginePreference = saved.engine;
      const edge = engine !== "local" ? await this.ensureEdge() : undefined;
      const [
        edgeVoices,
        browserVoices,
        edgeStatus,
        browserStatus,
        localStatus,
      ] = await Promise.all([
        edge && edge.module.isEdgeSpeechConfigured()
          ? edge.provider.voices()
          : Promise.resolve([]),
        this.browserProvider.voices(),
        edge
          ? edge.provider.status()
          : Promise.resolve({
              available: false,
              providerId: "edge",
              offline: false,
            }),
        this.browserProvider.status(),
        this.localSpeechProvider.status(),
      ]);
      if (generation !== this.voiceLoadGeneration) return;
      const edgeEffective = edgeStatus.available;
      // A voice the gateway cannot synthesize must not sit in the picker: the
      // reader would accept the choice and then speak with something else.
      const usableEdgeVoices =
        engine !== "local" && edgeEffective ? edgeVoices : [];
      const voices = [
        ...usableEdgeVoices,
        ...browserVoices.filter(
          (voice) =>
            !usableEdgeVoices.some((candidate) => candidate.id === voice.id),
        ),
      ];
      this.patch({
        voices,
        edgeVoices: usableEdgeVoices,
        available:
          engine === "edge"
            ? edgeEffective
            : engine === "local"
              ? localStatus.available
              : edgeEffective || browserStatus.available,
        engine,
        ...(saved.voiceId && voices.some((voice) => voice.id === saved.voiceId)
          ? { voiceId: saved.voiceId }
          : {}),
        rate: saved.rate,
        pitch: saved.pitch,
        volume: saved.volume,
      });
    } catch (error) {
      if (generation !== this.voiceLoadGeneration) return;
      // A browser can expose speechSynthesis but never publish its voices.
      recordDiagnostic("warn", "tts.voices", error);
      this.patch({ voices: [] });
    }
  }

  public async speak(
    queue: readonly SpeechQueueItem[],
    options: {
      voiceId?: string | undefined;
      rate?: number;
      pitch?: number;
      volume?: number;
      /** BCP-47 hint (e.g. the open Bible version's language). */
      languageTag?: string | undefined;
    } = {},
  ): Promise<void> {
    if (!queue.length) return;
    const action = ++this.actionGeneration;
    if (!this.state.voices.length) await this.loadVoices();
    if (action !== this.actionGeneration) return;
    await this.pauseMidi();
    if (action !== this.actionGeneration) return;
    await this.stopInternal(false, action);
    if (action !== this.actionGeneration) return;
    if (this.state.engine !== "local") await this.ensureEdge();
    this.orchestrator = new SpeechOrchestrator(
      this.providersFor(this.state.engine),
    );
    const preferredVoiceId = options.voiceId ?? this.state.voiceId;
    const pool = this.voicesForEngine(this.state.engine);
    this.queue = queue.map((item) => {
      const resolved = resolveSpeechVoiceForText(
        pool,
        preferredVoiceId,
        item.text,
        item.languageTag ?? options.languageTag,
      );
      return {
        ...item,
        languageTag: resolved.languageTag,
        ...(resolved.voiceId ? { voiceId: resolved.voiceId } : {}),
      };
    });
    const nextRate = clamp(options.rate ?? this.state.rate, 0.5, 2);
    const nextPitch = clamp(options.pitch ?? this.state.pitch, 0.5, 2);
    const nextVolume = clamp(options.volume ?? this.state.volume, 0, 1);

    // Auto-selected voices are runtime-only. Persist only playback tuning here;
    // an explicit user voice choice is persisted by setVoice(), so switching
    // Bible languages cannot silently rewrite the user's preferred voice.
    persistSpeechSettings(
      typeof localStorage !== "undefined" ? localStorage : undefined,
      {
        rate: nextRate,
        pitch: nextPitch,
        volume: nextVolume,
      },
    );
    this.patch({
      status: "loading",
      currentIndex: 0,
      total: this.queue.length,
      rate: nextRate,
      pitch: nextPitch,
      volume: nextVolume,
      error: undefined,
    });
    await this.playQueue(0);
  }

  private voicesForEngine(engine: SpeechEnginePreference): SpeechVoice[] {
    if (engine === "edge") return [...(this.state.edgeVoices ?? [])];
    if (engine === "local")
      return this.state.voices.filter((voice) => voice.local);
    return [...this.state.voices];
  }

  public prepare(
    queue: readonly SpeechQueueItem[],
    context?: SpeechContext,
  ): void {
    if (!queue.length) return;
    this.queue = queue.map((item) => {
      const itemContext = item.context ?? context;
      return {
        id: item.id,
        text: item.text,
        ...(itemContext ? { context: itemContext } : {}),
        ...(item.languageTag ? { languageTag: item.languageTag } : {}),
        ...(item.voiceId ? { voiceId: item.voiceId } : {}),
      };
    });
    this.patch({
      total: this.queue.length,
      currentIndex: Math.max(
        0,
        this.state.currentIndex >= 0 ? this.state.currentIndex : 0,
      ),
      context: context ?? queue[0]?.context,
      playerOpen: true,
      error: undefined,
    });
    // Pre-synthesize the opening items so pressing Play starts instantly.
    this.prefetchQueueItem(this.queue[0]);
    this.prefetchQueueItem(this.queue[1]);
  }

  public togglePlayer(open?: boolean): void {
    const next = open ?? !this.state.playerOpen;
    if (!next && (this.state.status !== "idle" || this.state.total > 0)) {
      void this.stop();
    }
    this.patch({ playerOpen: next });
  }

  public async play(): Promise<void> {
    if (!this.queue.length) return;
    if (this.state.status === "paused") {
      return this.resume();
    }
    const action = ++this.actionGeneration;
    await this.pauseMidi();
    if (action !== this.actionGeneration) return;
    await this.stopInternal(false, action);
    if (action !== this.actionGeneration) return;
    if (this.state.engine !== "local") await this.ensureEdge();
    this.orchestrator = new SpeechOrchestrator(
      this.providersFor(this.state.engine),
    );
    const target = Math.max(
      0,
      this.state.currentIndex >= 0 ? this.state.currentIndex : 0,
    );
    this.patch({
      status: "loading",
      currentIndex: target,
      total: this.queue.length,
      playerOpen: true,
      error: undefined,
    });
    await this.playQueue(target);
  }

  public async previous(): Promise<void> {
    await this.jump(-1);
  }

  public async next(): Promise<void> {
    await this.jump(1);
  }

  private async jump(delta: -1 | 1): Promise<void> {
    if (!this.queue.length || this.state.currentIndex < 0) return;
    const target = Math.max(
      0,
      Math.min(this.queue.length - 1, this.state.currentIndex + delta),
    );
    if (target === this.state.currentIndex) return;
    const action = ++this.actionGeneration;
    await this.stopInternal(false, action);
    if (action !== this.actionGeneration) return;
    this.patch({
      status: "loading",
      currentIndex: target,
      total: this.queue.length,
      error: undefined,
    });
    await this.playQueue(target);
  }

  private async playQueue(startIndex: number): Promise<void> {
    const generation = ++this.playbackGeneration;
    const controller = new AbortController();
    this.abortController = controller;
    try {
      for (let index = startIndex; index < this.queue.length; index += 1) {
        const item = this.queue[index];
        if (!item) continue;
        if (controller.signal.aborted || generation !== this.playbackGeneration)
          return;
        const resolved = item.voiceId
          ? { languageTag: item.languageTag, voiceId: item.voiceId }
          : resolveSpeechVoiceForText(
              this.voicesForEngine(this.state.engine),
              this.state.voiceId,
              item.text,
              item.languageTag,
            );
        this.patch({
          status: "speaking",
          currentIndex: index,
          context: item.context,
          activeLanguageTag: resolved.languageTag,
          activeVoiceId: resolved.voiceId,
        });
        const speechOptions = {
          rate: this.state.rate,
          pitch: this.state.pitch,
          volume: this.state.volume,
          ...(resolved.languageTag
            ? { languageTag: resolved.languageTag }
            : {}),
          ...(resolved.voiceId ? { voiceId: resolved.voiceId } : {}),
        };
        // Lookahead prefetch keeps verse-to-verse transitions gapless (0 ms wait).
        this.prefetchQueueItem(this.queue[index + 1]);
        this.prefetchQueueItem(this.queue[index + 2]);
        const result = await this.orchestrator.speak(
          item.text,
          speechOptions,
          controller.signal,
        );
        if (controller.signal.aborted || generation !== this.playbackGeneration)
          return;
        if (
          this.state.engine !== "local" &&
          this.edgeProviderInstance &&
          result.providerId !== this.edgeProviderInstance.id
        ) {
          recordDiagnostic(
            "warn",
            "tts.edge.retry",
            "Using system speech because Edge was unavailable or failed",
          );
          if (!this.edgeFallbackRefreshed) {
            // Reload once so the picker stops offering voices the gateway
            // cannot synthesize for the rest of the session.
            this.edgeFallbackRefreshed = true;
            void this.loadVoices();
          }
        }
        this.patch({ providerId: result.providerId, offline: result.offline });
      }
      if (generation === this.playbackGeneration)
        this.patch({
          status: "idle",
          currentIndex: -1,
          activeLanguageTag: undefined,
          activeVoiceId: undefined,
        });
    } catch (error) {
      if (controller.signal.aborted || generation !== this.playbackGeneration)
        return;
      recordDiagnostic("error", "tts.playback", error);
      this.patch({
        status: "error",
        error: error instanceof Error ? error.message : "Pembaca suara gagal",
      });
    } finally {
      if (this.abortController === controller) this.abortController = undefined;
    }
  }

  public async pause(): Promise<void> {
    if (this.state.status !== "speaking") return;
    const generation = this.playbackGeneration;
    await this.orchestrator.pause();
    if (generation !== this.playbackGeneration) return;
    this.patch({ status: "paused" });
  }

  public async resume(): Promise<void> {
    if (this.state.status !== "paused") return;
    const generation = this.playbackGeneration;
    await this.orchestrator.resume();
    if (generation !== this.playbackGeneration) return;
    this.patch({ status: "speaking" });
  }

  public async stop(clearQueue = true): Promise<void> {
    const action = ++this.actionGeneration;
    await this.stopInternal(clearQueue, action);
  }

  private async stopInternal(
    clearQueue: boolean,
    action: number,
  ): Promise<void> {
    this.playbackGeneration += 1;
    this.abortController?.abort();
    this.abortController = undefined;
    if (clearQueue) this.queue = [];
    await this.orchestrator.stop();
    if (action !== this.actionGeneration) return;
    this.patch({
      status: "idle",
      currentIndex: -1,
      total: clearQueue ? 0 : this.state.total,
      activeLanguageTag: undefined,
      activeVoiceId: undefined,
      ...(clearQueue ? { context: undefined } : {}),
    });
  }

  public setVoice(voiceId: string): void {
    persistSpeechSettings(
      typeof localStorage !== "undefined" ? localStorage : undefined,
      { voiceId },
    );
    this.patch({ voiceId });
  }
  public setEngine(engine: SpeechEnginePreference): void {
    persistSpeechSettings(
      typeof localStorage !== "undefined" ? localStorage : undefined,
      { engine },
    );
    this.patch({ engine, available: false });
    void this.refreshAvailability(engine);
  }
  public setRate(rate: number): void {
    const next = clamp(rate, 0.5, 2);
    persistSpeechSettings(
      typeof localStorage !== "undefined" ? localStorage : undefined,
      { rate: next },
    );
    this.patch({ rate: next });
  }
  public setPitch(pitch: number): void {
    const next = clamp(pitch, 0.5, 2);
    persistSpeechSettings(
      typeof localStorage !== "undefined" ? localStorage : undefined,
      { pitch: next },
    );
    this.patch({ pitch: next });
  }
  public setVolume(volume: number): void {
    const next = clamp(volume, 0, 1);
    persistSpeechSettings(
      typeof localStorage !== "undefined" ? localStorage : undefined,
      { volume: next },
    );
    this.patch({ volume: next });
  }

  private patch(next: Partial<SpeechSnapshot>): void {
    this.state = { ...this.state, ...next };
    reportSpeechActivity(
      this.state.status,
      Boolean(
        (this.state.total > 0 && this.state.status !== "idle") ||
        this.state.playerOpen,
      ),
    );
    for (const listener of this.listeners) listener();
  }

  private providersFor(engine: SpeechEnginePreference) {
    if (engine === "local") return [this.localSpeechProvider];
    const providers = this.edgeProviderInstance
      ? speechProvidersForEngine(
          engine,
          this.edgeProviderInstance,
          this.browserProvider,
          this.localSpeechProvider,
        )
      : [this.browserProvider, this.localSpeechProvider];
    recordDiagnostic("info", "tts.edge.provider", `Engine selected: ${engine}`);
    if (engine === "auto" && !this.edgeModule?.isEdgeSpeechConfigured()) {
      recordDiagnostic(
        "warn",
        "tts.edge.capability",
        "Edge transport unavailable; using system speech",
      );
    }
    return providers;
  }

  private async refreshAvailability(
    engine: SpeechEnginePreference,
  ): Promise<void> {
    const generation = ++this.availabilityGeneration;
    const edge = engine !== "local" ? await this.ensureEdge() : undefined;
    const [edgeStatus, browserStatus, localStatus] = await Promise.all([
      edge
        ? edge.provider.status()
        : Promise.resolve({
            available: false,
            providerId: "edge",
            offline: false,
          }),
      this.browserProvider.status(),
      this.localSpeechProvider.status(),
    ]);
    if (
      generation !== this.availabilityGeneration ||
      this.state.engine !== engine
    )
      return;
    const edgeEffective = edgeStatus.available;
    this.patch({
      available:
        engine === "edge"
          ? edgeEffective
          : engine === "local"
            ? localStatus.available
            : edgeEffective || browserStatus.available,
    });
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export const speechPlayer = new BrowserSpeechSession();
