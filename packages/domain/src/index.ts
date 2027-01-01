import type { ChordDocumentV2, ChordRef } from "@gys/contracts";

type CacheEntry = {
  ref: ChordRef;
  document: ChordDocumentV2;
  bytes: number;
  pinned: boolean;
};

export type ChordCacheStats = {
  bytes: number;
  entries: number;
  pinned: number;
  limit: number;
};

export class MemoryChordCache {
  private readonly entries = new Map<string, CacheEntry>();
  private usedBytes = 0;

  public constructor(private readonly limitBytes = 25 * 1024 * 1024) {}

  public async get(songId: string): Promise<ChordDocumentV2 | undefined> {
    const entry = this.entries.get(songId);
    if (!entry) return undefined;
    this.entries.delete(songId);
    this.entries.set(songId, entry);
    return entry.document;
  }

  public async putAtomic(
    ref: ChordRef,
    document: ChordDocumentV2,
    bytes: Uint8Array,
  ): Promise<void> {
    if (bytes.byteLength > this.limitBytes)
      throw new Error("chord exceeds cache limit");
    const previous = this.entries.get(ref.songId);
    if (previous) {
      this.usedBytes -= previous.bytes;
      this.entries.delete(ref.songId);
    }
    this.entries.set(ref.songId, {
      ref,
      document,
      bytes: bytes.byteLength,
      pinned: previous?.pinned ?? false,
    });
    this.usedBytes += bytes.byteLength;
    await this.gc();
  }

  public async remove(songId: string): Promise<void> {
    const previous = this.entries.get(songId);
    if (previous) this.usedBytes -= previous.bytes;
    this.entries.delete(songId);
  }

  public getRef(songId: string): ChordRef | undefined {
    return this.entries.get(songId)?.ref;
  }

  public async isCurrent(ref: ChordRef): Promise<boolean> {
    const entry = this.entries.get(ref.songId);
    return Boolean(
      entry &&
      entry.ref.sha256 === ref.sha256 &&
      entry.ref.size === ref.size &&
      (entry.ref.sourceCommit === ref.sourceCommit ||
        !("sourceCommit" in entry.document)),
    );
  }

  public async pin(songId: string, pinned: boolean): Promise<void> {
    const entry = this.entries.get(songId);
    if (!entry || entry.pinned === pinned) return;
    entry.pinned = pinned;
    if (!pinned) await this.gc();
  }

  public async stats(): Promise<ChordCacheStats> {
    let pinned = 0;
    for (const entry of this.entries.values()) if (entry.pinned) pinned += 1;
    return {
      bytes: this.usedBytes,
      entries: this.entries.size,
      pinned,
      limit: this.limitBytes,
    };
  }

  public async gc(): Promise<void> {
    if (this.usedBytes <= this.limitBytes) return;
    for (const [songId, entry] of this.entries) {
      if (this.usedBytes <= this.limitBytes) break;
      if (entry.pinned) continue;
      this.usedBytes -= entry.bytes;
      this.entries.delete(songId);
    }
  }
}

export interface AudibleSession {
  kind: "midi" | "speech";
  id: string;
  pause(): Promise<void>;
  stop(): Promise<void>;
}

export class MediaCoordinator {
  private current: AudibleSession | undefined;
  private startGeneration = 0;

  public async start(session: AudibleSession): Promise<void> {
    if (this.current?.id === session.id) return;
    const generation = ++this.startGeneration;
    const previous = this.current;
    if (previous) await previous.pause();
    if (this.startGeneration !== generation) {
      await session.pause();
      return;
    }
    this.current = session;
  }

  public async stop(id?: string): Promise<void> {
    if (!this.current || (id !== undefined && this.current.id !== id)) return;
    this.startGeneration += 1;
    const active = this.current;
    this.current = undefined;
    await active.stop();
  }

  public active(): AudibleSession | undefined {
    return this.current;
  }
}

export type RawMidiEvent =
  | {
      tick: number;
      type: "noteOn";
      note: number;
      velocity: number;
      channel?: number;
    }
  | { tick: number; type: "noteOff"; note: number; channel?: number }
  | { tick: number; type: "program"; program: number; channel?: number };

export type RawMidi = {
  ppq: number;
  tempo: number;
  tracks: Array<{ channel: number; events: RawMidiEvent[] }>;
};

export type NormalizedMidiEvent = RawMidiEvent & { channel: number };
export type NormalizedMidi = {
  ppq: number;
  tempo: number;
  events: NormalizedMidiEvent[];
};

const MIDI_MIN_TEMPO = 30;
const MIDI_MAX_TEMPO = 220;

export function normalizeMidi(midi: RawMidi): NormalizedMidi {
  const events = midi.tracks.flatMap((track) =>
    track.events.map((event) => {
      const rawChannel = event.channel ?? track.channel;
      return {
        ...event,
        channel: Number.isFinite(rawChannel)
          ? Math.max(0, Math.min(15, Math.trunc(rawChannel)))
          : 0,
      };
    }),
  );
  events.sort((left, right) => left.tick - right.tick);
  const ppq = Number.isFinite(midi.ppq)
    ? Math.max(1, Math.trunc(midi.ppq))
    : 480;
  const tempo = Number.isFinite(midi.tempo)
    ? Math.max(MIDI_MIN_TEMPO, Math.min(MIDI_MAX_TEMPO, midi.tempo))
    : 120;
  return { ppq, tempo, events };
}

export type { ChordDocumentV2, ChordRef };

export * from "./chord-sync.js";
export * from "./bible.js";
export * from "./speech.js";
export * from "./midi.js";
export * from "./midi-playlist.js";
export * from "./midi-parser.js";
export * from "./midi-loader.js";
export * from "./edge-ms-gec.js";
