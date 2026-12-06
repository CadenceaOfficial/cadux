// Runs before first paint so the saved theme is applied without a flash.
(() => {
  const root = document.documentElement;
  root.classList.add("js");
  try {
    const saved = localStorage.getItem("cadux-theme");
    if (saved === "light" || saved === "dark") {
      root.dataset.theme = saved;
    }
  } catch (error) {
    /* localStorage can be unavailable in private modes — keep the default. */
  }
})();
