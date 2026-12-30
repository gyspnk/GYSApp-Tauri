// Restore preferences before paint.
try {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem("gys-shell-settings-v1"));
  } catch {}
  const valid =
    saved?.version === 1 &&
    ["id", "en", "zh"].includes(saved.locale) &&
    ["light", "dark", "system", "amoled", "sepia"].includes(saved.theme);
  const theme = valid ? saved.theme : localStorage.getItem("gys-theme");
  const resolvedTheme = ["light", "dark", "system", "amoled", "sepia"].includes(
    theme,
  )
    ? theme
    : "light";
  if (["light", "dark", "system", "amoled", "sepia"].includes(theme))
    document.documentElement.dataset.theme = theme;
  if (valid) document.documentElement.lang = saved.locale;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const isDark =
      resolvedTheme === "dark" ||
      (resolvedTheme === "system" &&
        window.matchMedia?.("(prefers-color-scheme: dark)").matches);
    const colors = {
      light: "#fbf8f3",
      sepia: "#f4ecd8",
      dark: "#101417",
      amoled: "#000000",
    };
    meta.setAttribute(
      "content",
      resolvedTheme === "amoled"
        ? colors.amoled
        : isDark
          ? colors.dark
          : colors[resolvedTheme] || colors.light,
    );
  }
} catch {
  /* Storage is optional. */
}
