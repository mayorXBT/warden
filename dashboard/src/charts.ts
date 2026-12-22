export type ChartRange = "1H" | "1D" | "1W" | "ALL";

export interface BalancePoint {
  tsMs: number;
  value: number;
  timeLabel: string;
  label: string;
  txHash?: string;
}

export interface ChartMarker {
  tsMs: number;
  value: number;
  kind: "lockdown" | "all_clear";
  timeLabel: string;
  text: string;
  txHash: string;
}

export interface OraclePoint {
  tsMs: number;
  price: number;
  timeLabel: string;
  txHash: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Rolling odometer number renderer inspired by Kova's OdometerNumber.
 * Reuses existing digit tracks so numeric updates animate smoothly.
 */
export function renderOdometer(container: HTMLElement, text: string): void {
  const prev = container.dataset.odoText ?? "";
  if (prev === text) return;
  container.dataset.odoText = text;

  const prefersReduced = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  ).matches;
  if (prefersReduced) {
    container.textContent = text;
    return;
  }

  const chars = Array.from(text);
  const needsRebuild =
    container.children.length !== chars.length ||
    chars.some((ch, idx) => {
      const child = container.children[idx] as HTMLElement | undefined;
      const isDigit = ch >= "0" && ch <= "9";
      return !child || (child.dataset.isDigit === "1") !== isDigit;
    });

  if (needsRebuild) {
    container.innerHTML = "";
    for (const ch of chars) {
      if (ch >= "0" && ch <= "9") {
        const slot = document.createElement("span");
        slot.className = "odo-slot";
        slot.dataset.isDigit = "1";
        const track = document.createElement("span");
        track.className = "odo-track";
        for (let d = 0; d <= 9; d++) {
          const cell = document.createElement("span");
          cell.className = "odo-digit";
          cell.textContent = String(d);
          track.appendChild(cell);
        }
        slot.appendChild(track);
        container.appendChild(slot);
        const digit = Number(ch);
        requestAnimationFrame(() => {
          track.style.transform = `translateY(-${digit * 10}%)`;
        });
      } else {
        const span = document.createElement("span");
        span.dataset.isDigit = "0";
        span.textContent = ch;
        container.appendChild(span);
      }
    }
    return;
  }

  chars.forEach((ch, idx) => {
    const child = container.children[idx] as HTMLElement;
    if (ch >= "0" && ch <= "9") {
      const track = child.firstElementChild as HTMLElement | null;
      if (track) {
        track.style.transform = `translateY(-${Number(ch) * 10}%)`;
      }
    } else {
      child.textContent = ch;
    }
  });
}

function rangeCutoffMs(range: ChartRange, nowMs: number): number {
  if (range === "1H") return nowMs - 60 * 60 * 1000;
  if (range === "1D") return nowMs - 24 * 60 * 60 * 1000;
  if (range === "1W") return nowMs - 7 * 24 * 60 * 60 * 1000;
  return 0;
}

