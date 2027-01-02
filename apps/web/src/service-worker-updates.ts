import { AppUpdateController, isUpdateBusy } from "./app-update.js";
import { subscribeMediaActivity } from "./media-activity-bus.js";
import { getShellSettingsStorage, readShellSettings } from "./settings.js";
import { translate } from "./i18n.js";
import { recordDiagnostic } from "./diagnostics.js";

export function installServiceWorkerUpdates(): () => void {
  const disposers: Array<() => void> = [];
  let disposed = false;
  let registration: ServiceWorkerRegistration | undefined;
  const banner = document.createElement("div");
  banner.className = "app-update-banner";
  banner.setAttribute("role", "status");
  const spinner = document.createElement("span");
  spinner.className = "app-update-spinner";
  spinner.setAttribute("aria-hidden", "true");
  const message = document.createElement("span");
  message.className = "app-update-text";
  const track = document.createElement("span");
  track.className = "app-update-track";
  track.setAttribute("aria-hidden", "true");
  const bar = document.createElement("span");
  bar.className = "app-update-bar";
  track.append(bar);
  banner.append(spinner, message, track);
  const dirtyEditors = new Set<HTMLElement>();
  const pruneDirtyEditors = () => {
    for (const editor of dirtyEditors) {
      if (!editor.isConnected) dirtyEditors.delete(editor);
    }
  };
  const busy = () => {
    pruneDirtyEditors();
    const focused = document.activeElement;
    return isUpdateBusy(
      dirtyEditors.size > 0 ||
        (focused instanceof HTMLElement &&
          (focused.matches(
            "input:not([type='button']):not([type='range']), textarea, select",
          ) ||
            focused.isContentEditable)),
      Boolean(
        document.querySelector(
          // Only a reader is torn away by a reload. A sheet or a picker loses
          // nothing, and holding the update behind every dialog meant the app
          // kept asking the reader to leave a surface that has no draft.
          ".pdf-reader",
        ),
      ),
    );
  };
  let timer: number | undefined;
  const syncPendingTimer = () => {
    if (controller.pending && !disposed) {
      if (timer === undefined) {
        timer = window.setInterval(() => {
          if (controller.pending) pump();
          else syncPendingTimer();
        }, 500);
      }
    } else if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const render = () => {
    if (disposed) return;
    if (!controller.pending) {
      banner.remove();
      syncPendingTimer();
      return;
    }
    const storage = getShellSettingsStorage();
    const locale = storage ? readShellSettings(storage).locale : "id";
    const updating = controller.updating || (controller.pending && !busy());
    message.textContent = updating
      ? translate(locale, "update.activating")
      : translate(locale, "update.waiting");
    banner.dataset.state = updating ? "updating" : "waiting";
    if (!banner.isConnected) document.body.append(banner);
    syncPendingTimer();
  };
  const pump = () => {
    controller.tick();
    render();
  };
  const controller = new AppUpdateController(
    Boolean(navigator.serviceWorker.controller),
    busy,
    () => location.reload(),
    render,
  );
  const listen = (
    target: EventTarget,
    type: string,
    listener: EventListener,
  ) => {
    target.addEventListener(type, listener);
    disposers.push(() => target.removeEventListener(type, listener));
  };
  listen(document, "input", (event) => {
    pruneDirtyEditors();
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.matches(
        "textarea, input[type='text'], input[type='email'], input[type='password'], input:not([type])",
      ) ||
        target.isContentEditable)
    )
      dirtyEditors.add(target);
    pump();
  });
  listen(document, "submit", (event) => {
    pruneDirtyEditors();
    if (event.target instanceof HTMLFormElement)
      for (const editor of dirtyEditors)
        if (event.target.contains(editor)) dirtyEditors.delete(editor);
    queueMicrotask(pump);
  });
  listen(navigator.serviceWorker, "controllerchange", () =>
    controller.controllerChanged(),
  );
  listen(window, "popstate", () => {
    pruneDirtyEditors();
    pump();
  });
  listen(document, "focusin", pump);
  listen(document, "focusout", () => {
    pruneDirtyEditors();
    queueMicrotask(pump);
  });
  disposers.push(() => dirtyEditors.clear());
  disposers.push(
    subscribeMediaActivity(() => {
      if (controller.pending) render();
    }),
  );
  disposers.push(() => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  });
  const offer = (worker: ServiceWorker | null) => {
    if (!worker) return;
    if (worker.state === "installed") {
      controller.offer(worker);
      syncPendingTimer();
    }
    listen(worker, "statechange", () => {
      if (worker.state === "installed" && navigator.serviceWorker.controller) {
        controller.offer(worker);
        syncPendingTimer();
      }
      if (worker.state === "redundant") {
        controller.withdraw(worker);
        syncPendingTimer();
      }
    });
  };
  let lastCheckAt = 0;
  const check = async () => {
    const now = Date.now();
    if (lastCheckAt && now - lastCheckAt < 15_000) return;
    lastCheckAt = now;
    try {
      await registration?.update();
    } catch (error) {
      recordDiagnostic("warn", "service-worker.update", error);
    }
  };
  const start = async () => {
    try {
      registration = await navigator.serviceWorker.register(
        `${import.meta.env.BASE_URL}sw.js`,
        { updateViaCache: "none" },
      );
      if (disposed) return;
      offer(registration.waiting);
      offer(registration.installing);
      listen(registration, "updatefound", () =>
        offer(registration?.installing ?? null),
      );
      listen(window, "focus", () => void check());
      listen(document, "visibilitychange", () => {
        if (document.visibilityState === "visible") void check();
      });
      const updateTimer = window.setInterval(
        () => void check(),
        10 * 60 * 1000,
      );
      disposers.push(() => clearInterval(updateTimer));
      void check();
      const ready = await navigator.serviceWorker.ready;
      const connection = (
        navigator as Navigator & {
          connection?: { saveData?: boolean; effectiveType?: string };
        }
      ).connection;
      let kidungVisited = false;
      try {
        kidungVisited =
          window.localStorage.getItem("gys-kidung-visited") === "1";
      } catch {
        // Private mode keeps optional MIDI warming deferred until Kidung opens.
      }
      if (
        !disposed &&
        kidungVisited &&
        !connection?.saveData &&
        connection?.effectiveType !== "2g"
      )
        ready.active?.postMessage({ type: "gys-cache-optional" });
    } catch (error) {
      recordDiagnostic("warn", "service-worker.register", error);
    }
  };
  if (document.readyState === "complete") void start();
  else listen(window, "load", () => void start());
  return () => {
    disposed = true;
    for (const dispose of disposers) dispose();
    banner.remove();
  };
}
