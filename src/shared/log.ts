/**
 * PII-safe structured logger.
 *
 * Every log line is one JSON object. Sensitive keys are redacted recursively,
 * regardless of casing, before the object reaches `console.*`.
 */

export const REDACTED_VALUE = '[REDACTED]'
const CIRCULAR_VALUE = '[Circular]'
const UNSERIALIZABLE_VALUE = '[Unserializable]'

const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'xapikey',
  'apikey',
  'cookie',
  'otp',
  'otpcode',
  'verificationcode',
  'code',
  'password',
  'token',
  'secret',
  'phone',
  'to',
  'recipient',
  'credential',
  'credentials',
])

const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'otp',
  'password',
  'token',
  'secret',
  'phone',
  'credential',
  'credentials',
])

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogFields = Record<string, unknown>

export interface Logger {
  debug(msg: string, fields?: LogFields): void
  info(msg: string, fields?: LogFields): void
  warn(msg: string, fields?: LogFields): void
  error(msg: string, fields?: LogFields): void
  /** Returns a logger with additional bound fields. */
  child(fields: LogFields): Logger
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0)
}

function isSensitiveKey(key: string): boolean {
  if (SENSITIVE_KEYS.has(normalizeKey(key))) return true
  return splitKeyWords(key).some((word) => SENSITIVE_WORDS.has(word))
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null

  const valueType = typeof value
  if (valueType === 'bigint') return (value as bigint).toString()
  if (valueType === 'function' || valueType === 'symbol') return UNSERIALIZABLE_VALUE
  if (valueType !== 'object') return value

  const object = value as object

  if (seen.has(object)) return CIRCULAR_VALUE
  if (object instanceof Date) return object.toISOString()

  seen.add(object)

  let redacted: unknown
  try {
    if (object instanceof Error) {
      redacted = redactRecord(
        {
          name: object.name,
          message: object.message,
          stack: object.stack,
          cause: object.cause,
        },
        seen,
      )
    } else if (Array.isArray(object)) {
      redacted = object.map((item) => redactValue(item, seen))
    } else if (object instanceof Map) {
      redacted = Array.from(object.entries(), ([key, item]) => {
        const keyStr = typeof key === 'string' ? key : String(key)
        return {
          key: keyStr,
          value: isSensitiveKey(keyStr) ? REDACTED_VALUE : redactValue(item, seen),
        }
      })
    } else if (object instanceof Set) {
      redacted = Array.from(object.values(), (item) => redactValue(item, seen))
    } else {
      redacted = redactRecord(object as Record<string, unknown>, seen)
    }
  } finally {
    seen.delete(object)
  }

  return redacted
}

function redactRecord(record: Record<string, unknown>, seen: WeakSet<object>): LogFields {
  const output: LogFields = {}
  for (const [key, value] of Object.entries(record)) {
    output[key] = isSensitiveKey(key) ? REDACTED_VALUE : redactValue(value, seen)
  }
  return output
}

/**
 * Deep-redact sensitive fields from a log payload without mutating it.
 * Sensitive keys are matched case-insensitively and across `snake_case`,
 * `kebab-case` and `camelCase` spellings.
 */
export function redactLogFields(fields: LogFields): LogFields {
  const seen = new WeakSet<object>()
  seen.add(fields)
  try {
    return redactRecord(fields, seen)
  } finally {
    seen.delete(fields)
  }
}

function serializeRecord(record: LogFields): string {
  try {
    return JSON.stringify(redactLogFields(record))
  } catch {
    // Logging must never break a request. Fall back to the safe scalar fields.
    return JSON.stringify({
      level: record['level'],
      msg: record['msg'],
      log_serialization_error: true,
    })
  }
}

/**
 * Mask an Indonesian E.164 phone number for display:
 * `+628123456789` -> `+62812****789`.
 *
 * Short or malformed values are fully masked instead of partially exposed.
 */
export function maskPhone(phone: string): string {
  const trimmed = phone.trim()
  if (trimmed.length === 0) return ''

  const hasPlusPrefix = trimmed.startsWith('+')
  const prefix = hasPlusPrefix ? '+' : ''
  const digits = trimmed.replace(/\D/g, '')

  if (digits.length === 0) return REDACTED_VALUE
  if (digits.length < 7) return `${prefix}${'*'.repeat(digits.length)}`

  const visiblePrefixLength = digits.length >= 9 ? 5 : Math.max(1, digits.length - 5)
  const visibleSuffixLength = digits.length >= 9 ? 3 : 2
  const head = digits.slice(0, visiblePrefixLength)
  const tail = digits.slice(-visibleSuffixLength)
  const hiddenLength = Math.max(1, digits.length - visiblePrefixLength - visibleSuffixLength)

  return `${prefix}${head}${'*'.repeat(hiddenLength)}${tail}`
}

export function createLogger(baseFields: LogFields = {}): Logger {
  const boundFields: LogFields = { ...baseFields }

  const write = (level: LogLevel, msg: string, fields?: LogFields): void => {
    const record: LogFields = {
      ...boundFields,
      ...fields,
      level,
      msg,
    }
    console[level](serializeRecord(record))
  }

  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    child: (fields) => createLogger({ ...boundFields, ...fields }),
  }
}
