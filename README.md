# Moneycontrol Portfolio XIRR (Manifest V3)

A zero-dependency Chrome Extension that computes **per-stock XIRR** and **overall portfolio XIRR** directly inside Moneycontrol's portfolio tables.

## Features

- **Supports Both Moneycontrol Portfolio Versions**
  - **V4 Dashboard** (`/portfolio-management/portfolio-investment-dashboard/stock`): Automatically fetches complete buy, sell, and dividend histories (bypassing the inline 10-row limit) and aligns the `XIRR` column cleanly with FooTable headers.
  - **Classic Portfolio** (`/bestportfolio/...`): Fetches lot-level purchase dates via Moneycontrol's stock detail endpoint without flickering accordion expansions, and also updates immediately when you expand a row manually.
- **Fast Parallel Loading (6× Speedup)**: Uses a bounded 6-worker concurrent pool with polite staggering and automatic single retry on transient `429`/`5xx` errors — loading 100+ stocks well under Moneycontrol's 3-minute auto-refresh window.
- **Refresh-Proof Persistent Cache**: Persists historical transaction cash flows in `localStorage` (6-hour TTL). When Moneycontrol reloads the page every 3 minutes, cached stocks render immediately and recalculate XIRR against the fresh live **Latest Value** without refetching.
- **Floating Portfolio Badge**: Displays overall Portfolio XIRR, calculation progress, **Stop / Calculate All / Refresh XIRR** controls, minimize toggle (`–`/`+`), and an **Update vX.Y.Z ↗** alert whenever a newer release is published on GitHub.
- **Robust XIRR Solver**: Multi-guess Newton-Raphson with a bracketed bisection fallback, strict `DD/MM/YYYY` / `DD-MMM-YYYY` / `YYYY-MM-DD` UTC calendar validation, and same-day/single-sign guards.

## Installation

### Option A: Load from cloned repository (recommended for quick updates)
1. Clone this repository:
   ```powershell
   git clone https://github.com/HasNetwork/moneyctrl-xirr.git
   ```
2. Open Chrome and go to `chrome://extensions/`.
3. Enable **Developer mode** (top-right).
4. Click **Load unpacked** and select the `mc-xirr-extension` folder inside the repository.
5. Open or refresh your Moneycontrol Portfolio page (`/portfolio-management/...` or `/bestportfolio/...`).

### Option B: Download a packaged release
1. Download the latest `mc-xirr-extension-v*.zip` from [GitHub Releases](https://github.com/HasNetwork/moneyctrl-xirr/releases).
2. Extract it and load the extracted `mc-xirr-extension` folder via **Load unpacked** in `chrome://extensions/`.

## Updating from GitHub

Chrome blocks unpacked extensions from silently overwriting their own files on disk without Chrome Web Store hosting or enterprise group policy. Instead, this extension handles updates in two parts:

1. **Automatic Update Alert**: The MV3 background service worker (`mc-xirr-extension/background.js`) checks GitHub Releases (falling back to `manifest.json` on `master`) every 6 hours and displays an **Update vX.Y.Z ↗** badge link whenever a newer version is available.
2. **One-Command Pull (Windows)**:
   ```powershell
   .\update.ps1
   ```
   (Or run `git pull --ff-only`.) Then click the **Reload (`↻`)** button on **Moneycontrol Portfolio XIRR** in `chrome://extensions/`.

## Publishing a New Release (CI/CD)

This repository includes two GitHub Actions workflows:
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml): Runs syntax checks and `node --test tests/content.test.js` on every push or PR to `master`.
- [`.github/workflows/release.yml`](.github/workflows/release.yml): Runs tests, packages `mc-xirr-extension/` into `mc-xirr-extension-v<version>.zip`, and creates a GitHub Release with generated notes.

To publish a release:
1. Bump `"version"` in `mc-xirr-extension/manifest.json` (e.g. `1.2.0`).
2. Commit, tag, and push:
   ```powershell
   git add mc-xirr-extension/manifest.json
   git commit -m "chore: bump version to 1.2.0"
   git tag v1.2.0
   git push origin master --tags
   ```

## Privacy & Security

- All portfolio calculations run locally in your browser using your existing Moneycontrol session (`credentials: "include"`).
- No portfolio data, holdings, or tokens ever leave your browser.
- The only external request is the background service worker checking GitHub for a newer version string every 6 hours.

## Local Development & Tests

Requires Node.js (zero npm dependencies):

```powershell
node --check mc-xirr-extension/content.js
node --check mc-xirr-extension/background.js
node --test tests/content.test.js
```
