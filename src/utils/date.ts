import type { MilestoneProximity } from '../types'

export const DEFAULT_DATE_LOCALE = 'en-US'
export const MIN_DIARY_YEAR = 1
export const MAX_DIARY_YEAR = 9999

export function todayYmd(): string {
  const d = new Date()
  return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate())
}

export function dateFromHash(): string | null {
  const hash = typeof window === 'undefined' ? '' : window.location.hash.slice(1)
  return parseYmd(hash) ? hash : null
}

export function initialDiaryDate(): string {
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('shortcut') === 'today') return todayYmd()
  return dateFromHash() ?? todayYmd()
}

export function yesterdayYmd(): string {
  return shiftDate(todayYmd(), -1)
}

export function ymd(year: number, month1to12: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month1to12).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function civilDate(y: number, m: number, d: number): Date {
  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(y, m - 1, d)
  return date
}

export function shiftDate(date: string, days: number): string {
  const p = parseYmd(date) ?? parseYmd(todayYmd())!
  const d = civilDate(p.y, p.m, p.d)
  d.setUTCDate(d.getUTCDate() + days)
  const year = d.getUTCFullYear()
  if (year < MIN_DIARY_YEAR) return ymd(MIN_DIARY_YEAR, 1, 1)
  if (year > MAX_DIARY_YEAR) return ymd(MAX_DIARY_YEAR, 12, 31)
  return ymd(year, d.getUTCMonth() + 1, d.getUTCDate())
}

export function parseYmd(s: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!match) return null
  const y = Number(match[1])
  if (y < MIN_DIARY_YEAR) return null
  const m = Number(match[2])
  const d = Number(match[3])
  const date = civilDate(y, m, d)
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null
  return { y, m, d }
}

/** Represent a civil date at midnight UTC; use UTC getters when inspecting it. */
export function dateFromYmd(s: string): Date | null {
  const parts = parseYmd(s)
  return parts ? civilDate(parts.y, parts.m, parts.d) : null
}

export function weekdayLabel(date: string, locale = DEFAULT_DATE_LOCALE): string {
  const d = dateFromYmd(date)
  if (!d) return ''

  return d.toLocaleDateString(locale, { weekday: 'short', timeZone: 'UTC' })
}

function isSameYear(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
}

export interface DiaryDateParts {
  year: string | null // "2025年" / "2025", null when omitted
  monthDay: string // "6月2日" / "June 2"
  yearFirst: boolean // ja=true, en=false
}

/**
 * Split a diary date into year / month-day segments so the header can flex-wrap
 * them (e.g. drop the year to its own line on narrow screens) instead of clipping.
 * Each Intl sub-format yields the locale-correct piece, so no literal parsing is needed.
 */
export function diaryDateParts(date: string, locale = DEFAULT_DATE_LOCALE, omitCurrentYear = false): DiaryDateParts {
  const d = dateFromYmd(date)
  if (!d) return { year: null, monthDay: date, yearFirst: false }

  const monthDay = new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(d)
  const showYear = !(omitCurrentYear && d.getUTCFullYear() === new Date().getFullYear())
  if (!showYear) return { year: null, monthDay, yearFirst: false }

  const year = new Intl.DateTimeFormat(locale, { year: 'numeric', timeZone: 'UTC' }).format(d)
  const parts = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).formatToParts(d)
  const yi = parts.findIndex(p => p.type === 'year')
  const mi = parts.findIndex(p => p.type === 'month')
  return { year, monthDay, yearFirst: yi < mi }
}

export function diaryDateLabel(date: string, includeYear = true, month: 'long' | 'short' = 'long', locale = DEFAULT_DATE_LOCALE, omitCurrentYear = false, includeWeekday = false): string {
  const d = dateFromYmd(date)
  if (!d) return date

  const showYear = includeYear && !(omitCurrentYear && d.getUTCFullYear() === new Date().getFullYear())
  return d.toLocaleDateString(locale, {
    month,
    day: 'numeric',
    timeZone: 'UTC',
    ...(showYear ? { year: 'numeric' as const } : {}),
    ...(includeWeekday ? { weekday: 'short' as const } : {}),
  })
}

/**
 * From a list of YYYY-MM-DD dates, return those falling on the same month/day
 * as `today` but in an earlier year, sorted most-recent year first.
 */
