import { rpc, scValToNative } from "@stellar/stellar-sdk";
import {
  attachCardTilt,
  attachCountUp,
  attachMagneticButtons,
  attachScrollReveals,
  gsap,
  initSlidingTabs,
  initStickyNavMotion,
  prefersReducedMotion,
} from "./motion";

interface TermStep {
  ts: string;
  tag: string;
  tagClass: string;
  text: string;
}

const SEQUENCE: TermStep[] = [
  {
    ts: "L6382210",
    tag: "CHECK",
    tagClass: "term-muted",
    text: "watcher -> SEP-40 USTRY/USD = $1.00 (fresh)",
  },
  {
    ts: "L6382210",
    tag: "REJECT",
    tagClass: "term-warn",
    text: "fake report tw#3 -> guardian re-check: 0.00% move, Ward LIVE",
  },
  {
    ts: "L6382213",
    tag: "TRIP",
    tagClass: "term-danger",
    text: "USTRY/USD spiked $1.00 -> $10.00 (+900.00% vs >20.00%)",
  },
  {
    ts: "L6382213",
    tag: "REPORT",
    tagClass: "term-accent",
    text: "watcher -> guardian.report(ward, tw#3)",
  },
  {
    ts: "L6382214",
    tag: "VERIFY",
    tagClass: "term-accent",
    text: "guardian reads oracle.prices(USTRY, 20) on-chain -> TRUE",
  },
  {
    ts: "L6382214",
    tag: "LOCKDOWN",
    tagClass: "term-danger",
    text: "ward.pause(hold_until=6382224) | tx b6887907...3cbc",
  },
  {
    ts: "L6382214",
    tag: "BLOCKED",
    tagClass: "term-accent",
    text: "withdraw(50 WUSDC) reverted: Error(Contract, #3) Paused",
  },
];

const CODE_TABS: Record<string, { code: string; status: string }> = {
  ward: {
    status: "cargo test: 10/10 passed (ward, guardian, oracle)",
    code: `pub fn pause(env: Env, caller: Address, hold_until: u32) -> Result<(), WardError> {
    caller.require_auth();
    let guardian: Address = env.storage().instance().get(&DataKey::Guardian).unwrap();
    if caller != guardian {
        return Err(WardError::NotGuardian);
    }
    env.storage().instance().set(&DataKey::Paused, &true);
    env.storage().instance().set(&DataKey::HoldUntil, &hold_until);
    Ok(())
}

pub fn unpause(env: Env, caller: Address) -> Result<(), WardError> {
    caller.require_auth();
    let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
    if caller != admin {
        return Err(WardError::NotAdmin);
    }
    let hold_until: u32 = env.storage().instance().get(&DataKey::HoldUntil).unwrap_or(0);
    if env.ledger().sequence() < hold_until {
        return Err(WardError::HoldActive);
    }
    env.storage().instance().set(&DataKey::Paused, &false);
    Ok(())
}`,
  },
  cli: {
    status: "fresh clone verified against Stellar Testnet Protocol 30",
    code: `git clone https://github.com/mayorXBT/warden.git && cd warden
./scripts/setup.sh       # installs stellar-cli 30.0.1 + wasm32v1-none
./scripts/fund.sh        # friendbot funds admin, watcher, attacker, issuer
./scripts/deploy.sh      # deploys WUSDC SAC, oracle, guardian, ward
./drills/oracle-spike.sh # proves fake reject + 10x spike lockdown in 1L
npm --prefix watcher run watch`,
  },
};

function renderStaticTerminal(container: HTMLElement): void {
  container.innerHTML = SEQUENCE.map(
    (s) =>
      `<div class="term-line"><span class="term-ts">${s.ts}</span><span class="term-tag ${s.tagClass}">[${s.tag}]</span><span class="term-msg">${s.text}</span></div>`
  ).join("");
  const cursor = document.createElement("div");
  cursor.className = "term-line";
  cursor.innerHTML = `<span class="term-accent">$</span><span class="term-msg">watching next ledger<span class="term-cursor"></span></span>`;
  container.appendChild(cursor);
}

let termRunId = 0;
async function typeTerminal(container: HTMLElement): Promise<void> {
  const myRun = ++termRunId;
  container.innerHTML = "";
  for (const step of SEQUENCE) {
    if (myRun !== termRunId) return;
    const row = document.createElement("div");
    row.className = "term-line";
    const ts = document.createElement("span");
    ts.className = "term-ts";
    ts.textContent = step.ts;
    const tag = document.createElement("span");
    tag.className = `term-tag ${step.tagClass}`;
    tag.textContent = `[${step.tag}]`;
    const msg = document.createElement("span");
    msg.className = "term-msg";
    row.append(ts, tag, msg);
    container.appendChild(row);

    for (let i = 0; i <= step.text.length; i += 3) {
      if (myRun !== termRunId) return;
      msg.textContent = step.text.slice(0, i);
      await new Promise((r) => setTimeout(r, 14));
    }
    msg.textContent = step.text;
    await new Promise((r) => setTimeout(r, 190));
  }
  if (myRun !== termRunId) return;
  const cursor = document.createElement("div");
  cursor.className = "term-line";
  cursor.innerHTML = `<span class="term-accent">$</span><span class="term-msg">watching next ledger<span class="term-cursor"></span></span>`;
  container.appendChild(cursor);
}

