# Moneycontrol Portfolio XIRR Extension — Implementation Plan

## Overview
Build a zero-dependency Manifest V3 Chrome Extension inside `mc-xirr-extension/` based on `readme.txt`, fixing key spec bugs and adding the Section 5 **Auto-expand all stocks** capability.

## Key Architecture & Fixes Over `readme.txt`
- **Valid Manifest V3 Match Patterns**: Replaces the broken markdown link in `readme.txt` with `https://www.moneycontrol.com/bestportfolio/*` and `https://moneycontrol.com/bestportfolio/*`.
- **Safe Row & Header Detection**: Uses `getDirectRows` + `findHeaderRow` + `isStockRow` so `<thead>`/`<tbody>` tables never skip the first stock row, `<tfoot>` / Total rows are excluded, and `.mc-xirr-cell` isn't double-counted.
- **Dynamic Sub-Table Column Resolution**: Matches `Inv. Date`, `Inv. Amount`, and `Latest Value` headers case-insensitively with fallbacks `[3, 4, 7]`.
- **Robust XIRR Solver**: Multi-guess Newton-Raphson with bracketed bisection fallback, strict calendar-date validation (UTC midnight), and same-date/single-sign guards.
- **Observer Loop Prevention**: Pauses `MutationObserver` around all DOM mutations and only writes DOM properties when values change.
- **Safe Auto-Expand**: Collects unexpanded stock rows' safe `+` toggles and clicks them sequentially with a 250ms delay and mid-run cancellation, strictly avoiding navigation links and destructive action buttons.
- **Zero-Dependency Testability**: `content.js` exposes a CommonJS export guard (`module.exports`) for `node --test` without polluting the browser global scope.

## Subphase Index
- [1-1: Build Chrome Extension Files](PLAN/1-1.md)
- [1-2: Automated Unit & DOM Tests + Verification](PLAN/1-2.md)
- [2-1: V4 Portfolio Management API & Classic Accordion Cache](PLAN/2-1.md)
- [2-2: Expanded Tests for V4 & Classic Accordion Cache](PLAN/2-2.md)
- [3-1: Classic Nested `table.dtl` Fix & Direct `disp_stock_div.php` Fetching](PLAN/3-1.md)
- [3-2: Classic Nested-Table & API Tests + Verification](PLAN/3-2.md)
- [4-1: Parallel Worker Pool & Persistent `localStorage` Cache](PLAN/4-1.md)
- [4-2: GitHub Update Service Worker (`background.js`) & Tests](PLAN/4-2.md)
- [4-3: GitHub Workflows (`ci.yml`, `release.yml`), `README.md`, & `update.ps1`](PLAN/4-3.md)
