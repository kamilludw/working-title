import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: {
      // One file starts much faster than hundreds, and a packaged app then needs no `node_modules` but this one.
      externalizeDeps: false,
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          backend: 'src/backend/index.ts',
          historyWorker: 'src/backend/claude/historyWorker.ts',
        },
        external: ['node-pty'],
      },
    },
  },
  // Sandboxed preloads must be CommonJS.
  preload: {
    build: {
      rollupOptions: {
        input: { index: 'src/preload/index.ts' },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    build: { rollupOptions: { input: { index: 'src/renderer/index.html', quick: 'src/renderer/quick.html' } } },
    plugins: [react(), tailwindcss()],
  },
})
