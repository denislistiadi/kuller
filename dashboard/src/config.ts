/** Public, non-secret dashboard configuration. API keys never live here. */

const DEFAULT_PRODUCTION_BASE_URL = 'https://kuller-api.denislistiadi24.workers.dev'

export interface ApiPreset {
  readonly id: 'local' | 'production'
  readonly label: string
  readonly baseUrl: string
}

const productionOverride = import.meta.env.VITE_PROD_API_BASE_URL?.trim()

export const API_PRESETS: readonly ApiPreset[] = [
  { id: 'local', label: 'Local', baseUrl: 'http://localhost:8787' },
  {
    id: 'production',
    label: 'Production',
    baseUrl:
      productionOverride !== undefined && productionOverride.length > 0
        ? productionOverride
        : DEFAULT_PRODUCTION_BASE_URL,
  },
]
