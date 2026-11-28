import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Side panel React UI only. background.js / content.js are built with esbuild.
export default defineConfig({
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
})
