import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// A store build must talk to the Worker over TLS. Without this check a build
// with no VITE_WS_URL quietly pointed at localhost.
function checkWsUrl(mode: string, command: string) {
  if (command !== 'build') return
  const url = loadEnv(mode, __dirname, 'VITE_').VITE_WS_URL ?? ''
  if (!url) {
    throw new Error(
      `VITE_WS_URL is not set for mode "${mode}". Put the Worker URL in .env.production.local ` +
        '(see .env.production.local.example), or run `npm run build:local` for a local backend.',
    )
  }
  if (mode === 'production' && !url.startsWith('wss://')) {
    throw new Error(`VITE_WS_URL must start with wss:// for a production build (got ${url}).`)
  }
}

// Side panel React UI only. background.js / content.js are built with esbuild.
export default defineConfig(({ mode, command }) => {
  checkWsUrl(mode, command)
  return {
    plugins: [
      react(),
      {
        name: 'build-extension-scripts',
        closeBundle() {
          execSync('npm run build:scripts', { stdio: 'inherit', cwd: __dirname })
        },
      },
    ],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      rollupOptions: {
        input: {
          sidepanel: resolve(__dirname, 'sidepanel.html'),
          island: resolve(__dirname, 'island.html'),
          'mic-permission': resolve(__dirname, 'mic-permission.html'),
          setup: resolve(__dirname, 'setup.html'),
        },
      },
    },
  }
})
