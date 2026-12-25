import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiPort = process.env.BALLNINJA_API_PORT ?? '8788';

export default defineConfig({
  root: 'frontend',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.BALLNINJA_WEB_PORT ?? '8787'),
    strictPort: true,
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
