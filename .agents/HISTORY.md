# Implementation History Index

- [1-1: Build Chrome Extension Files](HISTORY/1-1.md) — Implemented `manifest.json` and `content.js` inside `mc-xirr-extension/`.
- [1-2: Automated Tests & Verification](HISTORY/1-2.md) — Added `tests/content.test.js` (11/11 passing) and verified syntax with `node --check`.
- [1-3: Broaden Manifest URL Match Patterns](HISTORY/1-3.md) — Expanded `manifest.json` `matches` to cover `/bestportfolio`, `/portfolio-management`, and `portfolio.moneycontrol.com`.
- [2-1: V4 Portfolio Management API & Classic Accordion Cache](HISTORY/2-1.md) — Added V4 `stktable` + AJAX `transaction_history` support and Classic accordion XIRR cache.
- [2-2: Expanded Tests & V4 `isStockRow` Fix](HISTORY/2-2.md) — Fixed `isStockRow` `TH` check for embedded `popstk_tble` and verified 17/17 tests passing.
- [2-3: V4 Header Alignment & Hidden Column Fix](HISTORY/2-3.md) — Kept `status`/`FilterType` hidden (`!important`) and forced `XIRR` header `display: table-cell !important`.
- [3-1: Classic Nested `table.dtl` Fix & Direct `disp_stock_div.php` Fetching](HISTORY/3-1.md) — Fixed Classic 3-level nested `table.dtl` lookup, Total-row double-count guard, `scid` stable keys, and `disp_stock_div.php` fetching.
- [3-2: Classic Nested-Table & API Tests + Verification](HISTORY/3-2.md) — Added Classic `portTble` / `table.dtl` / `disp_stock_div.php` tests, fixed `hasClassicApi` on cached rows, and verified 19/19 tests passing.
- [4-1: Parallel Worker Pool & Persistent `localStorage` Cache](HISTORY/4-1.md) — Added 6-worker parallel fetching with retry and 6-hour `localStorage` cache across 3-min refreshes.
- [4-2: GitHub Update Checker Service Worker & Tests](HISTORY/4-2.md) — Added `background.js` GitHub release checker, updated `manifest.json` to `1.1.0`, and verified 23/23 tests passing.
- [4-3: GitHub Workflows, `README.md`, & `update.ps1`](HISTORY/4-3.md) — Added `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `README.md`, and `update.ps1`.
