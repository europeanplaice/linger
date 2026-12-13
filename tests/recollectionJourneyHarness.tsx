import { createRoot } from 'react-dom/client'
import { RecollectionJourney } from '../src/components/RecollectionJourney'
import { RecollectionDialog } from '../src/components/RecollectionDialog'
import { I18nProvider } from '../src/i18n'
import type { LoadedDiaryEntry } from '../src/types'
import { loadSeen } from '../src/utils/serendipitySeen'
import '../src/styles.css'

const root = createRoot(document.getElementById('root') as HTMLElement)

const selectedDates: string[] = []
const getContentLog: string[] = []
let closeCount = 0
let renderCount = 0

function makeLoaded(date: string, content: string): LoadedDiaryEntry {
  return {
    entry: { date, content },
    meta: { id: `id-${date}`, name: `diary-${date}.md`, version: '1' },
  }
}

window.recollectionHarness = {
  render: ({ dates, contents, serendipityPrefetch, getSimilar }: { dates: string[]; contents?: Record<string, string>; serendipityPrefetch?: string[]; getSimilar?: (date: string, limit?: number) => string[] }) => {
    selectedDates.splice(0)
    getContentLog.splice(0)
    closeCount = 0
    const map = contents ?? {}
    root.render(
      <I18nProvider>
        <RecollectionDialog onClose={() => { closeCount += 1 }} key={++renderCount}>
          <RecollectionJourney
            dates={dates}
            getContent={async (date: string) => {
              getContentLog.push(date)
              const content = map[date]
              return content === undefined ? null : makeLoaded(date, content)
            }}
            serendipityPrefetch={serendipityPrefetch}
            getSimilar={getSimilar}
            onSelect={(d: string) => { selectedDates.push(d) }}
          />
        </RecollectionDialog>
      </I18nProvider>,
    )
  },
  selectedDates: () => [...selectedDates],
  closeCount: () => closeCount,
  getContentCalls: () => [...getContentLog],
  seenDates: () => loadSeen().map(entry => entry.date),
}
