import { createRoot } from 'react-dom/client'
import '../src/styles.css'
import { CalendarView } from '../src/components/CalendarView'
import { I18nProvider } from '../src/i18n'

const theme = new URLSearchParams(location.search).get('theme')
if (theme) document.documentElement.setAttribute('data-theme', theme)
const withMilestones = new URLSearchParams(location.search).get('milestones') === '1'
const dates = new Set(['2026-01-05', '2026-03-10', '2026-06-15'])
const entryLengths = new Map<string, number>()
if (withMilestones) {
  for (const [i, n] of [8, 50, 100, 300, 800].entries()) {
    const day = '2026-04-' + String(i + 6).padStart(2, '0')
    dates.add(day)
    entryLengths.set(day, n)
  }
}

const root = createRoot(document.getElementById('root') as HTMLElement)
const selectedDates: string[] = []

root.render(
  <I18nProvider>
    <CalendarView
      dates={dates}
      entryLengths={entryLengths}
      selectedDate="2026-04-14"
      milestones={withMilestones ? [
        { id: 'm1', label: 'Birthday', date: '2026-04-10', emoji: '🎂' },
        { id: 'm2', label: 'Anniversary', date: '2026-04-12', emoji: '🎉' },
      ] : undefined}
      onSelect={date => {
        selectedDates.push(date)
      }}
    />
  </I18nProvider>,
)

window.calendarHarness = {
  selectedDates: () => [...selectedDates],
}
