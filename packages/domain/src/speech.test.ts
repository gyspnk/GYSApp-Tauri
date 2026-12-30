import { describe, expect, it, vi } from "vitest";
import type { SpeechProvider } from "@gys/contracts";
import { SpeechOrchestrator } from "./speech.js";

function provider(
  id: string,
  offline: boolean,
  speak: SpeechProvider["speak"],
): SpeechProvider {
  return {
    id,
    status: async () => ({ available: true, offline }),
    voices: async () => [
      { id: `${id}-voice`, name: id, language: "id-ID", local: offline },
    ],
    speak,
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
  };
}

describe("SpeechOrchestrator", () => {
  it("never falls back to another voice after the caller cancels speech", async () => {
    const controller = new AbortController();
    const fallback = vi.fn(async () => undefined);
    const edge = provider("edge", false, async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    const orchestrator = new SpeechOrchestrator([
      edge,
      provider("system", true, fallback),
    ]);
    await expect(
      orchestrator.speak("Stop", {}, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("does not start speech if cancellation arrives while a provider is becoming ready", async () => {
    const controller = new AbortController();
    const speak = vi.fn(async () => undefined);
    const voice = provider("system", true, speak);
    voice.status = async () => {
      controller.abort();
      return { available: true, offline: true };
    };
    await expect(
      new SpeechOrchestrator([voice]).speak("Stop", {}, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(speak).not.toHaveBeenCalled();
  });

  it("falls back from Edge compatibility speech to a local provider", async () => {
    const calls: string[] = [];
    const edge = provider("edge", false, async () => {
      calls.push("edge");
      throw new Error("timeout");
    });
    const local = provider("system", true, async () => {
      calls.push("system");
    });
    const orchestrator = new SpeechOrchestrator([edge, local]);
    await expect(orchestrator.speak("Firman-Mu", {})).resolves.toMatchObject({
      providerId: "system",
      offline: true,
    });
    expect(calls).toEqual(["edge", "system"]);
  });

  it("does not claim offline support when no local provider is available", async () => {
    const edge = provider("edge", false, async () => undefined);
    const orchestrator = new SpeechOrchestrator([edge]);
    await expect(orchestrator.offlineStatus()).resolves.toBe(false);
  });

  it("passes the resolved language hint to the active provider", async () => {
    let receivedLanguage: string | undefined;
    const edge = provider("edge", false, async (_text, options) => {
      receivedLanguage = options.languageTag;
    });
    const orchestrator = new SpeechOrchestrator([edge]);

    await orchestrator.speak("起初，神创造天地。", {
      languageTag: "zh-CN",
    });

    expect(receivedLanguage).toBe("zh-CN");
  });

  it("routes pause and resume to the provider during an active utterance", async () => {
    let finish: (() => void) | undefined;
    let paused = 0;
    let resumed = 0;
    const active = provider("system", true, async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    active.pause = async () => {
      paused += 1;
    };
    active.resume = async () => {
      resumed += 1;
    };
    const orchestrator = new SpeechOrchestrator([active]);
    const speaking = orchestrator.speak("Panjang", {});
    await Promise.resolve();
    await orchestrator.pause();
    await orchestrator.resume();
    finish?.();
    await speaking;
    expect(paused).toBe(1);
    expect(resumed).toBe(1);
  });

  it("falls back when an earlier provider status probe throws", async () => {
    const broken = provider("edge", false, async () => undefined);
    broken.status = async () => {
      throw new Error("status boom");
    };
    const local = provider("system", true, async () => undefined);
    const orchestrator = new SpeechOrchestrator([broken, local]);

    await expect(orchestrator.offlineStatus()).resolves.toBe(true);
    await expect(orchestrator.speak("Tes", {})).resolves.toMatchObject({
      providerId: "system",
      offline: true,
    });
  });
});
