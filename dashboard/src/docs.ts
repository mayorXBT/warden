// Interactive behaviors for the Kova-style Warden /docs page:
// collapsible sidebar groups, copy buttons, right-TOC scroll-spy, mobile drawer, and Cmd+K search.

interface SearchEntry {
  id: string;
  group: string;
  title: string;
  snippet: string;
}

function initDocs(): void {
  const sidebar = document.getElementById("docs-sidebar");
  const mobileToggle = document.getElementById("docs-mobile-toggle");

  // Mobile drawer toggle
  mobileToggle?.addEventListener("click", () => {
    const open = sidebar?.classList.toggle("open") ?? false;
    mobileToggle.setAttribute("aria-expanded", String(open));
  });

  // Close mobile drawer when navigating
  document.querySelectorAll<HTMLAnchorElement>(".nav-item").forEach((link) => {
    link.addEventListener("click", () => {
      sidebar?.classList.remove("open");
      mobileToggle?.setAttribute("aria-expanded", "false");
    });
  });

  // Collapsible sidebar groups
  document.querySelectorAll<HTMLButtonElement>(".nav-group-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const group = btn.closest(".nav-group");
      group?.classList.toggle("collapsed");
    });
  });

  // Copy buttons on code cards
  document.querySelectorAll<HTMLButtonElement>(".code-copy-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pre = btn.closest(".code-card")?.querySelector("pre");
      if (!pre) return;
      try {
        await navigator.clipboard.writeText(pre.textContent ?? "");
        const prev = btn.textContent;
        btn.textContent = "Copied";
        window.setTimeout(() => {
          btn.textContent = prev || "Copy";
        }, 1400);
      } catch {
        btn.textContent = "Error";
      }
    });
  });

  // Active section scroll-spy for right TOC and left sidebar
  const headings = Array.from(document.querySelectorAll<HTMLElement>(".docs-article h2[id]"));
  const tocLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>(".toc-link"));
  const navItems = Array.from(document.querySelectorAll<HTMLAnchorElement>(".nav-item[href^='#']"));

  const setActive = (id: string) => {
    tocLinks.forEach((a) => a.classList.toggle("active", a.getAttribute("href") === `#${id}`));
    navItems.forEach((a) => a.classList.toggle("active", a.getAttribute("href") === `#${id}`));
  };

  if (headings.length > 0) {
    setActive(headings[0].id);
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) {
          setActive(visible[0].target.id);
        }
      },
      { rootMargin: "-8% 0px -70% 0px", threshold: 0 }
    );
    headings.forEach((h) => io.observe(h));
  }

  // Build search index from rendered sections
  const searchEntries: SearchEntry[] = headings.map((h) => {
    const nextP = h.nextElementSibling?.textContent?.trim() ?? "";
    const navMatch = navItems.find((a) => a.getAttribute("href") === `#${h.id}`);
    const groupLabel =
      navMatch?.closest(".nav-group")?.querySelector(".nav-group-btn span")?.textContent?.trim() ??
      "Docs";
    return {
      id: h.id,
      group: groupLabel,
      title: h.textContent?.trim() ?? "",
      snippet: nextP.slice(0, 120),
    };
  });

  const modal = document.getElementById("search-modal");
  const openBtn = document.getElementById("docs-search-btn");
  const input = document.getElementById("search-input") as HTMLInputElement | null;
  const resultsEl = document.getElementById("search-results");

  const renderResults = (query: string) => {
    if (!resultsEl) return;
    const q = query.trim().toLowerCase();
    const matches = q
      ? searchEntries.filter(
          (e) =>
            e.title.toLowerCase().includes(q) ||
            e.snippet.toLowerCase().includes(q) ||
            e.group.toLowerCase().includes(q)
        )
      : searchEntries;

    if (matches.length === 0) {
      resultsEl.innerHTML = `<div style="padding:16px;text-align:center;color:var(--muted);font-size:13px">No matching sections.</div>`;
      return;
    }

    resultsEl.innerHTML = matches
      .map(
        (m) => `
          <a class="search-result-item" href="#${m.id}">
            <div class="search-result-title">${m.title}</div>
            <div class="search-result-sub">${m.group}</div>
          </a>
        `
      )
      .join("");

    resultsEl.querySelectorAll<HTMLAnchorElement>("a").forEach((a) => {
      a.addEventListener("click", () => {
        if (modal) modal.hidden = true;
      });
    });
  };

  const openSearch = () => {
    if (!modal) return;
    modal.hidden = false;
    if (input) {
      input.value = "";
      renderResults("");
      window.setTimeout(() => input.focus(), 20);
    }
  };

  openBtn?.addEventListener("click", openSearch);
  input?.addEventListener("input", () => renderResults(input.value));
  modal?.addEventListener("click", (e) => {
    if (e.target === modal) modal.hidden = true;
  });

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
    } else if (e.key === "Escape" && modal && !modal.hidden) {
      modal.hidden = true;
    }
  });
}

initDocs();
