import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  base: '/artifacts/',
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, '../internal/web/dist'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5175,
    proxy: {
      '/artifacts/api': 'http://127.0.0.1:8791',
      '/artifacts/raw': 'http://127.0.0.1:8791',
    },
  },
});
