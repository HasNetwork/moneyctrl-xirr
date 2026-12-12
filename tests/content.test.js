"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ext = require("../mc-xirr-extension/content.js");

const EXT_DIR = path.join(__dirname, "..", "mc-xirr-extension");

// --- Lightweight In-Memory DOM Shim ---
class MockClassList {
  constructor(el) {
    this.el = el;
  }
  _tokens() {
    return (this.el.className || "").split(/\s+/).filter(Boolean);
  }
  add(...names) {
    const set = new Set(this._tokens());
    for (const n of names) set.add(n);
    this.el.className = Array.from(set).join(" ");
  }
  contains(name) {
    return this._tokens().includes(name);
  }
}

function splitTopLevelSelectors(selector) {
  return selector.split(",").map((s) => s.trim()).filter(Boolean);
}

function matchesAttrSelector(el, raw) {
  // Supports [attr*="val" i] or [attr*="val"]
  const m = raw.match(/^\[([a-zA-Z0-9_-]+)\*="([^"]+)"(?:\s+i)?\]$/);
  if (!m) return false;
  const attrVal = (el.getAttribute(m[1]) || "").toLowerCase();
  return attrVal.includes(m[2].toLowerCase());
}

function matchesSimpleSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith("[")) return matchesAttrSelector(el, sel);
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

