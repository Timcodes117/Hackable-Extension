# Extension (Chrome MV3)

Floating-island mentor UI + HackerRank and LeetCode content scripts. Talks to the mentor server over WebSocket (voice and text).

## Develop / load

1. Start the backend on port 8000.
2. Build the extension:

```bash
cd extension
npm install
npm run build:local
```

3. Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → select `extension/dist`.

4. Open a HackerRank practice challenge → click **Try Hackable** (or the extension icon) to open the island → tap the mic to start.

## Scripts

- `npm run build` — store build: Vite pages + esbuild `background.js` / `content.js` (needs `VITE_WS_URL`)
- `npm run build:local` — same, against a local server
- `npm test` — unit tests, including the run-result readers against page fixtures
- `npm run dev` — Vite-only preview of the pages (no content script)

## Layout

```text
public/manifest.json
island.html
setup.html
src/
  island/        # React mentor UI
  setup/         # Sign-in and first-run setup
  background.ts
  content/       # Page scripts: trigger, island host, editor watch
  adapters/      # DOM → ProblemContext
  lib/           # WebSocket + tab helpers
test/            # Vitest; fixtures/ holds result-panel markup per site
```