function drawAsciiField(canvas: HTMLCanvasElement, seed = 1, t = 0): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 1200;
  const h = canvas.clientHeight || 600;
  const targetW = Math.floor(w * dpr);
  const targetH = Math.floor(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const cellX = 16;
  const cellY = 18;
  const cols = Math.ceil(w / cellX);
  const rows = Math.ceil(h / cellY);
  const chars = " .:-=+*#";
  ctx.font = `11px "JetBrains Mono", monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const nx = c / cols - 0.5;
      const ny = r / rows - 0.35;
      const dist = Math.sqrt(nx * nx * 2.1 + ny * ny * 1.4);
      const wave =
        Math.sin(c * 0.16 + seed + t * 0.7) * Math.cos(r * 0.22 - seed * 0.7 - t * 0.45) * 0.5 +
        0.5;
      const val = wave * Math.max(0, 1 - dist * 1.35);
      if (val < 0.14) continue;
      const idx = Math.min(chars.length - 1, Math.floor(val * chars.length));
      const ch = chars[idx];
      if (ch === " ") continue;
      const isAccent = val > 0.72 && (c + r + seed) % 7 === 0;
      ctx.fillStyle = isAccent
        ? "rgba(34, 197, 94, 0.62)"
        : `rgba(255, 255, 255, ${(0.07 + val * 0.22).toFixed(3)})`;
      ctx.fillText(ch, c * cellX + cellX / 2, r * cellY + cellY / 2);
    }
  }
}

function drawTileAscii(canvas: HTMLCanvasElement, kind: string, t = 0): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || 540;
  const h = canvas.clientHeight || 256;
  const targetW = Math.floor(w * dpr);
  const targetH = Math.floor(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const cellX = 12;
  const cellY = 14;
  const cols = Math.floor(w / cellX);
  const rows = Math.floor(h / cellY);
  const glyphs = " .:+*#";
  ctx.font = `11px "JetBrains Mono", monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const u = c / Math.max(1, cols - 1);
      const v = r / Math.max(1, rows - 1);
      let val = 0;
      let accent = false;

      if (kind === "drain") {
        // Live scrolling outflow curve with a traveling spike wave crossing threshold
        const baseline = 0.72;
        const spikeCenter = ((t * 0.22) % 1.35) - 0.15;
        const distSpike = u - spikeCenter;
        const spike =
          Math.abs(distSpike) < 0.12
            ? 0.48 * Math.cos((distSpike / 0.12) * (Math.PI / 2))
            : 0;
        const curve = baseline - spike + Math.sin(u * 12 - t * 2.2) * 0.035;
        const d = Math.abs(v - curve);
        const thresholdLine = Math.abs(v - 0.44);
        val = Math.max(0, 1 - d * 6.5);
        if (thresholdLine < 0.025 && c % 2 === 0) {
          val = Math.max(val, 0.36);
        }
        if (spike > 0.18 && d < 0.09) accent = true;
      } else if (kind === "scan") {
        // Sweeping radar beam scanning left-to-right across oscillating ledger bands
        const sweep = Math.sin(u * 8 + v * 3 - t * 1.8) * 0.5 + 0.5;
        const band = Math.exp(-Math.pow((v - 0.5) * 3.6, 2));
        const beamX = (t * 0.34) % 1;
        const beamDist = Math.abs(u - beamX);
        const beamGlow = Math.exp(-beamDist * beamDist * 180);
        val = sweep * band * 0.75 + beamGlow * band * 0.85;
        if (beamDist < 0.045 && band > 0.25) accent = true;
      } else if (kind === "verify") {
        // Breathing diamond/shield lattice with outward verification ripple rings
        const dx = Math.abs(u - 0.5);
        const dy = Math.abs(v - 0.5);
        const man = dx * 1.6 + dy * 1.25;
        const ripple = Math.sin(man * 18 - t * 3.6) * 0.5 + 0.5;
        const shieldEdge = Math.max(0, 1 - Math.abs(man - 0.36) * 6.5);
        const innerPulse = man < 0.54 ? ripple * 0.55 * (1 - man * 1.2) : 0;
        val = Math.max(shieldEdge, innerPulse);
        if (Math.abs(man - 0.36) < 0.055 || (man < 0.36 && ripple > 0.82)) {
          accent = true;
        }
      } else {
        // Rotating hold cooldown arc sweeping clockwise around a pulsing ring
        const dx = (u - 0.5) * 1.8;
        const dy = v - 0.5;
        const rad = Math.sqrt(dx * dx + dy * dy);
        const angle = (Math.atan2(dy, dx) + Math.PI * 2 + t * 1.4) % (Math.PI * 2);
        const ring = Math.max(0, 1 - Math.abs(rad - 0.3) * 9);
        const corePulse = Math.max(0, 1 - Math.abs(rad - (0.12 + Math.sin(t * 2.8) * 0.025)) * 12);
        val = Math.max(ring * 0.9, corePulse * 0.65);
        if (Math.abs(rad - 0.3) < 0.05 && angle < Math.PI * 0.85) accent = true;
        if (corePulse > 0.6) accent = true;
      }

      if (val < 0.16) continue;
      const ch = glyphs[Math.min(glyphs.length - 1, Math.floor(val * glyphs.length))];
      if (ch === " ") continue;
      ctx.fillStyle = accent
        ? "rgba(34, 197, 94, 0.92)"
        : `rgba(232, 236, 233, ${(0.08 + val * 0.38).toFixed(3)})`;
      ctx.fillText(ch, c * cellX + cellX / 2, r * cellY + cellY / 2);
    }
  }
}

