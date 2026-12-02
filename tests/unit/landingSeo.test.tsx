import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { I18nProvider } from '../../src/i18n'
import { Landing } from '../../src/components/Landing'

describe('Landing SEO metadata', () => {
  it('sets SEO document.title while mounted and restores Linger on unmount', () => {
    const meta = document.createElement('meta')
    meta.name = 'description'
    meta.content = 'initial'
    document.head.appendChild(meta)

    function Shell({ showLanding }: { showLanding: boolean }) {
      return (
        <I18nProvider initialLanguage="en">
          {showLanding ? <Landing onSignIn={() => {}} /> : <div>signed in</div>}
        </I18nProvider>
      )
    }

    const { rerender, unmount } = render(<Shell showLanding={true} />)
    expect(document.title).toBe('Linger — Private Daily Diary & Journaling App in Google Drive')
    expect(meta.getAttribute('content')).toContain('journaling')

    rerender(<Shell showLanding={false} />)
    expect(document.title).toBe('Linger')

    unmount()
    meta.remove()
  })
})
