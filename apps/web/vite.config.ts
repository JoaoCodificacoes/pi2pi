import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022' },
  server: {
    // local dev: worker runs on wrangler dev port
    proxy: {
      '/rooms': 'http://127.0.0.1:8991',
      '/r': { target: 'http://127.0.0.1:8991', ws: true },
    },
  },
});
