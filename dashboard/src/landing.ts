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
    text: "watcher -> SEP-40 USTRY/USD = $1.00 (baseline fresh)",
  },
  {
    ts: "L6382210",
    tag: "REJECTED",
    tagClass: "term-warn",
    text: "fake report tw#3 -> guardian re-check: 0.00% move, Ward stays LIVE",
  },
  {
    ts: "L6382213",
    tag: "TRIP",
    tagClass: "term-danger",
    text: "USTRY/USD spiked $1.00 -> $10.00 (+900.00% vs >20.00% in 10L)",
  },
  {
    ts: "L6382213",
    tag: "REPORT",
    tagClass: "term-prompt",
    text: "watcher calling guardian.report(ward, tw#3)",
  },
  {
    ts: "L6382214",
    tag: "RECHECK",
    tagClass: "term-accent",
    text: "guardian reading oracle.prices(USTRY, 20) directly on-chain -> TRUE",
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
    text: "attacker withdraw(50 WUSDC) reverted: Error(Contract, #3) Paused",
  },
];

function renderStatic(container: HTMLElement): void {
  container.innerHTML = SEQUENCE.map(
    (s) =>
      `<div class="term-line"><span class="term-ts">${s.ts}</span><span class="${s.tagClass}">[${s.tag}]</span><span>${s.text}</span></div>`
  ).join("");
  const cursor = document.createElement("div");
  cursor.className = "term-line";
  cursor.innerHTML = `<span class="term-prompt">$</span><span>monitoring next ledger<span class="term-cursor"></span></span>`;
  container.appendChild(cursor);
}

let runId = 0;

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function typeSequence(container: HTMLElement): Promise<void> {
  const currentRun = ++runId;
  container.innerHTML = "";

  for (const step of SEQUENCE) {
    if (currentRun !== runId) return;
    const row = document.createElement("div");
    row.className = "term-line";

    const ts = document.createElement("span");
    ts.className = "term-ts";
    ts.textContent = step.ts;

    const tag = document.createElement("span");
    tag.className = step.tagClass;
    tag.textContent = `[${step.tag}]`;

    const msg = document.createElement("span");
    row.append(ts, tag, msg);
    container.appendChild(row);

    const chunk = 3;
    for (let i = 0; i <= step.text.length; i += chunk) {
      if (currentRun !== runId) return;
      msg.textContent = step.text.slice(0, i);
      await sleep(16);
    }
    msg.textContent = step.text;
    await sleep(220);
  }

  if (currentRun !== runId) return;
  const cursor = document.createElement("div");
  cursor.className = "term-line";
  cursor.innerHTML = `<span class="term-prompt">$</span><span>monitoring next ledger<span class="term-cursor"></span></span>`;
  container.appendChild(cursor);
}

function boot(): void {
  const term = document.getElementById("hero-terminal");
  const replayBtn = document.getElementById("replay-btn");
  const copyRustBtn = document.getElementById("copy-rust-btn");
  const rustSnippet = document.getElementById("rust-snippet");

  if (term) {
    const prefersReduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;
    if (prefersReduced) {
      renderStatic(term);
    } else {
      void typeSequence(term);
    }
    replayBtn?.addEventListener("click", () => {
      void typeSequence(term);
    });
  }

  if (copyRustBtn && rustSnippet) {
    copyRustBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(rustSnippet.textContent ?? "");
        const prev = copyRustBtn.textContent;
        copyRustBtn.textContent = "Copied";
        setTimeout(() => {
          copyRustBtn.textContent = prev ?? "Copy";
        }, 1400);
      } catch {
        copyRustBtn.textContent = "Copy failed";
      }
    });
  }
}

boot();
