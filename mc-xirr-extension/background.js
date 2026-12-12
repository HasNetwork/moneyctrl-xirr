(() => {
  "use strict";

  const GITHUB_REPO = "HasNetwork/moneyctrl-xirr";
  const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
  const RAW_MANIFEST_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/master/mc-xirr-extension/manifest.json`;
  const REPO_RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases`;
  const UPDATE_CACHE_KEY = "mc_xirr_update_check";
  const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;

  function compareSemver(a, b) {
    const parse = (v) =>
      String(v || "")
        .trim()
        .replace(/^v/i, "")
        .split("-")[0]
        .split(".")
        .map((n) => {
          const parsed = parseInt(n, 10);
          return Number.isFinite(parsed) ? parsed : 0;
        });

    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  async function checkForUpdate({
    currentVersion,
    fetchImpl,
    now = Date.now(),
  } = {}) {
    const doFetch =
      fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    if (!doFetch) {
      throw new Error("fetch is unavailable");
    }

    let latestVersion = null;
    let releaseUrl = REPO_RELEASES_PAGE;

    try {
      const relRes = await doFetch(RELEASES_API_URL, {
        headers: { Accept: "application/vnd.github+json" },
      });
      if (relRes && relRes.ok) {
        const data = await relRes.json();
        if (data && data.tag_name) {
          latestVersion = String(data.tag_name).replace(/^v/i, "").trim();
          if (data.html_url) releaseUrl = data.html_url;
        }
      }
    } catch (_) {
      // Fall through to raw manifest check
    }

    if (!latestVersion) {
      const rawRes = await doFetch(RAW_MANIFEST_URL, {
        headers: { Accept: "application/json" },
      });
      if (rawRes && rawRes.ok) {
        const manifest = await rawRes.json();
        if (manifest && manifest.version) {
          latestVersion = String(manifest.version).replace(/^v/i, "").trim();
          releaseUrl = REPO_RELEASES_PAGE;
        }
      }
    }

    const updateAvailable = Boolean(
      latestVersion &&
        currentVersion &&
        compareSemver(latestVersion, currentVersion) > 0
    );

    return {
      updateAvailable,
      currentVersion: currentVersion || "",
      latestVersion: latestVersion || "",
      releaseUrl,
      checkedAt: now,
    };
  }

  async function handleCheckUpdateMessage() {
    const currentVersion =
      typeof chrome !== "undefined" &&
      chrome.runtime &&
      typeof chrome.runtime.getManifest === "function"
        ? chrome.runtime.getManifest().version
        : "0.0.0";

    const storage =
      typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
        ? chrome.storage.local
        : null;

    if (storage) {
      try {
        const stored = await storage.get(UPDATE_CACHE_KEY);
        const cached = stored && stored[UPDATE_CACHE_KEY];
        if (
          cached &&
          cached.currentVersion === currentVersion &&
          typeof cached.checkedAt === "number" &&
          Date.now() - cached.checkedAt < UPDATE_CHECK_TTL_MS
        ) {
          return cached;
        }
      } catch (_) {}
    }

    const result = await checkForUpdate({ currentVersion });

    if (storage) {
      try {
        await storage.set({ [UPDATE_CACHE_KEY]: result });
      } catch (_) {}
    }

    return result;
  }

  if (
    typeof chrome !== "undefined" &&
    chrome.runtime &&
    chrome.runtime.onMessage &&
    typeof chrome.runtime.onMessage.addListener === "function"
  ) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== "MC_XIRR_CHECK_UPDATE") return false;
      handleCheckUpdateMessage()
        .then((result) => sendResponse(result))
        .catch(() => sendResponse({ updateAvailable: false }));
      return true;
    });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      GITHUB_REPO,
      RELEASES_API_URL,
      RAW_MANIFEST_URL,
      REPO_RELEASES_PAGE,
      compareSemver,
      checkForUpdate,
    };
  }
})();
