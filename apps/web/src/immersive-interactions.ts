/** Suppress browser content actions while keeping form editing usable. */
export function installImmersiveInteractions(): () => void {
  const isEditable = (event: Event) => {
    const target = event.target;
    return (
      target instanceof Element &&
      Boolean(target.closest('input, textarea, [contenteditable="true"]'))
    );
  };
  const allowEditable = (event: Event) => {
    if (isEditable(event)) return;
    event.preventDefault();
  };
  const keyboard = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === "c" || key === "a") allowEditable(event);
  };
  document.addEventListener("contextmenu", allowEditable);
  document.addEventListener("copy", allowEditable);
  document.addEventListener("selectstart", allowEditable);
  document.addEventListener("dragstart", allowEditable);
  document.addEventListener("keydown", keyboard);
  return () => {
    document.removeEventListener("contextmenu", allowEditable);
    document.removeEventListener("copy", allowEditable);
    document.removeEventListener("selectstart", allowEditable);
    document.removeEventListener("dragstart", allowEditable);
    document.removeEventListener("keydown", keyboard);
  };
}
