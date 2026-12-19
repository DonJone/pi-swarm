(() => {
  const root = document.documentElement;
  const isZh = (root.lang || "").toLowerCase().startsWith("zh");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Fixed overlay header scroll state
  const header = document.querySelector(".site-header");
  const syncHeader = () => {
    if (header) header.classList.toggle("is-scrolled", window.scrollY > 8);
  };
  syncHeader();
  window.addEventListener("scroll", syncHeader, { passive: true });

  // Mobile navigation drawer
  const toggle = document.querySelector(".menu-toggle");
  const drawer = document.querySelector(".mobile-drawer");
  const pageMain = document.querySelector("main");
  const pageFooter = document.querySelector(".site-footer");
  if (toggle && drawer) {
    drawer.inert = true;
    const labelOpen = isZh ? "打开导航菜单" : "Open navigation menu";
    const labelClose = isZh ? "关闭导航菜单" : "Close navigation menu";

    const setOpen = (open) => {
      drawer.classList.toggle("is-open", open);
      drawer.inert = !open;
      if (pageMain) pageMain.inert = open;
      if (pageFooter) pageFooter.inert = open;
      toggle.classList.toggle("is-open", open);
      root.classList.toggle("drawer-open", open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setAttribute("aria-label", open ? labelClose : labelOpen);
      document.body.style.overflow = open ? "hidden" : "";
    };

    toggle.addEventListener("click", () => setOpen(!drawer.classList.contains("is-open")));
    drawer.querySelectorAll("a").forEach((a) => a.addEventListener("click", () => setOpen(false)));
    drawer.addEventListener("click", (e) => {
      if (e.target === drawer) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && drawer.classList.contains("is-open")) {
        setOpen(false);
        toggle.focus();
      }
    });
    window.matchMedia("(min-width: 768px)").addEventListener("change", (e) => {
      if (e.matches && drawer.classList.contains("is-open")) setOpen(false);
    });
  }

  // Copy command buttons
  const copyButtons = document.querySelectorAll("[data-copy-target]");
  if (copyButtons.length > 0) {
    const copyStatus = document.createElement("div");
    copyStatus.setAttribute("aria-live", "polite");
    copyStatus.setAttribute("role", "status");
    Object.assign(copyStatus.style, {
      position: "absolute",
      width: "1px",
      height: "1px",
      padding: "0",
      margin: "-1px",
      overflow: "hidden",
      clip: "rect(0,0,0,0)",
      whiteSpace: "nowrap",
      border: "0",
    });
    document.body.appendChild(copyStatus);

    const announceCopy = (message) => {
      // Clear first so repeated identical messages still trigger a live-region announcement
      copyStatus.textContent = "";
      window.setTimeout(() => {
        copyStatus.textContent = message;
      }, 50);
    };

    copyButtons.forEach((btn) => {
      btn.addEventListener("click", async () => {
        const target = document.getElementById(btn.getAttribute("data-copy-target") || "");
        const text = target ? target.textContent.trim() : "";
        if (!text || !navigator.clipboard) return;
        try {
          await navigator.clipboard.writeText(text);
          const original = btn.getAttribute("data-label") || btn.textContent;
          btn.textContent = btn.getAttribute("data-copied-label") || "COPIED";
          announceCopy(isZh ? "已复制到剪贴板" : "Copied to clipboard");
          window.setTimeout(() => {
            btn.textContent = original;
          }, 1600);
        } catch {
          announceCopy(isZh ? "复制失败，请手动复制" : "Copy failed, please copy manually");
        }
      });
    });
  }

  // Expand remaining build-time changelog entries
  const moreBtn = document.querySelector("[data-changelog-more]");
  const changelogList = document.querySelector("[data-changelog-list]");
  if (moreBtn && changelogList) {
    moreBtn.addEventListener(
      "click",
      () => {
        changelogList.classList.add("is-expanded");
        moreBtn.hidden = true;
      },
      { once: true }
    );
  }

  // Subtle reveal on scroll (progressive enhancement)
  if (!reducedMotion && "IntersectionObserver" in window) {
    const nodes = document.querySelectorAll("[data-reveal]");
    if (nodes.length > 0) {
      root.classList.add("js-ready");
      const observer = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add("is-visible");
              observer.unobserve(entry.target);
            }
          });
        },
        { threshold: 0.06, rootMargin: "0px 0px -32px 0px" }
      );
      nodes.forEach((node) => observer.observe(node));
    }
  }
})();
