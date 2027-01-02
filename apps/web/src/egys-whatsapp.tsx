import { useEffect, useRef, useState } from "react";
import { recordDiagnostic } from "./diagnostics.js";
import {
  describeEgysError,
  EGYS_LOGIN_TIMEOUT_MS as EGYS_REQUEST_TIMEOUT_MS,
  requestEgysProvider,
  egysWhatsAppTrackingUrl,
} from "./egys.js";
import {
  describeTrackingGap,
  describeUnmatchedTrackingFrame,
  parseWhatsAppTrackingEvent,
} from "./egys-whatsapp-tracking.js";
import { translate, type Locale } from "./i18n.js";

type Challenge = {
  referenceid?: string;
  referenceId?: string;
  mobilephone?: string;
  mobilePhone?: string;
  content: string;
};
const LOGIN_TIMEOUT_MS = 120_000;

/**
 * The provider follows the same convention as its own start response (digits
 * with the country code, e.g. `6285176756451`), so the tracking event's sender
 * number is normalized before confirmation: no `+`, no separators, and local
 * `0…` numbers become `62…`.
 */
const REFERENCE_KEY = "gys-wa-reference";

function readStoredReference(): string {
  try {
    return window.sessionStorage.getItem(REFERENCE_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeReference(reference: string): void {
  try {
    if (reference) window.sessionStorage.setItem(REFERENCE_KEY, reference);
    else window.sessionStorage.removeItem(REFERENCE_KEY);
  } catch {
    // Private modes can refuse session storage; the in-memory value still works.
  }
}

const NON_RETRYABLE_CLOSE_CODES = new Set([4401, 4403, 4404, 4410]);

export function providerPhone(raw: string): string {
  const withoutJid = raw.trim().split("@")[0]?.split(":")[0] ?? "";
  let digits = withoutJid.replace(/[^0-9]/g, "");
  if (digits.startsWith("0")) digits = `62${digits.slice(1)}`;
  return digits;
}

/** Lives inside the provider button; clicking that button starts a fresh attempt. */
export function EgysWhatsApp({
  locale,
  onComplete,
  onCancel,
  onExpire,
  onError,
  messagingWindow,
}: {
  locale: Locale;
  onComplete: (signal: AbortSignal) => Promise<void>;
  onCancel: () => void;
  /** The deadline passed without a tracking confirmation. */
  onExpire?: () => void;
  /** A terminal failure, surfaced next to the badge so it is readable. */
  onError?: (message: string) => void;
  messagingWindow: Window | null;
}) {
  const [seconds, setSeconds] = useState(LOGIN_TIMEOUT_MS / 1000);
  const [status, setStatus] = useState(() =>
    translate(locale, "egys.wa.preparing"),
  );
  const [error, setError] = useState("");
  // Keep callbacks and locale off the attempt's dependency list: a fresh
  // closure or locale update must not restart the socket or reset the deadline.
  const onExpireRef = useRef(onExpire);
  const onErrorRef = useRef(onError);
  const localeRef = useRef(locale);
  useEffect(() => {
    onExpireRef.current = onExpire;
    onErrorRef.current = onError;
    localeRef.current = locale;
  }, [onExpire, onError, locale]);
  useEffect(() => {
    const controller = new AbortController();
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    const decoder = new TextDecoder();
    let socket: WebSocket | undefined;
    let reference = "";
    let launched = false;
    let confirming = false;
    let reconnect = 0;
    let retries = 0;
    let unmatchedLogged = false;
    let wasHidden = false;
    let probeInFlight = false;
    let connectFn: (() => void) | undefined;
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        wasHidden = true;
        return;
      }
      if (
        document.visibilityState !== "visible" ||
        !wasHidden ||
        controller.signal.aborted ||
        confirming ||
        !reference
      )
        return;
      wasHidden = false;
      if (!socket || socket.readyState >= WebSocket.CLOSING) {
        retries = 0;
        connectFn?.();
      }
      if (launched && !probeInFlight) {
        probeInFlight = true;
        void onComplete(controller.signal)
          .then(
            () => {
              if (controller.signal.aborted) return;
              storeReference("");
              stop(false);
            },
            () => undefined,
          )
          .finally(() => {
            probeInFlight = false;
          });
      }
    };
    const onOnline = () => {
      if (controller.signal.aborted || confirming || !reference) return;
      if (!socket || socket.readyState >= WebSocket.CLOSING) {
        retries = 0;
        connectFn?.();
      }
    };
    const stop = (closePending = true) => {
      controller.abort();
      clearInterval(ticker);
      clearTimeout(timeout);
      clearTimeout(reconnect);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      const activeSocket = socket;
      socket = undefined;
      activeSocket?.close();
      if (closePending && !launched) messagingWindow?.close();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    const ticker = window.setInterval(() => {
      setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    }, 1000);
    const timeout = window.setTimeout(() => {
      // The badge disappears either way, but the account panel keeps an
      // explanation: a silent expiry reads as "nothing happened".
      if (!controller.signal.aborted) {
        recordDiagnostic(
          "warn",
          "egys.whatsapp.timeout",
          new Error("No tracking confirmation before the deadline"),
        );
        onExpireRef.current?.();
      }
      stop();
      onCancel();
    }, LOGIN_TIMEOUT_MS);
    const fail = (message: string) => {
      if (controller.signal.aborted) return;
      recordDiagnostic("warn", "egys.whatsapp", new Error(message));
      setError(message);
      onErrorRef.current?.(message);
      stop();
    };
    if (!messagingWindow || messagingWindow.closed) {
      fail(translate(localeRef.current, "egys.wa.popupBlocked"));
      return () => stop(false);
    }
    const confirm = async (code: string, mobilephone: string) => {
      if (confirming || controller.signal.aborted) return;
      confirming = true;
      clearTimeout(reconnect);
      const activeSocket = socket;
      socket = undefined;
      activeSocket?.close(1000, "Confirming");
      setStatus(translate(localeRef.current, "egys.wa.verifying"));
      const sleep = (delay: number) =>
        new Promise<void>((resolve) => {
          if (controller.signal.aborted) {
            resolve();
            return;
          }
          const done = () => {
            window.clearTimeout(timer);
            controller.signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = window.setTimeout(done, delay);
          controller.signal.addEventListener("abort", done, { once: true });
        });
      // Send the number the WhatsApp frame reported, which is what the
      // provider's own login page posts; the reference is judged against it.
      const requestConfirm = () =>
        requestEgysProvider(
          "whatsapp/confirm",
          {
            otp: code,
            mobilephone: providerPhone(mobilephone),
            ...(reference || readStoredReference()
              ? { referenceid: reference || readStoredReference() }
              : {}),
          },
          controller.signal,
          EGYS_REQUEST_TIMEOUT_MS,
        );
      const pollProfile = async (backoff: readonly number[]) => {
        let lastError: unknown;
        for (const delay of backoff) {
          if (delay) await sleep(delay);
          if (controller.signal.aborted) return "aborted" as const;
          try {
            await onComplete(controller.signal);
            return true;
          } catch (err) {
            lastError = err;
            recordDiagnostic("warn", "egys.whatsapp.profile", err);
          }
        }
        return lastError;
      };
      recordDiagnostic(
        "info",
        "egys.whatsapp.confirm.request",
        new Error(
          `phone=${mobilephone.replace(/[^0-9]/g, "").slice(0, 2)}… (${mobilephone.replace(/[^0-9]/g, "").length} digits, plus=${mobilephone.startsWith("+")}), otp=${code.length} digits`,
        ),
      );
      let confirmError: unknown;
      try {
        await requestConfirm();
      } catch (err) {
        confirmError = err;
        recordDiagnostic("warn", "egys.whatsapp.confirm", err);
      }
      if (controller.signal.aborted) return;
      if (!confirmError) {
        // Confirmation succeeded; stop the 120 s login-wait timer so a slow
        // profile endpoint cannot later fire onExpire and overwrite this state.
        clearTimeout(timeout);
        clearInterval(ticker);
        const result = await pollProfile([0, 350, 800, 1500, 3000, 5000, 8000]);
        if (result === "aborted" || controller.signal.aborted) return;
        if (result === true) {
          storeReference("");
          stop(false);
          return;
        }
        const late = translate(localeRef.current, "egys.wa.profileDelayed");
        recordDiagnostic("warn", "egys.whatsapp.profile.late", new Error(late));
        setStatus(translate(localeRef.current, "egys.wa.waitingProfile"));
        onErrorRef.current?.(late);
        return;
      }
      // The WhatsApp reply may have completed the login even though this POST
      // was rejected. Check the profile once before retrying, then give the
      // provider a short grace window for a reply that is still in flight.
      const immediate = await pollProfile([0]);
      if (immediate === "aborted" || controller.signal.aborted) return;
      if (immediate === true) {
        storeReference("");
        stop(false);
        return;
      }
      await sleep(800);
      if (controller.signal.aborted) return;
      try {
        await requestConfirm();
        confirmError = undefined;
      } catch (err) {
        confirmError = err;
        recordDiagnostic("warn", "egys.whatsapp.confirm.retry", err);
      }
      if (!confirmError) {
        clearTimeout(timeout);
        clearInterval(ticker);
        const result = await pollProfile([0, 350, 800]);
        if (result === "aborted" || controller.signal.aborted) return;
        if (result === true) {
          storeReference("");
          stop(false);
          return;
        }
      }
      const result = await pollProfile([0, 700, 1600, 3000]);
      if (result === "aborted" || controller.signal.aborted) return;
      if (result === true) {
        storeReference("");
        stop(false);
        return;
      }
      // Prefer the provider's reason for rejecting the code: the profile miss
      // is only a symptom and would hide the actionable message.
      const failure =
        confirmError ?? (result instanceof Error ? result : undefined);
      fail(describeEgysError(failure));
    };
    void requestEgysProvider<Challenge>(
      "whatsapp/start",
      {},
      controller.signal,
      EGYS_REQUEST_TIMEOUT_MS,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        reference = data.referenceid ?? data.referenceId ?? "";
        storeReference(reference);
        const phone = data.mobilephone ?? data.mobilePhone;
        if (!reference || !phone || !data.content) {
          fail(translate(localeRef.current, "egys.wa.invalidResponse"));
          return;
        }
        if (messagingWindow.closed) {
          fail(translate(localeRef.current, "egys.wa.tabClosed"));
          return;
        }
        recordDiagnostic(
          "info",
          "egys.whatsapp.start",
          new Error(`Prepared reference (${reference.length} chars)`),
        );
        const launchWhatsApp = () => {
          if (launched || controller.signal.aborted) return;
          try {
            messagingWindow.location.replace(
              `https://api.whatsapp.com/send?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(data.content)}`,
            );
            launched = true;
          } catch {
            fail(translate(localeRef.current, "egys.wa.openFailed"));
            return;
          }
        };
        const connect = () => {
          if (controller.signal.aborted || confirming) return;
          clearTimeout(reconnect);
          setStatus(translate(localeRef.current, "egys.wa.connecting"));
          let current: WebSocket;
          try {
            current = new WebSocket(egysWhatsAppTrackingUrl(reference));
          } catch {
            fail(translate(localeRef.current, "egys.wa.verifyFailed"));
            return;
          }
          current.binaryType = "arraybuffer";
          socket = current;
          const handleRawText = (rawText: string) => {
            if (controller.signal.aborted || socket !== current) return;
            let payload: unknown;
            try {
              payload = JSON.parse(rawText);
            } catch {
              return;
            }
            const parsed = parseWhatsAppTrackingEvent(payload, reference);
            if (!parsed) {
              if (!unmatchedLogged) {
                // One trace per attempt: an upstream payload change is the
                // failure nobody can see from the badge alone.
                unmatchedLogged = true;
                const frame = describeUnmatchedTrackingFrame(
                  payload,
                  reference,
                );
                if (frame)
                  recordDiagnostic(
                    "warn",
                    "egys.whatsapp.tracking.unmatched",
                    new Error(frame),
                  );
              }
              return;
            }
            if (parsed.type === "info") {
              if (!confirming)
                setStatus(
                  translate(localeRef.current, "egys.wa.waitingMessage"),
                );
              return;
            }
            if (parsed.type === "incomplete") {
              // A matching reference whose payload cannot authorise a session
              // is the one failure mode nobody can see from the UI; record
              // which fields were missing so support has a concrete cause.
              const gap = describeTrackingGap(payload, reference);
              if (gap)
                recordDiagnostic(
                  "warn",
                  "egys.whatsapp.tracking.event",
                  new Error(gap),
                );
              return;
            }
            if (parsed.type === "error") {
              recordDiagnostic(
                "warn",
                "egys.whatsapp.tracking.error",
                new Error(parsed.message || "Tracking error frame"),
              );
              fail(translate(localeRef.current, "egys.wa.verifyFailed"));
              return;
            }
            recordDiagnostic(
              "info",
              "egys.whatsapp.tracking.confirm",
              new Error("Confirmation event received"),
            );
            // The challenge phone belongs to the bot. Confirmation requires
            // the sender's phone reported by the official tracking channel.
            void confirm(parsed.otp, parsed.senderPhone);
          };
          current.onopen = () => {
            if (controller.signal.aborted || socket !== current) return;
            retries = 0;
            // Ensure the tab is opened even if an earlier attempt was deferred.
            launchWhatsApp();
            setStatus(translate(localeRef.current, "egys.wa.waitingMessage"));
          };
          current.onerror = () => {
            if (current.readyState < WebSocket.CLOSING) current.close();
          };
          current.onclose = (event) => {
            if (controller.signal.aborted || confirming || socket !== current)
              return;
            recordDiagnostic(
              "warn",
              "egys.whatsapp.tracking",
              new Error(
                `Tracking disconnected (code=${event.code}${event.reason ? ` reason=${event.reason}` : ""})`,
              ),
            );
            if (NON_RETRYABLE_CLOSE_CODES.has(event.code)) {
              fail(translate(localeRef.current, "egys.wa.sessionExpired"));
              return;
            }
            setStatus(translate(localeRef.current, "egys.wa.reconnecting"));
            reconnect = window.setTimeout(
              connect,
              Math.min(5000, 1000 * 2 ** retries++),
            );
          };
          current.onmessage = (event) => {
            if (controller.signal.aborted || socket !== current) return;
            if (typeof event.data === "string") {
              handleRawText(event.data);
            } else if (event.data instanceof ArrayBuffer) {
              handleRawText(decoder.decode(event.data));
            } else if (
              typeof Blob !== "undefined" &&
              event.data instanceof Blob
            ) {
              void event.data.text().then(handleRawText, () => undefined);
            }
          };
        };
        connectFn = connect;
        // Start the WebSocket upgrade before navigating the popup tab in the
        // same tick so tracking gets a head start without blocking tab launch.
        connect();
        launchWhatsApp();
      })
      .catch((err) => fail(describeEgysError(err)));
    return () => stop(false);
  }, [onComplete, onCancel, messagingWindow]);
  return (
    <span
      className={`egys-whatsapp-countdown${error ? " is-error" : ""}`}
      role={error ? "alert" : "timer"}
      aria-label={
        error || translate(locale, "egys.wa.ariaCountdown", { status, seconds })
      }
      title={error || translate(locale, "egys.wa.titleRestart", { status })}
    >
      {error
        ? "!"
        : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}
    </span>
  );
}
