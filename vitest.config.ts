import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    exclude: ['node_modules', 'dist'],
    testTimeout: 15000,
    setupFiles: ['src/renderer/test-setup.ts'],
    // Mock electron and native modules since we're testing in Node
    alias: {
      electron: new URL('./src/test-utils/electron-mock.ts', import.meta.url).pathname,
      'electron-log': new URL('./src/test-utils/electron-log-mock.ts', import.meta.url).pathname,
      'node-pty': new URL('./src/test-utils/node-pty-mock.ts', import.meta.url).pathname,
    },
  },
});
