(function () {
  "use strict";

  const root = document.documentElement;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  /* ----------------------------------------------------------
     Theme sync (configured via system / Settings)
     ---------------------------------------------------------- */
  const themeColor = $('meta[name="theme-color"]');

  function syncThemeUI(theme) {
    root.dataset.theme = theme;
    if (themeColor) themeColor.setAttribute("content", theme === "dark" ? "#0C0C0C" : "#FBF8F6");
    try {
      const caduxNative = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CaduxNative;
      if (caduxNative && typeof caduxNative.setSystemTheme === "function") {
        Promise.resolve(caduxNative.setSystemTheme({ theme })).catch(() => undefined);
      }
    } catch {
      /* ignore native bridge errors outside Android */
    }
  }

  syncThemeUI(root.dataset.theme === "light" ? "light" : "dark");

  /* ----------------------------------------------------------
     Header + mobile navigation
     ---------------------------------------------------------- */
  const header = $(".site-header");
  const menuToggle = $(".menu-toggle");
  const primaryNav = $("#primary-nav");
  let lastFocused = null;

  function onScrollHeader() {
    if (!header) return;
    header.classList.toggle("is-scrolled", window.scrollY > 10);
  }

  window.addEventListener("scroll", onScrollHeader, { passive: true });
  onScrollHeader();

  function setMenu(open) {
    document.body.classList.toggle("nav-open", open);
    if (menuToggle) {
      menuToggle.setAttribute("aria-expanded", String(open));
      menuToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    }
    if (open) {
      lastFocused = document.activeElement;
      window.setTimeout(() => {
        const firstLink = primaryNav && primaryNav.querySelector("a");
        if (firstLink) firstLink.focus({ preventScroll: true });
      }, 80);
    } else if (lastFocused && typeof lastFocused.focus === "function") {
      lastFocused.focus({ preventScroll: true });
      lastFocused = null;
    }
  }

  if (menuToggle && primaryNav) {
    menuToggle.addEventListener("click", () => {
      setMenu(menuToggle.getAttribute("aria-expanded") !== "true");
    });

    primaryNav.addEventListener("click", (event) => {
      if (event.target === primaryNav) setMenu(false);
      const link = event.target.closest("a");
      if (link) setMenu(false);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && document.body.classList.contains("nav-open")) {
        setMenu(false);
      }
    });

    window.addEventListener("resize", () => {
      if (window.innerWidth > 900 && document.body.classList.contains("nav-open")) {
        setMenu(false);
      }
    });

    window.__caduxHandleBack = () => {
      if (document.body.classList.contains("nav-open")) {
        setMenu(false);
        return true;
      }
      return false;
    };
  }

  /* ----------------------------------------------------------
     Scroll reveal
     ---------------------------------------------------------- */
  const revealItems = $$(".reveal");

  if (reduceMotion.matches || !("IntersectionObserver" in window)) {
    revealItems.forEach((item) => item.classList.add("is-visible"));
  } else {
    const revealObserver = new IntersectionObserver(
      (entries, observer) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        });
      },
      { rootMargin: "0px 0px -6% 0px", threshold: 0.05 }
    );
    revealItems.forEach((item) => revealObserver.observe(item));
  }

  /* ----------------------------------------------------------
     Hero pointer tilt on oversized phone
     ---------------------------------------------------------- */
  const tiltArea = $("[data-tilt]");
  const heroPhone = tiltArea && $(".phone-hardware--hero", tiltArea);

  if (heroPhone && window.matchMedia("(pointer: fine)").matches && !reduceMotion.matches) {
    let frame = 0;
    let targetX = -8;
    let targetY = 2;

    const renderTilt = () => {
      frame = 0;
      heroPhone.style.setProperty("--tilt-x", `${targetY.toFixed(2)}deg`);
      heroPhone.style.setProperty("--tilt-y", `${targetX.toFixed(2)}deg`);
    };

    tiltArea.addEventListener("pointermove", (event) => {
      const rect = tiltArea.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width - 0.5;
      const y = (event.clientY - rect.top) / rect.height - 0.5;
      targetX = -8 + x * 11;
      targetY = 2 + y * -6;
      if (!frame) frame = window.requestAnimationFrame(renderTilt);
    });

    tiltArea.addEventListener("pointerleave", () => {
      targetX = -8;
      targetY = 2;
      if (!frame) frame = window.requestAnimationFrame(renderTilt);
    });
  }

  /* ----------------------------------------------------------
     Scroll-driven 3D Laptop Lid + Parallax Choreography
     ---------------------------------------------------------- */
  const laptopTheatre = $("[data-laptop-theatre]");
  const hingeAngleNode = $("[data-hinge-angle]");
  const hingeStateNode = $("[data-hinge-state]");
  const parallaxNodes = $$("[data-parallax]");

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const smoothStep = (t) => t * t * (3 - 2 * t);

  let currentLid = reduceMotion.matches ? 1 : 0;
  let targetLid = currentLid;
  let scrollFrame = 0;

  function computeScrollTargets() {
    if (reduceMotion.matches) {
      targetLid = 1;
      currentLid = 1;
      if (laptopTheatre) laptopTheatre.style.setProperty("--lid-open", "1");
      if (hingeAngleNode) hingeAngleNode.textContent = "110°";
      if (hingeStateNode) hingeStateNode.textContent = "OPEN · DESKTOP READY";
      return;
    }

    if (laptopTheatre) {
      const rect = laptopTheatre.getBoundingClientRect();
      const runway = Math.max(1, laptopTheatre.offsetHeight - window.innerHeight);
      const raw = clamp01(-rect.top / runway);
      // Reach full open by ~86% of the sticky scroll travel so users get a steady pause on the open app
      const normalized = clamp01(raw / 0.86);
      targetLid = smoothStep(normalized);
    }

    const viewportMid = window.innerHeight * 0.5;
    parallaxNodes.forEach((node) => {
      if (window.innerWidth <= 1120) {
        node.style.setProperty("--parallax-y", "0px");
        return;
      }
      const strength = Number(node.getAttribute("data-parallax") || 0);
      const rect = node.getBoundingClientRect();
      const center = rect.top + rect.height * 0.5;
      const offsetRatio = Math.max(-1, Math.min(1, (center - viewportMid) / window.innerHeight));
      node.style.setProperty("--parallax-y", `${(offsetRatio * strength).toFixed(1)}px`);
    });
  }

  function stepLaptopAnimation() {
    scrollFrame = 0;
    const diff = targetLid - currentLid;
    if (Math.abs(diff) < 0.001) {
      currentLid = targetLid;
    } else {
      currentLid += diff * 0.24;
      scrollFrame = window.requestAnimationFrame(stepLaptopAnimation);
    }

    if (laptopTheatre) {
      laptopTheatre.style.setProperty("--lid-open", currentLid.toFixed(4));
    }
    if (hingeAngleNode) {
      const degrees = Math.round(currentLid * 110);
      hingeAngleNode.textContent = `${degrees}°`;
    }
    if (hingeStateNode) {
      if (currentLid < 0.08) hingeStateNode.textContent = "CLOSED · SCROLL TO OPEN";
      else if (currentLid < 0.88) hingeStateNode.textContent = "OPENING · SCRUBBED TO SCROLL";
      else hingeStateNode.textContent = "OPEN · DESKTOP WORKSPACE";
    }
  }

  function onScrollMotion() {
    computeScrollTargets();
    if (!reduceMotion.matches && !scrollFrame) {
      scrollFrame = window.requestAnimationFrame(stepLaptopAnimation);
    }
  }

  window.addEventListener("scroll", onScrollMotion, { passive: true });
  window.addEventListener("resize", onScrollMotion, { passive: true });
  computeScrollTargets();
  stepLaptopAnimation();

  /* ----------------------------------------------------------
     Misc: Copyright year + single-open FAQ accordion
     ---------------------------------------------------------- */
  $$("[data-year]").forEach((node) => {
    node.textContent = String(new Date().getFullYear());
  });

  const faqItems = $$(".faq-list details");
  faqItems.forEach((item) => {
    item.addEventListener("toggle", () => {
      if (!item.open) return;
      faqItems.forEach((other) => {
        if (other !== item) other.open = false;
      });
    });
  });
})();
