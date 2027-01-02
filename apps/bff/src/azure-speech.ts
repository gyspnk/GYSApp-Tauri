// Optional Azure Speech path for the Edge voice set.
//
// The relay (`EDGE_TTS_URL`) needs somebody to host a gateway; Azure Speech is
// the supported cloud service behind the same voice names, so two protected
// bindings are enough to make cloud narration work without extra
// infrastructure. Unset bindings leave the previous behaviour untouched.
import type { EdgeTtsRequest } from "@gys/contracts";

export const AZURE_SPEECH_TIMEOUT_MS = 20_000;
export const AZURE_SPEECH_MAX_BYTES = 10 * 1024 * 1024;
const OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

function escapeSsml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function signed(value: number, unit: string): string {
  const rounded = Math.round(value);
  return `${rounded >= 0 ? "+" : ""}${rounded}${unit}`;
}

export function buildAzureSsml(request: EdgeTtsRequest): string {
  // Prosody attributes are omitted at their neutral value: Azure rejects a
  // pitch expressed in Hz as "+0Hz", and an absent attribute already means
  // "unchanged".
  const prosody: string[] = [];
  if (request.rate !== 1)
    prosody.push(`rate="${signed((request.rate - 1) * 100, "%")}"`);
  if (request.pitch !== 1)
    prosody.push(`pitch="${signed((request.pitch - 1) * 50, "%")}"`);
  if (request.volume !== 1)
    prosody.push(`volume="${signed((request.volume - 1) * 100, "%")}"`);
  const open = prosody.length ? `<prosody ${prosody.join(" ")}>` : "";
  const close = prosody.length ? "</prosody>" : "";
  return [
    '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">',
    `<voice name="${escapeSsml(request.voice)}">`,
    open,
    escapeSsml(request.text),
    close,
    "</voice></speak>",
  ].join("");
}

export function azureSpeechUrl(region: string): string {
  const normalized = region.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(normalized)) {
    throw new Error("Invalid Azure speech region");
  }
  return `https://${normalized}.tts.speech.microsoft.com/cognitiveservices/v1`;
}

export async function synthesizeAzureSpeech(
  request: EdgeTtsRequest,
  options: {
    key: string;
    region: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<ArrayBuffer> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AZURE_SPEECH_TIMEOUT_MS);
  const abort = () => controller.abort();
  if (options.signal?.aborted) {
    clearTimeout(timer);
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Azure speech aborted");
  }
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetchImpl(azureSpeechUrl(options.region), {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": options.key,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": OUTPUT_FORMAT,
        "User-Agent": "GYSApp",
      },
      body: buildAzureSsml(request),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Azure speech failed (${response.status})`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.startsWith("audio/")) {
      await response.body?.cancel();
      throw new Error("Azure speech returned invalid media");
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (
      Number.isFinite(contentLength) &&
      contentLength > AZURE_SPEECH_MAX_BYTES
    ) {
      await response.body?.cancel();
      throw new Error("Azure speech media is too large");
    }
    if (!response.body) throw new Error("Azure speech returned no audio");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        if (options.signal?.aborted || controller.signal.aborted) {
          await reader.cancel();
          throw new Error("Azure speech aborted");
        }
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > AZURE_SPEECH_MAX_BYTES) {
          await reader.cancel();
          throw new Error("Azure speech media is too large");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (!total) throw new Error("Azure speech returned no audio");
    const audio = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      audio.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return audio.buffer as ArrayBuffer;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}
