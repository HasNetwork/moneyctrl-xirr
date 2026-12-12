"use strict";

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ext = require("../mc-xirr-extension/content.js");
const bg = require("../mc-xirr-extension/background.js");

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
  // Supports [attr*="val" i], [attr*="val"], [attr="val"], or [attr]
  const containsMatch = raw.match(/^\[([a-zA-Z0-9_-]+)\*="([^"]+)"(?:\s+i)?\]$/);
  if (containsMatch) {
    const attrVal = (el.getAttribute(containsMatch[1]) || "").toLowerCase();
    return attrVal.includes(containsMatch[2].toLowerCase());
  }
  const exactMatch = raw.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"(?:\s+i)?\]$/);
  if (exactMatch) {
    const attrVal = el.getAttribute(exactMatch[1]);
    if (attrVal === null) return false;
    return raw.endsWith(" i]")
      ? attrVal.toLowerCase() === exactMatch[2].toLowerCase()
      : attrVal === exactMatch[2];
  }
  const exists = raw.match(/^\[([a-zA-Z0-9_-]+)\]$/);
  if (exists) {
    return el.getAttribute(exists[1]) !== null;
  }
  return false;
}

function matchesCompoundSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  // Tokenize tag, .class, #id, and [...] parts
  const tokens = sel.match(/(?:\[[^\]]+\]|[.#][^.#\[]+|[^.#\[]+)/g);
  if (!tokens || tokens.length === 0) return false;
  for (const tok of tokens) {
    if (tok.startsWith(".")) {
      if (!el.classList.contains(tok.slice(1))) return false;
    } else if (tok.startsWith("#")) {
      if (el.id !== tok.slice(1)) return false;
    } else if (tok.startsWith("[")) {
      if (!matchesAttrSelector(el, tok)) return false;
    } else {
      if (el.tagName.toLowerCase() !== tok.toLowerCase()) return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  return splitTopLevelSelectors(selector).some((part) =>
    matchesCompoundSelector(el, part)
  );
}

class MockTextNode {
  constructor(value, ownerDocument) {
    this.nodeType = 3;
    this.nodeValue = String(value);
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
  }
  get textContent() {
    return this.nodeValue;
  }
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
    this.value = "";
    this.classList = new MockClassList(this);
  }

  get childNodes() {
    return this.children;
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
    return this.children.filter((c) => c.nodeType === 1 && (c.tagName === "TD" || c.tagName === "TH"));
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
      for (const child of node.children || []) {
        if (child.nodeType !== 1) continue;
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
    this.location = { origin: "https://www.moneycontrol.com" };
  }
  createElement(tag) {
    return new MockElement(tag, this);
  }
  createTextNode(text) {
    return new MockTextNode(text, this);
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
  querySelector(selector) {
    return this.body.querySelector(selector);
  }
  getElementById(id) {
    const visit = (node) => {
      for (const child of node.children || []) {
        if (child.nodeType !== 1) continue;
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
    el(doc, "td", { text: "20,000" }),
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

beforeEach(() => {
  ext.clearCache();
});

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

    assert.ok(manifest.background && manifest.background.service_worker);
    assert.ok(
      fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)),
      `Missing ${manifest.background.service_worker}`
    );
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
    assert.equal(badge.querySelector(".mc-xirr-badge-sub").textContent, "1/2 stocks calculated");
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

describe("Stacked cell and multi-format date parsing", () => {
  it("extracts primary rupee value from V4 stacked cells with .tdsplit and % weight", () => {
    const doc = new MockDocument();

    // Matches Moneycontrol's exact cell markup: #,##,###.##<span class="tdsplit"></span><div>###.#%</div>
    const stackedCell = el(doc, "td", {}, [
      doc.createTextNode("1,23,456.78"),
      el(doc, "span", { class: "tdsplit" }),
      el(doc, "div", { text: "45.2%" }),
    ]);
    assert.equal(ext.getPrimaryCellNumber(stackedCell), 123456.78);

    const divStackedCell = el(doc, "td", {}, [
      el(doc, "div", { text: "45,000" }),
      el(doc, "div", { text: "25%" }),
    ]);
    assert.equal(ext.getPrimaryCellNumber(divStackedCell), 45000);

    const plainCell = el(doc, "td", { text: "1,43,360" });
    assert.equal(ext.getPrimaryCellNumber(plainCell), 143360);

    const newlineCell = el(doc, "td", { text: "2,10,000\n18.4%" });
    assert.equal(ext.getPrimaryCellNumber(newlineCell), 210000);
  });

  it("parses DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY, DD MMM YYYY, and YYYY-MM-DD dates", () => {
    assert.equal(ext.parseDate("04/11/2024").toISOString(), "2024-11-04T00:00:00.000Z");
    assert.equal(ext.parseDate("04-11-2024").toISOString(), "2024-11-04T00:00:00.000Z");
    assert.equal(ext.parseDate("15-Jan-2024").toISOString(), "2024-01-15T00:00:00.000Z");
    assert.equal(ext.parseDate("4 Nov 2024").toISOString(), "2024-11-04T00:00:00.000Z");
    assert.equal(ext.parseDate("2024-11-04").toISOString(), "2024-11-04T00:00:00.000Z");
    assert.equal(ext.parseDate("31-Feb-2024"), null);
  });
});

describe("V4 (/portfolio-management) table, transaction parsing, and API fetching", () => {
  function buildV4Doc() {
    const doc = new MockDocument();
    const acct = el(doc, "select", { name: "my_accounts" });
    acct.value = "ACC999";
    doc.body.appendChild(acct);

    const headerRow = el(doc, "tr", { class: "footable-header" }, [
      el(doc, "th", { text: "Stock Name" }),
      el(doc, "th", { text: "Latest Price" }),
      el(doc, "th", { text: "Day's Gain" }),
      el(doc, "th", { text: "Quantity" }),
      el(doc, "th", { text: "Investment Cost" }),
      el(doc, "th", { text: "Latest Value" }),
      el(doc, "th", { text: "Unrealized Gain" }),
      el(doc, "th", { text: "Realized Profit/Loss" }),
      el(doc, "th", { text: "status" }),
      el(doc, "th", { text: "FilterType" }),
    ]);

    const alertsPopupTable = el(doc, "table", { class: "popstk_tble" }, [
      el(doc, "tr", {}, [el(doc, "th", { text: "Account" }), el(doc, "th", { text: "Ex - Date" })]),
    ]);

    const stockRow = el(doc, "tr", { class: "actTr expndtd" }, [
      el(doc, "td", {}, [
        el(doc, "a", { href: "javascript:void(0);", class: "expandStck", text: "HDFC Bank (5)" }),
        alertsPopupTable,
      ]),
      el(doc, "td", { text: "1,650.00" }),
      el(doc, "td", { text: "1,200" }),
      el(doc, "td", { text: "100" }),
      el(doc, "td", {}, [
        doc.createTextNode("1,00,000"),
        el(doc, "span", { class: "tdsplit" }),
        el(doc, "div", { text: "100%" }),
      ]),
      el(doc, "td", {}, [
        doc.createTextNode("2,00,000.00"),
        el(doc, "span", { class: "tdsplit" }),
        el(doc, "div", { text: "100.0%" }),
      ]),
      el(doc, "td", { text: "1,00,000" }),
      el(doc, "td", { text: "0" }),
      el(doc, "td", { text: "Gainers" }),
      el(doc, "td", {}, [
        el(doc, "a", {
          href: "https://www.moneycontrol.com/portfolio-management/portfolio-investment-reports/transaction-history&asset=stock&asset_id=HDF01",
          text: "Transaction History",
        }),
      ]),
    ]);

    const expandRow = el(doc, "tr", { class: "stkexpand avoid-this" }, [
      el(doc, "td", { colSpan: 10 }, [el(doc, "div", { text: "Overview" })]),
    ]);

    const table = el(doc, "table", { class: "stktable table-striped footable" }, [
      el(doc, "thead", {}, [headerRow]),
      el(doc, "tbody", {}, [stockRow, expandRow]),
    ]);
    doc.body.appendChild(table);
    return { doc, table, headerRow, stockRow, expandRow };
  }

  function buildV4TxTable(doc) {
    return el(doc, "table", { id: "tarnshst_tbl", class: "footable_html" }, [
      el(doc, "tr", {}, [
        el(doc, "th", { text: "Date" }),
        el(doc, "th", { text: "Type" }),
        el(doc, "th", { text: "Quantity Unit Price" }),
        el(doc, "th", { text: "Amount Charges" }),
        el(doc, "th", { text: "Net Amount" }),
      ]),
      el(doc, "tr", {}, [
        el(doc, "td", { text: "01-01-2023" }),
        el(doc, "td", { text: "BuyMy Account" }),
        el(doc, "td", { text: "100" }),
        el(doc, "td", { text: "1,00,000" }),
        el(doc, "td", { text: "1,00,000" }),
      ]),
      el(doc, "tr", {}, [
        el(doc, "td", { text: "01-07-2023" }),
        el(doc, "td", { text: "DividendMy Account" }),
        el(doc, "td", { text: "100" }),
        el(doc, "td", { text: "5,000" }),
        el(doc, "td", { text: "5,000" }),
      ]),
      el(doc, "tr", {}, [
        el(doc, "td", { text: "01-08-2023" }),
        el(doc, "td", { text: "BonusMy Account" }),
        el(doc, "td", { text: "50" }),
        el(doc, "td", { text: "1,000" }),
        el(doc, "td", { text: "1,000" }),
      ]),
      el(doc, "tr", {}, [
        el(doc, "td", { text: "01-09-2023" }),
        el(doc, "td", { text: "SplitMy Account" }),
        el(doc, "td", { text: "150" }),
        el(doc, "td", { text: "1,000" }),
        el(doc, "td", { text: "1,000" }),
      ]),
      el(doc, "tr", {}, [
        el(doc, "td", { text: "01-10-2023" }),
        el(doc, "td", { text: "SellMy Account" }),
        el(doc, "td", { text: "10" }),
        el(doc, "td", { text: "15,000" }),
        el(doc, "td", { text: "15,000" }),
      ]),
    ]);
  }

  it("detects V4 table.stktable, keeps rows with embedded popstk_tble, extracts asset_id, and injects XIRR column", () => {
    const { doc, headerRow, stockRow, expandRow } = buildV4Doc();
    const detected = ext.detectPortfolioTable(doc);
    assert.ok(detected);
    assert.equal(detected.mode, "v4");
    assert.equal(ext.isStockRow(stockRow, headerRow, "v4"), true);
    assert.equal(ext.isStockRow(expandRow, headerRow, "v4"), false);
    assert.equal(ext.extractAssetId(stockRow), "HDF01");
    assert.equal(ext.getAccountId(doc), "ACC999");

    const res = ext.injectXIRR({ doc, today: new Date(Date.UTC(2024, 0, 1)) });
    assert.equal(res.mode, "v4");
    assert.equal(res.totalStocks, 1);

    const headerCell = headerRow.querySelector(".mc-xirr-header");
    assert.ok(headerCell);
    assert.equal(headerCell.style.display, "table-cell");

    const cell = stockRow.querySelector(".mc-xirr-cell");
    assert.ok(cell);
    assert.equal(cell.style.display, "table-cell");

    // status (index 8) and FilterType (index 9) remain hidden on both header and stock row
    assert.equal(headerRow.cells[8].style.display, "none");
    assert.equal(headerRow.cells[9].style.display, "none");
    assert.equal(stockRow.cells[8].style.display, "none");
    assert.equal(stockRow.cells[9].style.display, "none");

    assert.equal(expandRow.cells[0].colSpan, 11);
  });

  it("parses V4 transaction table skipping Bonus/Split and classifying Buy/Dividend/Sell", () => {
    const doc = new MockDocument();
    const txTable = buildV4TxTable(doc);
    const today = new Date(Date.UTC(2024, 0, 1));
    const flows = ext.parseV4TransactionTable(txTable, 190000, today);

    // Expect: Buy (-100000), Dividend (+5000), Sell (+15000), Latest Value (+190000) -> 4 flows (Bonus & Split skipped)
    assert.equal(flows.length, 4);
    assert.equal(flows[0].amount, -100000);
    assert.equal(flows[1].amount, 5000);
    assert.equal(flows[2].amount, 15000);
    assert.equal(flows[3].amount, 190000);

    const rate = ext.calculateXIRR(flows);
    assert.ok(rate !== null && Math.abs(npv(flows, rate)) < 1e-5);
  });

  it("fetches V4 full history with record_limit=10000 and handles both HTML and JSON-wrapped responses", async () => {
    const doc = new MockDocument();
    const txTable = buildV4TxTable(doc);
    const fakeParsedDoc = new MockDocument();
    fakeParsedDoc.body.appendChild(txTable);

    const calls = [];
    const mockFetchHtml = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => "<table id='tarnshst_tbl'>...</table>",
      };
    };

    const today = new Date(Date.UTC(2024, 0, 1));
    const res1 = await ext.fetchV4StockCashFlows({
      doc,
      assetId: "HDF01",
      accountId: "ACC999",
      latestValue: 190000,
      today,
      fetchImpl: mockFetchHtml,
      parseHtml: () => fakeParsedDoc,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://www.moneycontrol.com/portfolio-management/report/transaction_history?classic=true");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.credentials, "include");
    const bodyParams = new URLSearchParams(calls[0].init.body);
    assert.equal(bodyParams.get("asset_id"), "HDF01");
    assert.equal(bodyParams.get("asset_type"), "stock");
    assert.equal(bodyParams.get("account_id"), "ACC999");
    assert.equal(bodyParams.get("request_type"), "ajax");
    assert.equal(bodyParams.get("record_limit"), "10000");
    assert.equal(res1.cashFlows.length, 4);

    // JSON-wrapped response
    const mockFetchJson = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ html: "<table id='tarnshst_tbl'>...</table>" }),
    });
    const res2 = await ext.fetchV4StockCashFlows({
      doc,
      assetId: "HDF01",
      accountId: "ACC999",
      latestValue: 190000,
      today,
      fetchImpl: mockFetchJson,
      parseHtml: () => fakeParsedDoc,
    });
    assert.equal(res2.cashFlows.length, 4);
  });
});

describe("Classic accordion retraction cache and header normalization", () => {
  it("preserves computed XIRR when Classic accordion retracts a previously expanded stock and parses newline headers", () => {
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

    const stock1Row = el(doc, "tr", {}, [
      el(doc, "td", {}, [el(doc, "a", { href: "javascript:void(0)", text: "+" })]),
      el(doc, "td", {}, [el(doc, "a", { href: "https://www.moneycontrol.com/india/stockpricequote/tcs", text: "TCS" })]),
      el(doc, "td", { text: "4,000" }),
      el(doc, "td", { text: "+1%" }),
      el(doc, "td", { text: "10" }),
      el(doc, "td", { text: "2,000" }),
      el(doc, "td", { text: "100" }),
      el(doc, "td", { text: "20,000" }),
      el(doc, "td", { text: "20,000" }),
    ]);
    const sub1 = makeSubTable(
      doc,
      ["Transact", "Qty", "Inv. Price", "Inv.\nDate", "Inv. Amount", "Live Price", "Gain", "Latest Value"],
      [["Buy", "5", "2,000", "01/01/2023", "10,000", "4,000", "10,000", "20,000"]]
    );
    const detail1Row = el(doc, "tr", {}, [el(doc, "td", { colSpan: 9 }, [sub1])]);

    const stock2Row = el(doc, "tr", {}, [
      el(doc, "td", {}, [el(doc, "a", { href: "javascript:void(0)", text: "+" })]),
      el(doc, "td", {}, [el(doc, "a", { href: "https://www.moneycontrol.com/india/stockpricequote/infy", text: "INFY" })]),
      el(doc, "td", { text: "1,500" }),
      el(doc, "td", { text: "-1%" }),
      el(doc, "td", { text: "10" }),
      el(doc, "td", { text: "1,400" }),
      el(doc, "td", { text: "-50" }),
      el(doc, "td", { text: "1,000" }),
      el(doc, "td", { text: "20,000" }),
    ]);

    const tbody = el(doc, "tbody", {}, [stock1Row, detail1Row, stock2Row]);
    const table = el(doc, "table", {}, [
      el(doc, "thead", {}, [headerRow]),
      tbody,
    ]);
    doc.body.appendChild(table);

    const today = new Date(Date.UTC(2024, 0, 1));
    const r1 = ext.injectXIRR({ doc, today });
    assert.equal(r1.loadedStocks, 1);
    assert.equal(stock1Row.querySelector(".mc-xirr-cell").textContent, "+100.00%");

    // Simulate Moneycontrol accordion retracting Stock 1 while expanding Stock 2 (+100% as well)
    const sub2 = makeSubTable(
      doc,
      ["Transact", "Qty", "Inv. Price", "Inv. Date", "Inv. Amount", "Live Price", "Gain", "Latest Value"],
      [["Buy", "10", "1,000", "01/01/2023", "10,000", "2,000", "10,000", "20,000"]]
    );
    const detail2Row = el(doc, "tr", {}, [el(doc, "td", { colSpan: 9 }, [sub2])]);
    tbody.children = [];
    tbody.appendChild(stock1Row);
    tbody.appendChild(stock2Row);
    tbody.appendChild(detail2Row);

    const r2 = ext.injectXIRR({ doc, today });
    assert.equal(r2.totalStocks, 2);
    assert.equal(r2.loadedStocks, 2);
    assert.equal(stock1Row.querySelector(".mc-xirr-cell").textContent, "+100.00%");
    assert.equal(stock2Row.querySelector(".mc-xirr-cell").textContent, "+100.00%");
    assert.equal(r2.formattedXIRR, "+100.00%");
  });
});

describe("Classic (/bestportfolio) real portTble, nested table.dtl, and disp_stock_div.php fetching", () => {
  function buildNestedDtl(doc) {
    // Real Moneycontrol Classic sub-table uses <td><strong>Inv. Date</strong></td> (not <th>)
    // and may include a Total footer row with empty Inv. Date
    const dtl = el(doc, "table", { class: "dtl" }, [
      el(doc, "tbody", {}, [
        el(doc, "tr", {}, [
          el(doc, "td", { text: "Transact" }),
          el(doc, "td", { text: "Quantity" }),
          el(doc, "td", { text: "Inv. Price" }),
          el(doc, "td", { text: "Inv. Date" }),
          el(doc, "td", { text: "Inv. Amount" }),
          el(doc, "td", { text: "Day's Gain%" }),
          el(doc, "td", { text: "Overall Gain" }),
          el(doc, "td", { text: "Latest Value" }),
          el(doc, "td", { text: "Delete" }),
        ]),
        el(doc, "tr", {}, [
          el(doc, "td", { text: "Edit / Sell" }),
          el(doc, "td", { text: "10" }),
          el(doc, "td", { text: "1,000" }),
          el(doc, "td", { text: "01/01/2023" }),
          el(doc, "td", { text: "10,000" }),
          el(doc, "td", { text: "0 (0%)" }),
          el(doc, "td", { text: "10,000 (+100%)" }),
          el(doc, "td", { text: "20,000" }),
          el(doc, "td", { text: "" }),
        ]),
        el(doc, "tr", {}, [
          el(doc, "td", { text: "Total" }),
          el(doc, "td", { text: "10" }),
          el(doc, "td", { text: "" }),
          el(doc, "td", { text: "" }),
          el(doc, "td", { text: "10,000" }),
          el(doc, "td", { text: "" }),
          el(doc, "td", { text: "10,000" }),
          el(doc, "td", { text: "20,000" }),
          el(doc, "td", { text: "" }),
        ]),
      ]),
    ]);

    // Wrapped 3 tables deep just like Moneycontrol's disp_stock_div.php output
    return el(doc, "table", {}, [
      el(doc, "tbody", {}, [
        el(doc, "tr", {}, [
          el(doc, "td", { class: "transAct" }, [
            el(doc, "table", {}, [
              el(doc, "tbody", {}, [
                el(doc, "tr", {}, [
                  el(doc, "td", {}, [
                    el(doc, "form", { name: "delstk_frm", id: "delstk_frm" }, [dtl]),
                  ]),
                ]),
              ]),
            ]),
          ]),
        ]),
      ]),
    ]);
  }

  function buildRealClassicDoc({ includeExpanded = true } = {}) {
    const doc = new MockDocument();

    const ua = el(doc, "input", { id: "user_account", type: "hidden" });
    ua.value = "ACC42";
    const mc = el(doc, "input", { id: "mcuid", type: "hidden" });
    mc.value = "MC123";
    doc.body.appendChild(ua);
    doc.body.appendChild(mc);

    const headerRow = el(doc, "tr", { class: "heading" }, [
      el(doc, "th", { text: "Company Sector" }),
      el(doc, "th", { text: "Latest Price" }),
      el(doc, "th", { text: "Change" }),
      el(doc, "th", { text: "Quantity" }),
      el(doc, "th", { text: "Latest Value" }),
      el(doc, "th", { text: "Inv. Price" }),
      el(doc, "th", { text: "Day's Gain % Change" }),
      el(doc, "th", { text: "Overall Gain % Change" }),
      el(doc, "th", { text: "Investment Value (Rs. Cr)" }),
      el(doc, "th", { text: "Analysis" }),
    ]);

    const stockRow = el(doc, "tr", { class: "cont update_tech_label" }, [
      el(doc, "td", {}, [
        el(doc, "div", {
          class: "stkName",
          id: "opn_1_AIL01",
          onclick: "dispPortDetail(this,'AIL01',1)",
        }, [
          el(doc, "a", { href: "javascript:void(0)", text: "Afcons Infra (1)" }),
        ]),
      ]),
      el(doc, "td", { text: "450.25 NSE" }),
      el(doc, "td", { text: "-2.10" }),
      el(doc, "td", { text: "10" }),
      el(doc, "td", { text: "20,000" }),
      el(doc, "td", { text: "1,000" }),
      el(doc, "td", { text: "-21 (-0.4%)" }),
      el(doc, "td", { text: "10,000 (100%)" }),
      el(doc, "td", { text: "10,000" }),
      el(doc, "td", { text: "Analysis" }),
    ]);

    const comDtlsRow = el(
      doc,
      "tr",
      { id: "comDtls" },
      includeExpanded
        ? [el(doc, "td", { colSpan: 10, class: "main", id: "det_1_AIL01" }, [buildNestedDtl(doc)])]
        : [el(doc, "td", { colSpan: 10 })]
    );

    const table = el(doc, "table", { class: "portTble" }, [
      el(doc, "tbody", {}, [headerRow, stockRow, comDtlsRow]),
    ]);
    doc.body.appendChild(table);
    return { doc, table, headerRow, stockRow, comDtlsRow };
  }

  it("extracts innermost table.dtl from 3-level nested comDtls and skips Total row without double-counting", () => {
    const { doc, headerRow, stockRow, comDtlsRow } = buildRealClassicDoc({ includeExpanded: true });
    const directRows = ext.getDirectRows(doc.querySelector("table.portTble"));
    const found = ext.findClassicSubTable(directRows, 1, headerRow);
    assert.ok(found);
    assert.equal(found.subTable.classList.contains("dtl"), true);

    const today = new Date(Date.UTC(2024, 0, 1));
    const flows = ext.extractSubTableCashFlows(found.subTable, today);
    // Must be exactly 2 cash flows (-10,000 and +20,000), NOT 3 from the Total row!
    assert.equal(flows.length, 2);
    assert.equal(flows[0].amount, -10000);
    assert.equal(flows[1].amount, 20000);

    const res = ext.injectXIRR({ doc, today });
    assert.equal(res.mode, "classic");
    assert.equal(res.loadedStocks, 1);
    assert.equal(stockRow.querySelector(".mc-xirr-cell").textContent, "+100.00%");
    assert.equal(comDtlsRow.cells[0].colSpan, 11);
  });

  it("extracts Classic scid/typeid, keeps cache key stable across price ticks, and fetches disp_stock_div.php", async () => {
    const { doc, stockRow } = buildRealClassicDoc({ includeExpanded: false });

    const meta = ext.extractClassicStockMeta(stockRow);
    assert.deepEqual(meta, { typeid: 1, scid: "AIL01" });
    assert.deepEqual(ext.getClassicContext(doc), { userAccount: "ACC42", mcuid: "MC123" });

    const key1 = ext.getStockKey(stockRow, "classic", "ACC42");
    assert.equal(key1, "classic:ACC42:AIL01");
    stockRow.cells[1].textContent = "499.99 NSE";
    const key2 = ext.getStockKey(stockRow, "classic", "ACC42");
    assert.equal(key2, key1);

    const parsedDoc = new MockDocument();
    parsedDoc.body.appendChild(buildNestedDtl(parsedDoc));

    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => "<table class='dtl'>...</table>" };
    };

    const today = new Date(Date.UTC(2024, 0, 1));
    await ext.loadAllClassicXIRR(doc, {
      today,
      fetchImpl: mockFetch,
      parseHtml: () => parsedDoc,
    });

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "https://www.moneycontrol.com/portfolio_plus/disp_stock_div.php?scid=AIL01&mcuid=MC123&user_account=ACC42"
    );
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.credentials, "include");
    assert.equal(stockRow.querySelector(".mc-xirr-cell").textContent, "+100.00%");
    const badge = doc.getElementById("mc-overall-xirr-badge");
    assert.equal(badge.querySelector(".mc-xirr-badge-value").textContent, "Portfolio XIRR: +100.00%");
    assert.equal(badge.querySelector(".mc-xirr-expand-btn").textContent, "Refresh XIRR");
  });
});

