import { memo, useCallback, useEffect, useState, useRef, useMemo, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { ChevronDown } from 'lucide-react'

import { todayYmd, ymd, daysInMonth as daysInMonthUtil, parseYmd, dateFromYmd, MIN_DIARY_YEAR, MAX_DIARY_YEAR } from '../utils/date'
import { useI18n } from '../i18n'
import { useHolidays } from '../hooks/useHolidays'
import { useLatestRef } from '../hooks/useEvent'
import { rubberBandOffset, useSwipeNav, type SwipeDragState } from '../hooks/useSwipeNav'
import { haptics } from '../utils/haptics'
import { getHolidayDisplayName, type HolidayCountry } from '../utils/holidays'
import type { Milestone } from '../types'

interface Props {
  dates: Set<string>
  entryLengths?: ReadonlyMap<string, number>
  selectedDate: string
  onSelect: (date: string) => void
  onPrefetch?: (date: string) => void
  onMonthChange?: (year: number, month: number) => void
  holidayCountry?: HolidayCountry
  milestones?: Milestone[]
  conflictedDates?: Set<string>
}

interface MonthYearPickerProps {
  year: number
  month: number
  yearOptions: number[]
  months: string[]
  dates: Set<string>
  entryMonths: Set<string>
  onSelect: (year: number, month: number) => void
  onOpenChange?: (open: boolean) => void
}

const YEARS_PER_PAGE = 12

function MonthYearPicker({ year, month, yearOptions, months, dates, entryMonths, onSelect, onOpenChange }: MonthYearPickerProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [pickerYear, setPickerYear] = useState(year)
  const [view, setView] = useState<'months' | 'years'>('months')

  const entryYears = useMemo(() => {
    const s = new Set<string>()
    for (const d of dates) s.add(d.slice(0, 4))
    return s
  }, [dates])
  const ref = useRef<HTMLDivElement>(null)
  const [yearDir, setYearDir] = useState(0)

  const minYear = yearOptions[0]
  const maxYear = yearOptions[yearOptions.length - 1]
  const [pageStart, setPageStart] = useState(minYear)
  const lastPageStart = minYear + Math.floor((maxYear - minYear) / YEARS_PER_PAGE) * YEARS_PER_PAGE

  useEffect(() => { setPickerYear(year) }, [year])
  useEffect(() => { onOpenChange?.(open) }, [open, onOpenChange])

  useEffect(() => {
    if (!open) { setView('months'); return }
    const onPointer = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const openYears = () => {
    setPageStart(pickerYear - ((pickerYear - minYear) % YEARS_PER_PAGE))
    setView('years')
  }
  const pageYears = Array.from({ length: YEARS_PER_PAGE }, (_, i) => pageStart + i)
    .filter(y => y >= minYear && y <= maxYear)
  const navPrev = () => {
    setYearDir(-1)
    if (view === 'years') setPageStart(s => Math.max(s - YEARS_PER_PAGE, minYear))
    else setPickerYear(y => Math.max(y - 1, minYear))
  }
  const navNext = () => {
    setYearDir(1)
    if (view === 'years') setPageStart(s => Math.min(s + YEARS_PER_PAGE, lastPageStart))
    else setPickerYear(y => Math.min(y + 1, maxYear))
  }
  const prevDisabled = view === 'years' ? pageStart <= minYear : pickerYear <= minYear
  const nextDisabled = view === 'years' ? pageStart >= lastPageStart : pickerYear >= maxYear

  useSwipeNav(ref, {
    onSwipeLeft: () => {
      if (nextDisabled) return
      navNext()
      haptics.tap()
    },
    onSwipeRight: () => {
      if (prevDisabled) return
      navPrev()
      haptics.tap()
    },
    disabled: !open,
  })

  return (
    <div className="mypicker" ref={ref}>
      <button
        type="button"
        className="mypicker-trigger"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-haspopup="listbox"
      >
        {t.calendar.monthYearLabel(year, months[month])}
        <ChevronDown size={11} className={`mypicker-chevron${open ? ' open' : ''}`} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="mypicker-popup"
            initial={{ opacity: 0, y: -6, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 460, damping: 34 }}
            style={{ transformOrigin: 'top center' }}
          >
            <div className="mypicker-year-nav">
              <button
                type="button"
                onClick={navPrev}
                disabled={prevDisabled}
                aria-label={view === 'years' ? t.calendar.previousYears : t.calendar.previousYear}
              >‹</button>
              <div className="mypicker-year-label-wrap">
                <AnimatePresence custom={yearDir} initial={false}>
                  <motion.button
                    key={view === 'years' ? `page-${pageStart}` : pickerYear}
                    type="button"
                    className="mypicker-year-label"
                    onClick={() => (view === 'years' ? setView('months') : openYears())}
                    aria-label={view === 'years' ? t.calendar.backToMonthSelection : t.calendar.selectYear}
                    custom={yearDir}
                    variants={yearPickerVariants}
                    initial="enter"
                    animate="center"
                    exit="exit"
                    transition={{ duration: 0.13, ease: 'easeOut' }}
                  >
                    {view === 'years'
                      ? `${pageYears[0]}–${pageYears[pageYears.length - 1]}`
                      : pickerYear}
                  </motion.button>
                </AnimatePresence>
              </div>
              <button
                type="button"
                onClick={navNext}
                disabled={nextDisabled}
                aria-label={view === 'years' ? t.calendar.nextYears : t.calendar.nextYear}
              >›</button>
            </div>
            <div className="mypicker-grid-wrap">
              <AnimatePresence custom={yearDir} initial={false}>
              {view === 'years' ? (
                <motion.div
                  key={`years-${pageStart}`}
                  className="mypicker-years"
                  custom={yearDir}
                  variants={yearPickerVariants}
                  initial="enter"
                  animate="center"
                  exit="exit"
                  transition={{ duration: 0.13, ease: 'easeOut' }}
                >
                  {pageYears.map(y => {
                    const hasEntry = entryYears.has(ymd(y, 1, 1).slice(0, 4))
                    return (
                      <button
                        key={y}
                        type="button"
                        className={`mypicker-year-btn${y === pickerYear ? ' active' : ''}`}
                        onClick={() => { setYearDir(0); setPickerYear(y); setView('months') }}
                      >
                        {y}
                        <span className={`mypicker-dot${hasEntry ? ' visible' : ''}`} aria-hidden="true" />
                      </button>
                    )
                  })}
                </motion.div>
              ) : (
                <motion.div
                  key={pickerYear}
                  className="mypicker-months"
                  custom={yearDir}
                  variants={yearPickerVariants}
                  initial="enter"
                  animate="center"
                  exit="exit"
                  transition={{ duration: 0.13, ease: 'easeOut' }}
                >
                  {months.map((name, i) => {
                    const hasEntry = entryMonths.has(ymd(pickerYear, i + 1, 1).slice(0, 7))
                    return (
                      <button
                        key={name}
                        type="button"
                        className={`mypicker-month-btn${i === month && pickerYear === year ? ' active' : ''}`}
                        onClick={() => { haptics.tap(); onSelect(pickerYear, i); setOpen(false) }}
                      >
                        {t.calendar.shortMonth(name)}
                        <span className={`mypicker-dot${hasEntry ? ' visible' : ''}`} aria-hidden="true" />
                      </button>
                    )
                  })}
                </motion.div>
              )}
              </AnimatePresence>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

const yearPickerVariants = {
  enter: (dir: number) => ({ x: dir * 16, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (dir: number) => ({ x: dir * -16, opacity: 0 }),
}

const gridVariants = {
  enter: (dir: number) => ({ x: dir * 24, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (dir: number) => ({ x: dir * -24, opacity: 0 }),
}

export const CalendarView = memo(function CalendarView({ dates, entryLengths, selectedDate, onSelect, onPrefetch, onMonthChange, holidayCountry = 'off', milestones = [], conflictedDates }: Props) {
  const { t, language } = useI18n()
  const reducedMotion = useReducedMotion()
  const [todayStr, setTodayStr] = useState(todayYmd)
  const todayRef = useLatestRef(todayStr)
  const directionRef = useRef(0)
  const navRef = useRef<HTMLDivElement>(null)
  const gridWrapRef = useRef<HTMLDivElement>(null)
  const swipeTrackCleanupRef = useRef<number | null>(null)
  const swipeProgressRef = useRef(0)
  const swipePeekRef = useRef<HTMLDivElement>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [swipePeek, setSwipePeek] = useState<{ direction: 'left' | 'right'; reached: boolean } | null>(null)

  useEffect(() => {
    const tick = () => {
      const next = todayYmd()
      if (next !== todayRef.current) {
        todayRef.current = next
        setTodayStr(next)
      }
    }
    const id = setInterval(tick, 60_000)
    return () => clearInterval(id)
  }, [])

  const todayParsed = parseYmd(todayStr)
  const selectedParsed = parseYmd(selectedDate)
  const todayYear = todayParsed?.y ?? MIN_DIARY_YEAR
  const [year, setYear] = useState(selectedParsed?.y ?? todayYear)
  const [month, setMonth] = useState((selectedParsed?.m ?? todayParsed?.m ?? 1) - 1)
  const yearMonthRef = useLatestRef({ year, month })

  const setDirectionFor = (newY: number, newM: number) => {
    const { year: curY, month: curM } = yearMonthRef.current
    const cur = curY * 12 + curM
    const tgt = newY * 12 + newM
    directionRef.current = tgt > cur ? 1 : tgt < cur ? -1 : 0
  }

  useEffect(() => {
    if (!selectedParsed) return
    setDirectionFor(selectedParsed.y, selectedParsed.m - 1)
    setYear(selectedParsed.y)
    setMonth(selectedParsed.m - 1)
  }, [selectedParsed?.y, selectedParsed?.m])

  // Notify the parent whenever the displayed month changes so it can warm the
  // entries in view before the user taps one.
  const onMonthChangeRef = useLatestRef(onMonthChange)
  useEffect(() => {
    onMonthChangeRef.current?.(year, month)
  }, [year, month])

  const yearHolidays = useHolidays(holidayCountry, year)

  // Milestones that fall on a day in the current month. We match by month+day,
  // ignoring the milestone's year, so a yearly milestone appears every year.
  const monthMilestones = useMemo(() => {
    const map = new Map<number, Milestone[]>()
    for (const a of milestones) {
      if (a.showBadge === false) continue
      if (a.recurring === false && Number(a.date.slice(0, 4)) !== year) continue
      const parts = a.date.match(/^\d{4}-(\d{2})-(\d{2})$/)
      if (!parts) continue
      const aMonth = Number(parts[1]) - 1  // 0-indexed to match `month` state
      const aDay = Number(parts[2])
      if (aMonth === month) {
        const list = map.get(aDay) || []
        list.push(a)
        map.set(aDay, list)
      }
    }
    return map
  }, [milestones, month, year])

  const firstDay = dateFromYmd(ymd(year, month + 1, 1))!.getUTCDay()
  const daysInMonth = daysInMonthUtil(year, month + 1)
  const atFirstMonth = year === MIN_DIARY_YEAR && month === 0
  const atLastMonth = year === MAX_DIARY_YEAR && month === 11
  const entryDates = [...dates]
    .filter(date => parseYmd(date))
    .sort((a, b) => a.localeCompare(b))
  const yearOptions = (() => {
    const entryYears = entryDates
      .map(date => parseYmd(date)?.y)
      .filter((entryYear): entryYear is number => entryYear !== undefined)
    const minYear = Math.max(MIN_DIARY_YEAR, Math.min(todayYear - 100, selectedParsed?.y ?? todayYear, ...entryYears))
    const maxYear = Math.min(MAX_DIARY_YEAR, Math.max(todayYear + 10, selectedParsed?.y ?? todayYear, ...entryYears))

    return Array.from({ length: maxYear - minYear + 1 }, (_, index) => minYear + index)
  })()

  const entryMonths = useMemo(() => {
    const s = new Set<string>()
    for (const d of dates) s.add(d.slice(0, 7))
    return s
  }, [dates])

  const prev = useCallback(() => {
    const { year: curY, month: curM } = yearMonthRef.current
    if (curY === MIN_DIARY_YEAR && curM === 0) return
    directionRef.current = -1
    if (curM === 0) { setYear(y => y - 1); setMonth(11) }
    else setMonth(m => m - 1)
  }, [])
  const next = useCallback(() => {
    const { year: curY, month: curM } = yearMonthRef.current
    if (curY === MAX_DIARY_YEAR && curM === 11) return
    directionRef.current = 1
    if (curM === 11) { setYear(y => y + 1); setMonth(0) }
    else setMonth(m => m + 1)
  }, [])

  const handleSwipeDragMove = useCallback((state: SwipeDragState) => {
    if (swipeTrackCleanupRef.current) {
      window.clearTimeout(swipeTrackCleanupRef.current)
      swipeTrackCleanupRef.current = null
    }
    swipeProgressRef.current = state.progress
    const track = gridWrapRef.current
    if (track) {
      if (reducedMotion) {
        track.style.transition = ''
        track.style.transform = ''
      } else {
        track.style.transition = 'none'
        track.style.transform = `translate3d(${rubberBandOffset(state.dx, 28)}px, 0, 0)`
      }
    }
    swipePeekRef.current?.style.setProperty('--swipe-progress', String(state.progress))
    setSwipePeek(prevPeek =>
      prevPeek && prevPeek.direction === state.direction && prevPeek.reached === state.reached
        ? prevPeek
        : { direction: state.direction, reached: state.reached },
    )
  }, [reducedMotion])

  const handleSwipeDragEnd = useCallback(({ committed }: { committed: boolean }) => {
    // Vibrate on release, not at threshold crossing: a mid-drag tick is
    // masked by the moving finger, so fast swipes felt like no vibration.
    if (committed) {
      haptics.tap()
    }
    swipeProgressRef.current = 0
    setSwipePeek(null)
    const track = gridWrapRef.current
    if (!track) return
    if (reducedMotion) {
      track.style.transition = ''
      track.style.transform = ''
      return
    }
    track.style.transition = 'transform 220ms cubic-bezier(0.22, 0.72, 0.28, 1)'
    track.style.transform = 'translate3d(0, 0, 0)'
    if (swipeTrackCleanupRef.current) window.clearTimeout(swipeTrackCleanupRef.current)
    swipeTrackCleanupRef.current = window.setTimeout(() => {
      swipeTrackCleanupRef.current = null
      if (gridWrapRef.current) {
        gridWrapRef.current.style.transition = ''
        gridWrapRef.current.style.transform = ''
      }
    }, 240)
  }, [reducedMotion])

  useEffect(() => () => {
    if (swipeTrackCleanupRef.current) window.clearTimeout(swipeTrackCleanupRef.current)
  }, [])

  const swipeNavHandlers = useMemo(() => ({
    onSwipeLeft: next,
    onSwipeRight: prev,
    disabled: pickerOpen,
    onDragMove: handleSwipeDragMove,
    onDragEnd: handleSwipeDragEnd,
  }), [next, prev, pickerOpen, handleSwipeDragMove, handleSwipeDragEnd])

  useSwipeNav(gridWrapRef, swipeNavHandlers)
  useSwipeNav(navRef, swipeNavHandlers)

  const handleCalendarKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (pickerOpen || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.key === 'PageUp') {
      e.preventDefault()
      prev()
    } else if (e.key === 'PageDown') {
      e.preventDefault()
      next()
    }
  }
  const goToToday = () => {
    haptics.tap()
    if (todayParsed) {
      setDirectionFor(todayParsed.y, todayParsed.m - 1)
      setYear(todayParsed.y)
      setMonth(todayParsed.m - 1)
      onSelect(todayStr)
    }
  }

  const cells: (number | null)[] = [...Array(firstDay).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1)]
  while (cells.length < 42) cells.push(null)

  return (
    <div className="calendar" onKeyDown={handleCalendarKeyDown}>
      <div className="calendar-nav" ref={navRef}>
        <button type="button" disabled={atFirstMonth} onClick={() => { haptics.tap(); prev() }} aria-label={t.calendar.previousMonth}>‹</button>
        <div className="calendar-title">
          <MonthYearPicker
            year={year}
            month={month}
            yearOptions={yearOptions}
            months={t.calendar.months}
            dates={dates}
            entryMonths={entryMonths}
            onOpenChange={setPickerOpen}
            onSelect={(newYear, newMonth) => {
              setDirectionFor(newYear, newMonth)
              setYear(newYear)
              setMonth(newMonth)
            }}
          />
        </div>
        <button type="button" disabled={atLastMonth} onClick={() => { haptics.tap(); next() }} aria-label={t.calendar.nextMonth}>›</button>
      </div>
      <div className="calendar-today-row">
        <button type="button" className="today-btn" onClick={goToToday}>{t.common.today}</button>
      </div>
      <div className="calendar-swipe-stage">
      <div className="calendar-grid-wrap" ref={gridWrapRef}>
        <AnimatePresence custom={directionRef.current} initial={false}>
          <motion.div
            key={`${year}-${month}`}
            className="calendar-grid"
            custom={directionRef.current}
            variants={gridVariants}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{
              x: { duration: 0.3, ease: [0.22, 0.72, 0.28, 1] },
              opacity: { duration: 0.22 },
            }}
          >
            {t.calendar.days.map(d => <div key={d} className="cal-day-label">{d}</div>)}
            {cells.map((day, i) => {
              if (day === null) return (
                <div key={`empty-${i}`} className="cal-day cal-day-empty" aria-hidden="true">
                  <span>&nbsp;</span>
                  <span className="cal-day-markers" />
                </div>
              )
              const dateStr = ymd(year, month + 1, day)
              const hasEntry = dates.has(dateStr)
              const length = hasEntry ? entryLengths?.get(dateStr) : undefined
              const countLabel = length === undefined ? undefined : t.entry.charCount(length)
              const dotSize = length === undefined ? undefined
                : length < 50 ? 4 : length < 100 ? 5 : length < 300 ? 6 : length < 800 ? 7 : 8
              const isSelected = dateStr === selectedDate
              const isToday = dateStr === todayStr
              const holiday = yearHolidays[dateStr]
              const holidayName = holiday ? getHolidayDisplayName(holiday, holidayCountry, language) : undefined
              const dayMilestones = day !== null ? (monthMilestones.get(day) ?? []) : []
              const hasMilestone = dayMilestones.length > 0
              const isConflicted = conflictedDates?.has(dateStr) ?? false
              const milestoneTitle = dayMilestones.map(a => `${a.emoji ?? '🎀'} ${a.label}`).join(', ')
              const conflictTitle = isConflicted ? t.calendar.conflictMarker : undefined
              const accessibleDetails = [holidayName, milestoneTitle, conflictTitle].filter(Boolean).join('; ') || undefined
              return (
                <motion.button
                  key={dateStr}
                  type="button"
                  aria-label={accessibleDetails ? `${dateStr} ${accessibleDetails}` : dateStr}
                  aria-description={countLabel}
                  title={[accessibleDetails, countLabel].filter(Boolean).join(' · ') || undefined}
                  className={['cal-day', hasEntry ? 'has-entry' : '', isSelected ? 'selected' : '', isToday ? 'today' : '', holiday ? 'holiday' : '', hasMilestone ? 'milestone' : '', isConflicted ? 'conflicted' : ''].filter(Boolean).join(' ')}
                  onClick={() => { haptics.tap(); onSelect(dateStr) }}
                  onPointerEnter={hasEntry && !isSelected ? () => onPrefetch?.(dateStr) : undefined}
                  onPointerDown={hasEntry && !isSelected ? () => onPrefetch?.(dateStr) : undefined}
                  whileTap={swipePeek ? undefined : { scale: 0.92 }}
                  transition={{ type: 'spring', stiffness: 600, damping: 25 }}
                >
                  {day}
                  <span className="cal-day-markers" aria-hidden="true">
                    {hasMilestone && (
                      <span className="cal-day-milestone">{dayMilestones[0].emoji ?? '🎀'}</span>
                    )}
                    {isConflicted && <span className="cal-day-conflict-dot" />}
                    <span className="dot" data-unknown={hasEntry && length === undefined || undefined}
                      style={dotSize ? { width: dotSize, height: dotSize } : undefined} />
                  </span>
                </motion.button>
              )
            })}
          </motion.div>
        </AnimatePresence>
      </div>
      {swipePeek && (() => {
        const isPrev = swipePeek.direction === 'right'
        if (isPrev ? atFirstMonth : atLastMonth) return null
        const targetYear = isPrev ? (month === 0 ? year - 1 : year) : (month === 11 ? year + 1 : year)
        const targetMonth = isPrev ? (month === 0 ? 11 : month - 1) : (month === 11 ? 0 : month + 1)
        const shortMonth = t.calendar.shortMonth(t.calendar.months.at(targetMonth) ?? '')
        const targetLabel = targetYear !== year
          ? t.calendar.monthYearLabel(targetYear, shortMonth)
          : shortMonth
        const targetYm = ymd(targetYear, targetMonth + 1, 1).slice(0, 7)
        const hasEntry = entryMonths.has(targetYm)
        return (
          <div
            ref={swipePeekRef}
            className={`calendar-swipe-peek calendar-swipe-peek--${isPrev ? 'prev' : 'next'}${swipePeek.reached ? ' is-reached' : ''}`}
            aria-hidden="true"
            style={{ '--swipe-progress': String(swipeProgressRef.current) } as CSSProperties}
          >
            {isPrev && <span className="calendar-swipe-peek-arrow">‹</span>}
            <span>{targetLabel}</span>
            {hasEntry && <span className="calendar-swipe-peek-dot" />}
            {!isPrev && <span className="calendar-swipe-peek-arrow">›</span>}
          </div>
        )
      })()}
      </div>
      <select
        aria-label={t.calendar.selectMonth}
        className="sr-only"
        value={month}
        onChange={e => {
          const m = parseInt(e.target.value, 10)
          setDirectionFor(year, m)
          setMonth(m)
        }}
      >
        {t.calendar.months.map((name, i) => (
          <option key={i} value={i}>{name}</option>
        ))}
      </select>
      <select
        aria-label={t.calendar.selectYear}
        className="sr-only"
        value={year}
        onChange={e => {
          const y = parseInt(e.target.value, 10)
          setDirectionFor(y, month)
          setYear(y)
        }}
      >
        {yearOptions.map(y => (
          <option key={y} value={y}>{y}</option>
        ))}
      </select>
    </div>
  )
})
