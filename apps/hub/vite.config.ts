import { defineConfig } from 'vite';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      '@splat-tools/contracts': resolve(root, 'packages/contracts/src/index.ts'),
      '@splat-tools/io': resolve(root, 'packages/io/src/index.ts'),
      '@splat-tools/viewer': resolve(root, 'packages/viewer/src/index.ts'),
      '@splat-tools/ui': resolve(root, 'packages/ui/src/index.ts'),
      '@splat-tools/merge': resolve(root, 'tools/merge/src/index.ts'),
      '@splat-tools/flight': resolve(root, 'tools/flight/src/index.ts'),
      '@splat-tools/inspect': resolve(root, 'tools/inspect/src/index.ts'),
      '@splat-tools/play': resolve(root, 'tools/play/src/index.ts')
    }
  },
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('vite/preload-helper')) return 'preload';
          if (id.includes('/tools/play/src/splat/')) return 'splat-gpu';
          if (id.includes('/tools/play/src/stage/manualPanes')) return 'pane-geometry';
          if (id.includes('/tools/play/src/modes/cloth/')) return 'mode-cloth';
          if (id.includes('/tools/play/src/modes/tet/')) return 'mode-tet';
          if (id.includes('/tools/play/src/modes/stageMode') ||
              /\/tools\/play\/src\/stage\/(NedoDynamicStage|ProxyColliderSystem)/.test(id)) return 'mode-stage';
          if (id.includes('/tools/play/')) return 'tool-play';
          if (id.includes('/node_modules/nedo-web-sim/')) return 'vendor-nedo';
          if (id.includes('/node_modules/three/')) return 'vendor-three';
          if (id.includes('/node_modules/playcanvas/')) return 'vendor-playcanvas';
          if (id.includes('/tools/merge/')) return 'tool-merge';
          if (id.includes('/tools/flight/')) return 'tool-flight';
          if (id.includes('/tools/inspect/')) return 'tool-inspect';
          if (id.includes('/tools/sky/')) return 'tool-sky';
          if (id.includes('/tools/colliders/')) return 'tool-colliders';
          if (id.includes('/packages/ui/')) return 'ui-chrome';
          if (id.includes('/apps/hub/src/tray')) return 'tray-panel';
          if (id.includes('/packages/viewer/')) return 'pkg-viewer';
          if (id.includes('/packages/io/')) return 'pkg-io';
          if (id.includes('/packages/contracts/')) return 'pkg-contracts';
          return undefined;
        }
      }
    }
  }
});
