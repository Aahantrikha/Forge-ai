import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Many integration suites spawn real git / node / OpenCode processes. They
    // are deterministic in isolation, but a full parallel run on Windows
    // (antivirus scanning every spawned process) can exceed short timeouts.
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
})
