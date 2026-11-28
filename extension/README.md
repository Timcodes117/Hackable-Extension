# Extension (Chrome MV3)

Side panel mentor UI + HackerRank content script. Talks to the FastAPI backend over WebSocket (text-first; voice later).

## Develop / load

1. Start the backend on port 8000.
2. Build the extension:

```bash
cd extension
npm install
npm run build
```

3. Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → select `extension/dist`.

4. Open a HackerRank practice challenge → click the extension icon (opens side panel) → **Start mentor**.

## Scripts

- `npm run build` — Vite side panel + esbuild `background.js` / `content.js`
- `npm run dev` — Vite-only preview of the side panel UI (no content script)

## Layout

```text
public/manifest.json
sidepanel.html
src/
  sidepanel/     # React mentor UI
  background.ts
  content/       # HackerRank injector
  adapters/      # DOM → ProblemContext
  lib/           # WebSocket + tab helpers
```
