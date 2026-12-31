import { createLogger, defineConfig, type HttpProxy } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const BENIGN_PROXY_ERRORS = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ECONNABORTED']);
const BENIGN_PROXY_ERROR_RE = /\b(ECONNRESET|ECONNREFUSED|EPIPE|ECONNABORTED)\b/;

const baseLogger = createLogger();
const customLogger = {
  ...baseLogger,
  error(msg: string, options?: Parameters<typeof baseLogger.error>[1]) {
    const errText = options?.error ? String(options.error) : '';
    if (
      (msg.includes('ws proxy') || msg.includes('http proxy')) &&
      (BENIGN_PROXY_ERROR_RE.test(msg) || BENIGN_PROXY_ERROR_RE.test(errText))
    ) {
      return;
    }
    baseLogger.error(msg, options);
  },
};

function silenceBenignProxyErrors(proxy: HttpProxy.Server) {
  proxy.removeAllListeners('error');
  proxy.on('error', (err: NodeJS.ErrnoException, _req, res) => {
    if (err?.code && BENIGN_PROXY_ERRORS.has(err.code)) {
      if (res && 'writeHead' in res && typeof res.writeHead === 'function' && !res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Backend offline' }));
      }
      return;
    }
    console.error('[vite proxy]', err);
  });
  proxy.on('proxyReqWs', (_proxyReq, _req, socket) => {
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err?.code && BENIGN_PROXY_ERRORS.has(err.code)) return;
      console.error('[vite ws proxy]', err);
    });
  });
}

const API_TARGET = process.env.VITE_API_TARGET || 'http://127.0.0.1:48120';
const WS_TARGET = API_TARGET.replace(/^http/, 'ws');

export default defineConfig({
  customLogger,
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: API_TARGET,
        changeOrigin: true,
        configure: silenceBenignProxyErrors,
      },
      '/ws': {
        target: WS_TARGET,
        ws: true,
        configure: silenceBenignProxyErrors,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (
            id.includes('/node_modules/@tanstack/') ||
            id.includes('/node_modules/zustand/')
          ) {
            return 'vendor-query';
          }
          if (id.includes('/node_modules/@visx/')) {
            return 'vendor-visx';
          }
          if (id.includes('/node_modules/@capacitor/')) {
            return 'vendor-capacitor';
          }
          return undefined;
        },
      },
    },
  },
});
