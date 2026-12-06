import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  root: 'src/renderer',
  base: './',
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/renderer/index.html'),
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/monaco-editor') || id.includes('node_modules/@monaco-editor')) {
            return 'monaco';
          }
          if (id.includes('node_modules/@xterm') || id.includes('node_modules/xterm')) {
            return 'xterm';
          }
          if (
            id.includes('node_modules/react-syntax-highlighter') ||
            id.includes('node_modules/refractor') ||
            id.includes('node_modules/prismjs')
          ) {
            return 'syntax-highlighter';
          }
          if (
            id.includes('node_modules/react/') ||
            id.includes('node_modules/react-dom/') ||
            id.includes('node_modules/scheduler/') ||
            id.includes('node_modules/zustand/')
          ) {
            return 'react-vendor';
          }
          return undefined;
        },
      },
    }
  },
  server: {
    port: 5173
  }
});
