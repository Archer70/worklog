import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src/web',
  build: { outDir: '../../dist', emptyOutDir: true },
  plugins: [react()],
  // yarn dev:server runs on the demo port
  server: { port: 5173, strictPort: true, proxy: { '/api': 'http://127.0.0.1:4401' } },
});
