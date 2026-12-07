// Runs before first paint so the saved theme is applied without a flash.
(() => {
  const root = document.documentElement;
  root.classList.add("js");
  try {
    const saved = localStorage.getItem("cadux-theme");
    if (saved === "light" || saved === "dark") {
      root.dataset.theme = saved;
    } else {
      root.dataset.theme = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    }
  } catch (error) {
    root.dataset.theme = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
})();
