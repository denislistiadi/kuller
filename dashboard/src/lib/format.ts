const dateTimeFormat = new Intl.DateTimeFormat('id-ID', {
  dateStyle: 'medium',
  timeStyle: 'medium',
})

const numberFormat = new Intl.NumberFormat('id-ID')

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : dateTimeFormat.format(date)
}

export function formatNumber(value: number): string {
  return numberFormat.format(value)
}

export function formatMs(value: number): string {
  if (value < 1000) return `${value} ms`
  const seconds = value / 1000
  return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`
}

/** Origin + path of a base URL, without credentials or query. */
export function displayHost(baseUrl: string): string {
  try {
    const url = new URL(baseUrl)
    return url.host
  } catch {
    return baseUrl
  }
}

const compactDateTimeFormat = new Intl.DateTimeFormat('id-ID', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

/** `10 Des 14.03.27` — for dense table cells. */
export function formatCompactDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : compactDateTimeFormat.format(date)
}

/** `9f1c2ab4…7e21` for long ids; short ids are returned unchanged. */
export function shortId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`
}