async function loadLivePreviewFeed(): Promise<void> {
  const container = document.getElementById("live-preview-feed");
  if (!container) return;
  try {
    const cfgRes = await fetch("/config.json");
    if (!cfgRes.ok) throw new Error("config missing");
    const cfg = (await cfgRes.json()) as {
      rpcUrl: string;
      guardianContractId: string;
      explorerUrl: string;
      deployLedger?: number;
    };
    const server = new rpc.Server(cfg.rpcUrl);
    const res = await server.getEvents({
      startLedger: cfg.deployLedger ?? 6382190,
      filters: [{ type: "contract", contractIds: [cfg.guardianContractId] }],
      limit: 12,
    });
    const events = (res.events ?? []).slice(-10).reverse();
    if (events.length === 0) {
      container.innerHTML = `<div class="term-muted">No recent events in RPC window. Run a drill to emit live calls.</div>`;
      return;
    }
    container.innerHTML = events
      .map((ev) => {
        const topics = (ev.topic ?? []).map((t) => {
          try {
            return String(scValToNative(t));
          } catch {
            return "";
          }
        });
        const name = topics[1] ?? "event";
        const tw = topics[3] ? ` tw#${topics[3]}` : "";
        const evMeta = ev as unknown as { ledgerClosedAt?: string };
        const ts = evMeta.ledgerClosedAt ? evMeta.ledgerClosedAt.slice(11, 19) : "--:--:--";
        const cls =
          name === "lockdown"
            ? "term-danger"
            : name === "rejected"
            ? "term-warn"
            : name === "all_clr"
            ? "term-accent"
            : "term-muted";
        return `<div class="feed-row"><span class="term-ts">${ts}</span><span class="term-ts">L${ev.ledger}</span><span class="term-tag ${cls}">[${name.toUpperCase()}]</span><span class="term-msg">guard.${name}${tw}</span><a class="tx-link" href="${cfg.explorerUrl}/tx/${ev.txHash}" target="_blank" rel="noopener noreferrer">${ev.txHash.slice(0, 8)}</a></div>`;
      })
      .join("");
  } catch {
    container.innerHTML = `<div class="term-muted">RPC preview unavailable. Open /app/ to inspect live testnet status.</div>`;
  }
}