describe("Parallel worker pool, retry, and persistent 3-minute reload cache", () => {
  function createMockStorage() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  }

  function buildManyClassicStocksDoc(count) {
    const doc = new MockDocument();
    const ua = el(doc, "input", { id: "user_account", type: "hidden" });
    ua.value = "ACC1";
    const mc = el(doc, "input", { id: "mcuid", type: "hidden" });
    mc.value = "MC1";
    doc.body.appendChild(ua);
    doc.body.appendChild(mc);

    const headerRow = el(doc, "tr", { class: "heading" }, [
      el(doc, "th", { text: "Company Sector" }),
      el(doc, "th", { text: "Latest Price" }),
      el(doc, "th", { text: "Change" }),
      el(doc, "th", { text: "Quantity" }),
      el(doc, "th", { text: "Latest Value" }),
      el(doc, "th", { text: "Inv. Price" }),
      el(doc, "th", { text: "Day's Gain" }),
      el(doc, "th", { text: "Overall Gain" }),
      el(doc, "th", { text: "Investment Value" }),
      el(doc, "th", { text: "Analysis" }),
    ]);

    const rows = [headerRow];
    const stockRows = [];
    for (let i = 1; i <= count; i++) {
      const scid = `STK${String(i).padStart(2, "0")}`;
      const row = el(doc, "tr", { class: "cont" }, [
        el(doc, "td", {}, [
          el(doc, "div", { class: "stkName", id: `opn_1_${scid}` }, [
            el(doc, "a", { href: "javascript:void(0)", text: `Stock ${i}` }),
          ]),
        ]),
        el(doc, "td", { text: "200" }),
        el(doc, "td", { text: "0" }),
        el(doc, "td", { text: "100" }),
        el(doc, "td", { text: "20,000" }),
        el(doc, "td", { text: "100" }),
        el(doc, "td", { text: "0" }),
        el(doc, "td", { text: "10,000" }),
        el(doc, "td", { text: "10,000" }),
        el(doc, "td", { text: "Analysis" }),
      ]);
      stockRows.push(row);
      rows.push(row);
      rows.push(el(doc, "tr", { id: "comDtls" }, [el(doc, "td", { colSpan: 10 })]));
    }

    doc.body.appendChild(el(doc, "table", { class: "portTble" }, [el(doc, "tbody", {}, rows)]));
    return { doc, stockRows };
  }

  function makeClassicLotDoc(latestVal = "20,000") {
    const parsedDoc = new MockDocument();
    const dtl = el(parsedDoc, "table", { class: "dtl" }, [
      el(parsedDoc, "tbody", {}, [
        el(parsedDoc, "tr", {}, [
          el(parsedDoc, "td", { text: "Transact" }),
          el(parsedDoc, "td", { text: "Quantity" }),
          el(parsedDoc, "td", { text: "Inv. Price" }),
          el(parsedDoc, "td", { text: "Inv. Date" }),
          el(parsedDoc, "td", { text: "Inv. Amount" }),
          el(parsedDoc, "td", { text: "Day's Gain%" }),
          el(parsedDoc, "td", { text: "Overall Gain" }),
          el(parsedDoc, "td", { text: "Latest Value" }),
          el(parsedDoc, "td", { text: "Delete" }),
        ]),
        el(parsedDoc, "tr", {}, [
          el(parsedDoc, "td", { text: "Edit" }),
          el(parsedDoc, "td", { text: "100" }),
          el(parsedDoc, "td", { text: "100" }),
          el(parsedDoc, "td", { text: "01/01/2023" }),
          el(parsedDoc, "td", { text: "10,000" }),
          el(parsedDoc, "td", { text: "0" }),
          el(parsedDoc, "td", { text: "10,000" }),
          el(parsedDoc, "td", { text: latestVal }),
          el(parsedDoc, "td", { text: "" }),
        ]),
      ]),
    ]);
    parsedDoc.body.appendChild(dtl);
    return parsedDoc;
  }

  it("parallelizes Classic fetching across multiple workers and retries transient 503 failures", async () => {
    const { doc, stockRows } = buildManyClassicStocksDoc(12);
    const today = new Date(Date.UTC(2024, 0, 1));
    const storage = createMockStorage();

    let inFlight = 0;
    let maxInFlight = 0;
    let stk03Attempts = 0;

    const mockFetch = async (url) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 8));
      inFlight--;

      if (url.includes("scid=STK03")) {
        stk03Attempts++;
        if (stk03Attempts === 1) {
          return { ok: false, status: 503, text: async () => "Busy" };
        }
      }
      return { ok: true, status: 200, text: async () => "<table class='dtl'>...</table>" };
    };

    await ext.loadAllClassicXIRR(doc, {
      today,
      concurrency: 6,
      staggerMs: 0,
      retryBackoffMs: 0,
      storage,
      fetchImpl: mockFetch,
      parseHtml: () => makeClassicLotDoc("20,000"),
    });

    assert.ok(maxInFlight > 1, `Expected parallel requests, got maxInFlight=${maxInFlight}`);
    assert.equal(stk03Attempts, 2);
    for (const row of stockRows) {
      assert.equal(row.querySelector(".mc-xirr-cell").textContent, "+100.00%");
    }
  });

  it("persists txFlows across simulated 3-minute page reload and recalculates against live Latest Value", async () => {
    const storage = createMockStorage();
    const today = new Date(Date.UTC(2024, 0, 1));

    // Initial load populates cache
    const first = buildManyClassicStocksDoc(2);
    await ext.loadAllClassicXIRR(first.doc, {
      today,
      concurrency: 2,
      staggerMs: 0,
      retryBackoffMs: 0,
      storage,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "<table class='dtl'></table>" }),
      parseHtml: () => makeClassicLotDoc("20,000"),
    });

    // Simulate full 3-minute page reload: wipe in-memory cache, keep storage, update live Latest Value to 30,000
    ext.clearCache({ storage: createMockStorage() }); // wipes only memory, not our real storage
    const loadedCount = ext.loadPersistentCache(storage);
    assert.equal(loadedCount, 2);

    const reloaded = buildManyClassicStocksDoc(2);
    reloaded.stockRows[0].cells[4].textContent = "30,000";
    reloaded.stockRows[1].cells[4].textContent = "30,000";

    const res = ext.injectXIRR({ doc: reloaded.doc, today });
    assert.equal(res.loadedStocks, 2);
    assert.equal(reloaded.stockRows[0].querySelector(".mc-xirr-cell").textContent, "+200.00%");
    assert.equal(reloaded.stockRows[1].querySelector(".mc-xirr-cell").textContent, "+200.00%");
    assert.equal(res.formattedXIRR, "+200.00%");
  });
});