function positionTooltip(
  stage: HTMLElement,
  tooltip: HTMLElement,
  pxX: number,
  pxY: number
): void {
  tooltip.hidden = false;
  const sw = stage.clientWidth || 600;
  const tw = tooltip.offsetWidth || 220;
  const left = Math.max(10, Math.min(sw - tw - 10, pxX - tw / 2));
  const top = Math.max(10, pxY - (tooltip.offsetHeight || 72) - 14);
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function formatWatHm(ms: number): string {
  return (
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Lagos",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms)) + " WAT"
  );
}

/**
 * Hand-built SVG area chart of WUSDC balance with lockdown (red) and all clear (teal) markers.
 */
export function renderBalanceChart(
  stage: HTMLElement,
  tooltip: HTMLElement,
  allPoints: BalancePoint[],
  allMarkers: ChartMarker[],
  range: ChartRange,
  explorerUrl: string
): void {
  const existingSvg = stage.querySelector("svg");
  if (existingSvg) existingSvg.remove();
  const emptyEl = stage.querySelector<HTMLElement>(".chart-empty");

  if (allPoints.length === 0) {
    if (emptyEl) {
      emptyEl.hidden = false;
      emptyEl.textContent = "No balance history yet. Run a drill to plot Ward balance.";
    }
    tooltip.hidden = true;
    return;
  }

  const nowMs = Date.now();
  const cutoff = rangeCutoffMs(range, nowMs);
  let pts = allPoints.filter((p) => p.tsMs >= cutoff);
  if (pts.length === 0) {
    // Carry forward the last known balance into the selected range window.
    const latest = allPoints[allPoints.length - 1];
    const startTs = cutoff > 0 ? cutoff : latest.tsMs - 60_000;
    pts = [
      { ...latest, tsMs: startTs, timeLabel: formatWatHm(startTs) },
      { ...latest, tsMs: nowMs, timeLabel: formatWatHm(nowMs) },
    ];
  } else if (pts.length === 1) {
    const endTs = Math.max(pts[0].tsMs + 60_000, nowMs);
    pts = [
      pts[0],
      { ...pts[0], tsMs: endTs, timeLabel: formatWatHm(endTs) },
    ];
  }

  const minT = pts[0].tsMs;
  const markers = allMarkers.filter(
    (m) => m.tsMs >= Math.max(cutoff, minT) && m.tsMs <= Math.max(pts[pts.length - 1].tsMs, nowMs)
  );

  if (emptyEl) emptyEl.hidden = true;

  const W = Math.max(280, Math.round(stage.clientWidth || 760));
  const H = Math.max(180, Math.round(stage.clientHeight || 224));
  const padL = W < 420 ? 44 : 54;
  const padR = W < 420 ? 14 : 20;
  const padT = 22;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxT = Math.max(
    pts[pts.length - 1].tsMs,
    ...markers.map((m) => m.tsMs),
    minT + 1000
  );
  const rawMax = Math.max(100, ...pts.map((p) => p.value));
  const maxVal = rawMax * 1.12;
  const minVal = 0;

  const xOf = (t: number) => padL + ((t - minT) / (maxT - minT)) * plotW;
  const yOf = (v: number) => padT + (1 - (v - minVal) / (maxVal - minVal)) * plotH;

  // Build step-area path so balance changes appear crisp at the exact tx time.
  const lineParts: string[] = [];
  for (let i = 0; i < pts.length; i++) {
    const x = xOf(pts[i].tsMs);
    const y = yOf(pts[i].value);
    if (i === 0) {
      lineParts.push(`M ${x.toFixed(1)} ${y.toFixed(1)}`);
    } else {
      const prevY = yOf(pts[i - 1].value);
      lineParts.push(`L ${x.toFixed(1)} ${prevY.toFixed(1)}`);
      lineParts.push(`L ${x.toFixed(1)} ${y.toFixed(1)}`);
    }
  }
  // Extend flat to maxT
  const lastX = xOf(maxT);
  const lastY = yOf(pts[pts.length - 1].value);
  lineParts.push(`L ${lastX.toFixed(1)} ${lastY.toFixed(1)}`);

  const lineD = lineParts.join(" ");
  const areaD = `${lineD} L ${lastX.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${xOf(minT).toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

  const yTicks = [0, Math.round(rawMax / 2), Math.round(rawMax)];
  const gridSvg = yTicks
    .map((val) => {
      const y = yOf(val);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="4 4" />
        <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#5e5e5e" font-family="Geist Mono, monospace" font-size="10.5" text-anchor="end">${val}</text>
      `;
    })
    .join("");

  const markerSvg = markers
    .map((m, idx) => {
      const cx = xOf(m.tsMs);
      const cy = yOf(m.value);
      const fill = m.kind === "lockdown" ? "#f43f5e" : "#14d4a8";
      return `
        <g class="chart-marker-group" data-marker-idx="${idx}">
          <line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" stroke="${fill}" stroke-opacity="0.28" stroke-dasharray="2 3" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="transparent" class="chart-marker" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="${fill}" stroke="#080808" stroke-width="2" pointer-events="none" />
        </g>
      `;
    })
    .join("");

  const startLabel = pts[0].timeLabel;
  const endLabel = pts[pts.length - 1].timeLabel;

  const svgHtml = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Ward WUSDC balance over time">
      <defs>
        <linearGradient id="wardBalGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#14d4a8" stop-opacity="0.24" />
          <stop offset="100%" stop-color="#14d4a8" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${gridSvg}
      <path d="${areaD}" fill="url(#wardBalGrad)" />
      <path d="${lineD}" fill="none" stroke="#14d4a8" stroke-width="2" stroke-linejoin="round" />
      ${markerSvg}
      <text x="${padL}" y="${H - 8}" fill="#5e5e5e" font-family="Geist Mono, monospace" font-size="10.5">${escapeHtml(startLabel)}</text>
      <text x="${W - padR}" y="${H - 8}" fill="#5e5e5e" font-family="Geist Mono, monospace" font-size="10.5" text-anchor="end">${escapeHtml(endLabel)}</text>
    </svg>
  `;

  stage.insertAdjacentHTML("afterbegin", svgHtml);
  const svgEl = stage.querySelector("svg");
  if (!svgEl) return;

  svgEl.querySelectorAll<SVGGElement>(".chart-marker-group").forEach((g) => {
    const idx = Number(g.dataset.markerIdx ?? -1);
    const m = markers[idx];
    if (!m) return;
    const show = () => {
      const rect = stage.getBoundingClientRect();
      const pxX = (xOf(m.tsMs) / W) * rect.width;
      const pxY = (yOf(m.value) / H) * rect.height;
      const tag = m.kind === "lockdown" ? "Lockdown" : "All clear";
      tooltip.innerHTML = `
        <div class="tooltip-time"><span>${escapeHtml(tag)}</span><span>${escapeHtml(m.timeLabel)}</span></div>
        <div>${escapeHtml(m.text)}</div>
        <div style="margin-top:6px"><a class="tooltip-link" href="${explorerUrl}/tx/${m.txHash}" target="_blank" rel="noopener noreferrer">View tx on Stellar Expert</a></div>
      `;
      positionTooltip(stage, tooltip, pxX, pxY);
    };
    g.addEventListener("mouseenter", show);
    g.addEventListener("click", (e) => {
      e.stopPropagation();
      show();
    });
  });

  stage.addEventListener("mouseleave", () => {
    tooltip.hidden = true;
  });
}

/**
 * Hand-built SVG line chart for SEP-40 USTRY/USD oracle prices with shaded deviation band.
 */
export function renderOracleChart(
  stage: HTMLElement,
  tooltip: HTMLElement,
  points: OraclePoint[],
  thresholdPct: number,
  explorerUrl: string
): void {
  const existingSvg = stage.querySelector("svg");
  if (existingSvg) existingSvg.remove();
  const emptyEl = stage.querySelector<HTMLElement>(".chart-empty");

  if (points.length === 0) {
    if (emptyEl) {
      emptyEl.hidden = false;
      emptyEl.textContent = "No SEP-40 price updates recorded yet.";
    }
    tooltip.hidden = true;
    return;
  }
  if (emptyEl) emptyEl.hidden = true;

  const pts =
    points.length === 1
      ? [points[0], { ...points[0], tsMs: points[0].tsMs + 60_000 }]
      : points;

  const W = Math.max(280, Math.round(stage.clientWidth || 760));
  const H = Math.max(160, Math.round(stage.clientHeight || 184));
  const padL = W < 420 ? 48 : 54;
  const padR = W < 420 ? 14 : 20;
  const padT = 18;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const minT = pts[0].tsMs;
  const maxT = Math.max(pts[pts.length - 1].tsMs, minT + 1000);
  const latestPrice = pts[pts.length - 1].price;
  const bandLow = latestPrice * (1 - thresholdPct / 100);
  const bandHigh = latestPrice * (1 + thresholdPct / 100);

  const maxVal = Math.max(...pts.map((p) => p.price), bandHigh) * 1.08;
  const minVal = Math.max(0, Math.min(...pts.map((p) => p.price), bandLow) * 0.85);

  const xOf = (t: number) => padL + ((t - minT) / (maxT - minT)) * plotW;
  const yOf = (v: number) =>
    padT + (1 - (v - minVal) / Math.max(0.01, maxVal - minVal)) * plotH;

  const lineD = pts
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xOf(p.tsMs).toFixed(1)} ${yOf(p.price).toFixed(1)}`)
    .join(" ");

  const bandYTop = yOf(bandHigh);
  const bandYBot = yOf(bandLow);
  const bandH = Math.max(2, bandYBot - bandYTop);

  const yTicks = [minVal, (minVal + maxVal) / 2, maxVal * 0.94];
  const gridSvg = yTicks
    .map((v) => {
      const y = yOf(v);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="4 4" />
        <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#5e5e5e" font-family="Geist Mono, monospace" font-size="10.5" text-anchor="end">$${v.toFixed(2)}</text>
      `;
    })
    .join("");

  const dotsSvg = pts
    .map((p, idx) => {
      const cx = xOf(p.tsMs);
      const cy = yOf(p.price);
      return `
        <g class="oracle-dot-group" data-pt-idx="${idx}">
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="9" fill="transparent" class="chart-marker" />
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5" fill="#14d4a8" stroke="#080808" stroke-width="1.5" pointer-events="none" />
        </g>
      `;
    })
    .join("");

  const svgHtml = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="USTRY/USD oracle price history">
      ${gridSvg}
      <rect x="${padL}" y="${bandYTop.toFixed(1)}" width="${plotW}" height="${bandH.toFixed(1)}" fill="rgba(20, 212, 168, 0.08)" />
      <line x1="${padL}" y1="${bandYTop.toFixed(1)}" x2="${W - padR}" y2="${bandYTop.toFixed(1)}" stroke="rgba(20, 212, 168, 0.3)" stroke-dasharray="3 3" />
      <line x1="${padL}" y1="${bandYBot.toFixed(1)}" x2="${W - padR}" y2="${bandYBot.toFixed(1)}" stroke="rgba(20, 212, 168, 0.3)" stroke-dasharray="3 3" />
      <path d="${lineD}" fill="none" stroke="#14d4a8" stroke-width="2" stroke-linejoin="round" />
      ${dotsSvg}
      <text x="${padL}" y="${H - 7}" fill="#5e5e5e" font-family="Geist Mono, monospace" font-size="10.5">${escapeHtml(pts[0].timeLabel)}</text>
      <text x="${W - padR}" y="${H - 7}" fill="#5e5e5e" font-family="Geist Mono, monospace" font-size="10.5" text-anchor="end">${escapeHtml(pts[pts.length - 1].timeLabel)}</text>
    </svg>
  `;

  stage.insertAdjacentHTML("afterbegin", svgHtml);
  const svgEl = stage.querySelector("svg");
  if (!svgEl) return;

  svgEl.querySelectorAll<SVGGElement>(".oracle-dot-group").forEach((g) => {
    const idx = Number(g.dataset.ptIdx ?? -1);
    const p = pts[idx];
    if (!p) return;
    const show = () => {
      const rect = stage.getBoundingClientRect();
      const pxX = (xOf(p.tsMs) / W) * rect.width;
      const pxY = (yOf(p.price) / H) * rect.height;
      tooltip.innerHTML = `
        <div class="tooltip-time"><span>USTRY/USD</span><span>${escapeHtml(p.timeLabel)}</span></div>
        <div class="mono" style="font-size:14px;font-weight:600">$${p.price.toFixed(2)}</div>
        ${p.txHash ? `<div style="margin-top:5px"><a class="tooltip-link" href="${explorerUrl}/tx/${p.txHash}" target="_blank" rel="noopener noreferrer">View tx</a></div>` : ""}
      `;
      positionTooltip(stage, tooltip, pxX, pxY);
    };
    g.addEventListener("mouseenter", show);
    g.addEventListener("click", (e) => {
      e.stopPropagation();
      show();
    });
  });

  stage.addEventListener("mouseleave", () => {
    tooltip.hidden = true;
  });
}

/**
 * Compact 72x28 SVG sparkline showing a tripwire's live reading against its dashed limit line.
 */
export function renderSparklineSvg(
  samples: number[],
  limit: number,
  strokeColor: string
): string {
  const W = 72;
  const H = 28;
  const pad = 3;
  const maxY = Math.max(limit * 1.25, ...samples, 1);
  const yOf = (v: number) =>
    pad + (1 - Math.min(v, maxY) / maxY) * (H - pad * 2);

  const pts = samples.length >= 2 ? samples : [samples[0] ?? 0, samples[0] ?? 0];
  const d = pts
    .map((v, i) => {
      const x = pad + (i / (pts.length - 1)) * (W - pad * 2);
      return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${yOf(v).toFixed(1)}`;
    })
    .join(" ");

  const limitY = yOf(limit).toFixed(1);
  return `
    <svg class="tw-spark" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <line x1="${pad}" y1="${limitY}" x2="${W - pad}" y2="${limitY}" stroke="rgba(255,255,255,0.2)" stroke-dasharray="2 2" />
      <path d="${d}" fill="none" stroke="${strokeColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  `;
}
