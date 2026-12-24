import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: true,
  workers: 3,
  // Only ends what hangs: a busy machine is many times slower.
  timeout: 120_000,
  expect: { timeout: 20_000 },
})