describe("GitHub update checker (background.js)", () => {
  it("compares semantic versions accurately", () => {
    assert.equal(bg.compareSemver("v1.2.0", "1.1.0"), 1);
    assert.equal(bg.compareSemver("1.1.0", "1.1.0"), 0);
    assert.equal(bg.compareSemver("1.0.9", "1.1.0"), -1);
    assert.equal(bg.compareSemver("1.10.0", "1.2.0"), 1);
  });

  it("detects newer GitHub Release and falls back to raw manifest.json on 404", async () => {
    const res1 = await bg.checkForUpdate({
      currentVersion: "1.1.0",
      now: 1000,
      fetchImpl: async (url) => {
        assert.equal(url, bg.RELEASES_API_URL);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: "v1.2.0",
            html_url: "https://github.com/HasNetwork/moneyctrl-xirr/releases/tag/v1.2.0",
          }),
        };
      },
    });
    assert.equal(res1.updateAvailable, true);
    assert.equal(res1.latestVersion, "1.2.0");

    const res2 = await bg.checkForUpdate({
      currentVersion: "1.1.0",
      now: 2000,
      fetchImpl: async (url) => {
        if (url === bg.RELEASES_API_URL) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        assert.equal(url, bg.RAW_MANIFEST_URL);
        return {
          ok: true,
          status: 200,
          json: async () => ({ version: "1.3.0" }),
        };
      },
    });
    assert.equal(res2.updateAvailable, true);
    assert.equal(res2.latestVersion, "1.3.0");
    assert.equal(res2.releaseUrl, bg.REPO_RELEASES_PAGE);
  });
});
