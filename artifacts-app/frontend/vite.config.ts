import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

const OINK_THIRD_PARTY = path.resolve(__dirname, '../../oink-1.9/assets/third_party');
const VENDOR_DIRS = ['mermaid', 'echarts', 'infographic', 'markmap', 'plantuml'];

/**
 * Reuse the self-hosted diagram/chart engines already vendored in oink-1.9/assets/third_party/
 * so artifacts-app stays 100% aligned with the docs site without duplicating large binaries in git.
 */
function oinkVendorPlugin(): Plugin {
  const outDir = path.resolve(__dirname, '../internal/web/dist');

  return {
    name: 'oink-vendor-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url || '').split('?')[0];
        const prefix = '/artifacts/vendor/';
        if (!urlPath.startsWith(prefix)) return next();
        const rel = urlPath.slice(prefix.length);
        const [dir, ...rest] = rel.split('/');
        if (!VENDOR_DIRS.includes(dir) || rest.length !== 1 || !rest[0].endsWith('.js')) {
          return next();
        }
        const filePath = path.join(OINK_THIRD_PARTY, dir, rest[0]);
        if (!fs.existsSync(filePath)) return next();
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        fs.createReadStream(filePath).pipe(res);
      });
    },
    writeBundle() {
      for (const dir of VENDOR_DIRS) {
        const srcDir = path.join(OINK_THIRD_PARTY, dir);
        if (!fs.existsSync(srcDir)) {
          throw new Error(`Missing oink-1.9 vendor directory: ${srcDir}`);
        }
        const dstDir = path.join(outDir, 'vendor', dir);
        fs.mkdirSync(dstDir, { recursive: true });
        for (const entry of fs.readdirSync(srcDir)) {
          if (!entry.endsWith('.js')) continue;
          fs.copyFileSync(path.join(srcDir, entry), path.join(dstDir, entry));
        }
      }
    },
  };
}

export default defineConfig({
  base: '/artifacts/',
  plugins: [react(), oinkVendorPlugin()],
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
