import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { defaultMfNavService } from './api/_lib/mfNavService.js';

function finmanMfApiPlugin() {
  return {
    name: 'finman-mf-nav-api',
    configureServer(server) {
      server.middlewares.use('/api/mf', (req, res) => {
        defaultMfNavService.handleNodeRequest(req, res).catch((err) => {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal MF NAV error' }));
        });
      });
    }
  };
}

export default defineConfig({
  plugins: [react(), finmanMfApiPlugin()],
  base: './',
  build: { outDir: 'dist', sourcemap: false },
  server: { 
    port: 5173,
    proxy: {
      '/api/yahoo': {
        target: 'https://query1.finance.yahoo.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/yahoo/, ''),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': '*/*'
        }
      },
      '/api/yahoo2': {
        target: 'https://query2.finance.yahoo.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/yahoo2/, ''),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': '*/*'
        }
      }
    }
  },
});
