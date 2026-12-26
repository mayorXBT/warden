import gsap from "gsap";

export const EASE_OUT = "power2.out";

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Scroll-aware header surface transition (no bouncy entrance or layout shifts).
 */
export function initStickyNavMotion(selector: string): () => void {
  const nav = document.querySelector<HTMLElement>(selector);
  if (!nav) return () => {};

  const onScroll = () => {
    nav.classList.toggle("is-scrolled", window.scrollY > 16);
  };
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });

  return () => {
    window.removeEventListener("scroll", onScroll);
  };
}

/**
 * Sliding indicator for tab bars (transform + opacity only).
 */
export function initSlidingTabs(
  containerSelector: string,
  btnSelector: string
): (activeBtn: HTMLElement) => void {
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
      duration: 0.2,
      ease: EASE_OUT,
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
 * Calm popover / sheet entrance: fades and rises a few pixels (180ms).
 */
export function animateSheetEntrance(el: HTMLElement): void {
  if (prefersReducedMotion()) {
    gsap.set(el, { autoAlpha: 1, y: 0 });
    return;
  }
  gsap.fromTo(
    el,
    { autoAlpha: 0, y: -4 },
    {
      autoAlpha: 1,
      y: 0,
      duration: 0.18,
      ease: EASE_OUT,
      clearProps: "transform",
    }
  );
}

/**
 * Fade out and hide a dismissible card using opacity + transform only (no layout-property tweening).
 */
export function fadeAndHide(el: HTMLElement, onDone?: () => void): void {
  if (prefersReducedMotion()) {
    el.hidden = true;
    onDone?.();
    return;
  }
  gsap.to(el, {
    autoAlpha: 0,
    y: -6,
    duration: 0.18,
    ease: EASE_OUT,
    onComplete: () => {
      el.hidden = true;
      gsap.set(el, { clearProps: "all" });
      onDone?.();
    },
  });
}

export { gsap };
