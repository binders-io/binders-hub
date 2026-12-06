import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// The hub runs beside the web app; its API, live feed, sign-in, MCP and webhooks come through the same address.
const target = process.env.HUB_URL ?? 'http://127.0.0.1:4400'
const hub = Object.fromEntries(['/api', '/auth', '/setup', '/mcp', '/webhooks', '/runner', '/health', '/ready'].map((path) => [path, { target, ws: path === '/api', changeOrigin: false }]))

/**
 * What the page loads before it can draw anything: the entry and all it imports, but none of what a screen fetches when
 * it's opened. Left to itself the bundler cut this into 45 files, one for each icon or component a screen shares with
 * it, and a browser asks a hub reached over HTTP/1.1 for six at a time: about 800 ms of the start, 80 ms away.
 */
const start = new Set<string>()
const findStart = (): Plugin => ({
  name: 'binders-start',
  apply: 'build',
  buildEnd() {
    start.clear()
    const next = [...this.getModuleIds()].filter((id) => this.getModuleInfo(id)?.isEntry)
    while (next.length) {
      const id = next.pop()!
      if (start.has(id)) continue
      start.add(id)
      next.push(...(this.getModuleInfo(id)?.importedIds ?? []))
    }
  },
})

export default defineConfig({
  plugins: [react(), findStart()],
  server: { proxy: hub, fs: { allow: ['..'] } },
  preview: { proxy: hub },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // The start in two files: its libraries, which change only when they're upgraded, so a browser keeps them
          // across the hub's releases; and the app's own code (icons go with the libraries, imported through lucide's index).
          groups: [
            { name: 'start-libs', test: (id) => start.has(id) && /[\\/]node_modules[\\/]/.test(id), priority: 1 },
            { name: 'start', test: (id) => start.has(id) },
          ],
        },
      },
    },
  },
})
