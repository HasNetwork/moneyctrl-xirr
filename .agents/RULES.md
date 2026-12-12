# Project Rules

1. Keep `mc-xirr-extension/` strictly limited to Chrome runtime files (`manifest.json`, `content.js`, `background.js`) with zero external dependencies and no build step.
2. Do not modify `readme.txt`.
3. Content script runs in Manifest V3 `"ISOLATED"` world; pause `MutationObserver` around all DOM writes to prevent recursive observer loops.
4. Auto-expand must never click navigation links (`<a href="...">` pointing to a real URL) or destructive/action controls (`delete`, `remove`, `edit`, `sell`, `buy`, `add`, `transact`, `collapse`, `minus`, `hide`).
5. Verify every change with `node --test tests/content.test.js` and `node --check` on both `content.js` and `background.js`.
