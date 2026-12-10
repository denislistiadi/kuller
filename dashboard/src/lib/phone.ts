/** Mirrors `Dispatch.SendOtpRequest.to.pattern` in openapi.json. */
export const INDONESIAN_WA_PATTERN = /^\+628[1-9][0-9]{7,11}$/

/** Same pattern as an HTML `pattern` attribute (implicitly anchored). */
export const INDONESIAN_WA_HTML_PATTERN = '\+628[1-9][0-9]{7,11}'

/**
 * Best-effort normalisation of common Indonesian inputs to `+628…`:
 * `0812…`, `62812…`, `812…`, and spaces/dashes/dots/parentheses.
 */
export function normalizeIndonesianPhone(raw: string): string {
  const compact = raw.trim().replace(/[\s\-().]/g, '')
  if (compact.startsWith('+')) return compact
  if (compact.startsWith('62')) return `+${compact}`
  if (compact.startsWith('0')) return `+62${compact.slice(1)}`
  if (compact.startsWith('8')) return `+62${compact}`
  return compact
}
