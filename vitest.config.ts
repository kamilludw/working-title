import { defineConfig } from 'vitest/config'

// Starting git takes seconds on a busy Mac.
export default defineConfig({ test: { include: ['test/*.test.ts'], testTimeout: 120_000, hookTimeout: 120_000 } })
