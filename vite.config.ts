import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'src',
  base: './',
  plugins: [react()],
  // The licences of what is bundled go beside the installed app; electron-builder picks them up from here.
  build: { outDir: '../dist/renderer', emptyOutDir: true, target: 'chrome124', license: { fileName: 'licenses.md' } },
  server: { port: 5173, strictPort: true },
});
