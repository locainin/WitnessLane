// Applies the saved theme preference before stylesheets paint to prevent flash
// Keeps light/dark/system preferences synchronized across tabs and controls

type ThemePreference = "dark" | "light" | "system";

(() => {
  const key = "witnesslane.theme";
  const media = window.matchMedia("(prefers-color-scheme: light)");
  const isTheme = (value: unknown): value is ThemePreference =>
    value === "dark" || value === "light" || value === "system";
  let preference: ThemePreference = "dark";
  try {
    const saved = localStorage.getItem(key);
    if (isTheme(saved)) preference = saved;
  } catch {
    // A blocked preference store leaves the default usable
  }

  function themeSelect(): HTMLSelectElement | null {
    const node = document.getElementById("theme-select");
    return node instanceof HTMLSelectElement ? node : null;
  }

  function apply(): void {
    document.documentElement.dataset["theme"] =
      preference === "system" ? (media.matches ? "light" : "dark") : preference;
    document.documentElement.dataset["themePreference"] = preference;
    const select = themeSelect();
    if (select) select.value = preference;
  }

  // Apply before the stylesheet is loaded to avoid a theme flash
  apply();
  media.addEventListener("change", () => {
    if (preference === "system") apply();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== key && event.key !== null) return;
    preference = isTheme(event.newValue) ? event.newValue : "dark";
    apply();
  });
  window.addEventListener("DOMContentLoaded", () => {
    const select = themeSelect();
    if (!select) return;
    select.value = preference;
    select.addEventListener("change", () => {
      if (!isTheme(select.value)) return;
      preference = select.value;
      try {
        localStorage.setItem(key, preference);
      } catch {
        // A blocked store does not prevent this page from changing theme
      }
      apply();
    });
  });
})();
