import { createRoot } from 'react-dom/client'
import { ExportButton } from '../src/components/ExportButton'
import { I18nProvider } from '../src/i18n'
import '../src/styles.css'

const defaultEntries = [
  {
    date: '2026-05-01',
    content: 'first entry',
  },
  {
    date: '2026-05-02',
    content: 'second entry',
  },
]
let entries = defaultEntries
let failOnceDates: Set<string> = new Set()
let missingDates: Set<string> = new Set()

const root = createRoot(document.getElementById('root') as HTMLElement)
let renderCount = 0
let exportCalls = 0
let progressCalls: { done: number; total: number }[] = []

function App() {
  async function handleExport(dates: string[], onProgress: (done: number, total: number) => void) {
    exportCalls += 1
    progressCalls = []
    const selected = entries.filter(entry => dates.includes(entry.date))
    const failed: { date: string; error: string }[] = []
    const missing: string[] = []
    const exported: typeof entries = []
    selected.forEach((entry, index) => {
      const progress = { done: index + 1, total: selected.length }
      progressCalls.push(progress)
      onProgress(progress.done, progress.total)
      if (failOnceDates.has(entry.date)) {
        failOnceDates.delete(entry.date)
        failed.push({ date: entry.date, error: 'Temporary read error' })
      } else if (missingDates.has(entry.date)) missing.push(entry.date)
      else exported.push(entry)
    })
    return { entries: exported, missing, failed }
  }

  return (
    <I18nProvider>
      <ExportButton dates={entries.map(entry => entry.date)} onExport={handleExport} />
    </I18nProvider>
  )
}

window.exportButtonHarness = {
  render: (input = defaultEntries, options: { failOnceDates?: string[]; missingDates?: string[] } = {}) => {
    entries = input
    failOnceDates = new Set(options.failOnceDates ?? [])
    missingDates = new Set(options.missingDates ?? [])
    exportCalls = 0
    progressCalls = []
    root.render(<App key={++renderCount} />)
  },
  exportCalls: () => exportCalls,
  progressCalls: () => [...progressCalls],
}
