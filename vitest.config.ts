import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

/** macOS's own git looks up the real one at every start. Unlike `xcrun`, this never offers to install anything. */
const withRealGit = () => {
  try {
    const tools = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', stdio: 'pipe' }).trim()
    return `${join(tools, 'usr/bin')}:${process.env.PATH}`
  } catch {
    return process.env.PATH
  }
}

export default defineConfig({
  define: {
    __COMMIT__: JSON.stringify('0dd301f, 24 Dec'),
    __SOURCE__: JSON.stringify({ commit: '0dd301f1', folder: '/hearthside' }),
  },
  test: {
    include: ['test/*.test.ts'],
    // Starting git takes seconds on a busy Mac.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Git runs thousands of times, and would tidy up after many of them. Both together are a third of all the work.
    env: {
      PATH: withRealGit(),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
    },
  },
})
