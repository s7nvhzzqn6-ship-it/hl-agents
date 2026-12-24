(() => {
  const KEY = "hl.gw.theme";
  const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  function readMode() {
    try {
      const value = localStorage.getItem(KEY);
      if (value === "light" || value === "dark" || value === "auto") return value;
    } catch {
      // ignore
    }
    return "auto";
  }
  function resolve(mode) {
    if (mode === "light" || mode === "dark") return mode;
    return media && media.matches ? "dark" : "light";
  }
  function apply(mode) {
    const resolved = resolve(mode);
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeMode = mode;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", resolved === "dark" ? "#141413" : "#f9f8f6");
  }
  const initial = readMode();
  apply(initial);
  if (media) {
    const onChange = () => {
      if (readMode() === "auto") apply("auto");
    };
    if (media.addEventListener) media.addEventListener("change", onChange);
    else if (media.addListener) media.addListener(onChange);
  }
  window.__hlTheme = { key: KEY, readMode, resolve, apply };
})();
