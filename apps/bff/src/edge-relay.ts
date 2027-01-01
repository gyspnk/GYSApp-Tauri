// Keyless Edge read-aloud, run from the Worker so the browser can use it.
//
// The browser cannot speak to Microsoft's endpoint directly: the handshake
// needs headers a page may not set (Origin, User-Agent, cookies) and the audio
// arrives over a WebSocket that carries no credentials. Cloudflare Workers can
// open that socket, so the Worker relays one utterance and answers the browser
// with a normal audio/mpeg body.
import type { EdgeTtsRequest } from "@gys/contracts";
import {
  EDGE_TRUSTED_CLIENT_TOKEN,
  SEC_MS_GEC_VERSION_PREFIX,
  generateSecMsGecV2,
} from "./edge-ms-gec.js";

export const EDGE_RELAY_TIMEOUT_MS = 20_000;
export const EDGE_RELAY_MAX_BYTES = 10 * 1024 * 1024;
// A recent Edge build. Bump from
// https://edgeupdates.microsoft.com/api/products?view=enterprise when the
// handshake starts answering 403 again.
const SEC_MS_GEC_VERSION = `${SEC_MS_GEC_VERSION_PREFIX}-158.0.4357.0`;
// A Worker opens the socket through fetch with the Upgrade header; a wss:
// URL is rejected by the Worker runtime, so this stays https:.
const ENDPOINT =
  "https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";

// --- speech ---------------------------------------------------------------

function escapeSsml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function percent(value: number): string {
  const rounded = Math.round(value);
  return `${rounded >= 0 ? "+" : ""}${rounded}%`;
}

const HEADER_DECODER = new TextDecoder();
const AUDIO_PATH_HEADER_RE = /Path\s*[:=]\s*audio\b|"Path"\s*:\s*"audio"/i;

export function buildEdgeSsml(request: EdgeTtsRequest): string {
  return [
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>",
    `<voice name='${escapeSsml(request.voice)}'>`,
    `<prosody rate='${percent((request.rate - 1) * 100)}' pitch='${percent((request.pitch - 1) * 50)}' volume='${percent((request.volume - 1) * 100)}'>`,
    escapeSsml(request.text),
    "</prosody></voice></speak>",
  ].join("");
}

export interface EdgeSocket {
  send(data: string): void;
  close(): void;
  onMessage(listener: (data: string | ArrayBuffer | Blob) => void): void;
  onClose(listener: (reason?: string) => void): void;
}

/** Reads the `<n>` framed binary packets: 2-byte header length, JSON/headers, audio. */
export function edgeAudioChunk(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 2) return undefined;
  const headerLength = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
  if (bytes.length < 2 + headerLength) return undefined;
  const header = HEADER_DECODER.decode(bytes.subarray(2, 2 + headerLength));
  if (!AUDIO_PATH_HEADER_RE.test(header)) return undefined;
  return bytes.subarray(2 + headerLength);
}

