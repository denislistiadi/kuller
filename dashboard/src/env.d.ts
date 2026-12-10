/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * Optional public override for the "Production" preset on the Connect page.
   * Never put secrets in `VITE_*`: they are inlined into the public bundle.
   */
  readonly VITE_PROD_API_BASE_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