function matchesSelector(el, selector) {
  return splitTopLevelSelectors(selector).some((part) =>
    matchesSimpleSelector(el, part)
  );
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = { cssText: "", color: "", textAlign: "", padding: "", fontWeight: "", whiteSpace: "", display: "", opacity: "", cursor: "" };
    this.listeners = new Map();
    this._textContent = "";
    this.colSpan = 1;
    this.disabled = false;
    this.onclick = null;
    this.classList = new MockClassList(this);
  }

  get id() {
    return this.attributes.get("id") || "";
  }
  set id(val) {
    this.attributes.set("id", String(val));
  }

  get className() {
    return this.attributes.get("class") || "";
  }
  set className(val) {
    this.attributes.set("class", String(val));
  }

  get title() {
    return this.attributes.get("title") || "";
  }
  set title(val) {
    this.attributes.set("title", String(val));
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join(" ");
  }
  set textContent(val) {
    this.children = [];
    this._textContent = String(val);
  }

  // Intentionally leave innerText empty unless explicitly set, to verify getText() falls back to textContent
  get innerText() {
    return "";
  }

  get cells() {
    if (this.tagName !== "TR") return [];
    return this.children.filter((c) => c.tagName === "TD" || c.tagName === "TH");
  }

  setAttribute(name, value) {
    this.attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name) {
    const val = this.attributes.get(name.toLowerCase());
    return val === undefined ? null : val;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  click() {
    if (typeof this.onclick === "function") this.onclick();
    for (const fn of this.listeners.get("click") || []) fn();
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

class MockDocument {
  constructor() {
    this.body = new MockElement("body", this);
  }
  createElement(tag) {
    return new MockElement(tag, this);
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
  querySelector(selector) {
    return this.body.querySelector(selector);
  }
  getElementById(id) {
    const visit = (node) => {
      for (const child of node.children) {
        if (child.id === id) return child;
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this.body);
  }
}

function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "text") {
      node.textContent = v;
    } else if (k === "colSpan") {
      node.colSpan = v;
    } else if (k === "onclick") {
      node.onclick = v;
    } else {
      node.setAttribute(k, v);
    }
  }
  for (const child of children) node.appendChild(child);
  return node;
}

function makeSubTable(doc, headers, dataRows) {
  const trHead = el(
    doc,
    "tr",
    {},
    headers.map((h) => el(doc, "th", { text: h }))
  );
  const trData = dataRows.map((cols) =>
    el(
      doc,
      "tr",
      {},
      cols.map((val) => el(doc, "td", { text: val }))
    )
  );
  return el(doc, "table", {}, [
    el(doc, "thead", {}, [trHead]),
    el(doc, "tbody", {}, trData),
  ]);
}

function buildPortfolioDoc({
  reorderedSubColumns = false,
  expandFirstStock = true,
  includeNavigationLinkInFirstCell = false,
} = {}) {
  const doc = new MockDocument();

  const headerRow = el(doc, "tr", {}, [
    el(doc, "th", { text: "" }),
    el(doc, "th", { text: "Company" }),
    el(doc, "th", { text: "Live Price" }),
    el(doc, "th", { text: "Change" }),
    el(doc, "th", { text: "Qty" }),
    el(doc, "th", { text: "Inv. Price" }),
    el(doc, "th", { text: "Day's Gain" }),
    el(doc, "th", { text: "Overall Gain" }),
    el(doc, "th", { text: "Latest Value" }),
  ]);

  const firstCellChildren = [];
  if (includeNavigationLinkInFirstCell) {
    firstCellChildren.push(
      el(doc, "a", {
        href: "https://www.moneycontrol.com/india/stockpricequote/tcs",
        text: "View",
      })
    );
  }
  firstCellChildren.push(
    el(doc, "a", {
      href: "javascript:void(0)",
      class: "plus_icon",
      title: "Expand stock transactions",
      text: "+",
    })
  );

  // Stock 1 (first row in tbody — must NOT be skipped!)
  const stock1Row = el(doc, "tr", {}, [
    el(doc, "td", {}, firstCellChildren),
    el(doc, "td", {}, [
      el(doc, "a", {
        href: "https://www.moneycontrol.com/india/stockpricequote/tcs",
        text: "TCS",
      }),
    ]),
    el(doc, "td", { text: "4,000" }),
    el(doc, "td", { text: "+1.2%" }),
    el(doc, "td", { text: "10" }),
    el(doc, "td", { text: "2,000" }),
    el(doc, "td", { text: "480" }),
    el(doc, "td", { text: "20,000" }),
    el(doc, "td", { text: "40,000" }),
  ]);

  const tbodyRows = [stock1Row];

  if (expandFirstStock) {
    const subHeaders = reorderedSubColumns
      ? ["Transact", "Inv. Date", "Inv. Amount", "Latest Value", "Qty", "Inv. Price", "Gain", "Other"]
      : ["Transact", "Qty", "Inv. Price", "Inv. Date", "Inv. Amount", "Live Price", "Gain", "Latest Value"];

    const subData = reorderedSubColumns
      ? [["Buy", "01/01/2023", "10,000", "20,000", "5", "2,000", "10,000", "-"]]
      : [["Buy", "5", "2,000", "01/01/2023", "10,000", "4,000", "10,000", "20,000"]];

    const subTable = makeSubTable(doc, subHeaders, subData);
    tbodyRows.push(
      el(doc, "tr", {}, [el(doc, "td", { colSpan: 9 }, [subTable])])
    );
  }

  // Stock 2 (unexpanded)
  const stock2Row = el(doc, "tr", {}, [
    el(doc, "td", {}, [
      el(doc, "button", { type: "button", text: "+", title: "Expand" }),
    ]),
    el(doc, "td", {}, [
      el(doc, "a", {
        href: "https://www.moneycontrol.com/india/stockpricequote/infy",
        text: "INFY",
      }),
    ]),
    el(doc, "td", { text: "1,500" }),
    el(doc, "td", { text: "-0.5%" }),
    el(doc, "td", { text: "10" }),
    el(doc, "td", { text: "1,400" }),
    el(doc, "td", { text: "-75" }),
    el(doc, "td", { text: "1,000" }),
    el(doc, "td", { text: "15,000" }),
  ]);
  tbodyRows.push(stock2Row);

  // Footer Total row (must be skipped even though it has 9 cells)
  const totalRow = el(doc, "tr", {}, [
    el(doc, "td", { text: "Total" }),
    el(doc, "td", { text: "" }),
    el(doc, "td", { text: "" }),
    el(doc, "td", { text: "" }),
    el(doc, "td", { text: "" }),
    el(doc, "td", { text: "" }),
    el(doc, "td", { text: "405" }),
    el(doc, "td", { text: "21,000" }),
    el(doc, "td", { text: "55,000" }),
  ]);

  const table = el(doc, "table", {}, [
    el(doc, "thead", {}, [headerRow]),
    el(doc, "tbody", {}, tbodyRows),
    el(doc, "tfoot", {}, [totalRow]),
  ]);

  doc.body.appendChild(table);
  return { doc, table, headerRow, stock1Row, stock2Row, totalRow };
}

function npv(cashFlows, rate) {
  const sorted = [...cashFlows].sort((a, b) => a.date - b.date);
  const t0 = sorted[0].date.getTime();
  const MS_PER_YEAR = 365 * 24 * 60 * 60 * 1000;
  return sorted.reduce((acc, cf) => {
    const years = (cf.date.getTime() - t0) / MS_PER_YEAR;
    return acc + cf.amount / Math.pow(1 + rate, years);
  }, 0);
}

// --- Test Suites ---

describe("Manifest V3 validation", () => {
  it("contains valid Manifest V3 config, clean match patterns, and existing JS files", () => {
    const manifestPath = path.join(EXT_DIR, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

    assert.equal(manifest.manifest_version, 3);
    assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length >= 1);

    for (const cs of manifest.content_scripts) {
      assert.ok(Array.isArray(cs.matches) && cs.matches.length >= 1);
      for (const pattern of cs.matches) {
        assert.match(pattern, /^https:\/\/[^[\]()\s]+moneycontrol\.com\/[^[\]()\s]*$/);
      }
      const matchRegexes = cs.matches.map((p) => {
        const escaped = p
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\\\*/g, ".*")
          .replace(/\*/g, ".*");
        return new RegExp(`^${escaped}$`);
      });
      assert.ok(
        matchRegexes.some((re) => re.test("https://www.moneycontrol.com/bestportfolio/")),
        "Matches must cover /bestportfolio/"
      );
      assert.ok(
        matchRegexes.some((re) => re.test("https://www.moneycontrol.com/portfolio-management/")),
        "Matches must cover /portfolio-management/"
      );
      for (const jsFile of cs.js) {
        assert.ok(fs.existsSync(path.join(EXT_DIR, jsFile)), `Missing ${jsFile}`);
      }
    }
  });
});

