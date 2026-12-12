(() => {
  "use strict";

  const MS_PER_YEAR = 365 * 24 * 60 * 60 * 1000;
  const MIN_RATE = -0.9999;
  const MAX_RATE = 1000;
  const EXPAND_DELAY_MS = 200;
  const CLASSIC_POLL_INTERVAL_MS = 120;
  const CLASSIC_POLL_TIMEOUT_MS = 3000;
  const FETCH_CONCURRENCY = 6;
  const WORKER_STAGGER_MS = 60;
  const RETRY_BACKOFF_MS = 600;
  const DOM_FLUSH_INTERVAL_MS = 250;
  const STORAGE_KEY = "mc_xirr_cache_v1";
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
  const MAX_CACHE_ENTRIES = 1000;

  const MONTHS = {
    jan: 0,
    feb: 1,
    mar: 2,
    apr: 3,
    may: 4,
    jun: 5,
    jul: 6,
    aug: 7,
    sep: 8,
    oct: 9,
    nov: 10,
    dec: 11,
  };

  // --- 1. Helpers ---

  function normalizeText(str) {
    return String(str || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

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

  function getPrimaryCellNumber(cell) {
    if (!cell) return NaN;

    if (cell.childNodes && cell.childNodes.length > 0) {
      let collected = "";
      for (const node of Array.from(cell.childNodes)) {
        if (node.nodeType === 3) {
          collected += node.nodeValue || "";
        } else if (node.nodeType === 1) {
          const tag = (node.tagName || "").toUpperCase();
          const hasSplitClass =
            node.classList && node.classList.contains("tdsplit");
          const nodeTxt = getText(node);
          if (
            tag === "BR" ||
            tag === "DIV" ||
            tag === "P" ||
            hasSplitClass ||
            nodeTxt.includes("%")
          ) {
            break;
          }
          if (!collected.trim() && nodeTxt) {
            collected += nodeTxt;
          }
        }
      }

      const parsed = parseNumber(collected);
      if (!Number.isNaN(parsed)) return parsed;

      for (const node of Array.from(cell.childNodes)) {
        if (node.nodeType !== 1) continue;
        const nodeTxt = getText(node);
        if (!nodeTxt || nodeTxt.includes("%")) continue;
        const childParsed = parseNumber(nodeTxt);
        if (!Number.isNaN(childParsed)) return childParsed;
      }
    }

    const raw = getText(cell);
    if (!raw) return NaN;
    const firstLine =
      raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || "";
    const withoutPct = firstLine.replace(/\s+[-+]?\d[\d.,]*%.*$/, "").trim();
    return parseNumber(withoutPct);
  }

  function makeValidUTCDate(year, monthIndex, day) {
    if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return null;
    const date = new Date(Date.UTC(year, monthIndex, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== monthIndex ||
      date.getUTCDate() !== day
    ) {
      return null;
    }
    return date;
  }

  // Parses Moneycontrol's DD/MM/YYYY or DD-MM-YYYY format (e.g., "04/11/2024")
  function parseDateDDMMYYYY(str) {
    if (typeof str !== "string") return null;
    const match = str.trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (!match) return null;
    return makeValidUTCDate(
      Number(match[3]),
      Number(match[2]) - 1,
      Number(match[1])
    );
  }

  // Multi-format date parser: DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY, DD MMM YYYY, YYYY-MM-DD
  function parseDate(str) {
    if (typeof str !== "string") return null;
    const trimmed = str.trim();
    if (!trimmed) return null;

    const ddmmyyyy = parseDateDDMMYYYY(trimmed);
    if (ddmmyyyy) return ddmmyyyy;

    const namedMonth = trimmed.match(/^(\d{1,2})[\s-]+([A-Za-z]{3})[\s-]+(\d{4})$/);
    if (namedMonth) {
      const monthIdx = MONTHS[namedMonth[2].toLowerCase()];
      if (monthIdx === undefined) return null;
      return makeValidUTCDate(
        Number(namedMonth[3]),
        monthIdx,
        Number(namedMonth[1])
      );
    }

    const iso = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (iso) {
      return makeValidUTCDate(
        Number(iso[1]),
        Number(iso[2]) - 1,
        Number(iso[3])
      );
    }

    return null;
  }

  function getTodayUTC(now = new Date()) {
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  }

  // --- 2. XIRR Solver (Newton-Raphson + Bisection Fallback) ---
  // cashFlows: Array of { amount: number, date: Date }
  // Outflows (buys) = negative, Inflows (sells / dividends / current value) = positive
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
        if (Math.abs(f) < 1e-10 * scale) {
          return isValidSolution(rate) ? rate : null;
        }

        const df = dnpv(rate);
        if (!Number.isFinite(df) || df === 0) break;

        const nextRate = rate - f / df;
        if (!Number.isFinite(nextRate) || nextRate <= MIN_RATE || nextRate > MAX_RATE) {
          break;
        }

        if (Math.abs(nextRate - rate) < 1e-9 && Math.abs(npv(nextRate)) < 1e-8 * scale) {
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
      if (Math.abs(fLo) < 1e-10 * scale) return isValidSolution(lo) ? lo : null;
      if (Math.abs(fHi) < 1e-10 * scale) return isValidSolution(hi) ? hi : null;
      if (fLo * fHi > 0) continue;

      for (let iter = 0; iter < 120; iter++) {
        const mid = (lo + hi) / 2;
        const fMid = npv(mid);
        if (!Number.isFinite(fMid)) break;

        if (Math.abs(fMid) < 1e-10 * scale || hi - lo < 1e-9) {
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

  // --- 3. Table & Row Detection (V4 + Classic) ---

  function getDirectRows(table) {
    return Array.from(table.querySelectorAll("tr")).filter(
      (r) => r.closest("table") === table
    );
  }

  function pickInnermostTable(tables) {
    if (tables.length === 0) return null;
    for (let i = tables.length - 1; i >= 0; i--) {
      const candidate = tables[i];
      const hasMatchingDescendant = tables.some(
        (other) => other !== candidate && candidate.contains(other)
      );
      if (!hasMatchingDescendant) return candidate;
    }
    return tables[0];
  }

  function findHeaderRow(mainTable, directRows) {
    const rows = directRows || getDirectRows(mainTable);
    return (
      rows.find((r) => {
        const text = normalizeText(getText(r));
        return (
          (text.includes("stock name") || text.includes("company")) &&
          text.includes("latest value")
        );
      }) || null
    );
  }

  function detectPortfolioTable(doc) {
    const allTables = Array.from(doc.querySelectorAll("table"));

    // 1. V4 (/portfolio-management/portfolio-investment-dashboard/stock)
    const v4Candidates = allTables.filter((t) => {
      const rows = getDirectRows(t);
      const header = rows.find((r) => {
        const txt = normalizeText(getText(r));
        return (
          txt.includes("stock name") &&
          txt.includes("latest value") &&
          (txt.includes("unrealized gain") || txt.includes("investment cost"))
        );
      });
      return Boolean(header);
    });

    if (v4Candidates.length > 0) {
      const preferred =
        v4Candidates.find((t) => t.classList && t.classList.contains("stktable")) ||
        pickInnermostTable(v4Candidates);
      const headerRow = findHeaderRow(preferred, getDirectRows(preferred));
      if (preferred && headerRow) {
        return { mode: "v4", table: preferred, headerRow };
      }
    }

    // 2. Classic (/bestportfolio/)
    const classicCandidates = allTables.filter((t) => {
      const text = normalizeText(getText(t));
      return (
        text.includes("company") &&
        text.includes("latest value") &&
        text.includes("overall gain")
      );
    });

    if (classicCandidates.length > 0) {
      const table = pickInnermostTable(classicCandidates);
      const headerRow = table ? findHeaderRow(table, getDirectRows(table)) : null;
      if (table && headerRow) {
        return { mode: "classic", table, headerRow };
      }
    }

    return null;
  }

  function findMainStocksTable(doc) {
    const detected = detectPortfolioTable(doc);
    return detected ? detected.table : null;
  }

  function isStockRow(row, headerRow, mode = "classic") {
    if (!row || row === headerRow) return false;
    if (row.closest("thead") || row.closest("tfoot")) return false;

    const cells = Array.from(row.cells || []);
    if (cells.some((c) => (c.tagName || "").toUpperCase() === "TH")) {
      return false;
    }

    if (
      row.classList &&
      (row.classList.contains("stkexpand") ||
        row.classList.contains("footable-header") ||
        row.classList.contains("footable-paging") ||
        row.classList.contains("footable-detail-row"))
    ) {
      return false;
    }

    if (mode === "classic") {
      if (row.querySelector("table")) return false;
    } else {
      // V4 stock rows embed hidden table.popstk_tble inside cell 0 (Alerts popup).
      // Only reject rows containing actual detail tables.
      if (
        row.querySelector("#tarnshst_tbl") ||
        row.querySelector("table.com_table") ||
        row.querySelector("table.stkovervtb")
      ) {
        return false;
      }
    }

    const nonXirrCells = cells.filter(
      (c) => !(c.classList && c.classList.contains("mc-xirr-cell"))
    );
    const minCols = mode === "v4" ? 7 : 8;
    if (nonXirrCells.length < minCols) return false;

    for (const cell of nonXirrCells) {
      const label = normalizeText(getText(cell));
      if (!label) continue;
      if (label === "total" || label === "sub total" || label === "grand total") {
        return false;
      }
      break;
    }

    return true;
  }

  // --- 4. V4 Metadata, Transaction Parsing & API Fetching ---

  function extractAssetId(row) {
    if (!row) return null;

    const links = Array.from(row.querySelectorAll('a[href*="asset_id="]'));
    for (const link of links) {
      const href = link.getAttribute("href") || "";
      const match = href.match(/[?&]asset_id=([^&#]+)/i);
      if (match && match[1]) return decodeURIComponent(match[1]).trim();
    }

    const attrEl =
      row.querySelector("[asset_id]") ||
      row.querySelector("[data-asset-id]") ||
      row.querySelector(".asset_info");
    if (attrEl) {
      const val =
        attrEl.getAttribute("asset_id") || attrEl.getAttribute("data-asset-id");
      if (val && val.trim()) return val.trim();
    }

    return null;
  }

  function getAccountId(doc) {
    if (!doc) return "";
    const sel = doc.querySelector('select[name="my_accounts"]');
    return sel && sel.value !== undefined ? String(sel.value).trim() : "";
  }

  function extractClassicStockMeta(row) {
    if (!row) return null;

    const candidates = Array.from(row.querySelectorAll("[id], .stkName"));
    for (const el of candidates) {
      const id = el.id || el.getAttribute("id") || "";
      const idMatch = id.match(/^opn_(\d+)_(.+)$/);
      if (idMatch) {
        return { typeid: Number(idMatch[1]), scid: idMatch[2].trim() };
      }
    }

    const onclickEls = Array.from(row.querySelectorAll('[onclick*="dispPortDetail"]'));
    for (const el of onclickEls) {
      const oc = el.getAttribute("onclick") || "";
      const fnMatch = oc.match(
        /dispPortDetail\s*\(\s*this\s*,\s*['"]([^'"]+)['"]\s*,\s*(\d+)\s*\)/
      );
      if (fnMatch) {
        return { scid: fnMatch[1].trim(), typeid: Number(fnMatch[2]) };
      }
    }

    return null;
  }

  function getClassicContext(doc) {
    if (!doc) return { userAccount: "", mcuid: "" };
    const uaEl = doc.getElementById("user_account");
    const mcEl = doc.getElementById("mcuid");
    const userAccount =
      uaEl && uaEl.value !== undefined
        ? String(uaEl.value)
        : (uaEl && uaEl.getAttribute("value")) || "";
    const mcuid =
      mcEl && mcEl.value !== undefined
        ? String(mcEl.value)
        : (mcEl && mcEl.getAttribute("value")) || "";
    return {
      userAccount: userAccount.trim(),
      mcuid: mcuid.trim(),
    };
  }

  function getStockKey(row, mode, accountId) {
    if (mode === "v4") {
      const assetId = extractAssetId(row);
      if (assetId) return `v4:${accountId || ""}:${assetId}`;
      const cell0 = row && row.cells && row.cells[0] ? getText(row.cells[0]) : "";
      return `v4:${accountId || ""}:${normalizeText(cell0).slice(0, 40)}`;
    }

    const classicMeta = extractClassicStockMeta(row);
    if (classicMeta && classicMeta.scid) {
      return `classic:${accountId || ""}:${classicMeta.scid}`;
    }

    const stockLink = row
      ? Array.from(row.querySelectorAll("a")).find((a) => {
          const href = (a.getAttribute("href") || "").trim().toLowerCase();
          return href && href !== "#" && !href.startsWith("javascript:");
        })
      : null;
    if (stockLink) {
      return `classic:${stockLink.getAttribute("href").trim()}`;
    }

    const cells = Array.from((row && row.cells) || []);
    const label = cells
      .slice(0, 2)
      .map((c) => normalizeText(getText(c)))
      .filter((t) => t && t !== "+")
      .join("|");
    return `classic:${label}`;
  }

  function resolveMainLatestValueIndex(headerRow, mode) {
    const fallback = mode === "v4" ? 5 : 7;
    if (!headerRow || !headerRow.cells) return fallback;
    const headers = Array.from(headerRow.cells).map((c) =>
      normalizeText(getText(c))
    );
    const idx = headers.findIndex((h) => h.includes("latest value"));
    return idx >= 0 ? idx : fallback;
  }

  const V4_NON_CASH_RE = /^(bonus|split|merger|demerger|consolidation)/i;
  const V4_OUTFLOW_RE = /^(buy|purchase|ipo|rights|sip|switch\s*in|allotment)/i;
  const V4_INFLOW_RE = /^(sell|sale|redemption|dividend|switch\s*out|buyback)/i;

  function parseV4HistoricalFlows(table) {
    if (!table) return [];
    const rows = getDirectRows(table);
    const headerIndex = rows.findIndex((r) => {
      const txt = normalizeText(getText(r));
      return txt.includes("date") && txt.includes("type");
    });
    if (headerIndex < 0) return [];

    const headerCells = Array.from(rows[headerIndex].cells || []).map((c) =>
      normalizeText(getText(c))
    );
    const dateIdx = headerCells.findIndex((h) => h.includes("date"));
    const typeIdx = headerCells.findIndex((h) => h.includes("type"));
    const netAmtIdx = headerCells.findIndex((h) => h.includes("net amount"));
    const amtIdx = headerCells.findIndex(
      (h) => h.includes("amount") && !h.includes("net")
    );

    const dIdx = dateIdx >= 0 ? dateIdx : 0;
    const tIdx = typeIdx >= 0 ? typeIdx : 1;
    const nIdx = netAmtIdx >= 0 ? netAmtIdx : 4;
    const aIdx = amtIdx >= 0 ? amtIdx : 3;
    const minCells = Math.max(dIdx, tIdx, Math.min(nIdx, aIdx)) + 1;

    const txFlows = [];
    for (let i = headerIndex + 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.closest("tfoot")) continue;
      const cells = row.cells;
      if (!cells || cells.length < minCells) continue;

      const date = parseDate(getText(cells[dIdx]));
      const typeText = normalizeText(getText(cells[tIdx]));
      if (!date || !typeText) continue;
      if (V4_NON_CASH_RE.test(typeText)) continue;

      let rawAmt = nIdx < cells.length ? getPrimaryCellNumber(cells[nIdx]) : NaN;
      if ((Number.isNaN(rawAmt) || rawAmt === 0) && aIdx < cells.length) {
        rawAmt = getPrimaryCellNumber(cells[aIdx]);
      }
      if (Number.isNaN(rawAmt) || rawAmt <= 0) continue;

      if (V4_OUTFLOW_RE.test(typeText)) {
        txFlows.push({ amount: -Math.abs(rawAmt), date });
      } else if (V4_INFLOW_RE.test(typeText)) {
        txFlows.push({ amount: Math.abs(rawAmt), date });
      }
    }

    return txFlows;
  }

  function parseV4TransactionTable(table, latestValue, today) {
    const cashFlows = parseV4HistoricalFlows(table);
    if (
      typeof latestValue === "number" &&
      Number.isFinite(latestValue) &&
      latestValue > 0
    ) {
      cashFlows.push({ amount: latestValue, date: today });
    }
    return cashFlows;
  }

  function extractHtmlFromAjaxResponse(rawText) {
    const trimmed = String(rawText || "").trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        return (
          parsed.html ||
          parsed.data ||
          parsed.view ||
          parsed.result ||
          ""
        );
      } catch (_) {
        return trimmed;
      }
    }
    return trimmed;
  }

  async function fetchV4StockCashFlows({
    doc,
    assetId,
    accountId,
    latestValue,
    today,
    fetchImpl,
    parseHtml,
  }) {
    const doFetch =
      fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    if (!doFetch) {
      throw new Error("fetch is unavailable");
    }

    const origin =
      (doc && doc.location && doc.location.origin) ||
      (typeof location !== "undefined" && location.origin) ||
      "https://www.moneycontrol.com";
    const url = `${origin}/portfolio-management/report/transaction_history?classic=true`;

    const params = new URLSearchParams({
      asset_id: assetId,
      asset_type: "stock",
      account_id: accountId || "",
      request_type: "ajax",
      record_limit: "10000",
    });

    const res = await doFetch(url, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: params.toString(),
    });

    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    const rawText = await res.text();
    const html = extractHtmlFromAjaxResponse(rawText);
    if (!html) {
      return {
        cashFlows: [],
        txFlows: [],
        fallbackLatestVal: latestValue > 0 ? latestValue : 0,
        transactionCount: 0,
      };
    }

    const parsedDoc =
      typeof parseHtml === "function"
        ? parseHtml(html)
        : new DOMParser().parseFromString(html, "text/html");

    const table =
      parsedDoc.getElementById("tarnshst_tbl") ||
      Array.from(parsedDoc.querySelectorAll("table")).find((t) => {
        const txt = normalizeText(getText(t));
        return txt.includes("date") && txt.includes("type");
      });

    if (!table) {
      return {
        cashFlows: [],
        txFlows: [],
        fallbackLatestVal: latestValue > 0 ? latestValue : 0,
        transactionCount: 0,
      };
    }

    const txFlows = parseV4HistoricalFlows(table);
    const fallbackLatestVal =
      typeof latestValue === "number" &&
      Number.isFinite(latestValue) &&
      latestValue > 0
        ? latestValue
        : 0;
    const cashFlows = buildLiveCashFlows(
      { txFlows, fallbackLatestVal },
      latestValue,
      today
    );
    const txRows = Math.max(0, getDirectRows(table).length - 1);
    return { cashFlows, txFlows, fallbackLatestVal, transactionCount: txRows };
  }

  // --- 5. Classic Sub-Table Parsing & Auto-Expand ---

  const CLASSIC_INV_DATE_RE = /inv\.?\s*date|buy\s*date|purchase\s*date/i;

  function resolveSubTableColumns(subTable) {
    const defaults = { dateIdx: 3, amountIdx: 4, valueIdx: 7 };
    const subRows = getDirectRows(subTable);
    const headerRow = subRows.find((r) =>
      CLASSIC_INV_DATE_RE.test(normalizeText(getText(r)))
    );
    if (!headerRow) return defaults;

    const headers = Array.from(headerRow.cells || []).map((c) =>
      normalizeText(getText(c))
    );

    const dateIdx = headers.findIndex(
      (h) =>
        (h.includes("inv") || h.includes("buy") || h.includes("purchase")) &&
        h.includes("date")
    );
    const amountIdx = headers.findIndex(
      (h) =>
        (h.includes("inv") || h.includes("buy") || h.includes("cost")) &&
        (h.includes("amount") || h.includes("value") || h.includes("cost"))
    );
    const valueIdx = headers.findIndex(
      (h) =>
        (h.includes("latest") || h.includes("current")) && h.includes("value")
    );

    return {
      dateIdx: dateIdx >= 0 ? dateIdx : defaults.dateIdx,
      amountIdx: amountIdx >= 0 ? amountIdx : defaults.amountIdx,
      valueIdx: valueIdx >= 0 ? valueIdx : defaults.valueIdx,
    };
  }

  function extractClassicHistoricalLots(subTable) {
    const subRows = getDirectRows(subTable);
    const headerIndex = subRows.findIndex((r) =>
      CLASSIC_INV_DATE_RE.test(normalizeText(getText(r)))
    );
    if (headerIndex < 0) return { txFlows: [], fallbackLatestVal: 0 };

    const { dateIdx, amountIdx, valueIdx } = resolveSubTableColumns(subTable);
    const minCells = Math.max(dateIdx, amountIdx, valueIdx) + 1;
    const txFlows = [];
    let fallbackLatestVal = 0;

    for (let i = headerIndex + 1; i < subRows.length; i++) {
      const sRow = subRows[i];
      if (sRow.closest("tfoot")) continue;
      const cells = sRow.cells;
      if (!cells || cells.length < minCells) continue;

      const invDate = parseDate(getText(cells[dateIdx]));
      if (!invDate) continue;

      const invAmount = getPrimaryCellNumber(cells[amountIdx]);
      const latestVal = getPrimaryCellNumber(cells[valueIdx]);

      if (!Number.isNaN(invAmount) && invAmount > 0) {
        txFlows.push({ amount: -invAmount, date: invDate });
      }
      if (!Number.isNaN(latestVal) && latestVal > 0) {
        fallbackLatestVal += latestVal;
      }
    }

    return { txFlows, fallbackLatestVal };
  }

  function extractSubTableCashFlows(subTable, today) {
    const subRows = getDirectRows(subTable);
    const headerIndex = subRows.findIndex((r) =>
      CLASSIC_INV_DATE_RE.test(normalizeText(getText(r)))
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

      const invDate = parseDate(getText(cells[dateIdx]));
      if (!invDate) continue;

      const invAmount = getPrimaryCellNumber(cells[amountIdx]);
      const latestVal = getPrimaryCellNumber(cells[valueIdx]);

      if (!Number.isNaN(invAmount) && invAmount > 0) {
        cashFlows.push({ amount: -invAmount, date: invDate });
      }
      if (!Number.isNaN(latestVal) && latestVal > 0) {
        cashFlows.push({ amount: latestVal, date: today });
      }
    }

    return cashFlows;
  }

  function findClassicSubTable(directRows, stockRowIndex, headerRow) {
    const limit = Math.min(directRows.length, stockRowIndex + 4);
    for (let j = stockRowIndex + 1; j < limit; j++) {
      const candidateRow = directRows[j];
      if (isStockRow(candidateRow, headerRow, "classic")) break;

      const dtl = candidateRow.querySelector("table.dtl");
      if (dtl && CLASSIC_INV_DATE_RE.test(normalizeText(getText(dtl)))) {
        return { subTable: dtl, containerRow: candidateRow };
      }

      const matches = Array.from(candidateRow.querySelectorAll("table")).filter(
        (st) => CLASSIC_INV_DATE_RE.test(normalizeText(getText(st)))
      );
      if (matches.length > 0) {
        return {
          subTable: pickInnermostTable(matches),
          containerRow: candidateRow,
        };
      }
    }
    return null;
  }

  async function fetchClassicStockCashFlows({
    doc,
    scid,
    mcuid,
    userAccount,
    today,
    fetchImpl,
    parseHtml,
  }) {
    const doFetch =
      fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    if (!doFetch) {
      throw new Error("fetch is unavailable");
    }

    const origin =
      (doc && doc.location && doc.location.origin) ||
      (typeof location !== "undefined" && location.origin) ||
      "https://www.moneycontrol.com";

    const url =
      `${origin}/portfolio_plus/disp_stock_div.php` +
      `?scid=${encodeURIComponent(scid)}` +
      `&mcuid=${encodeURIComponent(mcuid || "")}` +
      `&user_account=${encodeURIComponent(userAccount || "")}`;

    const res = await doFetch(url, {
      method: "GET",
      credentials: "include",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
      },
    });

    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    const html = await res.text();
    if (!html || !html.trim()) {
      return { cashFlows: [], txFlows: [], fallbackLatestVal: 0 };
    }

    const parsedDoc =
      typeof parseHtml === "function"
        ? parseHtml(html)
        : new DOMParser().parseFromString(html, "text/html");

    const dtl = parsedDoc.querySelector("table.dtl");
    let subTable =
      dtl && CLASSIC_INV_DATE_RE.test(normalizeText(getText(dtl))) ? dtl : null;
    if (!subTable) {
      const matches = Array.from(parsedDoc.querySelectorAll("table")).filter(
        (st) => CLASSIC_INV_DATE_RE.test(normalizeText(getText(st)))
      );
      subTable = pickInnermostTable(matches);
    }

    if (!subTable) {
      return { cashFlows: [], txFlows: [], fallbackLatestVal: 0 };
    }
    const { txFlows, fallbackLatestVal } = extractClassicHistoricalLots(subTable);
    const cashFlows = buildLiveCashFlows(
      { txFlows, fallbackLatestVal },
      fallbackLatestVal,
      today
    );
    return { cashFlows, txFlows, fallbackLatestVal };
  }

  const UNSAFE_WORDS_RE =
    /\b(delete|remove|edit|sell|buy|transact|collapse|minus|hide)\b/i;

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
    ].join(" ");

    if (UNSAFE_WORDS_RE.test(meta)) return false;

    return true;
  }

  function findExpandControl(row) {
    if (!row) return null;

    const explicitCandidates = Array.from(
      row.querySelectorAll(
        '[class*="plus" i], [class*="expand" i], [title*="expand" i], [alt*="expand" i], [aria-label*="expand" i]'
      )
    );
    for (const el of explicitCandidates) {
      if (isSafeExpandElement(el)) return el;
    }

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

  // --- 6. Cache, Parallel Worker Pool, DOM Injection & Floating Badge ---

  const stockCashFlowCache = new Map();
  let cacheSaveTimer = null;
  let updateInfo = null;

  let autoJobState = {
    running: false,
    cancelled: false,
    stoppedByUser: false,
    progressText: "",
    statusNote: "",
    autoStartedSignature: "",
  };
  let badgeMinimized = false;

  function getDefaultStorage() {
    try {
      if (typeof window === "undefined" || typeof document === "undefined") {
        return null;
      }
      return window.localStorage || null;
    } catch (_) {
      return null;
    }
  }

  function buildLiveCashFlows(entry, liveLatestVal, today) {
    const txFlows = Array.isArray(entry && entry.txFlows) ? entry.txFlows : [];
    const effectiveVal =
      typeof liveLatestVal === "number" &&
      Number.isFinite(liveLatestVal) &&
      liveLatestVal > 0
        ? liveLatestVal
        : entry &&
            typeof entry.fallbackLatestVal === "number" &&
            Number.isFinite(entry.fallbackLatestVal) &&
            entry.fallbackLatestVal > 0
          ? entry.fallbackLatestVal
          : 0;

    const flows = txFlows.map((cf) => ({ amount: cf.amount, date: cf.date }));
    if (effectiveVal > 0) {
      flows.push({ amount: effectiveVal, date: today });
    }
    return flows;
  }

  function loadPersistentCache(storage) {
    const store = storage || getDefaultStorage();
    if (!store || typeof store.getItem !== "function") return 0;

    try {
      const raw = store.getItem(STORAGE_KEY);
      if (!raw) return 0;
      const parsed = JSON.parse(raw);
      const entries = parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
      const now = Date.now();
      let loaded = 0;

      for (const pair of entries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [key, entry] = pair;
        if (typeof key !== "string" || !entry || typeof entry !== "object") continue;
        if (entry.status === "error") continue;
        if (
          typeof entry.updatedAt !== "number" ||
          now - entry.updatedAt > CACHE_TTL_MS
        ) {
          continue;
        }

        const txFlows = [];
        if (Array.isArray(entry.txFlows)) {
          for (const cf of entry.txFlows) {
            if (
              !cf ||
              typeof cf.amount !== "number" ||
              !Number.isFinite(cf.amount) ||
              typeof cf.dateMs !== "number" ||
              !Number.isFinite(cf.dateMs)
            ) {
              continue;
            }
            const d = new Date(cf.dateMs);
            if (!Number.isNaN(d.getTime())) {
              txFlows.push({ amount: cf.amount, date: d });
            }
          }
        }

        const fallbackLatestVal =
          typeof entry.fallbackLatestVal === "number" &&
          Number.isFinite(entry.fallbackLatestVal)
            ? entry.fallbackLatestVal
            : 0;

        stockCashFlowCache.set(key, {
          txFlows,
          fallbackLatestVal,
          status: entry.status === "ok" ? "ok" : "unavailable",
          updatedAt: entry.updatedAt,
        });
        loaded++;
      }

      return loaded;
    } catch (_) {
      return 0;
    }
  }

  function savePersistentCache(storage) {
    const store = storage || getDefaultStorage();
    if (!store || typeof store.setItem !== "function") return false;

    try {
      const now = Date.now();
      const serializable = [];
      for (const [key, entry] of stockCashFlowCache.entries()) {
        if (!entry || entry.status === "error") continue;
        if (
          typeof entry.updatedAt !== "number" ||
          now - entry.updatedAt > CACHE_TTL_MS
        ) {
          continue;
        }
        const txFlows = Array.isArray(entry.txFlows)
          ? entry.txFlows
              .filter(
                (cf) =>
                  cf &&
                  typeof cf.amount === "number" &&
                  Number.isFinite(cf.amount) &&
                  cf.date instanceof Date &&
                  !Number.isNaN(cf.date.getTime())
              )
              .map((cf) => ({ amount: cf.amount, dateMs: cf.date.getTime() }))
          : [];

        serializable.push([
          key,
          {
            txFlows,
            fallbackLatestVal: entry.fallbackLatestVal || 0,
            status: entry.status === "ok" ? "ok" : "unavailable",
            updatedAt: entry.updatedAt,
          },
        ]);
      }

      serializable.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      const trimmed = serializable.slice(0, MAX_CACHE_ENTRIES);
      store.setItem(
        STORAGE_KEY,
        JSON.stringify({ v: 1, entries: trimmed })
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  function scheduleCacheSave(storage) {
    if (cacheSaveTimer) clearTimeout(cacheSaveTimer);
    cacheSaveTimer = setTimeout(() => {
      cacheSaveTimer = null;
      savePersistentCache(storage);
    }, 400);
  }

  function clearCache(options = {}) {
    stockCashFlowCache.clear();
    if (cacheSaveTimer) {
      clearTimeout(cacheSaveTimer);
      cacheSaveTimer = null;
    }
    autoJobState.running = false;
    autoJobState.cancelled = false;
    autoJobState.stoppedByUser = false;
    autoJobState.progressText = "";
    autoJobState.statusNote = "";
    autoJobState.autoStartedSignature = "";

    const store = options.storage || getDefaultStorage();
    if (store && typeof store.removeItem === "function") {
      try {
        store.removeItem(STORAGE_KEY);
      } catch (_) {}
    }
  }

  async function runWorkerPool(items, workerFn, options = {}) {
    if (!Array.isArray(items) || items.length === 0) return;
    const concurrency = Math.max(
      1,
      Math.min(options.concurrency || FETCH_CONCURRENCY, items.length)
    );
    const staggerMs =
      options.staggerMs !== undefined ? options.staggerMs : WORKER_STAGGER_MS;
    const isCancelled =
      typeof options.isCancelled === "function"
        ? options.isCancelled
        : () => false;
    const onProgress =
      typeof options.onProgress === "function" ? options.onProgress : null;

    let nextIdx = 0;
    let completed = 0;

    async function worker() {
      while (nextIdx < items.length && !isCancelled()) {
        const idx = nextIdx++;
        await workerFn(items[idx], idx);
        completed++;
        if (onProgress) onProgress(completed, items.length);
        if (nextIdx < items.length && !isCancelled() && staggerMs > 0) {
          await sleep(staggerMs);
        }
      }
    }

    const workers = [];
    for (let w = 0; w < concurrency; w++) {
      workers.push(worker());
    }
    await Promise.all(workers);
  }

  async function fetchWithRetry(fn, retries = 1, backoffMs = RETRY_BACKOFF_MS) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const status = err && err.status;
        const retryable =
          status === undefined || status === 429 || (status >= 500 && status < 600);
        if (attempt < retries && retryable) {
          if (backoffMs > 0) await sleep(backoffMs);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  function setStyleImportant(el, prop, value) {
    if (el && el.style) {
      if (typeof el.style.setProperty === "function") {
        el.style.setProperty(prop, value, "important");
      } else {
        el.style[prop] = value;
      }
    }
  }

  function findV4HiddenColumnIndices(headerRow) {
    if (!headerRow || !headerRow.cells) return [];
    const indices = [];
    const cells = Array.from(headerRow.cells);
    for (let idx = 0; idx < cells.length; idx++) {
      const label = normalizeText(getText(cells[idx]));
      if (label === "status" || label === "filtertype") {
        indices.push(idx);
      }
    }
    return indices;
  }

  function setCellState(cell, text, color, title) {
    if (cell.textContent !== text) cell.textContent = text;
    if (cell.style.color !== color) cell.style.color = color;
    if (cell.title !== title) cell.title = title;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function ensureBadge(doc, state) {
    let badge = doc.getElementById("mc-overall-xirr-badge");
    if (!badge) {
      badge = doc.createElement("div");
      badge.id = "mc-overall-xirr-badge";
      badge.style.cssText =
        "position:fixed;bottom:16px;right:16px;z-index:9999;background:#1a73e8;color:#fff;padding:10px 14px;border-radius:10px;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.22);min-width:230px;";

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
        "display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:8px;";

      const expandBtn = doc.createElement("button");
      expandBtn.type = "button";
      expandBtn.className = "mc-xirr-expand-btn";
      expandBtn.style.cssText =
        "background:#fff;color:#1a73e8;border:none;border-radius:6px;padding:5px 10px;font:600 12px/1.2 sans-serif;cursor:pointer;";
      expandBtn.textContent = "Expand All";
      expandBtn.addEventListener("click", () => {
        handleBadgeActionClick(doc);
      });
      actionRow.appendChild(expandBtn);

      const updateLink = doc.createElement("a");
      updateLink.className = "mc-xirr-update-link";
      updateLink.target = "_blank";
      updateLink.rel = "noopener noreferrer";
      updateLink.style.cssText =
        "display:none;background:rgba(255,255,255,0.2);color:#fff;text-decoration:none;border-radius:6px;padding:5px 8px;font:600 11px/1.2 sans-serif;";
      actionRow.appendChild(updateLink);

      bodyEl.appendChild(actionRow);

      badge.appendChild(topRow);
      badge.appendChild(bodyEl);

      if (doc.body) doc.body.appendChild(badge);
    }

    const valueEl = badge.querySelector(".mc-xirr-badge-value");
    const subEl = badge.querySelector(".mc-xirr-badge-sub");
    const expandBtn = badge.querySelector(".mc-xirr-expand-btn");
    const updateLink = badge.querySelector(".mc-xirr-update-link");

    const nextValueText = `Portfolio XIRR: ${state.formattedXIRR}`;
    if (valueEl && valueEl.textContent !== nextValueText) {
      valueEl.textContent = nextValueText;
    }

    const subText =
      state.statusNote ||
      `${state.loadedStocks}/${state.totalStocks} stocks calculated`;
    if (subEl && subEl.textContent !== subText) {
      subEl.textContent = subText;
    }

    if (expandBtn) {
      let btnText;
      if (autoJobState.running) {
        btnText = `Stop (${autoJobState.progressText})`;
      } else if (state.mode === "v4") {
        btnText =
          state.totalStocks > 0 && state.loadedStocks < state.totalStocks
            ? "Calculate All"
            : "Refresh XIRR";
      } else if (state.hasClassicApi) {
        btnText =
          state.totalStocks > 0 && state.loadedStocks < state.totalStocks
            ? "Calculate All"
            : "Refresh XIRR";
      } else {
        btnText = "Expand All";
      }

      if (expandBtn.textContent !== btnText) {
        expandBtn.textContent = btnText;
      }

      const shouldDisable =
        state.mode === "classic" &&
        !state.hasClassicApi &&
        !autoJobState.running &&
        state.totalStocks > 0 &&
        state.loadedStocks >= state.totalStocks;

      expandBtn.disabled = shouldDisable;
      expandBtn.style.opacity = shouldDisable ? "0.6" : "1";
      expandBtn.style.cursor = shouldDisable ? "default" : "pointer";
    }

    if (updateLink) {
      if (updateInfo && updateInfo.updateAvailable && updateInfo.latestVersion) {
        const nextHref =
          updateInfo.releaseUrl ||
          "https://github.com/HasNetwork/moneyctrl-xirr/releases";
        const nextTxt = `Update v${updateInfo.latestVersion} ↗`;
        if (updateLink.getAttribute("href") !== nextHref) {
          updateLink.setAttribute("href", nextHref);
        }
        if (updateLink.textContent !== nextTxt) {
          updateLink.textContent = nextTxt;
        }
        updateLink.title = "New release available on GitHub";
        updateLink.style.display = "inline-block";
      } else {
        updateLink.style.display = "none";
      }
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

  async function loadAllV4XIRR(doc, options = {}) {
    if (autoJobState.running) return;

    const detected = detectPortfolioTable(doc);
    if (!detected || detected.mode !== "v4") return;

    const { table, headerRow } = detected;
    const directRows = getDirectRows(table);
    const accountId = getAccountId(doc);
    const lvIdx = resolveMainLatestValueIndex(headerRow, "v4");
    const today = options.today || getTodayUTC();

    const targets = [];
    for (const row of directRows) {
      if (!isStockRow(row, headerRow, "v4")) continue;
      const assetId = extractAssetId(row);
      const stockKey = getStockKey(row, "v4", accountId);
      if (!assetId || stockCashFlowCache.has(stockKey)) continue;

      const lvCell = row.cells && row.cells[lvIdx];
      const latestValue = getPrimaryCellNumber(lvCell);
      targets.push({ stockKey, assetId, latestValue });
    }

    if (targets.length === 0) return;

    autoJobState.running = true;
    autoJobState.cancelled = false;
    autoJobState.statusNote = "";
    autoJobState.progressText = `0/${targets.length}`;
    injectXIRR({ doc, today });

    let lastFlush = 0;
    const retryBackoffMs =
      options.retryBackoffMs !== undefined ? options.retryBackoffMs : RETRY_BACKOFF_MS;

    try {
      await runWorkerPool(
        targets,
        async (target) => {
          try {
            const { txFlows, fallbackLatestVal } = await fetchWithRetry(
              () =>
                fetchV4StockCashFlows({
                  doc,
                  assetId: target.assetId,
                  accountId,
                  latestValue: target.latestValue,
                  today,
                  fetchImpl: options.fetchImpl,
                  parseHtml: options.parseHtml,
                }),
              1,
              retryBackoffMs
            );
            const liveFlows = buildLiveCashFlows(
              { txFlows, fallbackLatestVal },
              target.latestValue,
              today
            );
            const xirr = liveFlows.length >= 2 ? calculateXIRR(liveFlows) : null;
            stockCashFlowCache.set(target.stockKey, {
              txFlows,
              fallbackLatestVal,
              status: xirr !== null ? "ok" : "unavailable",
              updatedAt: Date.now(),
            });
          } catch (err) {
            stockCashFlowCache.set(target.stockKey, {
              txFlows: [],
              fallbackLatestVal: 0,
              status: "error",
              errorMessage: err && err.message ? err.message : "Fetch failed",
              updatedAt: Date.now(),
            });
          }
        },
        {
          concurrency: options.concurrency,
          staggerMs: options.staggerMs,
          isCancelled: () => autoJobState.cancelled,
          onProgress: (completed, total) => {
            autoJobState.progressText = `${completed}/${total}`;
            const now = Date.now();
            if (now - lastFlush >= DOM_FLUSH_INTERVAL_MS || completed === total) {
              lastFlush = now;
              injectXIRR({ doc, today });
            }
          },
        }
      );
    } finally {
      autoJobState.running = false;
      autoJobState.cancelled = false;
      autoJobState.progressText = "";
      savePersistentCache(options.storage);
      injectXIRR({ doc, today });
    }
  }

  async function loadAllClassicXIRR(doc, options = {}) {
    if (autoJobState.running) return;

    const detected = detectPortfolioTable(doc);
    if (!detected || detected.mode !== "classic") return;

    const { table, headerRow } = detected;
    const directRows = getDirectRows(table);
    const { userAccount, mcuid } = getClassicContext(doc);
    const today = options.today || getTodayUTC();

    const targets = [];
    for (const row of directRows) {
      if (!isStockRow(row, headerRow, "classic")) continue;
      const meta = extractClassicStockMeta(row);
      if (!meta || !meta.scid || meta.typeid !== 1) continue;
      const stockKey = getStockKey(row, "classic", userAccount);
      if (stockCashFlowCache.has(stockKey)) continue;
      targets.push({ stockKey, scid: meta.scid });
    }

    if (targets.length === 0) return;

    autoJobState.running = true;
    autoJobState.cancelled = false;
    autoJobState.statusNote = "";
    autoJobState.progressText = `0/${targets.length}`;
    injectXIRR({ doc, today });

    let lastFlush = 0;
    const retryBackoffMs =
      options.retryBackoffMs !== undefined ? options.retryBackoffMs : RETRY_BACKOFF_MS;

    try {
      await runWorkerPool(
        targets,
        async (target) => {
          try {
            const { txFlows, fallbackLatestVal } = await fetchWithRetry(
              () =>
                fetchClassicStockCashFlows({
                  doc,
                  scid: target.scid,
                  mcuid,
                  userAccount,
                  today,
                  fetchImpl: options.fetchImpl,
                  parseHtml: options.parseHtml,
                }),
              1,
              retryBackoffMs
            );
            const liveFlows = buildLiveCashFlows(
              { txFlows, fallbackLatestVal },
              fallbackLatestVal,
              today
            );
            const xirr = liveFlows.length >= 2 ? calculateXIRR(liveFlows) : null;
            stockCashFlowCache.set(target.stockKey, {
              txFlows,
              fallbackLatestVal,
              status: xirr !== null ? "ok" : "unavailable",
              updatedAt: Date.now(),
            });
          } catch (err) {
            stockCashFlowCache.set(target.stockKey, {
              txFlows: [],
              fallbackLatestVal: 0,
              status: "error",
              errorMessage: err && err.message ? err.message : "Fetch failed",
              updatedAt: Date.now(),
            });
          }
        },
        {
          concurrency: options.concurrency,
          staggerMs: options.staggerMs,
          isCancelled: () => autoJobState.cancelled,
          onProgress: (completed, total) => {
            autoJobState.progressText = `${completed}/${total}`;
            const now = Date.now();
            if (now - lastFlush >= DOM_FLUSH_INTERVAL_MS || completed === total) {
              lastFlush = now;
              injectXIRR({ doc, today });
            }
          },
        }
      );
    } finally {
      autoJobState.running = false;
      autoJobState.cancelled = false;
      autoJobState.progressText = "";
      savePersistentCache(options.storage);
      injectXIRR({ doc, today });
    }
  }

  async function waitForClassicRowCache(doc, stockKey, today) {
    const deadline = Date.now() + CLASSIC_POLL_TIMEOUT_MS;
    while (Date.now() < deadline && !autoJobState.cancelled) {
      injectXIRR({ doc, today });
      if (stockCashFlowCache.has(stockKey)) return true;
      await sleep(CLASSIC_POLL_INTERVAL_MS);
    }
    injectXIRR({ doc, today });
    return stockCashFlowCache.has(stockKey);
  }

  async function handleExpandAllClick(doc, options = {}) {
    if (autoJobState.running) {
      autoJobState.cancelled = true;
      autoJobState.stoppedByUser = true;
      return;
    }

    const detected = detectPortfolioTable(doc);
    if (!detected) return;

    autoJobState.stoppedByUser = false;

    if (detected.mode === "v4") {
      const accountId = getAccountId(doc);
      const prefix = `v4:${accountId}:`;
      let hasUncached = false;
      const directRows = getDirectRows(detected.table);
      for (const row of directRows) {
        if (!isStockRow(row, detected.headerRow, "v4")) continue;
        if (
          extractAssetId(row) &&
          !stockCashFlowCache.has(getStockKey(row, "v4", accountId))
        ) {
          hasUncached = true;
          break;
        }
      }
      if (!hasUncached) {
        for (const key of Array.from(stockCashFlowCache.keys())) {
          if (key.startsWith(prefix)) stockCashFlowCache.delete(key);
        }
        savePersistentCache(options.storage);
      }
      autoJobState.autoStartedSignature = "";
      await loadAllV4XIRR(doc, options);
      return;
    }

    const { table, headerRow } = detected;
    const directRows = getDirectRows(table);
    const { userAccount } = getClassicContext(doc);
    const today = options.today || getTodayUTC();

    const apiRows = [];
    let hasUncachedApi = false;
    for (const row of directRows) {
      if (!isStockRow(row, headerRow, "classic")) continue;
      const meta = extractClassicStockMeta(row);
      if (meta && meta.scid && meta.typeid === 1) {
        apiRows.push(row);
        if (!stockCashFlowCache.has(getStockKey(row, "classic", userAccount))) {
          hasUncachedApi = true;
        }
      }
    }

    if (apiRows.length > 0) {
      if (!hasUncachedApi) {
        const prefix = `classic:${userAccount}:`;
        for (const key of Array.from(stockCashFlowCache.keys())) {
          if (key.startsWith(prefix)) stockCashFlowCache.delete(key);
        }
        savePersistentCache(options.storage);
      }
      autoJobState.autoStartedSignature = "";
      await loadAllClassicXIRR(doc, options);
      return;
    }

    const targets = [];
    for (let i = 0; i < directRows.length; i++) {
      const row = directRows[i];
      if (!isStockRow(row, headerRow, "classic")) continue;

      const stockKey = getStockKey(row, "classic", "");
      if (stockCashFlowCache.has(stockKey)) continue;

      const expanded = findClassicSubTable(directRows, i, headerRow);
      if (expanded) continue;

      const control = findExpandControl(row);
      if (control) targets.push({ stockKey, control });
    }

    if (targets.length === 0) {
      autoJobState.statusNote = "No '+' toggles found — click + manually";
      injectXIRR({ doc, today });
      return;
    }

    autoJobState.running = true;
    autoJobState.cancelled = false;
    autoJobState.statusNote = "";
    autoJobState.progressText = `0/${targets.length}`;
    injectXIRR({ doc, today });

    try {
      for (let i = 0; i < targets.length; i++) {
        if (autoJobState.cancelled) break;
        const { stockKey, control } = targets[i];
        autoJobState.progressText = `${i + 1}/${targets.length}`;
        injectXIRR({ doc, today });

        if (typeof control.click === "function") {
          control.click();
        }

        await waitForClassicRowCache(doc, stockKey, today);

        if (i < targets.length - 1 && !autoJobState.cancelled) {
          await sleep(EXPAND_DELAY_MS);
        }
      }
    } finally {
      autoJobState.running = false;
      autoJobState.cancelled = false;
      autoJobState.progressText = "";
      injectXIRR({ doc, today });
    }
  }

  function handleBadgeActionClick(doc) {
    if (autoJobState.running) {
      autoJobState.cancelled = true;
      autoJobState.stoppedByUser = true;
      return;
    }
    handleExpandAllClick(doc);
  }

  function injectXIRR(options = {}) {
    const doc = options.doc || (typeof document !== "undefined" ? document : null);
    if (!doc) return null;

    const today = options.today || getTodayUTC();
    const autoFetch = Boolean(options.autoFetch);
    const pauseObserver =
      typeof options.pauseObserver === "function" ? options.pauseObserver : null;
    const resumeObserver =
      typeof options.resumeObserver === "function" ? options.resumeObserver : null;

    const detected = detectPortfolioTable(doc);
    if (!detected) return null;

    const { mode, table, headerRow } = detected;
    const directRows = getDirectRows(table);
    const accountId =
      mode === "v4"
        ? getAccountId(doc)
        : getClassicContext(doc).userAccount;
    const lvIdx = resolveMainLatestValueIndex(headerRow, mode);
    const v4HiddenIndices =
      mode === "v4" ? findV4HiddenColumnIndices(headerRow) : [];

    const uncachedV4Keys = [];
    const uncachedClassicApiKeys = [];
    let hasClassicApi = false;

    if (pauseObserver) pauseObserver();
    try {
      // Keep V4 internal FooTable helper columns (status, FilterType) hidden
      for (const idx of v4HiddenIndices) {
        if (headerRow.cells && headerRow.cells[idx]) {
          setStyleImportant(headerRow.cells[idx], "display", "none");
        }
      }

      // Add XIRR header once and force display so :last-child CSS cannot hide it
      let xirrHeader = headerRow.querySelector(".mc-xirr-header");
      if (!xirrHeader) {
        xirrHeader = doc.createElement("th");
        xirrHeader.className = "mc-xirr-header";
        xirrHeader.textContent = "XIRR";
        xirrHeader.style.textAlign = "right";
        xirrHeader.style.padding = "6px 8px";
        headerRow.appendChild(xirrHeader);
      }
      setStyleImportant(xirrHeader, "display", "table-cell");

      let totalStocks = 0;
      let loadedStocks = 0;
      const portfolioCashFlows = [];

      for (let i = 0; i < directRows.length; i++) {
        const row = directRows[i];
        if (!isStockRow(row, headerRow, mode)) continue;
        totalStocks++;

        for (const idx of v4HiddenIndices) {
          if (row.cells && row.cells[idx]) {
            setStyleImportant(row.cells[idx], "display", "none");
          }
        }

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
        setStyleImportant(xirrCell, "display", "table-cell");

        const stockKey = getStockKey(row, mode, accountId);
        const classicMeta =
          mode === "classic" ? extractClassicStockMeta(row) : null;
        if (classicMeta && classicMeta.scid && classicMeta.typeid === 1) {
          hasClassicApi = true;
        }

        if (mode === "classic") {
          const expanded = findClassicSubTable(directRows, i, headerRow);
          if (expanded) {
            const { subTable, containerRow } = expanded;
            if (containerRow.cells && containerRow.cells.length === 1) {
              const spanCell = containerRow.cells[0];
              if (
                spanCell.colSpan > 1 &&
                spanCell.dataset.mcXirrColspanAdjusted !== "1"
              ) {
                spanCell.colSpan += 1;
                spanCell.dataset.mcXirrColspanAdjusted = "1";
              }
            }

            const { txFlows, fallbackLatestVal } =
              extractClassicHistoricalLots(subTable);
            if (txFlows.length >= 1) {
              stockCashFlowCache.set(stockKey, {
                txFlows,
                fallbackLatestVal,
                status: "ok",
                updatedAt: Date.now(),
              });
              scheduleCacheSave(options.storage);
            }
          }
        } else {
          // V4: adjust stkexpand row colSpan so detail row spans new XIRR column
          const nextRow = directRows[i + 1];
          if (
            nextRow &&
            nextRow.classList &&
            nextRow.classList.contains("stkexpand") &&
            nextRow.cells &&
            nextRow.cells.length === 1
          ) {
            const spanCell = nextRow.cells[0];
            if (
              spanCell.colSpan > 1 &&
              spanCell.dataset.mcXirrColspanAdjusted !== "1"
            ) {
              spanCell.colSpan += 1;
              spanCell.dataset.mcXirrColspanAdjusted = "1";
            }
          }
        }

        const cached = stockCashFlowCache.get(stockKey);
        if (cached) {
          if (cached.status === "error") {
            setCellState(
              xirrCell,
              "—",
              "#5f6368",
              `Failed to load history: ${cached.errorMessage || "unknown error"}`
            );
          } else {
            const liveLatestVal =
              row.cells && row.cells[lvIdx]
                ? getPrimaryCellNumber(row.cells[lvIdx])
                : NaN;
            const liveFlows = buildLiveCashFlows(cached, liveLatestVal, today);
            const liveXirr =
              liveFlows.length >= 2 ? calculateXIRR(liveFlows) : null;

            loadedStocks++;
            for (const cf of liveFlows) portfolioCashFlows.push(cf);

            if (liveXirr !== null) {
              const color = liveXirr >= 0 ? "#137333" : "#c5221f";
              setCellState(
                xirrCell,
                formatXIRR(liveXirr),
                color,
                "Annualized XIRR"
              );
            } else {
              setCellState(
                xirrCell,
                "—",
                "#5f6368",
                "XIRR unavailable (same-day or non-convergent cash flows)"
              );
            }
          }
          continue;
        }

        if (mode === "v4") {
          const assetId = extractAssetId(row);
          if (assetId) {
            uncachedV4Keys.push(stockKey);
            setCellState(
              xirrCell,
              autoJobState.running ? "Loading..." : "Pending",
              "#5f6368",
              "Fetching full transaction history for XIRR"
            );
          } else {
            setCellState(
              xirrCell,
              "—",
              "#5f6368",
              "Asset ID not found on this row"
            );
          }
        } else {
          const classicMeta = extractClassicStockMeta(row);
          if (classicMeta && classicMeta.scid && classicMeta.typeid === 1) {
            hasClassicApi = true;
            uncachedClassicApiKeys.push(stockKey);
            setCellState(
              xirrCell,
              autoJobState.running ? "Loading..." : "Expand (+)",
              "#5f6368",
              "Fetching transactions or click + to load XIRR"
            );
          } else {
            setCellState(
              xirrCell,
              "Expand (+)",
              "#5f6368",
              "Click + to load transaction dates for XIRR"
            );
          }
        }
      }

      const overallXIRR =
        portfolioCashFlows.length >= 2
          ? calculateXIRR(portfolioCashFlows)
          : null;
      const formattedXIRR = formatXIRR(overallXIRR);

      ensureBadge(doc, {
        mode,
        hasClassicApi,
        formattedXIRR,
        totalStocks,
        loadedStocks,
        statusNote: autoJobState.statusNote,
      });

      if (autoFetch && !autoJobState.running && !autoJobState.stoppedByUser) {
        if (mode === "v4" && uncachedV4Keys.length > 0) {
          const sig = `v4|${accountId}|${uncachedV4Keys.join(",")}`;
          if (autoJobState.autoStartedSignature !== sig) {
            autoJobState.autoStartedSignature = sig;
            Promise.resolve().then(() => loadAllV4XIRR(doc, { today }));
          }
        } else if (mode === "classic" && uncachedClassicApiKeys.length > 0) {
          const sig = `classic|${accountId}|${uncachedClassicApiKeys.join(",")}`;
          if (autoJobState.autoStartedSignature !== sig) {
            autoJobState.autoStartedSignature = sig;
            Promise.resolve().then(() => loadAllClassicXIRR(doc, { today }));
          }
        }
      }

      return {
        mode,
        hasClassicApi,
        overallXIRR,
        formattedXIRR,
        totalStocks,
        loadedStocks,
        expandedStocks: loadedStocks,
      };
    } finally {
      if (resumeObserver) resumeObserver();
    }
  }

  // --- 7. Browser Bootstrap ---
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
      injectXIRR({
        doc: document,
        autoFetch: true,
        pauseObserver,
        resumeObserver,
      });
    }

    document.addEventListener("change", (ev) => {
      const target = ev && ev.target;
      if (
        target &&
        target.tagName === "SELECT" &&
        target.getAttribute("name") === "my_accounts"
      ) {
        autoJobState.autoStartedSignature = "";
        autoJobState.stoppedByUser = false;
        setTimeout(runInject, 400);
      }
    });

    loadPersistentCache();
    resumeObserver();
    runInject();
    setTimeout(runInject, 1000);

    if (
      typeof chrome !== "undefined" &&
      chrome.runtime &&
      typeof chrome.runtime.sendMessage === "function"
    ) {
      try {
        chrome.runtime.sendMessage({ type: "MC_XIRR_CHECK_UPDATE" }, (resp) => {
          if (chrome.runtime.lastError) return;
          if (resp && resp.updateAvailable) {
            updateInfo = resp;
            runInject();
          }
        });
      } catch (_) {}
    }
  }

  // --- 8. CommonJS Export Guard for Automated Node Tests ---
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      normalizeText,
      getText,
      parseNumber,
      getPrimaryCellNumber,
      parseDateDDMMYYYY,
      parseDate,
      getTodayUTC,
      calculateXIRR,
      formatXIRR,
      detectPortfolioTable,
      findMainStocksTable,
      getDirectRows,
      findHeaderRow,
      isStockRow,
      extractAssetId,
      getAccountId,
      extractClassicStockMeta,
      getClassicContext,
      getStockKey,
      resolveMainLatestValueIndex,
      parseV4HistoricalFlows,
      parseV4TransactionTable,
      fetchV4StockCashFlows,
      resolveSubTableColumns,
      extractClassicHistoricalLots,
      extractSubTableCashFlows,
      findClassicSubTable,
      fetchClassicStockCashFlows,
      runWorkerPool,
      buildLiveCashFlows,
      loadPersistentCache,
      savePersistentCache,
      loadAllV4XIRR,
      loadAllClassicXIRR,
      isSafeExpandElement,
      findExpandControl,
      clearCache,
      injectXIRR,
    };
  }
})();