export function sameMonthDayInPastYears(dates: string[], today: string = todayYmd()): string[] {
  const ref = parseYmd(today)
  if (!ref) return []
  return dates
    .map(parseYmd)
    .filter((p): p is { y: number; m: number; d: number } => p !== null && p.m === ref.m && p.d === ref.d && p.y < ref.y)
    .sort((a, b) => b.y - a.y)
    .map(p => ymd(p.y, p.m, p.d))
}

/**
 * Find the entry date closest to `target` (YYYY-MM-DD), within `maxDistanceDays`.
 * Returns null if no entry falls inside the window.
 */
export function nearestWithDistance(dates: string[], target: string, maxDistanceDays: number): { date: string; distance: number } | null {
  const t = dateFromYmd(target)
  if (!t) return null
  let best: string | null = null
  let bestDist = Infinity
  for (const d of dates) {
    const dd = dateFromYmd(d)
    if (!dd) continue
    const dist = Math.abs(Math.round((dd.getTime() - t.getTime()) / 86_400_000))
    if (dist > maxDistanceDays) continue
    // On a tie, prefer the earlier (past) date so a "while ago" look-back
    // never jumps to a future entry.
    if (dist < bestDist || (dist === bestDist && best !== null && d.localeCompare(best) < 0)) {
      bestDist = dist
      best = d
    }
  }
  return best !== null ? { date: best, distance: bestDist } : null
}

export function nearestEntryWithin(dates: string[], target: string, maxDistanceDays: number): string | null {
  return nearestWithDistance(dates, target, maxDistanceDays)?.date ?? null
}

export function milestoneProximity(
  entryDate: string,
  milestoneDate: string,
  id: string,
  label: string,
  emoji?: string,
  recurring?: boolean,
  yearUnknown = false,
): MilestoneProximity | null {
  const entry = parseYmd(entryDate)
  const milestone = parseYmd(milestoneDate)
  if (!entry || !milestone) return null

  const entryDay = civilDate(entry.y, entry.m, entry.d).getTime()
  let occurrence = milestoneDate
  let year = milestone.y
  let distance = Math.round((civilDate(year, milestone.m, milestone.d).getTime() - entryDay) / 86_400_000)

  if (recurring !== false) {
    // Feb 29 can span eight years across a non-leap century. Prefer the past on ties.
    const radius = milestone.m === 2 && milestone.d === 29 ? 8 : 1
    const first = Math.max(yearUnknown ? MIN_DIARY_YEAR : milestone.y, entry.y - radius)
    const last = Math.min(MAX_DIARY_YEAR, entry.y + radius)
    for (let y = first; y <= last; y++) {
      const candidate = civilDate(y, milestone.m, milestone.d)
      if (candidate.getUTCDate() !== milestone.d) continue
      const delta = Math.round((candidate.getTime() - entryDay) / 86_400_000)
      if (Math.abs(delta) < Math.abs(distance) || (Math.abs(delta) === Math.abs(distance) && delta < distance)) {
        distance = delta
        year = y
        occurrence = ymd(y, milestone.m, milestone.d)
      }
    }
  }
  const nthYear = recurring !== false && !yearUnknown && year > milestone.y ? year - milestone.y : undefined
  return { id, label, date: occurrence, distance, emoji, recurring, nthYear }
}

export function milestonesNearEntry(
  entryDate: string,
  milestones: ReadonlyArray<{ id: string; label: string; date: string; emoji?: string; recurring?: boolean; yearUnknown?: boolean }>,
  maxDistanceDays?: number,
): MilestoneProximity[] {
  const results: MilestoneProximity[] = []
  for (const a of milestones) {
    const prox = milestoneProximity(entryDate, a.date, a.id, a.label, a.emoji, a.recurring, a.yearUnknown)
    if (prox && (maxDistanceDays === undefined || Math.abs(prox.distance) <= maxDistanceDays)) {
      results.push(prox)
    }
  }
  results.sort((a, b) => a.date.localeCompare(b.date))
  return results
}

function mondayStart(date: Date): Date {
  const d = new Date(date)
  const offset = (d.getUTCDay() + 6) % 7 // Monday = 0
  d.setUTCDate(d.getUTCDate() - offset)
  return d
}

function latestParsed(dates: string[]): string | null {
  let latest: string | null = null
  for (const d of dates) {
    if (!parseYmd(d)) continue
    if (latest === null || d.localeCompare(latest) > 0) latest = d
  }
  return latest
}

