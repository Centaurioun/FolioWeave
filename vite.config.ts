import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

function resolveManualChunk(moduleId: string): string | undefined {
  const normalizedId = moduleId.split(path.sep).join('/');
  if (normalizedId.includes('/node_modules/')) {
    if (
      normalizedId.includes('/node_modules/react/') ||
      normalizedId.includes('/node_modules/react-dom/') ||
      normalizedId.includes('/node_modules/scheduler/')
    ) {
      return 'vendor-react';
    }
    if (normalizedId.includes('/node_modules/lucide-react/')) {
      return 'vendor-icons';
    }
    return undefined;
  }

  if (normalizedId.endsWith('/src/components/LocalPairingPage.tsx')) {
    return 'console-local-pairing';
  }
  if (normalizedId.endsWith('/src/components/NativeDiscoveryOperatorConsole.tsx')) {
    return 'console-native-discovery';
  }
  if (normalizedId.includes('/src/features/design-dna/')) {
    return 'feature-design-dna';
  }
  if (normalizedId.includes('/src/features/quality-control/')) {
    return 'feature-quality-control';
  }
  if (normalizedId.includes('/src/features/export/')) {
    return 'feature-export';
  }
  if (normalizedId.includes('/src/features/settings/')) {
    return 'feature-settings';
  }
  if (normalizedId.includes('/src/features/issue-planner/')) {
    return 'feature-issue-planner';
  }
  if (normalizedId.includes('/src/features/composer/')) {
    return 'feature-composer';
  }
  return undefined;
}

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': projectRoot,
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks: resolveManualChunk,
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
