import type {
  EdgeTtsRequest,
  SpeechProvider,
  SpeechVoice,
} from "@gys/contracts";
import { loadContracts } from "./contracts-schemas.js";
import { recordDiagnostic } from "./diagnostics.js";
import {
  canUseNativeEdgeTransport,
  synthesizeEdgeDirect,
} from "./edge-direct-safe.js";

/**
 * Edge-compatible neural speech supports two online transports:
 * 1. an explicitly configured trusted gateway; and
 * 2. a keyless native Tauri WebSocket transport.
 *
 * Browser/PWA builds intentionally do not attempt the direct Microsoft
 * WebSocket because browsers cannot set the compatibility headers required by
 * that service. They continue to use a configured gateway or system speech.
 */
export const BUILTIN_EDGE_VOICES: SpeechVoice[] = [
  {
    id: "id-ID-GadisNeural",
    name: "Gadis (Indonesia · Wanita)",
    language: "id-ID",
    local: false,
  },
  {
    id: "id-ID-ArdiNeural",
    name: "Ardi (Indonesia · Pria)",
    language: "id-ID",
    local: false,
  },
  {
    id: "en-US-JennyNeural",
    name: "Jenny (English US · Female)",
    language: "en-US",
    local: false,
  },
  {
    id: "en-US-GuyNeural",
    name: "Guy (English US · Male)",
    language: "en-US",
    local: false,
  },
  {
    id: "zh-CN-XiaoxiaoNeural",
    name: "Xiaoxiao (Chinese · Female)",
    language: "zh-CN",
    local: false,
  },
];

export function getCustomEdgeEndpoint(): string {
  if (typeof localStorage !== "undefined") {
    const custom = localStorage.getItem("gys-custom-edge-endpoint-v1")?.trim();
    if (custom) return custom;
  }
  return "";
}

export function setCustomEdgeEndpoint(endpoint: string): void {
  if (typeof localStorage !== "undefined") {
    if (endpoint.trim()) {
      localStorage.setItem("gys-custom-edge-endpoint-v1", endpoint.trim());
    } else {
      localStorage.removeItem("gys-custom-edge-endpoint-v1");
    }
  }
}

export function getEdgeEndpoint(): string {
  const custom = getCustomEdgeEndpoint();
  if (custom) return custom;
  const direct = import.meta.env.VITE_EDGE_TTS_URL?.trim();
  if (direct) return direct;
  const bff = import.meta.env.VITE_BFF_BASE_URL?.trim();
  if (!bff) return "";
  if (typeof window !== "undefined" && window.location) {
    try {
      const parsed = new URL(bff, window.location.href);
      if (parsed.port && parsed.port !== window.location.port) return "";
    } catch {
      return "";
    }
  }
  return `${bff.replace(/\/$/, "")}/api/v1/tts/edge`;
}

export function getEdgeVoicesEndpoint(): string {
  const direct = import.meta.env.VITE_EDGE_TTS_VOICES_URL?.trim();
  if (direct) return direct;
  const edge = getEdgeEndpoint();
  if (edge)
    return edge.replace(/\/api\/v1\/tts\/edge\/?$/, "/api/v1/tts/edge/voices");
  return "";
}

const DEFAULT_EDGE_VOICE =
  import.meta.env.VITE_EDGE_TTS_DEFAULT_VOICE?.trim() &&
  /^[A-Za-z0-9-]{2,80}$/.test(
    import.meta.env.VITE_EDGE_TTS_DEFAULT_VOICE.trim(),
  )
    ? import.meta.env.VITE_EDGE_TTS_DEFAULT_VOICE.trim()
    : "id-ID-GadisNeural";
const VOICE_CACHE_TTL_MS = 5 * 60_000;
const MAX_AUDIO_CACHE_ENTRIES = 24;

