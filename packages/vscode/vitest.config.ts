import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    // The `vscode` module is only there in the extension host, and only
    // extension.ts imports it: its test has a stand-in. The other modules are
    // pure and tested directly.
    include: ['src/**/*.test.ts'],
  },
})
