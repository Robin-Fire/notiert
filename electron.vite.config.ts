import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import type { Plugin } from 'vite'

const productionCspPlugin = (): Plugin => ({
  name: 'captured-production-csp',
  apply: 'build',
  transformIndexHtml(html) {
    return html.replace(
      "connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*;",
      "connect-src 'self';",
    )
  },
})

export default defineConfig({
  main: { plugins: [externalizeDepsPlugin()] },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: {
      index: resolve('src/preload/index.ts'),
      capture: resolve('src/preload/capture.ts'),
    } } },
  },
  renderer: {
    resolve: { alias: { '@': resolve('src/renderer'), '@shared': resolve('src/shared') } },
    plugins: [react(), tailwindcss(), productionCspPlugin()],
    root: resolve('src/renderer'),
    build: { minify: true, rollupOptions: { input: {
      index: resolve('src/renderer/index.html'),
      capture: resolve('src/renderer/capture.html'),
    } } },
  },
})
