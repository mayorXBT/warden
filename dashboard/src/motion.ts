import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(ScrollTrigger);

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isFinePointer(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

/**
 * Magnetic cursor pull on buttons using gsap.quickTo across
 * x, y, rotationX, rotationY, rotation, and scale with elastic spring-back.
 */
export function attachMagneticButtons(selector: string, strength = 1): () => void {
  if (prefersReducedMotion() || !isFinePointer()) return () => {};

  const cleanups: Array<() => void> = [];
  const seen = new Set<HTMLElement>();

  document.querySelectorAll<HTMLElement>(selector).forEach((btn) => {
    if (seen.has(btn)) return;
    seen.add(btn);

    gsap.set(btn, { transformPerspective: 600 });
    btn.style.willChange = "transform";

    const xTo = gsap.quickTo(btn, "x", { duration: 0.28, ease: "power3.out" });
    const yTo = gsap.quickTo(btn, "y", { duration: 0.28, ease: "power3.out" });
    const rxTo = gsap.quickTo(btn, "rotationX", { duration: 0.28, ease: "power3.out" });
    const ryTo = gsap.quickTo(btn, "rotationY", { duration: 0.28, ease: "power3.out" });
    const rTo = gsap.quickTo(btn, "rotation", { duration: 0.28, ease: "power3.out" });
    const sTo = gsap.quickTo(btn, "scale", { duration: 0.22, ease: "power2.out" });

    const onMove = (e: PointerEvent) => {
      if (btn.hasAttribute("disabled") || (btn as HTMLButtonElement).disabled) return;
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const relX = (e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
      const relY = (e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
      const clampX = Math.max(-1, Math.min(1, relX));
      const clampY = Math.max(-1, Math.min(1, relY));

      xTo(clampX * 10 * strength);
      yTo(clampY * 7 * strength);
      rxTo(-clampY * 8 * strength);
      ryTo(clampX * 8 * strength);
      rTo(clampX * 2.2 * strength);
      sTo(1.06);
    };

    const onLeave = () => {
      gsap.to(btn, {
        x: 0,
        y: 0,
        rotationX: 0,
        rotationY: 0,
        rotation: 0,
        scale: 1,
        duration: 0.65,
        ease: "elastic.out(1, 0.3)",
        overwrite: "auto",
      });
    };

    btn.addEventListener("pointermove", onMove);
    btn.addEventListener("pointerleave", onLeave);
    cleanups.push(() => {
      btn.removeEventListener("pointermove", onMove);
      btn.removeEventListener("pointerleave", onLeave);
      gsap.killTweensOf(btn);
    });
  });

  return () => cleanups.forEach((fn) => fn());
}

/**
 * Subtle pointer-driven 3D tilt for feature/info cards using gsap.quickTo.
 */
export function attachCardTilt(selector: string, maxDeg = 4): () => void {
  if (prefersReducedMotion() || !isFinePointer()) return () => {};

  const cleanups: Array<() => void> = [];
  document.querySelectorAll<HTMLElement>(selector).forEach((card) => {
    gsap.set(card, { transformPerspective: 900, transformStyle: "preserve-3d" });
    const rxTo = gsap.quickTo(card, "rotationX", { duration: 0.4, ease: "power3.out" });
    const ryTo = gsap.quickTo(card, "rotationY", { duration: 0.4, ease: "power3.out" });
    const yTo = gsap.quickTo(card, "y", { duration: 0.35, ease: "power3.out" });

    const onMove = (e: PointerEvent) => {
      const rect = card.getBoundingClientRect();
      const px = (e.clientX - rect.left) / rect.width - 0.5;
      const py = (e.clientY - rect.top) / rect.height - 0.5;
      rxTo(-py * maxDeg * 2);
      ryTo(px * maxDeg * 2);
      yTo(-2);
    };

    const onLeave = () => {
      gsap.to(card, {
        rotationX: 0,
        rotationY: 0,
        y: 0,
        duration: 0.55,
        ease: "power3.out",
        overwrite: "auto",
      });
    };

    card.addEventListener("pointermove", onMove);
    card.addEventListener("pointerleave", onLeave);
    cleanups.push(() => {
      card.removeEventListener("pointermove", onMove);
      card.removeEventListener("pointerleave", onLeave);
      gsap.killTweensOf(card);
    });
  });

  return () => cleanups.forEach((fn) => fn());
}

/**
 * Sticky navbar entrance + scroll-aware backdrop opacity.
 */
export function initStickyNavMotion(selector: string): () => void {
  const nav = document.querySelector<HTMLElement>(selector);
  if (!nav) return () => {};

  const ctx = gsap.context(() => {
    const mm = gsap.matchMedia();
    mm.add("(prefers-reduced-motion: no-preference)", () => {
      gsap.fromTo(
        nav,
        { y: -10, autoAlpha: 0 },
        { y: 0, autoAlpha: 1, duration: 0.5, ease: "power3.out", clearProps: "transform" }
      );
    });
  });

  const onScroll = () => {
    nav.classList.toggle("is-scrolled", window.scrollY > 18);
  };
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });

  return () => {
    window.removeEventListener("scroll", onScroll);
    ctx.revert();
  };
}

/**
 * ScrollTrigger count-up for numeric stats like "1 L", "2 L", "4".
 */
export function attachCountUp(selector: string): void {
  if (prefersReducedMotion()) return;

  document.querySelectorAll<HTMLElement>(selector).forEach((el) => {
    const firstText = Array.from(el.childNodes).find(
      (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()
    );
    if (!firstText) return;
    const raw = firstText.textContent?.trim() ?? "";
    const target = Number.parseFloat(raw);
    if (!Number.isFinite(target)) return;

    const decimals = raw.includes(".") ? raw.split(".")[1].length : 0;
    const state = { val: 0 };

    gsap.to(state, {
      val: target,
      duration: 0.9,
      ease: "power3.out",
      scrollTrigger: {
        trigger: el,
        start: "top 88%",
        once: true,
      },
      onUpdate: () => {
        firstText.textContent = decimals > 0 ? state.val.toFixed(decimals) : String(Math.round(state.val));
      },
    });
  });
}

/**
 * Sliding pill indicator for tab bars (measures DOM rects and animates x/width).
 */
export function initSlidingTabs(containerSelector: string, btnSelector: string): (activeBtn: HTMLElement) => void {
  const container = document.querySelector<HTMLElement>(containerSelector);
  if (!container) return () => {};

  container.style.position = "relative";
  const pill = document.createElement("span");
  pill.className = "sliding-tab-pill";
  pill.setAttribute("aria-hidden", "true");
  container.prepend(pill);

  const moveTo = (btn: HTMLElement, instant = false) => {
    const cRect = container.getBoundingClientRect();
    const bRect = btn.getBoundingClientRect();
    const x = bRect.left - cRect.left;
    const width = bRect.width;

    if (instant || prefersReducedMotion()) {
      gsap.set(pill, { x, width, autoAlpha: 1 });
      return;
    }

    gsap.to(pill, {
      x,
      width,
      autoAlpha: 1,
      duration: 0.32,
      ease: "power3.out",
      overwrite: "auto",
    });
  };

  const active = container.querySelector<HTMLElement>(`${btnSelector}.active`);
  if (active) {
    requestAnimationFrame(() => moveTo(active, true));
  }

  window.addEventListener("resize", () => {
    const cur = container.querySelector<HTMLElement>(`${btnSelector}.active`);
    if (cur) moveTo(cur, true);
  });

  return (btn: HTMLElement) => moveTo(btn, false);
}

/**
 * Sheet/popover scale + fade + y-offset entrance.
 */
export function animateSheetEntrance(el: HTMLElement): void {
  if (prefersReducedMotion()) {
    gsap.set(el, { autoAlpha: 1, y: 0, scale: 1 });
    return;
  }
  gsap.fromTo(
    el,
    { autoAlpha: 0, y: -6, scale: 0.97 },
    {
      autoAlpha: 1,
      y: 0,
      scale: 1,
      duration: 0.24,
      ease: "power3.out",
      clearProps: "transform",
    }
  );
}

/**
 * Smooth height collapse when dismissing a card/panel.
 */
export function collapseAndHide(el: HTMLElement, onDone?: () => void): void {
  if (prefersReducedMotion()) {
    el.hidden = true;
    onDone?.();
    return;
  }
  gsap.to(el, {
    autoAlpha: 0,
    height: 0,
    paddingTop: 0,
    paddingBottom: 0,
    marginBottom: 0,
    borderWidth: 0,
    duration: 0.32,
    ease: "power2.inOut",
    overflow: "hidden",
    onComplete: () => {
      el.hidden = true;
      gsap.set(el, { clearProps: "all" });
      onDone?.();
    },
  });
}

/**
 * Subtle GPU-only particle burst on confirmed drill lockdown or all clear.
 */
export function triggerStatusBurst(
  anchor: HTMLElement,
  colors: string[] = ["#22C55E", "#E8ECE9", "#4ADE80"]
): void {
  if (prefersReducedMotion()) return;

  const rect = anchor.getBoundingClientRect();
  const layer = document.createElement("div");
  layer.setAttribute("aria-hidden", "true");
  layer.style.position = "fixed";
  layer.style.left = `${rect.left + rect.width / 2}px`;
  layer.style.top = `${rect.top + rect.height / 2}px`;
  layer.style.width = "0";
  layer.style.height = "0";
  layer.style.pointerEvents = "none";
  layer.style.zIndex = "90";
  document.body.appendChild(layer);

  const count = 18;
  const particles: HTMLSpanElement[] = [];

  for (let i = 0; i < count; i++) {
    const p = document.createElement("span");
    const size = 4 + Math.random() * 4;
    p.style.position = "absolute";
    p.style.width = `${size}px`;
    p.style.height = `${size}px`;
    p.style.borderRadius = i % 2 === 0 ? "999px" : "2px";
    p.style.background = colors[i % colors.length];
    p.style.left = "0";
    p.style.top = "0";
    layer.appendChild(p);
    particles.push(p);

    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
    const dist = 36 + Math.random() * 68;
    const dx = Math.cos(angle) * dist;
    const dy = Math.sin(angle) * dist - 14;

    gsap.fromTo(
      p,
      { x: 0, y: 0, scale: 1, opacity: 1, rotation: 0 },
      {
        x: dx,
        y: dy,
        scale: 0.15,
        opacity: 0,
        rotation: (Math.random() - 0.5) * 240,
        duration: 0.65 + Math.random() * 0.25,
        ease: "power3.out",
      }
    );
  }

  window.setTimeout(() => {
    gsap.killTweensOf(particles);
    layer.remove();
  }, 1000);
}

/**
 * ScrollTrigger staggered reveal helper for section cards/blocks.
 */
export function attachScrollReveals(groupSelectors: string[]): void {
  if (prefersReducedMotion()) return;

  groupSelectors.forEach((sel) => {
    const nodes = gsap.utils.toArray<HTMLElement>(sel);
    if (nodes.length === 0) return;

    const parent = nodes[0].parentElement ?? nodes[0];
    gsap.fromTo(
      nodes,
      { y: 18, autoAlpha: 0 },
      {
        y: 0,
        autoAlpha: 1,
        duration: 0.55,
        ease: "power3.out",
        stagger: 0.06,
        clearProps: "transform",
        scrollTrigger: {
          trigger: parent,
          start: "top 86%",
          once: true,
        },
      }
    );
  });
}

export { gsap, ScrollTrigger };