function boot(): void {
  // Mobile menu
  const menuBtn = document.getElementById("menu-toggle");
  const drawer = document.getElementById("mobile-drawer");
  if (menuBtn && drawer) {
    menuBtn.addEventListener("click", () => {
      const open = drawer.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
    drawer.querySelectorAll("a").forEach((a) => {
      a.addEventListener("click", () => {
        drawer.classList.remove("open");
        menuBtn.setAttribute("aria-expanded", "false");
      });
    });
  }

  // Hero terminal typing
  const term = document.getElementById("hero-terminal");
  const replayBtn = document.getElementById("replay-btn");
  if (term) {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      renderStaticTerminal(term);
    } else {
      void typeTerminal(term);
    }
    replayBtn?.addEventListener("click", () => void typeTerminal(term));
  }

  // Tabbed code snippet with sliding pill indicator
  const codeEl = document.getElementById("builder-code");
  const statusEl = document.getElementById("code-status-text");
  const copyBtn = document.getElementById("copy-code-btn");
  const tabs = document.querySelectorAll<HTMLButtonElement>(".tab-btn");
  const moveTabPill = initSlidingTabs(".tab-group", ".tab-btn");
  const setTab = (key: string) => {
    const item = CODE_TABS[key];
    if (!item || !codeEl || !statusEl) return;
    codeEl.textContent = item.code;
    statusEl.textContent = item.status;
    tabs.forEach((b) => {
      const isActive = b.dataset.tab === key;
      b.classList.toggle("active", isActive);
      if (isActive) moveTabPill(b);
    });
    if (!prefersReducedMotion()) {
      gsap.fromTo(
        codeEl,
        { autoAlpha: 0.35, y: 4 },
        { autoAlpha: 1, y: 0, duration: 0.25, ease: "power2.out", clearProps: "transform" }
      );
    }
  };
  setTab("ward");
  tabs.forEach((btn) =>
    btn.addEventListener("click", () => setTab(btn.dataset.tab ?? "ward"))
  );
  copyBtn?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(codeEl?.textContent ?? "");
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        copyBtn.textContent = "Copy";
      }, 1200);
    } catch {
      copyBtn.textContent = "Error";
    }
  });

  // Live animated ASCII canvases (hero, CTA, and all 4 How it works diagrams)
  const heroCanvas = document.getElementById("hero-ascii") as HTMLCanvasElement | null;
  const ctaCanvas = document.getElementById("cta-ascii") as HTMLCanvasElement | null;
  const tileCanvases = Array.from(document.querySelectorAll<HTMLCanvasElement>("[data-ascii-tile]"));
  const visibleCanvases = new Set<HTMLCanvasElement>();

  const renderFrame = (t: number, onlyVisible = true) => {
    if (heroCanvas && (!onlyVisible || visibleCanvases.has(heroCanvas))) {
      drawAsciiField(heroCanvas, 1, t);
    }
    if (ctaCanvas && (!onlyVisible || visibleCanvases.has(ctaCanvas))) {
      drawAsciiField(ctaCanvas, 4, t);
    }
    for (const c of tileCanvases) {
      if (!onlyVisible || visibleCanvases.has(c)) {
        drawTileAscii(c, c.dataset.asciiTile ?? "drain", t);
      }
    }
  };

  renderFrame(0, false);

  if (!prefersReducedMotion()) {
    const allCanvases = [heroCanvas, ctaCanvas, ...tileCanvases].filter(
      (c): c is HTMLCanvasElement => Boolean(c)
    );
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const canvas = entry.target as HTMLCanvasElement;
          if (entry.isIntersecting) visibleCanvases.add(canvas);
          else visibleCanvases.delete(canvas);
        }
      },
      { rootMargin: "80px" }
    );
    allCanvases.forEach((c) => {
      visibleCanvases.add(c);
      io.observe(c);
    });

    const start = performance.now();
    const tick = (now: number) => {
      const t = (now - start) / 1000;
      renderFrame(t, true);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  window.addEventListener("resize", () => renderFrame((performance.now()) / 1000, false));

  // GSAP motion system: EVERY button is magnetic
  initStickyNavMotion(".site-header");
  attachMagneticButtons(".btn, .icon-btn, .btn-replay, .menu-toggle", 1);
  attachMagneticButtons(".tab-btn", 0.55);
  attachCardTilt(".tile, .spec-panel", 3.5);
  attachCardTilt(".info-card", 2.5);
  attachCountUp(".stat-big");

  if (!prefersReducedMotion()) {
    const heroTl = gsap.timeline({ defaults: { ease: "power3.out" } });
    heroTl
      .fromTo(
        ".hero-inner h1",
        { y: 22, autoAlpha: 0 },
        { y: 0, autoAlpha: 1, duration: 0.65, clearProps: "transform" }
      )
      .fromTo(
        ".hero-sub",
        { y: 16, autoAlpha: 0 },
        { y: 0, autoAlpha: 1, duration: 0.55, clearProps: "transform" },
        "-=0.42"
      )
      .fromTo(
        ".hero-cta > *",
        { y: 12, autoAlpha: 0 },
        { y: 0, autoAlpha: 1, duration: 0.45, stagger: 0.08, clearProps: "transform" },
        "-=0.35"
      )
      .fromTo(
        ".hero .terminal",
        { y: 24, autoAlpha: 0, scale: 0.985 },
        { y: 0, autoAlpha: 1, scale: 1, duration: 0.68, clearProps: "transform" },
        "-=0.35"
      );

    attachScrollReveals([
      "#how .tile",
      "#specs .spec-panel",
      "#drills .table-panel",
      "#builders .code-card",
      "#builders .info-card",
      "#protocols .info-card",
      ".stage-frame",
      ".callout-card",
    ]);
  }

  // Live calls stage preview
  void loadLivePreviewFeed();
}

boot();
