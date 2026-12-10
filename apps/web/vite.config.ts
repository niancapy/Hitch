import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig(({ mode }) => {
  const target = loadEnv(mode, process.cwd()).VITE_DAEMON_URL || 'http://127.0.0.1:7421'
  return {
    // Shared also exports a Node-only hashing helper. Its crypto import has no side effects.
    build: {
      rollupOptions: { external: ['crypto'], treeshake: { moduleSideEffects: (id) => id !== 'crypto' } },
    },
    optimizeDeps: { include: ['@hitch/shared'] },
    plugins: [react(), tailwind()],
    server: { proxy: { '/api': target, '/health': target } },
  }
})
