import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

const commit = execFileSync('git', ['log', '-1', '--format=%h, %cd', '--date=format:%-d %b'], {
  encoding: 'utf8',
}).trim()
const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { encoding: 'utf8' }).trim()
/** For `pointing.ts`. */
const source = {
  commit: git('rev-parse', '--short=8', 'HEAD'),
  folder: dirname(git('rev-parse', '--path-format=absolute', '--git-common-dir')),
}

export default defineConfig({
  main: {
    define: { __COMMIT__: JSON.stringify(commit) },
    build: {
      // One file starts much faster than hundreds, and a packaged app then needs no `node_modules` but this one.
      externalizeDeps: false,
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          backend: 'src/backend/index.ts',
          backupWorker: 'src/backend/backupWorker.ts',
          historyWorker: 'src/backend/claude/historyWorker.ts',
          watchWorker: 'src/backend/watchWorker.ts',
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
    define: { __SOURCE__: JSON.stringify(source) },
    // Also in the packaged app, each tag tells which line it is from.
    oxc: { jsx: { development: true } },
    resolve: {
      alias: {
        'from-source/jsx-dev-runtime': join(import.meta.dirname, 'src/renderer/jsx-dev-runtime.ts'),
        // React's plugin asks for it while developing.
        'from-source/jsx-runtime': 'react/jsx-runtime',
      },
    },
    plugins: [react({ jsxImportSource: 'from-source' }), tailwindcss()],
  },
})
