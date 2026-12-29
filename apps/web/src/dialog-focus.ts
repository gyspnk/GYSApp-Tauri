import { useEffect, useRef, type RefObject } from "react";

export const DIALOG_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  'summary:not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

type FocusTargetRef = { current: HTMLElement | null };

// Dialogs can stack: the belief sheet keeps the PDF reader on top. Escape must
// go to the last dialog opened, not to whichever keydown listener runs first.
const dialogLayers: HTMLElement[] = [];

function isTopDialog(dialog: HTMLElement): boolean {
  return dialogLayers[dialogLayers.length - 1] === dialog;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      !element.hidden &&
      element.getClientRects().length > 0 &&
      !element.closest("[inert]") &&
      element.getAttribute("aria-hidden") !== "true",
  );
}

function activeFocusTarget(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body
    ? active
    : null;
}

export function rememberDialogOpener(
  openerRef: FocusTargetRef,
  trigger?: HTMLElement | null,
): void {
  openerRef.current = trigger ?? activeFocusTarget();
}

function restoreDialogFocus(
  openerRef: FocusTargetRef,
  fallbackSelector: string,
): void {
  const active = document.activeElement;
  // One layer can close because another opened on top of it (a row sheet hands
  // over to the PDF reader). When the new layer already owns focus, restoring
  // the opener here would pull focus out of its trap.
  if (
    active instanceof HTMLElement &&
    active.closest('[role="dialog"], [aria-modal="true"]')
  ) {
    return;
  }
  const opener = openerRef.current;
  const fallback = document.querySelector<HTMLElement>(fallbackSelector);
  const target = opener?.isConnected ? opener : fallback;
  target?.focus({ preventScroll: true });
  // A row menu closes when the dialog takes over, so its action is no longer
  // focusable even though it is still in the DOM. Hand focus back to the menu
  // summary, which is the control the reader actually pressed to get there.
  if (target !== fallback && document.activeElement !== target) {
    const summary = target
      ?.closest("details")
      ?.querySelector<HTMLElement>("summary");
    summary?.focus({ preventScroll: true });
  }
}

export function useDialogFocus({
  open,
  dialogRef,
  openerRef,
  onClose,
  initialFocusSelector,
  fallbackSelector = "#main-content",
}: {
  open: boolean;
  dialogRef: RefObject<HTMLElement | null>;
  openerRef: FocusTargetRef;
  onClose: () => void;
  initialFocusSelector: string;
  fallbackSelector?: string;
}): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const fallbackSelectorRef = useRef(fallbackSelector);
  fallbackSelectorRef.current = fallbackSelector;
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    if (!openerRef.current) openerRef.current = activeFocusTarget();
    wasOpenRef.current = true;
    const dialogLayer = dialogRef.current;
    if (dialogLayer) dialogLayers.push(dialogLayer);

    const focusFrame = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const initial = dialog.querySelector<HTMLElement>(initialFocusSelector);
      const first = focusableElements(dialog)[0];
      (initial ?? first)?.focus({ preventScroll: true });
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (event.key === "Escape") {
        if (!isTopDialog(dialog)) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      if (!isTopDialog(dialog)) return;

      const focusable = focusableElements(dialog);
      if (!focusable.length) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (
        !event.shiftKey &&
        (active === last || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", onKeyDown);
      const layerIndex = dialogLayer
        ? dialogLayers.lastIndexOf(dialogLayer)
        : -1;
      if (layerIndex >= 0) dialogLayers.splice(layerIndex, 1);
    };
  }, [dialogRef, initialFocusSelector, open, openerRef]);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const frame = window.requestAnimationFrame(() => {
      restoreDialogFocus(openerRef, fallbackSelectorRef.current);
      openerRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, openerRef]);

  useEffect(() => {
    return () => {
      if (!wasOpenRef.current) return;
      wasOpenRef.current = false;
      window.requestAnimationFrame(() => {
        restoreDialogFocus(openerRef, fallbackSelectorRef.current);
        openerRef.current = null;
      });
    };
  }, [openerRef]);
}