describe("Number and DD/MM/YYYY date parsers", () => {
  it("parses Indian-formatted numbers, negatives, currency symbols, and rejects invalid text", () => {
    assert.equal(ext.parseNumber("1,43,360"), 143360);
    assert.equal(ext.parseNumber("₹ 12,34,567.89"), 1234567.89);
    assert.equal(ext.parseNumber("-4,500.25"), -4500.25);
    assert.ok(Number.isNaN(ext.parseNumber("")));
    assert.ok(Number.isNaN(ext.parseNumber(null)));
    assert.ok(Number.isNaN(ext.parseNumber("N/A")));
    assert.ok(Number.isNaN(ext.parseNumber("-")));
  });

  it("parses valid DD/MM/YYYY and DD-MM-YYYY dates at UTC midnight and rejects calendar rollovers", () => {
    const d1 = ext.parseDateDDMMYYYY("04/11/2024");
    assert.equal(d1.toISOString(), "2024-11-04T00:00:00.000Z");

    const d2 = ext.parseDateDDMMYYYY("4-1-2024");
    assert.equal(d2.toISOString(), "2024-01-04T00:00:00.000Z");

    const leap = ext.parseDateDDMMYYYY("29/02/2024");
    assert.equal(leap.toISOString(), "2024-02-29T00:00:00.000Z");

    assert.equal(ext.parseDateDDMMYYYY("31/02/2024"), null);
    assert.equal(ext.parseDateDDMMYYYY("32/01/2024"), null);
    assert.equal(ext.parseDateDDMMYYYY("04/13/2024"), null);
    assert.equal(ext.parseDateDDMMYYYY("not-a-date"), null);
  });
});

describe("XIRR solver accuracy and edge cases", () => {
  it("calculates exact +100% XIRR for 1-year doubling (365 days)", () => {
    const cfs = [
      { amount: -10000, date: new Date(Date.UTC(2023, 0, 1)) },
      { amount: 20000, date: new Date(Date.UTC(2024, 0, 1)) },
    ];
    const rate = ext.calculateXIRR(cfs);
    assert.ok(rate !== null);
    assert.ok(Math.abs(rate - 1.0) < 1e-5, `Expected ~1.0, got ${rate}`);
    assert.equal(ext.formatXIRR(rate), "+100.00%");
  });

  it("solves multi-tranche SIP cash flows with near-zero NPV", () => {
    const cfs = [
      { amount: -10000, date: new Date(Date.UTC(2023, 0, 1)) },
      { amount: -5000, date: new Date(Date.UTC(2023, 6, 1)) },
      { amount: 18000, date: new Date(Date.UTC(2024, 0, 1)) },
    ];
    const rate = ext.calculateXIRR(cfs);
    assert.ok(rate !== null);
    assert.ok(Math.abs(npv(cfs, rate)) < 1e-5);
    assert.ok(rate > 0.23 && rate < 0.26, `Unexpected SIP rate: ${rate}`);
  });

  it("converges on deep losses (-70% and -95%) and high returns (+400%)", () => {
    const deepLoss = [
      { amount: -10000, date: new Date(Date.UTC(2023, 0, 1)) },
      { amount: 3000, date: new Date(Date.UTC(2024, 0, 1)) },
    ];
    const rLoss = ext.calculateXIRR(deepLoss);
    assert.ok(rLoss !== null && Math.abs(rLoss - -0.7) < 1e-5);

    const extremeLoss = [
      { amount: -10000, date: new Date(Date.UTC(2023, 0, 1)) },
      { amount: 500, date: new Date(Date.UTC(2024, 0, 1)) },
    ];
    const rExtreme = ext.calculateXIRR(extremeLoss);
    assert.ok(rExtreme !== null && Math.abs(rExtreme - -0.95) < 1e-4);

    const highReturn = [
      { amount: -10000, date: new Date(Date.UTC(2023, 0, 1)) },
      { amount: 50000, date: new Date(Date.UTC(2024, 0, 1)) },
    ];
    const rHigh = ext.calculateXIRR(highReturn);
    assert.ok(rHigh !== null && Math.abs(rHigh - 4.0) < 1e-4);
  });

  it("returns null for same-day, single-entry, all-negative, and all-positive cash flows", () => {
    const sameDay = new Date(Date.UTC(2024, 0, 1));
    assert.equal(
      ext.calculateXIRR([
        { amount: -1000, date: sameDay },
        { amount: 1200, date: sameDay },
      ]),
      null
    );
    assert.equal(ext.calculateXIRR([{ amount: -1000, date: sameDay }]), null);
    assert.equal(
      ext.calculateXIRR([
        { amount: -1000, date: new Date(Date.UTC(2023, 0, 1)) },
        { amount: -500, date: new Date(Date.UTC(2024, 0, 1)) },
      ]),
      null
    );
    assert.equal(
      ext.calculateXIRR([
        { amount: 1000, date: new Date(Date.UTC(2023, 0, 1)) },
        { amount: 500, date: new Date(Date.UTC(2024, 0, 1)) },
      ]),
      null
    );
    assert.equal(ext.formatXIRR(null), "—");
    assert.equal(ext.formatXIRR(0), "+0.00%");
  });
});

