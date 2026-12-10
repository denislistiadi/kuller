import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

// Static SPA for Cloudflare Pages: `npm run build` → `dist/`.
// `public/_headers` is copied verbatim into `dist/`. SPA routing relies on the
// Pages built-in fallback, which requires that `dist/` has NO top-level
// `404.html` (and no `_redirects` `/* /index.html 200`, which Pages rejects as
// an infinite loop). See README.md.
export default defineConfig({
  plugins: [vue(), tailwindcss()],
  server: {
    // Must stay listed in the Worker's ALLOWED_ORIGINS (wrangler.jsonc).
    port: 5173,
    strictPort: true,
  },
  preview: {
    port: 4173,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
})
