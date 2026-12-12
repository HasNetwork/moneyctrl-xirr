(() => {
  "use strict";

  const MS_PER_YEAR = 365 * 24 * 60 * 60 * 1000;
  const MIN_RATE = -0.9999;
  const MAX_RATE = 1000;
  const EXPAND_DELAY_MS = 250;

  // --- 1. Helpers ---

  function getText(el) {
    return ((el && (el.innerText || el.textContent)) || "").trim();
  }

  function parseNumber(str) {
    if (typeof str !== "string") return NaN;
    const trimmed = str.trim();
    if (!trimmed) return NaN;
    const cleaned = trimmed.replace(/,/g, "").replace(/[^\d.-]/g, "");
    if (!cleaned || cleaned === "-" || cleaned === "." || cleaned === "-.") {
      return NaN;
    }
    const num = parseFloat(cleaned);
    return Number.isFinite(num) ? num : NaN;
  }

  // Parses Moneycontrol's DD/MM/YYYY or DD-MM-YYYY format (e.g., "04/11/2024")
  function parseDateDDMMYYYY(str) {
    if (typeof str !== "string") return null;
    const match = str.trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (!match) return null;

    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);

    if (month < 1 || month > 12 || day < 1 || day > 31) return null;

    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return null;
    }
    return date;
  }

  function getTodayUTC(now = new Date()) {
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  }

  // --- 2. XIRR Solver (Newton-Raphson + Bisection Fallback) ---
  // cashFlows: Array of { amount: number, date: Date }
  // Outflows (buys) = negative, Inflows (sells / current value) = positive
  function calculateXIRR(cashFlows, guess = 0.1) {
    if (!Array.isArray(cashFlows) || cashFlows.length < 2) return null;

    const valid = cashFlows.filter(
      (cf) =>
        cf &&
        typeof cf.amount === "number" &&
        Number.isFinite(cf.amount) &&
        cf.amount !== 0 &&
        cf.date instanceof Date &&
        !Number.isNaN(cf.date.getTime())
    );
    if (valid.length < 2) return null;

    const hasPos = valid.some((cf) => cf.amount > 0);
    const hasNeg = valid.some((cf) => cf.amount < 0);
    if (!hasPos || !hasNeg) return null;

    const sorted = [...valid].sort((a, b) => a.date.getTime() - b.date.getTime());
    const t0 = sorted[0].date.getTime();
    const tMax = sorted[sorted.length - 1].date.getTime();
    if (tMax <= t0) return null;

    let totalAbs = 0;
    const terms = sorted.map((cf) => {
      totalAbs += Math.abs(cf.amount);
      return {
        amount: cf.amount,
        years: (cf.date.getTime() - t0) / MS_PER_YEAR,
      };
    });
    const scale = Math.max(1, totalAbs);

    function npv(rate) {
      let sum = 0;
      const base = 1 + rate;
      if (base <= 0) return NaN;
      for (const term of terms) {
        sum += term.amount / Math.pow(base, term.years);
      }
      return sum;
    }

    function dnpv(rate) {
      let deriv = 0;
      const base = 1 + rate;
      if (base <= 0) return NaN;
      for (const term of terms) {
        if (term.years !== 0) {
          deriv -= (term.years * term.amount) / Math.pow(base, term.years + 1);
        }
      }
      return deriv;
    }

    function isValidSolution(rate) {
      if (!Number.isFinite(rate) || rate <= MIN_RATE || rate > MAX_RATE) {
        return false;
      }
      const val = npv(rate);
      return Number.isFinite(val) && Math.abs(val) < 1e-3 * scale;
    }

    // Phase A: Newton-Raphson across multiple starting guesses
    const guesses = [guess, 0.0, 0.25, -0.25, 0.5, -0.5, 1.0, -0.8];
    for (const initialGuess of guesses) {
      if (initialGuess <= MIN_RATE || initialGuess > MAX_RATE) continue;
      let rate = initialGuess;

      for (let i = 0; i < 100; i++) {
        const f = npv(rate);
        if (!Number.isFinite(f)) break;
        if (Math.abs(f) < 1e-6 * scale) {
          return isValidSolution(rate) ? rate : null;
        }

        const df = dnpv(rate);
        if (!Number.isFinite(df) || df === 0) break;

        const nextRate = rate - f / df;
        if (!Number.isFinite(nextRate) || nextRate <= MIN_RATE || nextRate > MAX_RATE) {
          break;
        }

        if (Math.abs(nextRate - rate) < 1e-7 && Math.abs(npv(nextRate)) < 1e-4 * scale) {
          return isValidSolution(nextRate) ? nextRate : null;
        }
        rate = nextRate;
      }
    }

    // Phase B: Bracketed bisection fallback
    const brackets = [MIN_RATE, -0.9, -0.5, 0, 0.5, 1, 5, 20, 100, MAX_RATE];
    for (let b = 0; b < brackets.length - 1; b++) {
      let lo = brackets[b];
      let hi = brackets[b + 1];
      let fLo = npv(lo);
      let fHi = npv(hi);

      if (!Number.isFinite(fLo) || !Number.isFinite(fHi)) continue;
      if (Math.abs(fLo) < 1e-6 * scale) return isValidSolution(lo) ? lo : null;
      if (Math.abs(fHi) < 1e-6 * scale) return isValidSolution(hi) ? hi : null;
      if (fLo * fHi > 0) continue;

      for (let iter = 0; iter < 120; iter++) {
        const mid = (lo + hi) / 2;
        const fMid = npv(mid);
        if (!Number.isFinite(fMid)) break;

        if (Math.abs(fMid) < 1e-6 * scale || hi - lo < 1e-7) {
          return isValidSolution(mid) ? mid : null;
        }

        if (fLo * fMid <= 0) {
          hi = mid;
          fHi = fMid;
        } else {
          lo = mid;
          fLo = fMid;
        }
      }

      const mid = (lo + hi) / 2;
      if (isValidSolution(mid)) return mid;
    }

    return null;
  }

  function formatXIRR(rate) {
    if (rate === null || typeof rate !== "number" || !Number.isFinite(rate)) {
      return "—";
    }
    const pct = (rate * 100).toFixed(2);
    return `${rate >= 0 ? "+" : ""}${pct}%`;
  }

  // --- 3. Table & Sub-Table Helpers ---

  function findMainStocksTable(doc) {
    const tables = Array.from(doc.querySelectorAll("table"));
    const matches = tables.filter((t) => {
      const text = getText(t);
      return (
        text.includes("Company") &&
        text.includes("Latest Value") &&
        text.includes("Overall Gain")
      );
    });
    if (matches.length === 0) return null;

    // Prefer the innermost matching table if an outer layout table wraps it
    for (let i = matches.length - 1; i >= 0; i--) {
      const candidate = matches[i];
      const hasMatchingDescendant = matches.some(
        (other) => other !== candidate && candidate.contains(other)
      );
      if (!hasMatchingDescendant) return candidate;
    }
    return matches[0];
  }

  function getDirectRows(table) {
    return Array.from(table.querySelectorAll("tr")).filter(
      (r) => r.closest("table") === table
    );
  }

  function findHeaderRow(mainTable, directRows) {
    const rows = directRows || getDirectRows(mainTable);
    return (
      rows.find((r) => {
        const text = getText(r);
        return text.includes("Company") && text.includes("Latest Value");
      }) || null
    );
  }

  function isStockRow(row, headerRow) {
    if (!row || row === headerRow) return false;
    if (row.closest("thead") || row.closest("tfoot")) return false;
    if (row.querySelector("table")) return false;
    if (row.querySelector("th")) return false;

    const cells = Array.from(row.cells || []);
    const nonXirrCells = cells.filter(
      (c) => !(c.classList && c.classList.contains("mc-xirr-cell"))
    );
    if (nonXirrCells.length < 8) return false;

    for (const cell of nonXirrCells) {
      const label = getText(cell).toLowerCase();
      if (!label) continue;
      if (label === "total" || label === "sub total" || label === "grand total") {
        return false;
      }
      break;
    }

    return true;
  }

  function resolveSubTableColumns(subTable) {
    const defaults = { dateIdx: 3, amountIdx: 4, valueIdx: 7 };
    const subRows = getDirectRows(subTable);
    const headerRow = subRows.find((r) =>
      getText(r).toLowerCase().includes("inv. date")
    );
    if (!headerRow) return defaults;

    const headers = Array.from(headerRow.cells || []).map((c) =>
      getText(c).toLowerCase()
    );

    const dateIdx = headers.findIndex(
      (h) => h.includes("inv") && h.includes("date")
    );
    const amountIdx = headers.findIndex(
      (h) => h.includes("inv") && h.includes("amount")
    );
    const valueIdx = headers.findIndex(
      (h) => h.includes("latest") && h.includes("value")
    );

    return {
      dateIdx: dateIdx >= 0 ? dateIdx : defaults.dateIdx,
      amountIdx: amountIdx >= 0 ? amountIdx : defaults.amountIdx,
      valueIdx: valueIdx >= 0 ? valueIdx : defaults.valueIdx,
    };
  }

  function extractSubTableCashFlows(subTable, today) {
    const subRows = getDirectRows(subTable);
    const headerIndex = subRows.findIndex((r) =>
      getText(r).toLowerCase().includes("inv. date")
    );
    if (headerIndex < 0) return [];

    const { dateIdx, amountIdx, valueIdx } = resolveSubTableColumns(subTable);
    const minCells = Math.max(dateIdx, amountIdx, valueIdx) + 1;
    const cashFlows = [];

    for (let i = headerIndex + 1; i < subRows.length; i++) {
      const sRow = subRows[i];
      if (sRow.closest("tfoot")) continue;
      const cells = sRow.cells;
      if (!cells || cells.length < minCells) continue;

      const invDate = parseDateDDMMYYYY(getText(cells[dateIdx]));
      const invAmount = parseNumber(getText(cells[amountIdx]));
      const latestVal = parseNumber(getText(cells[valueIdx]));

      if (invDate && !Number.isNaN(invAmount) && invAmount > 0) {
        cashFlows.push({ amount: -invAmount, date: invDate });
      }
      if (!Number.isNaN(latestVal) && latestVal > 0) {
        cashFlows.push({ amount: latestVal, date: today });
      }
    }

    return cashFlows;
  }

  // --- 4. Auto-Expand Control Detection ---

  const UNSAFE_WORDS = [
    "delete",
    "remove",
    "edit",
    "sell",
    "buy",
    "transact",
    "collapse",
    "minus",
    "hide",
  ];

  function isSafeExpandElement(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toUpperCase();

    if (tag === "A") {
      const href = (el.getAttribute("href") || "").trim();
      const lowerHref = href.toLowerCase();
      if (href && href !== "#" && !lowerHref.startsWith("javascript:")) {
        return false;
      }
    }

    const className = (
      typeof el.className === "string" ? el.className : ""
    ).toLowerCase();
    if (className.includes("minus") || className.includes("collapse")) {
      return false;
    }

    const meta = [
      el.getAttribute("title") || "",
      el.getAttribute("alt") || "",
      el.getAttribute("aria-label") || "",
      getText(el),
    ]
      .join(" ")
      .toLowerCase();

    for (const word of UNSAFE_WORDS) {
      if (meta.includes(word)) return false;
    }

    return true;
  }

  function findExpandControl(row) {
    if (!row) return null;

    // 1. Explicit plus/expand selector anywhere in the row
    const explicitCandidates = Array.from(
      row.querySelectorAll(
        '[class*="plus" i], [class*="expand" i], [title*="expand" i], [alt*="expand" i], [aria-label*="expand" i]'
      )
    );
    for (const el of explicitCandidates) {
      if (isSafeExpandElement(el)) return el;
    }

    // 2. Clickable '+' or javascript:/onclick toggle inside the first two cells
    const cells = Array.from(row.cells || []).slice(0, 2);
    for (const cell of cells) {
      const clickables = Array.from(
        cell.querySelectorAll("a, button, span, img, i, div")
      );
      for (const el of clickables) {
        if (!isSafeExpandElement(el)) continue;
        const text = getText(el);
        const href = (el.getAttribute("href") || "").trim().toLowerCase();
        const hasOnclick = Boolean(el.getAttribute("onclick") || el.onclick);
        if (text === "+" || href.startsWith("javascript:") || hasOnclick) {
          return el;
        }
      }
    }

    return null;
  }

  // --- 5. DOM Injection & Floating Badge ---

  function setCellState(cell, text, color, title) {
    if (cell.textContent !== text) cell.textContent = text;
    if (cell.style.color !== color) cell.style.color = color;
    if (cell.title !== title) cell.title = title;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  let autoExpandState = {
    running: false,
    cancelled: false,
    progressText: "",
    statusNote: "",
  };
  let badgeMinimized = false;

  function ensureBadge(doc, state) {
    let badge = doc.getElementById("mc-overall-xirr-badge");
    if (!badge) {
      badge = doc.createElement("div");
      badge.id = "mc-overall-xirr-badge";
      badge.style.cssText =
        "position:fixed;bottom:16px;right:16px;z-index:9999;background:#1a73e8;color:#fff;padding:10px 14px;border-radius:10px;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.22);min-width:220px;";

      const topRow = doc.createElement("div");
      topRow.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:10px;";

      const valueEl = doc.createElement("span");
      valueEl.className = "mc-xirr-badge-value";
      topRow.appendChild(valueEl);

      const minBtn = doc.createElement("button");
      minBtn.type = "button";
      minBtn.className = "mc-xirr-minimize-btn";
      minBtn.style.cssText =
        "background:rgba(255,255,255,0.2);color:#fff;border:none;border-radius:4px;cursor:pointer;padding:1px 7px;font:700 12px/1.3 sans-serif;";
      minBtn.textContent = "–";
      minBtn.title = "Minimize / Restore";
      minBtn.addEventListener("click", () => {
        badgeMinimized = !badgeMinimized;
        updateBadgeBodyVisibility(badge);
      });
      topRow.appendChild(minBtn);

      const bodyEl = doc.createElement("div");
      bodyEl.className = "mc-xirr-badge-body";
      bodyEl.style.cssText = "margin-top:6px;";

      const subEl = doc.createElement("div");
      subEl.className = "mc-xirr-badge-sub";
      subEl.style.cssText = "font-size:11px;font-weight:400;opacity:0.9;";
      bodyEl.appendChild(subEl);

      const actionRow = doc.createElement("div");
      actionRow.style.cssText =
        "display:flex;align-items:center;gap:8px;margin-top:8px;";

      const expandBtn = doc.createElement("button");
      expandBtn.type = "button";
      expandBtn.className = "mc-xirr-expand-btn";
      expandBtn.style.cssText =
        "background:#fff;color:#1a73e8;border:none;border-radius:6px;padding:5px 10px;font:600 12px/1.2 sans-serif;cursor:pointer;";
      expandBtn.textContent = "Expand All";
      expandBtn.addEventListener("click", () => {
        handleExpandAllClick(doc);
      });
      actionRow.appendChild(expandBtn);

      bodyEl.appendChild(actionRow);

      badge.appendChild(topRow);
      badge.appendChild(bodyEl);

      if (doc.body) doc.body.appendChild(badge);
    }

    const valueEl = badge.querySelector(".mc-xirr-badge-value");
    const subEl = badge.querySelector(".mc-xirr-badge-sub");
    const expandBtn = badge.querySelector(".mc-xirr-expand-btn");

    const nextValueText = `Portfolio XIRR: ${state.formattedXIRR}`;
    if (valueEl && valueEl.textContent !== nextValueText) {
      valueEl.textContent = nextValueText;
    }

    const subText =
      state.statusNote ||
      `${state.expandedStocks}/${state.totalStocks} stocks expanded`;
    if (subEl && subEl.textContent !== subText) {
      subEl.textContent = subText;
    }

    if (expandBtn) {
      const btnText = autoExpandState.running
        ? `Stop (${autoExpandState.progressText})`
        : "Expand All";
      if (expandBtn.textContent !== btnText) {
        expandBtn.textContent = btnText;
      }
      const shouldDisable =
        !autoExpandState.running &&
        state.totalStocks > 0 &&
        state.expandedStocks >= state.totalStocks;
      expandBtn.disabled = shouldDisable;
      expandBtn.style.opacity = shouldDisable ? "0.6" : "1";
      expandBtn.style.cursor = shouldDisable ? "default" : "pointer";
    }

    updateBadgeBodyVisibility(badge);
    return badge;
  }

  function updateBadgeBodyVisibility(badge) {
    if (!badge) return;
    const bodyEl = badge.querySelector(".mc-xirr-badge-body");
    const minBtn = badge.querySelector(".mc-xirr-minimize-btn");
    if (bodyEl) {
      bodyEl.style.display = badgeMinimized ? "none" : "block";
    }
    if (minBtn) {
      const nextIcon = badgeMinimized ? "+" : "–";
      if (minBtn.textContent !== nextIcon) minBtn.textContent = nextIcon;
    }
  }

  async function handleExpandAllClick(doc) {
    if (autoExpandState.running) {
      autoExpandState.cancelled = true;
      return;
    }

    const mainTable = findMainStocksTable(doc);
    if (!mainTable) return;

    const directRows = getDirectRows(mainTable);
    const headerRow = findHeaderRow(mainTable, directRows);
    if (!headerRow) return;

    const controls = [];
    for (let i = 0; i < directRows.length; i++) {
      const row = directRows[i];
      if (!isStockRow(row, headerRow)) continue;

      const nextRow = directRows[i + 1];
      const subTable = nextRow ? nextRow.querySelector("table") : null;
      const alreadyExpanded =
        subTable && getText(subTable).toLowerCase().includes("inv. date");
      if (alreadyExpanded) continue;

      const control = findExpandControl(row);
      if (control) controls.push(control);
    }

    if (controls.length === 0) {
      autoExpandState.statusNote = "No '+' toggles found — click + manually";
      injectXIRR({ doc });
      return;
    }

    autoExpandState.running = true;
    autoExpandState.cancelled = false;
    autoExpandState.statusNote = "";
    autoExpandState.progressText = `0/${controls.length}`;
    injectXIRR({ doc });

    try {
      for (let i = 0; i < controls.length; i++) {
        if (autoExpandState.cancelled) break;
        autoExpandState.progressText = `${i + 1}/${controls.length}`;
        injectXIRR({ doc });
        if (typeof controls[i].click === "function") {
          controls[i].click();
        }
        if (i < controls.length - 1 && !autoExpandState.cancelled) {
          await sleep(EXPAND_DELAY_MS);
        }
      }
    } finally {
      autoExpandState.running = false;
      autoExpandState.cancelled = false;
      autoExpandState.progressText = "";
      injectXIRR({ doc });
    }
  }

  function injectXIRR(options = {}) {
    const doc = options.doc || (typeof document !== "undefined" ? document : null);
    if (!doc) return null;

    const today = options.today || getTodayUTC();
    const pauseObserver =
      typeof options.pauseObserver === "function" ? options.pauseObserver : null;
    const resumeObserver =
      typeof options.resumeObserver === "function" ? options.resumeObserver : null;

    const mainTable = findMainStocksTable(doc);
    if (!mainTable) return null;

    const directRows = getDirectRows(mainTable);
    const headerRow = findHeaderRow(mainTable, directRows);
    if (!headerRow) return null;

    if (pauseObserver) pauseObserver();
    try {
      // 3a. Add XIRR header once
      if (!headerRow.querySelector(".mc-xirr-header")) {
        const th = doc.createElement("th");
        th.className = "mc-xirr-header";
        th.textContent = "XIRR";
        th.style.textAlign = "right";
        th.style.padding = "6px 8px";
        headerRow.appendChild(th);
      }

      let totalStocks = 0;
      let expandedStocks = 0;
      const portfolioCashFlows = [];

      // 3b. Process every direct stock row (do not skip index 0)
      for (let i = 0; i < directRows.length; i++) {
        const row = directRows[i];
        if (!isStockRow(row, headerRow)) continue;
        totalStocks++;

        let xirrCell = row.querySelector(".mc-xirr-cell");
        if (!xirrCell) {
          xirrCell = doc.createElement("td");
          xirrCell.className = "mc-xirr-cell";
          xirrCell.style.textAlign = "right";
          xirrCell.style.fontWeight = "600";
          xirrCell.style.padding = "6px 8px";
          xirrCell.style.whiteSpace = "nowrap";
          row.appendChild(xirrCell);
        }

        const nextRow = directRows[i + 1];
        const subTable = nextRow ? nextRow.querySelector("table") : null;
        const isExpanded = Boolean(
          subTable && getText(subTable).toLowerCase().includes("inv. date")
        );

        if (!isExpanded) {
          setCellState(
            xirrCell,
            "Expand (+)",
            "#5f6368",
            "Click + to load transaction dates for XIRR"
          );
          continue;
        }

        expandedStocks++;

        // Adjust spanning detail row colSpan by +1 once so table alignment stays clean
        if (nextRow.cells && nextRow.cells.length === 1) {
          const spanCell = nextRow.cells[0];
          if (
            spanCell.colSpan > 1 &&
            spanCell.dataset.mcXirrColspanAdjusted !== "1"
          ) {
            spanCell.colSpan += 1;
            spanCell.dataset.mcXirrColspanAdjusted = "1";
          }
        }

        const stockCashFlows = extractSubTableCashFlows(subTable, today);
        for (const cf of stockCashFlows) {
          portfolioCashFlows.push(cf);
        }

        if (stockCashFlows.length >= 2) {
          const xirr = calculateXIRR(stockCashFlows);
          if (xirr === null) {
            setCellState(
              xirrCell,
              "—",
              "#5f6368",
              "XIRR unavailable (same-day or non-convergent cash flows)"
            );
          } else {
            const color = xirr >= 0 ? "#137333" : "#c5221f";
            setCellState(xirrCell, formatXIRR(xirr), color, "Annualized XIRR");
          }
        } else {
          setCellState(
            xirrCell,
            "—",
            "#5f6368",
            "Insufficient cash flows to compute XIRR"
          );
        }
      }

      const overallXIRR =
        portfolioCashFlows.length >= 2
          ? calculateXIRR(portfolioCashFlows)
          : null;
      const formattedXIRR = formatXIRR(overallXIRR);

      ensureBadge(doc, {
        formattedXIRR,
        totalStocks,
        expandedStocks,
        statusNote: autoExpandState.statusNote,
      });

      return { overallXIRR, formattedXIRR, totalStocks, expandedStocks };
    } finally {
      if (resumeObserver) resumeObserver();
    }
  }

  // --- 6. Browser Bootstrap ---
  if (typeof document !== "undefined" && document.body) {
    let debounceTimer = null;
    let observerPaused = false;

    const observerConfig = { childList: true, subtree: true };
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (observerPaused) return;
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(runInject, 400);
          })
        : null;

    const pauseObserver = () => {
      observerPaused = true;
      if (observer) observer.disconnect();
    };

    const resumeObserver = () => {
      observerPaused = false;
      if (observer && document.body) {
        observer.observe(document.body, observerConfig);
      }
    };

    function runInject() {
      injectXIRR({ doc: document, pauseObserver, resumeObserver });
    }

    resumeObserver();
    runInject();
    setTimeout(runInject, 1000);
  }

  // --- 7. CommonJS Export Guard for Automated Node Tests ---
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      getText,
      parseNumber,
      parseDateDDMMYYYY,
      getTodayUTC,
      calculateXIRR,
      formatXIRR,
      findMainStocksTable,
      getDirectRows,
      findHeaderRow,
      isStockRow,
      resolveSubTableColumns,
      extractSubTableCashFlows,
      isSafeExpandElement,
      findExpandControl,
      injectXIRR,
    };
  }
})();
