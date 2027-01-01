export type MediaActivityStatus =
  | "idle"
  | "loading"
  | "ready"
  | "playing"
  | "paused"
  | "stopped"
  | "speaking"
  | "error";

export type MediaActivitySnapshot = {
  midiStatus: MediaActivityStatus;
  speechStatus: MediaActivityStatus;
  mediaVisible: boolean;
  isAudioPlaying: boolean;
  everActivated: boolean;
};

let midiStatus: MediaActivityStatus = "idle";
let midiVisible = false;
let speechStatus: MediaActivityStatus = "idle";
let speechVisible = false;
let everActivated = false;

let snapshot: MediaActivitySnapshot = {
  midiStatus: "idle",
  speechStatus: "idle",
  mediaVisible: false,
  isAudioPlaying: false,
  everActivated: false,
};

const listeners = new Set<() => void>();

function emitIfChanged(): void {
  const mediaVisible = midiVisible || speechVisible;
  const isAudioPlaying =
    midiStatus === "playing" || speechStatus === "speaking";
  if (mediaVisible || isAudioPlaying) everActivated = true;
  if (
    snapshot.midiStatus === midiStatus &&
    snapshot.speechStatus === speechStatus &&
    snapshot.mediaVisible === mediaVisible &&
    snapshot.isAudioPlaying === isAudioPlaying &&
    snapshot.everActivated === everActivated
  ) {
    return;
  }
  snapshot = {
    midiStatus,
    speechStatus,
    mediaVisible,
    isAudioPlaying,
    everActivated,
  };
  for (const listener of listeners) listener();
}

export function subscribeMediaActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getMediaActivitySnapshot(): MediaActivitySnapshot {
  return snapshot;
}

export function reportMidiActivity(
  status: MediaActivityStatus,
  visible: boolean,
): void {
  const prev = midiStatus;
  midiStatus = status;
  midiVisible = visible;
  emitIfChanged();
  if (
    prev !== status &&
    (status === "loading" || status === "playing") &&
    speechStatus === "speaking"
  ) {
    void import("./speech-player.js")
      .then((module) => module.speechPlayer.pause())
      .catch(() => undefined);
  }
}

export function reportSpeechActivity(
  status: MediaActivityStatus,
  visible: boolean,
): void {
  speechStatus = status;
  speechVisible = visible;
  emitIfChanged();
}