function abortError(): Error {
  return new DOMException("Speech cancelled", "AbortError");
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function remoteVoice(value: SpeechVoice): SpeechVoice {
  return { ...value, local: false };
}

function languageBase(value?: string): string {
  return value?.split(/[-_]/)[0]?.toLowerCase() ?? "";
}

export class EdgeSpeechProvider implements SpeechProvider {
  public readonly id = "edge-compatibility";
  private active: HTMLAudioElement | undefined;
  private activeUrl: string | undefined;
  private activeCancel: ((error: Error) => void) | undefined;
  private paused = false;
  private advertisedVoices: SpeechVoice[] = [];
  private voicesExpiresAt = 0;
  private voicesRequest: Promise<SpeechVoice[]> | undefined;
  /** Set when the gateway says no Edge relay is configured, so the reader
   *  stops paying a failed request before every sentence. */
  private capabilityReason: string | undefined;
  private readonly audioCache = new Map<string, Promise<Blob>>();

  public async status(): Promise<{
    available: boolean;
    offline: boolean;
    reason?: string;
  }> {
    if (typeof window === "undefined")
      return {
        available: false,
        offline: false,
        reason: "Speech UI is unavailable",
      };
    if (this.capabilityReason)
      return {
        available: false,
        offline: false,
        reason: this.capabilityReason,
      };
    if (getEdgeEndpoint() || canUseNativeEdgeTransport())
      return { available: true, offline: false };
    return {
      available: false,
      offline: false,
      reason:
        "Edge-compatible speech requires the native app or a configured gateway",
    };
  }

  public async voices(signal?: AbortSignal): Promise<SpeechVoice[]> {
    if (signal?.aborted) return BUILTIN_EDGE_VOICES.map(remoteVoice);
    const endpoint = getEdgeEndpoint();
    const voicesEndpoint = getEdgeVoicesEndpoint();
    if (!endpoint && !canUseNativeEdgeTransport()) return [];
    if (!endpoint || !voicesEndpoint)
      return BUILTIN_EDGE_VOICES.map(remoteVoice);
    if (this.voicesExpiresAt > Date.now() && this.advertisedVoices.length > 0)
      return this.advertisedVoices.map(remoteVoice);
    if (!this.voicesRequest) {
      const request = this.fetchVoices(voicesEndpoint);
      this.voicesRequest = request;
      void request.finally(() => {
        if (this.voicesRequest === request) this.voicesRequest = undefined;
      });
    }
    const fetched = await this.voicesRequest;
    return (fetched.length > 0 ? fetched : BUILTIN_EDGE_VOICES).map(
      remoteVoice,
    );
  }

  public async speak(
    text: string,
    options: {
      voiceId?: string;
      languageTag?: string;
      rate?: number;
      pitch?: number;
      volume?: number;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw abortError();
    this.paused = false;
    await this.stop();
    const { EdgeTtsRequestSchema } = await loadContracts();
    const parsed = EdgeTtsRequestSchema.parse({
      text: text.slice(0, 8_000),
      voice: this.selectVoice(options.voiceId, options.languageTag),
      rate: clamp(options.rate ?? 0.9, 0.5, 2),
      pitch: clamp(options.pitch ?? 1, 0.5, 2),
      volume: clamp(options.volume ?? 1, 0, 1),
    });
    recordDiagnostic("info", "tts.edge.voice", parsed.voice);

    const blob = await this.synthesizeCachedBlob(parsed, signal);
    await this.playAudioBlob(blob, parsed.rate, parsed.volume, signal);
  }

  public prefetch(
    text: string,
    options: {
      voiceId?: string;
      languageTag?: string;
      rate?: number;
      pitch?: number;
      volume?: number;
    } = {},
  ): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.capabilityReason) return;
    if (!getEdgeEndpoint() && !canUseNativeEdgeTransport()) return;
    void loadContracts()
      .then(({ EdgeTtsRequestSchema }) => {
        const parsed = EdgeTtsRequestSchema.parse({
          text: trimmed.slice(0, 8_000),
          voice: this.selectVoice(options.voiceId, options.languageTag),
          rate: clamp(options.rate ?? 0.9, 0.5, 2),
          pitch: clamp(options.pitch ?? 1, 0.5, 2),
          volume: clamp(options.volume ?? 1, 0, 1),
        });
        return this.synthesizeCachedBlob(parsed);
      })
      .catch(() => undefined);
  }

  private audioCacheKey(parsed: EdgeTtsRequest): string {
    return `${parsed.voice}|${parsed.rate}|${parsed.pitch}|${parsed.text}`;
  }

  private async waitWithAbort<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) throw abortError();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  private async synthesizeCachedBlob(
    parsed: EdgeTtsRequest,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (signal?.aborted) throw abortError();
    const key = this.audioCacheKey(parsed);
    let task = this.audioCache.get(key);
    if (task) {
      // Refresh LRU recency
      this.audioCache.delete(key);
      this.audioCache.set(key, task);
      return this.waitWithAbort(task, signal);
    }

    task = (async () => {
      let blob: Blob;
      const endpoint = getEdgeEndpoint();
      if (endpoint) {
        blob = await this.fetchGatewayAudio(endpoint, parsed);
      } else if (canUseNativeEdgeTransport()) {
        try {
          blob = await synthesizeEdgeDirect(parsed);
        } catch (error) {
          const failure =
            error instanceof Error
              ? error
              : new Error("Edge speech transport failed");
          recordDiagnostic("error", "tts.edge.direct", failure);
          throw failure;
        }
      } else {
        throw new Error(
          "Edge-compatible speech requires the native app or a configured gateway",
        );
      }
      if (blob.size === 0) {
        const error = new Error("Edge speech returned empty audio");
        recordDiagnostic("error", "tts.edge.audio", error);
        throw error;
      }
      return blob;
    })();

    this.audioCache.set(key, task);
    if (this.audioCache.size > MAX_AUDIO_CACHE_ENTRIES) {
      const oldest = this.audioCache.keys().next().value;
      if (oldest !== undefined) this.audioCache.delete(oldest);
    }
    task.catch(() => {
      if (this.audioCache.get(key) === task) this.audioCache.delete(key);
    });
    return this.waitWithAbort(task, signal);
  }

  public async pause(): Promise<void> {
    this.paused = true;
    this.active?.pause();
  }

  public async resume(): Promise<void> {
    this.paused = false;
    if (this.active) await this.active.play();
  }

  public async stop(): Promise<void> {
    this.activeCancel?.(abortError());
    this.active?.pause();
    this.active?.removeAttribute("src");
    if (this.activeUrl) URL.revokeObjectURL(this.activeUrl);
    this.active = undefined;
    this.activeUrl = undefined;
    this.activeCancel = undefined;
  }

  private async fetchGatewayAudio(
    endpoint: string,
    parsed: EdgeTtsRequest,
  ): Promise<Blob> {
    const requestInit: RequestInit = {
      method: "POST",
      headers: { accept: "audio/mpeg", "content-type": "application/json" },
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(25_000),
    };
    let response: Response;
    try {
      response = await fetch(endpoint, requestInit);
    } catch (error) {
      const failure =
        error instanceof Error
          ? error
          : new Error("Edge speech request failed");
      recordDiagnostic("error", "tts.edge.request", failure);
      throw failure;
    }
    if (!response.ok) {
      const failure = new Error(`Edge speech failed (${response.status})`);
      recordDiagnostic("error", "tts.edge.response", failure);
      if (response.status === 503) {
        const body = (await response.json().catch(() => undefined)) as
          { error?: { message?: string } } | undefined;
        const message = body?.error?.message ?? "";
        if (/not configured/i.test(message)) {
          this.capabilityReason =
            "Edge cloud speech is not configured; using on-device voices";
          recordDiagnostic(
            "warn",
            "tts.edge.capability",
            this.capabilityReason,
          );
        }
      } else {
        await response.body?.cancel();
      }
      throw failure;
    }
    this.capabilityReason = undefined;
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.startsWith("audio/")) {
      await response.body?.cancel();
      const failure = new Error("Edge speech returned a non-audio response");
      recordDiagnostic("error", "tts.edge.response", failure);
      throw failure;
    }
    return response.blob();
  }

  private async playAudioBlob(
    blob: Blob,
    rate: number,
    volume: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.preload = "auto";
    audio.volume = clamp(volume, 0, 1);
    audio.playbackRate = clamp(rate, 0.5, 2);
    this.active = audio;
    this.activeUrl = url;
    recordDiagnostic(
      "info",
      "tts.edge.playback",
      `Playing ${blob.size} audio bytes`,
    );

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", abort);
        audio.onended = null;
        audio.onerror = null;
        if (this.active === audio) this.active = undefined;
        if (this.activeUrl === url) this.activeUrl = undefined;
        if (this.activeCancel === fail) this.activeCancel = undefined;
        URL.revokeObjectURL(url);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        audio.pause();
        audio.removeAttribute("src");
        cleanup();
        reject(error);
      };
      const abort = () => fail(abortError());
      this.activeCancel = fail;
      signal?.addEventListener("abort", abort, { once: true });
      audio.onended = finish;
      audio.onerror = () => {
        const error = new Error("Edge audio playback failed");
        recordDiagnostic("error", "tts.edge.playback", error);
        fail(error);
      };
      if (!this.paused) {
        void audio.play().catch((error: unknown) => {
          const failure =
            error instanceof Error
              ? error
              : new Error("Edge audio playback failed");
          recordDiagnostic("error", "tts.edge.playback", failure);
          fail(failure);
        });
      }
    });
  }

  private selectVoice(requested?: string, languageTag?: string): string {
    const candidates =
      this.advertisedVoices.length > 0
        ? this.advertisedVoices
        : BUILTIN_EDGE_VOICES;
    if (requested && /^[A-Za-z0-9-]{2,80}$/.test(requested)) {
      const selected = candidates.find((voice) => voice.id === requested);
      if (selected) return selected.id;
    }
    const wanted = languageBase(languageTag);
    const matching = candidates.find(
      (voice) => languageBase(voice.language) === wanted,
    );
    return matching?.id ?? candidates[0]?.id ?? DEFAULT_EDGE_VOICE;
  }

  private async fetchVoices(
    voicesEndpoint: string,
    signal?: AbortSignal,
  ): Promise<SpeechVoice[]> {
    if (!voicesEndpoint) return [];
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 2_500);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await fetch(voicesEndpoint, {
        headers: { accept: "application/json" },
        signal: controller.signal,
        cache: "no-cache",
      });
      if (!response.ok) return [];
      const payload: unknown = await response.json();
      const { EdgeTtsVoicesResponseSchema } = await loadContracts();
      const parsed = EdgeTtsVoicesResponseSchema.safeParse(
        Array.isArray(payload) ? { voices: payload } : payload,
      );
      if (!parsed.success) return [];
      this.advertisedVoices = parsed.data.voices.map(remoteVoice);
      this.voicesExpiresAt = Date.now() + VOICE_CACHE_TTL_MS;
      return this.advertisedVoices;
    } catch {
      return [];
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
}

export function isEdgeSpeechConfigured(): boolean {
  return Boolean(getEdgeEndpoint()) || canUseNativeEdgeTransport();
}
