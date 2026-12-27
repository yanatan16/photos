import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  // The empty prefix also reads names without VITE_. They stay in this file:
  // nothing here is passed to the bundle.
  const { PHOTOS_PUBLIC_URL } = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [react()],
    base: '/',
    // In production the list is served beside the site; in dev, borrow the live one.
    // Builds (CI has no .env) work without the variable.
    server: {
      proxy: PHOTOS_PUBLIC_URL
        ? { '/data': { target: PHOTOS_PUBLIC_URL, changeOrigin: true } }
        : undefined,
    },
    build: {
      outDir: 'dist',
      assetsDir: 'assets',
      sourcemap: false,
      rollupOptions: {
        input: ['index.html', 'client.html'],
        output: {
          manualChunks: undefined,
        },
      },
    },
  }
})