/**
 * Number of consecutive ISO weeks (Monday-based) with at least one entry,
 * counting back from the most recent entry's week.
 */
export function consecutiveWeekStreak(dates: string[]): number {
  const latest = latestParsed(dates)
  if (!latest) return 0

  const weekKeys = new Set<string>()
  for (const d of dates) {
    const dd = dateFromYmd(d)
    if (!dd) continue
    const m = mondayStart(dd)
    weekKeys.add(ymd(m.getUTCFullYear(), m.getUTCMonth() + 1, m.getUTCDate()))
  }

  const cursor = mondayStart(dateFromYmd(latest)!)
  let streak = 0
  for (;;) {
    const key = ymd(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, cursor.getUTCDate())
    if (!weekKeys.has(key)) break
    streak += 1
    cursor.setUTCDate(cursor.getUTCDate() - 7)
  }
  return streak
}

/**
 * Number of consecutive calendar months with at least one entry,
 * counting back from the most recent entry's month.
 */
export function consecutiveMonthStreak(dates: string[]): number {
  const latest = latestParsed(dates)
  if (!latest) return 0

  const monthKeys = new Set<string>()
  for (const d of dates) {
    const p = parseYmd(d)
    if (p) monthKeys.add(`${p.y}-${String(p.m).padStart(2, '0')}`)
  }

  let { y, m } = parseYmd(latest)!
  let streak = 0
  for (;;) {
    if (!monthKeys.has(`${y}-${String(m).padStart(2, '0')}`)) break
    streak += 1
    m -= 1
    if (m === 0) { m = 12; y -= 1 }
  }
  return streak
}

export function daysInMonth(year: number, month1to12: number): number {
  return civilDate(year, month1to12 + 1, 0).getUTCDate()
}

export function addMonths(year: number, month1to12: number, delta: number): { year: number; month: number } {
  const total = month1to12 - 1 + delta
  const y = year + Math.floor(total / 12)
  const m = ((total % 12) + 12) % 12 + 1
  return { year: y, month: m }
}

/**
 * Format an ISO datetime for revision history display.
 * Uses local day boundaries to avoid timezone edge cases.
 */
export function formatRevisionTime(iso: string, locale = DEFAULT_DATE_LOCALE, labels: { today: string; yesterday: string }): string {
  const d = new Date(iso)
  const now = new Date()

  // Local day boundaries (00:00:00 local time)
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterdayStart = new Date(todayStart)
  yesterdayStart.setDate(yesterdayStart.getDate() - 1)
  const dDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate())

  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })

  if (dDayStart.getTime() === todayStart.getTime()) return `${labels.today} ${time}`
  if (dDayStart.getTime() === yesterdayStart.getTime()) return `${labels.yesterday} ${time}`
  if (isSameYear(d, now)) {
    const date = d.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
    return `${date}, ${time}`
  }
  const date = d.toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' })
  return `${date}, ${time}`
}

/**
 * Find up to `count` closest YYYY-MM-DD entry dates strictly before (`prev`) or
 * after (`next`) `currentDate`, ordered closest-first.
 */
export function findAdjacentEntryDates(
  dates: Iterable<string>,
  currentDate: string,
  direction: 'prev' | 'next',
  count: number,
): string[] {
  const limit = Math.floor(count)
  if (!Number.isFinite(limit) || limit <= 0) return []
  const result: string[] = []
  const isCloser = direction === 'prev'
    ? (a: string, b: string) => a > b
    : (a: string, b: string) => a < b

  for (const d of dates) {
    if (direction === 'prev' ? d >= currentDate : d <= currentDate) continue
    if (result.includes(d)) continue
    if (result.length < limit || isCloser(d, result[result.length - 1])) {
      let idx = result.length
      while (idx > 0 && isCloser(d, result[idx - 1])) idx--
      result.splice(idx, 0, d)
      if (result.length > limit) result.length = limit
    }
  }
  return result
}

/**
 * Find the closest YYYY-MM-DD entry date strictly before (`prev`) or after (`next`)
 * `currentDate`, or `null` if none exists.
 */
export function findAdjacentEntryDate(
  dates: Iterable<string>,
  currentDate: string,
  direction: 'prev' | 'next',
): string | null {
  return findAdjacentEntryDates(dates, currentDate, direction, 1)[0] ?? null
}
