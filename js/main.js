(function () {
  "use strict";

  const root = document.documentElement;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  /* ----------------------------------------------------------
     Theme
     ---------------------------------------------------------- */
  const themeColor = $('meta[name="theme-color"]');
  const themeToggles = $$("[data-theme-toggle]");

  function syncThemeUI(theme) {
    root.dataset.theme = theme;
    if (themeColor) themeColor.setAttribute("content", theme === "dark" ? "#08080b" : "#f4f2eb");
    themeToggles.forEach((button) => {
      const next = theme === "dark" ? "light" : "dark";
      button.setAttribute("aria-label", `Switch to ${next} theme`);
      button.setAttribute("title", `Switch to ${next} theme`);
    });
  }

  function setTheme(theme, persist) {
    syncThemeUI(theme);
    if (persist) {
      try {
        localStorage.setItem("cadux-theme", theme);
      } catch (error) {
        /* ignore storage failures */
      }
    }
  }

  syncThemeUI(root.dataset.theme === "light" ? "light" : "dark");

  themeToggles.forEach((button) => {
    button.addEventListener("click", () => {
      setTheme(root.dataset.theme === "light" ? "dark" : "light", true);
    });
  });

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
  }

  /* ----------------------------------------------------------
     Scrollspy
     ---------------------------------------------------------- */
  const navLinks = $$(".primary-nav > a");
  const spySections = navLinks
    .map((link) => {
      const href = link.getAttribute("href");
      const section = href && href.startsWith("#") ? document.querySelector(href) : null;
      return section ? { link, section } : null;
    })
    .filter(Boolean);

  if (spySections.length) {
    let spyFrame = 0;

    const updateSpy = () => {
      spyFrame = 0;
      const marker = window.scrollY + (header ? header.offsetHeight : 72) + 24;
      let current = null;
      let currentTop = -Infinity;

      spySections.forEach(({ link, section }) => {
        const top = section.getBoundingClientRect().top + window.scrollY;
        if (top <= marker && top > currentTop) {
          current = link;
          currentTop = top;
        }
      });

      const atBottom =
        window.innerHeight + window.scrollY >=
        document.documentElement.scrollHeight - 4;
      if (atBottom) current = spySections[spySections.length - 1].link;

      spySections.forEach(({ link }) => {
        if (link === current) {
          link.setAttribute("aria-current", "true");
        } else {
          link.removeAttribute("aria-current");
        }
      });
    };

    const queueSpy = () => {
      if (!spyFrame) spyFrame = window.requestAnimationFrame(updateSpy);
    };

    window.addEventListener("scroll", queueSpy, { passive: true });
    window.addEventListener("resize", queueSpy);
    updateSpy();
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
      { rootMargin: "0px 0px -7% 0px", threshold: 0.06 }
    );
    revealItems.forEach((item) => revealObserver.observe(item));
  }

  /* ----------------------------------------------------------
     Toast + copy buttons
     ---------------------------------------------------------- */
  const toast = $(".toast");
  let toastTimer = 0;

  function showToast(message) {
    if (!toast) return;
    const label = toast.querySelector("span");
    if (label) label.textContent = message;
    toast.classList.add("is-visible");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 2800);
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch (error) {
        /* Permission can be denied in embeds and background tabs — fall through. */
      }
    }
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.appendChild(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    if (!copied) throw new Error("Copy failed");
  }

  $$("[data-copy]").forEach((button) => {
    button.addEventListener("click", async () => {
      const source = document.getElementById(button.getAttribute("data-copy"));
      if (!source) return;
      try {
        await copyText(source.textContent.trim());
        showToast("Clone command copied");
      } catch (error) {
        showToast("Copy failed — select the command instead");
      }
    });
  });

  /* ----------------------------------------------------------
     Recommend the right download
     ---------------------------------------------------------- */
  function detectOS() {
    const ua = navigator.userAgent || "";
    if (/android/i.test(ua)) return "android";
    if (/iphone|ipad|ipod/i.test(ua)) return "ios";
    if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return "ios";
    const platform = (navigator.userAgentData?.platform || navigator.platform || "").toLowerCase();
    if (platform.includes("win")) return "windows";
    if (platform.includes("mac")) return "macos";
    if (platform.includes("linux")) return "linux";
    return null;
  }

  const detectedOS = detectOS();
  if (detectedOS) {
    const card = document.querySelector(`.download-card[data-os="${detectedOS}"]`);
    if (card) card.classList.add("is-recommended");
  }

  /* ----------------------------------------------------------
     Hero tilt
     ---------------------------------------------------------- */
  const tiltArea = $("[data-tilt]");
  const tiltStage = tiltArea && $(".device-stage", tiltArea);

  if (tiltStage && window.matchMedia("(pointer: fine)").matches && !reduceMotion.matches) {
    let frame = 0;
    let targetX = 0;
    let targetY = 0;

    const render = () => {
      frame = 0;
      tiltStage.style.setProperty("--tilt-x", `${targetY}deg`);
      tiltStage.style.setProperty("--tilt-y", `${targetX}deg`);
    };

    tiltArea.addEventListener("pointermove", (event) => {
      const rect = tiltArea.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width - 0.5;
      const y = (event.clientY - rect.top) / rect.height - 0.5;
      targetX = x * 7;
      targetY = y * -4;
      if (!frame) frame = window.requestAnimationFrame(render);
    });

    tiltArea.addEventListener("pointerleave", () => {
      targetX = 0;
      targetY = 0;
      if (!frame) frame = window.requestAnimationFrame(render);
    });
  }

  /* ----------------------------------------------------------
     Misc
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

  // Expose the tiny toast helper to the chat preview below.
  window.caduxToast = showToast;

  /* ----------------------------------------------------------
     Interactive chat preview
     ---------------------------------------------------------- */
  const appMessages = $("[data-messages]");
  const appComposer = $("[data-composer]");
  const appChatTitle = $("[data-chat-title]");
  const appChatSubtitle = $("[data-chat-subtitle]");
  const appChatAvatar = $("[data-chat-avatar]");
  const infoName = $("[data-info-name]");
  const infoSubtitle = $("[data-info-subtitle]");
  const infoAvatar = $("[data-info-avatar]");
  const typingLabel = $(".app-typing > span:last-child");

  const tickIcon =
    '<span class="msg-tick"><svg class="icon" aria-hidden="true"><use href="assets/icons.svg#i-check-check"></use></svg></span>';
  const downloadIcon =
    '<svg class="icon" aria-hidden="true"><use href="assets/icons.svg#i-download"></use></svg>';

  const CHATS = {
    design: {
      title: "Design crew",
      subtitle: "4 members · 2 online",
      avatar: "DC",
      group: true,
      day: "Today",
      placeholder: "Message Design crew…",
      typing: "Noah",
      messages: [
        { name: "Ava", initials: "A", tone: "av--rose", time: "10:24", text: "Final pass on the new onboarding is up. The little pause animation is doing a lot of work 👀" },
        { name: "Noah", initials: "N", tone: "av--teal", time: "10:25", text: "Just looked. That transition at the end? Chef's kiss.", reaction: "🔥 2" },
        { from: "you", time: "10:26", text: "Shipping the build after lunch. Cadux is going to feel so good." },
        { name: "Ava", initials: "A", tone: "av--rose", time: "10:27", file: { label: "FIG", name: "onboarding-v4.fig", meta: "18.4 MB · Figma" } },
        { name: "Ava", initials: "A", tone: "av--rose", time: "10:28", text: "Also — unrelated — who's bringing snacks Friday?" },
        { from: "you", time: "10:29", text: "I'm on it. The good kind." }
      ]
    },
    mira: {
      title: "Mira Chen",
      subtitle: "online now · encrypted",
      avatar: "M",
      tone: "av--rose",
      day: "Today",
      placeholder: "Message Mira…",
      typing: "Mira",
      messages: [
        { name: "Mira", initials: "M", tone: "av--rose", time: "09:36", text: "Made it to the cabin. The photos did not do it justice." },
        { from: "you", time: "09:38", text: "Told you. Save me the seat by the window." },
        { name: "Mira", initials: "M", tone: "av--rose", time: "09:41", text: "Coffee is sorted. See you Friday? ☕", reaction: "🫶 1" }
      ]
    },
    weekend: {
      title: "Weekend plans",
      subtitle: "5 members · 3 online",
      avatar: "WP",
      group: true,
      day: "Today",
      placeholder: "Message Weekend plans…",
      typing: "Noah",
      messages: [
        { name: "Noah", initials: "N", tone: "av--teal", time: "09:04", text: "Cabin is booked. Saturday to Monday." },
        { name: "Ava", initials: "A", tone: "av--rose", time: "09:06", text: "I voted for the one with the hot tub." },
        { from: "you", time: "09:08", text: "Seconded. I'll bring the coffee." },
        { name: "Noah", initials: "N", tone: "av--teal", time: "09:12", text: "It's unanimous then 🏔", reaction: "🙌 4" }
      ]
    },
    mum: {
      title: "Mum",
      subtitle: "last seen recently",
      avatar: "M",
      tone: "av--amber",
      day: "Yesterday",
      placeholder: "Message Mum…",
      typing: "Mum",
      messages: [
        { name: "Mum", initials: "M", tone: "av--amber", time: "18:02", text: "Call me when you land ❤️" },
        { from: "you", time: "18:44", text: "Landed! All good. Calling you in ten." },
        { name: "Mum", initials: "M", tone: "av--amber", time: "18:46", text: "No rush, sweetheart. I'll put the kettle on." }
      ]
    }
  };

  let currentChat = "design";

  const escapeHTML = (value) =>
    String(value).replace(/[&<>"']/g, (character) => {
      const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
      return map[character];
    });

  function renderMessage(message) {
    const outgoing = message.from === "you";
    const avatar = outgoing
      ? ""
      : `<span class="avatar avatar--xs ${message.tone}" aria-hidden="true">${escapeHTML(message.initials)}</span>`;
    const body = message.file
      ? `<div class="app-bubble app-bubble--file">
           <span class="file-chip">${escapeHTML(message.file.label)}</span>
           <span class="file-chip-copy"><strong>${escapeHTML(message.file.name)}</strong><span>${escapeHTML(message.file.meta)}</span></span>
           ${downloadIcon}
         </div>`
      : `<div class="app-bubble">${escapeHTML(message.text)}${outgoing ? tickIcon : ""}</div>`;
    const reaction = message.reaction ? `<span class="msg-reaction">${escapeHTML(message.reaction)}</span>` : "";
    return `<div class="app-msg${outgoing ? " app-msg--out" : ""}">
      ${avatar}
      <div class="app-msg-body">
        <span class="app-msg-name${outgoing ? " app-msg-name--out" : ""}">${outgoing ? "You" : escapeHTML(message.name)} <span>${escapeHTML(message.time)}</span></span>
        ${body}
        ${reaction}
      </div>
    </div>`;
  }

  function renderChat(key) {
    const chat = CHATS[key];
    if (!chat || !appMessages) return;
    currentChat = key;

    if (appChatTitle) appChatTitle.textContent = chat.title;
    if (appChatSubtitle) appChatSubtitle.textContent = chat.subtitle;
    if (appChatAvatar) {
      appChatAvatar.textContent = chat.avatar;
      appChatAvatar.className = `avatar ${chat.group ? "group-avatar" : chat.tone}`;
    }
    if (infoName) infoName.textContent = chat.title;
    if (infoSubtitle) infoSubtitle.textContent = chat.subtitle;
    if (infoAvatar) {
      infoAvatar.textContent = chat.avatar;
      infoAvatar.className = `avatar avatar--lg ${chat.group ? "group-avatar" : chat.tone}`;
    }
    if (typingLabel) typingLabel.textContent = `${chat.typing} is typing`;

    appMessages.innerHTML =
      `<div class="thread-day"><span>${escapeHTML(chat.day)}</span></div>` +
      chat.messages.map(renderMessage).join("");

    $$("[data-chat]").forEach((button) => {
      const active = button.getAttribute("data-chat") === key;
      button.setAttribute("aria-pressed", String(active));
      if (button.classList.contains("conversation")) {
        button.classList.toggle("is-active", active);
      }
    });

    if (appComposer) {
      const field = appComposer.querySelector("[data-composer-input]");
      if (field) {
        field.value = "";
        field.placeholder = chat.placeholder;
        field.setAttribute("aria-label", `${chat.title} message preview`);
      }
    }

    window.requestAnimationFrame(() => {
      appMessages.scrollTop = appMessages.scrollHeight;
    });
  }

  $$("[data-chat]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.getAttribute("data-chat");
      if (key && CHATS[key] && key !== currentChat) renderChat(key);
    });
  });

  function appendOwnMessage(text) {
    if (!appMessages) return;
    const now = new Date();
    const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    appMessages.insertAdjacentHTML("beforeend", renderMessage({ from: "you", time, text }));

    const conversation = document.querySelector(`.conversation[data-chat="${currentChat}"]`);
    if (conversation) {
      const preview = conversation.querySelector(".convo-preview");
      const stamp = conversation.querySelector(".convo-time");
      if (preview) preview.textContent = `You: ${text}`;
      if (stamp) stamp.textContent = time;
    }

    window.requestAnimationFrame(() => {
      appMessages.scrollTop = appMessages.scrollHeight;
    });
    showToast("Preview only — your message stays on this page");
  }

  if (appComposer) {
    appComposer.addEventListener("submit", (event) => {
      event.preventDefault();
      const field = appComposer.querySelector("[data-composer-input]");
      if (!field) return;
      const text = field.value.trim();
      if (!text) {
        field.focus();
        return;
      }
      field.value = "";
      appendOwnMessage(text);
      field.focus();
    });
  }

})();