describe("DOM injection, table parsing, and idempotency", () => {
  it("does not skip the first stock row in thead/tbody tables and skips tfoot total rows", () => {
    const { doc, headerRow, stock1Row, stock2Row, totalRow } = buildPortfolioDoc();
    const today = new Date(Date.UTC(2024, 0, 1));

    const result = ext.injectXIRR({ doc, today });
    assert.ok(result);
    assert.equal(result.totalStocks, 2);
    assert.equal(result.expandedStocks, 1);
    assert.equal(result.formattedXIRR, "+100.00%");

    assert.ok(headerRow.querySelector(".mc-xirr-header"));
    assert.equal(stock1Row.querySelector(".mc-xirr-cell").textContent, "+100.00%");
    assert.equal(stock2Row.querySelector(".mc-xirr-cell").textContent, "Expand (+)");
    assert.equal(totalRow.querySelector(".mc-xirr-cell"), null);

    const badge = doc.getElementById("mc-overall-xirr-badge");
    assert.ok(badge);
    assert.equal(badge.querySelector(".mc-xirr-badge-value").textContent, "Portfolio XIRR: +100.00%");
    assert.equal(badge.querySelector(".mc-xirr-badge-sub").textContent, "1/2 stocks expanded");
  });

  it("resolves reordered sub-table columns dynamically", () => {
    const { doc, stock1Row } = buildPortfolioDoc({ reorderedSubColumns: true });
    const today = new Date(Date.UTC(2024, 0, 1));

    ext.injectXIRR({ doc, today });
    assert.equal(stock1Row.querySelector(".mc-xirr-cell").textContent, "+100.00%");
  });

  it("is idempotent across repeated runs, increments colSpan once, and pauses/resumes observer", () => {
    const { doc, table, headerRow } = buildPortfolioDoc();
    const today = new Date(Date.UTC(2024, 0, 1));

    let pauses = 0;
    let resumes = 0;
    const opts = {
      doc,
      today,
      pauseObserver: () => { pauses++; },
      resumeObserver: () => { resumes++; },
    };

    ext.injectXIRR(opts);
    ext.injectXIRR(opts);
    ext.injectXIRR(opts);

    assert.equal(pauses, 3);
    assert.equal(resumes, 3);
    assert.equal(headerRow.querySelectorAll(".mc-xirr-header").length, 1);
    assert.equal(doc.querySelectorAll("#mc-overall-xirr-badge").length, 1);

    const detailCell = table.querySelector("tbody").children[1].cells[0];
    assert.equal(detailCell.colSpan, 10);
  });
});

describe("Auto-expand safety (findExpandControl)", () => {
  it("selects safe '+' / javascript: expand toggles and skips real navigation links", () => {
    const { doc, stock1Row, stock2Row } = buildPortfolioDoc({
      expandFirstStock: false,
      includeNavigationLinkInFirstCell: true,
    });

    const c1 = ext.findExpandControl(stock1Row);
    assert.ok(c1);
    assert.equal(c1.getAttribute("href"), "javascript:void(0)");

    const c2 = ext.findExpandControl(stock2Row);
    assert.ok(c2);
    assert.equal(c2.tagName, "BUTTON");

    // Row with only destructive or navigation links must return null
    const unsafeRow = el(doc, "tr", {}, [
      el(doc, "td", {}, [
        el(doc, "a", { href: "https://www.moneycontrol.com/stock/abc", text: "+" }),
        el(doc, "button", { title: "Delete holding", text: "Delete" }),
        el(doc, "button", { title: "Sell shares", text: "Sell" }),
        el(doc, "span", { class: "minus_icon", text: "-" }),
      ]),
    ]);
    assert.equal(ext.findExpandControl(unsafeRow), null);
  });
});
