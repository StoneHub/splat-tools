import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@splat-tools/contracts': resolve(__dirname, 'packages/contracts/src/index.ts'),
      '@splat-tools/io': resolve(__dirname, 'packages/io/src/index.ts'),
      '@splat-tools/viewer': resolve(__dirname, 'packages/viewer/src/index.ts'),
      '@splat-tools/ui': resolve(__dirname, 'packages/ui/src/index.ts'),
      '@splat-tools/merge': resolve(__dirname, 'tools/merge/src/index.ts'),
      '@splat-tools/flight': resolve(__dirname, 'tools/flight/src/index.ts'),
      '@splat-tools/inspect': resolve(__dirname, 'tools/inspect/src/index.ts'),
      '@splat-tools/play': resolve(__dirname, 'tools/play/src/index.ts')
    }
  },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'tools/**/*.test.ts', 'apps/**/*.test.ts']
  }
});