export function edgeRequestId(bytes: Uint8Array): string {
  return Array.from(bytes.subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function collectEdgeAudio(
  socket: EdgeSocket,
  request: EdgeTtsRequest,
  options: { nowMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ArrayBuffer> {
  if (options.signal?.aborted) {
    try {
      socket.close();
    } catch {
      // Ignore close errors during teardown.
    }
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Edge speech aborted");
  }
  const nowMs = options.nowMs ?? Date.now();
  const requestId = edgeRequestId(crypto.getRandomValues(new Uint8Array(16)));
  const timestamp = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Counted so a refusal can say what the upstream actually sent.
  const seen = { text: 0, binary: 0, first: "" };
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    let settled = false;
    let pendingWork = Promise.resolve();
    const onAbort = () =>
      settle(
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error("Edge speech aborted"),
      );
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        socket.close();
      } catch {
        // Ignore close errors during teardown.
      }
      if (error) {
        reject(error);
        return;
      }
      if (!total) {
        reject(
          new Error(
            `Edge speech returned no audio (text ${seen.text}, binary ${seen.binary}, first ${seen.first.slice(0, 120)})`,
          ),
        );
        return;
      }
      const audio = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(audio.buffer as ArrayBuffer);
    };
    const timer = setTimeout(
      () => settle(new Error("Edge speech timed out")),
      options.timeoutMs ?? EDGE_RELAY_TIMEOUT_MS,
    );
    options.signal?.addEventListener("abort", onAbort, { once: true });
    socket.onClose((reason) => {
      void pendingWork.finally(() =>
        settle(new Error(reason || "Edge speech closed")),
      );
    });
    socket.onMessage((data) => {
      if (settled) return;
      pendingWork = pendingWork
        .then(async () => {
          if (settled) return;
          if (typeof data === "string") {
            seen.text += 1;
            if (!seen.first) seen.first = data.replace(/\r\n/g, " ");
            if (data.includes("Path:turn.end")) settle();
            return;
          }
          seen.binary += 1;
          // The runtime hands binary frames over as Blob or ArrayBuffer depending
          // on the platform build; normalise before reading the 2-byte header.
          const bytes =
            data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : data instanceof Blob
                ? new Uint8Array(await data.arrayBuffer())
                : ArrayBuffer.isView(data as ArrayBufferView)
                  ? new Uint8Array(
                      (data as ArrayBufferView).buffer,
                      (data as ArrayBufferView).byteOffset,
                      (data as ArrayBufferView).byteLength,
                    )
                  : undefined;
          if (settled || !bytes?.length) return;
          const chunk = edgeAudioChunk(bytes);
          if (!chunk?.length) return;
          if (total + chunk.byteLength > EDGE_RELAY_MAX_BYTES) {
            settle(new Error("Edge speech is too large"));
            return;
          }
          chunks.push(chunk);
          total += chunk.byteLength;
        })
        .catch((error: unknown) => {
          settle(
            error instanceof Error
              ? error
              : new Error("Edge speech decode failed"),
          );
        });
    });
    try {
      socket.send(
        [
          `X-Timestamp:${timestamp}`,
          "Content-Type:application/json; charset=utf-8",
          "Path:speech.config",
          "",
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: {
                    sentenceBoundaryEnabled: "false",
                    wordBoundaryEnabled: "false",
                  },
                  outputFormat: "audio-24khz-48kbitrate-mono-mp3",
                },
              },
            },
          }),
        ].join("\r\n"),
      );
      socket.send(
        [
          `X-RequestId:${requestId}`,
          "Content-Type:application/ssml+xml",
          `X-Timestamp:${timestamp}`,
          "Path:ssml",
          "",
          buildEdgeSsml(request),
        ].join("\r\n"),
      );
    } catch (error) {
      settle(
        error instanceof Error ? error : new Error("Edge speech send failed"),
      );
    }
  });
}

export async function connectEdgeSocket(
  options: {
    nowMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<EdgeSocket> {
  const nowMs = options.nowMs ?? Date.now();
  const url = new URL(ENDPOINT);
  url.searchParams.set("TrustedClientToken", EDGE_TRUSTED_CLIENT_TOKEN);
  url.searchParams.set("Sec-MS-GEC", generateSecMsGecV2(nowMs));
  url.searchParams.set("Sec-MS-GEC-Version", SEC_MS_GEC_VERSION);
  url.searchParams.set(
    "ConnectionId",
    edgeRequestId(crypto.getRandomValues(new Uint8Array(16))),
  );
  const handshakeSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000);
  const response = await (options.fetchImpl ?? fetch)(url.toString(), {
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Accept: "*/*",
      Origin: ORIGIN,
      "User-Agent": USER_AGENT,
    },
    signal: handshakeSignal,
  });
  const socket = response.webSocket;
  if (!socket) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Edge handshake failed with ${response.status}`);
  }
  const listeners: ((data: string | ArrayBuffer | Blob) => void)[] = [];
  const closes: ((reason?: string) => void)[] = [];
  let closed = false;
  let closeReason: string | undefined;
  const emitClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const listener of closes) listener(reason);
  };
  socket.addEventListener("message", (event) => {
    for (const listener of listeners)
      listener(event.data as string | ArrayBuffer);
  });
  socket.addEventListener("error", () => {
    emitClose("Edge speech socket error");
  });
  socket.addEventListener("close", (event) => {
    emitClose(
      event.reason || event.code
        ? String(event.reason || event.code)
        : undefined,
    );
  });
  socket.accept();
  return {
    send: (data) => socket.send(data),
    close: () => socket.close(),
    onMessage: (listener) => listeners.push(listener),
    onClose: (listener) => {
      closes.push(listener);
      if (closed) listener(closeReason);
    },
  };
}

export async function synthesizeEdgeSpeech(
  request: EdgeTtsRequest,
  deps: {
    nowMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    connect?: (options: {
      nowMs?: number;
      fetchImpl?: typeof fetch;
      signal?: AbortSignal;
    }) => Promise<EdgeSocket>;
  } = {},
): Promise<ArrayBuffer> {
  const nowMs = deps.nowMs ?? Date.now();
  const socket = await (deps.connect ?? connectEdgeSocket)({
    nowMs,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  return collectEdgeAudio(socket, request, {
    nowMs,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
}
