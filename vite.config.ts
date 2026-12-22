import fs from 'node:fs';
import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function reloadEnvFile() {
  try {
    if (fs.existsSync('.env')) {
      const content = fs.readFileSync('.env', 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1);
          }
          process.env[key] = val;
        }
      }
    }
  } catch (_) {
    // Ignora se o ficheiro .env não existir
  }
}
reloadEnvFile();

function activitiesApiPlugin() {
  return {
    name: 'activities-api-plugin',
    configureServer(server: any) {
      server.watcher.on('change', (file: string) => {
        if (file.endsWith('.env')) {
          reloadEnvFile();
        }
      });
      server.middlewares.use(async (req: any, res: any, next: any) => {
        try {
          const url = new URL(req.url, 'http://localhost');
          if (
            url.pathname.startsWith('/api/shop/') ||
            url.pathname.startsWith('/api/admin/shop/') ||
            url.pathname === '/api/webhooks/ifthenpay'
          ) {
            const { handleShopApi } = await import('./server/shopApi.js');
            const handled = await handleShopApi(req, res, url.pathname, url.searchParams);
            if (handled !== false) return;
          }

          if (
            url.pathname.startsWith('/api/churrasco') ||
            url.pathname.startsWith('/api/admin/churrasco')
          ) {
            const { handleChurrascoApi } = await import('./server/churrascoApi.js');
            const handled = await handleChurrascoApi(req, res, url.pathname, url.searchParams);
            if (handled !== false) return;
          }

          if (
            url.pathname.startsWith('/api/activities') ||
            url.pathname.startsWith('/api/admin/') ||
            url.pathname.startsWith('/api/collaborators') ||
            url.pathname.startsWith('/api/jobs') ||
            url.pathname === '/api/config'
          ) {
            const { handleActivitiesApi } = await import('./server/api.js');
            const handled = await handleActivitiesApi(req, res, url.pathname);
            if (handled !== false) return;
          }
        } catch (e) {
          console.error('[API Middleware Error]:', e);
        }
        next();
      });
    },
  };
}

const VENDOR_CHUNKS: Record<string, string> = {
  react: 'react',
  'react-dom': 'react',
  'react-router': 'react',
  'react-router-dom': 'react',
  scheduler: 'react',
  'lucide-react': 'icons',
  'qr-code-styling': 'qr',
  jszip: 'qr',
  'canvas-confetti': 'qr',
};

export default defineConfig({
  publicDir: 'public',
  server: {
    port: 3000,
    host: '0.0.0.0',
  },
  plugins: [react(), activitiesApiPlugin()],
  build: {
    outDir: 'build',
    rolldownOptions: {
      output: {
        // Vite 8 (Rolldown) só aceita manualChunks como função.
        manualChunks(id: string) {
          const pkg = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id)?.[1];
          if (!pkg) return undefined;
          return VENDOR_CHUNKS[pkg];
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
});
