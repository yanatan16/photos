import { fileURLToPath } from 'url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The admin page, which only the server in scripts/admin shows. It is built apart
// from the public site, so that none of it can end up in dist/.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('../.admin-dist', import.meta.url)),
    emptyOutDir: true,
  },
})
