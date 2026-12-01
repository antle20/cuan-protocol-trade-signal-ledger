import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: '/cuan-protocol-trade-signal-ledger/',
  worker: {
    format: 'es',
  },
  server: {
    watch: {
      ignored: ['**/gotobi_usdjpy_mc_local/**', '**/*.xlsx'],
    },
  },
})
