/**
 * `sessionStorage` helpers. Every key is namespaced with `STORAGE_PREFIX` so a
 * disconnect can wipe all dashboard state for the tab in one call. Storage can
 * throw (quota, privacy mode); failures degrade to in-memory state only.
 */
export const STORAGE_PREFIX = 'kuller.dashboard.'

export function readSession<T>(
  key: string,
  parse: (value: unknown) => T | null,
): T | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_PREFIX + key)
    if (raw === null) return null
    return parse(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

export function writeSession(key: string, value: unknown): void {
  try {
    window.sessionStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value))
  } catch {
    // Non-fatal: state simply does not survive a reload.
  }
}

export function removeSession(key: string): void {
  try {
    window.sessionStorage.removeItem(STORAGE_PREFIX + key)
  } catch {
    // ignore
  }
}

/** Remove every dashboard key from this tab's `sessionStorage`. */
export function clearSessionNamespace(): void {
  try {
    const keys: string[] = []
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index)
      if (key !== null && key.startsWith(STORAGE_PREFIX)) keys.push(key)
    }
    for (const key of keys) window.sessionStorage.removeItem(key)
  } catch {
    // ignore
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
