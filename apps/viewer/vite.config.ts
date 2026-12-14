import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The built page ships inside the usepinpoint package, where `pinpoint view` serves it.
// `pnpm dev` shows the traces of a `pinpoint view --no-open` running beside it, at /<worktree>/.
export default defineConfig({
  plugins: [react()],
  build: { outDir: '../../packages/pinpoint/dist/viewer', emptyOutDir: true },
  server: { proxy: { '/api': 'http://127.0.0.1:4747' } },
})
