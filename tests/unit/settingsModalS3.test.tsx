import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { SettingsModal } from '../../src/components/SettingsModal'
import { I18nProvider } from '../../src/i18n'
import * as s3Api from '../../src/api/s3Settings'

vi.mock('../../src/api/s3Settings', () => ({
  loadS3Settings: vi.fn(),
  saveS3Settings: vi.fn(),
  testS3Settings: vi.fn(),
  precheckS3Settings: vi.fn(),
  retryS3Backfill: vi.fn(),
  resyncS3Backfill: vi.fn(),
}))

// jsdom doesn't implement <dialog> methods; SettingsModal calls showModal() in an
// effect on mount regardless of which section is under test.
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})

const enabledSettings = {
  enabled: true,
  roleArn: 'arn:aws:iam::123456789012:role/linger-s3',
  bucket: 'my-bucket',
  region: 'us-east-1',
}

// A promise the test controls the resolution of, so it can assert on the
// UI's state while an S3 call is still in flight.
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function renderSettings() {
  const noop = () => {}
  const settings = (revision = 0) => (
    <I18nProvider initialLanguage="en">
      <SettingsModal
        autoSave={false}
        onAutoSaveToggle={noop}
        themeMode="system"
        onThemeModeChange={noop}
        accentColor="indigo"
        onAccentChange={noop}
        fontMode="sans"
        onFontChange={noop}
        fontSize="md"
        onFontSizeChange={noop}
        holidayCountry="off"
        onHolidayCountryChange={noop}
        dates={[]}
        onExport={async () => ({ entries: [], missing: [], failed: [] })}
        onImport={async () => ({ imported: [], skipped: [], failed: [] })}
        onClose={noop}
        onSignOut={noop}
        s3BackfillProgress={null}
        s3LastSyncError={null}
        s3LastSyncErrorAt={null}
        s3BackfillActive={false}
        s3SettingsRevision={revision}
        onS3StartBackfill={noop}
      />
    </I18nProvider>
  )
  const view = render(settings())
  fireEvent.click(screen.getByRole('button', { name: /Data & storage/ }))
  fireEvent.click(screen.getByRole('button', { name: /S3 backup/ }))
  return { refresh: (revision: number) => view.rerender(settings(revision)) }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(s3Api.loadS3Settings).mockResolvedValue(enabledSettings)
})

describe('SettingsModal S3 backup busy-gating', () => {
  it('refreshes a clean form and protects edits when another device changes the target', async () => {
    const { refresh } = renderSettings()
    const bucket = await screen.findByDisplayValue('my-bucket') as HTMLInputElement
    vi.mocked(s3Api.loadS3Settings).mockResolvedValue({ ...enabledSettings, bucket: 'remote-bucket' })
    refresh(1)
    await waitFor(() => expect(bucket.value).toBe('remote-bucket'))

    fireEvent.change(bucket, { target: { value: 'my-unsaved-bucket' } })
    vi.mocked(s3Api.loadS3Settings).mockResolvedValue({ ...enabledSettings, bucket: 'new-remote-bucket' })
    refresh(2)
    const reloadButton = await screen.findByRole('button', { name: 'Load latest settings' })
    expect(bucket.value).toBe('my-unsaved-bucket')
    expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(reloadButton)
    expect(bucket.value).toBe('new-remote-bucket')
    expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables Test, Save, and Resync while Test is in flight, and re-enables them once it resolves', async () => {
    const testCall = deferred<s3Api.S3TestResult>()
    vi.mocked(s3Api.testS3Settings).mockReturnValue(testCall.promise)

    renderSettings()
    // Resync only renders once s3InitiallyEnabled is known, i.e. after the load effect settles.
    const resyncBtn = await screen.findByRole('button', { name: 'Resync all' }) as HTMLButtonElement
    const testBtn = screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement
    const saveBtn = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement

    fireEvent.click(testBtn)

    const testingBtn = screen.getByRole('button', { name: 'Testing…' }) as HTMLButtonElement
    expect(testingBtn.disabled).toBe(true)
    expect(saveBtn.disabled).toBe(true)
    expect(resyncBtn.disabled).toBe(true)
    // The active button shows a busy state and spinner...
    expect(testingBtn.getAttribute('aria-busy')).toBe('true')
    expect(testingBtn.querySelector('.btn-saving-spinner')).not.toBeNull()
    // ...and the blocked buttons should explain why, naming the operation, via their title tooltip.
    expect(saveBtn.title).toBe('Disabled while Test is running — wait for it to finish.')
    expect(resyncBtn.title).toBe('Disabled while Test is running — wait for it to finish.')

    testCall.resolve({ ok: true })

    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false)
    })
    expect((screen.getByRole('button', { name: 'Resync all' }) as HTMLButtonElement).disabled).toBe(false)
  }, 15000)

  it('disables Test and Resync while Save is in flight', async () => {
    const saveCall = deferred<void>()
    vi.mocked(s3Api.saveS3Settings).mockReturnValue(saveCall.promise)

    renderSettings()
    const resyncBtn = await screen.findByRole('button', { name: 'Resync all' }) as HTMLButtonElement
    const testBtn = screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement
    const saveBtn = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement

    fireEvent.click(saveBtn)

    expect(testBtn.disabled).toBe(true)
    expect(resyncBtn.disabled).toBe(true)
    expect(saveBtn.getAttribute('aria-busy')).toBe('true')
    expect(saveBtn.querySelector('.btn-saving-spinner')).not.toBeNull()
    expect(testBtn.title).toBe('Disabled while Save is running — wait for it to finish.')

    saveCall.resolve()

    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement).disabled).toBe(false)
    })
  }, 15000)

  it('disables Test and Save while Resync is in flight', async () => {
    const resyncCall = deferred<void>()
    vi.mocked(s3Api.resyncS3Backfill).mockReturnValue(resyncCall.promise)

    renderSettings()
    const resyncBtn = await screen.findByRole('button', { name: 'Resync all' }) as HTMLButtonElement
    const testBtn = screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement
    const saveBtn = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement

    fireEvent.click(resyncBtn)

    expect(testBtn.disabled).toBe(true)
    expect(saveBtn.disabled).toBe(true)
    expect(resyncBtn.getAttribute('aria-busy')).toBe('true')
    expect(resyncBtn.querySelector('.btn-saving-spinner')).not.toBeNull()
    expect(saveBtn.title).toBe('Disabled while Resync is running — wait for it to finish.')

    resyncCall.resolve()

    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Test connection' }) as HTMLButtonElement).disabled).toBe(false)
    })
  }, 15000)

  it('places S3 feedback before the setup guide and keeps the collapsed guide inert', async () => {
    renderSettings()
    await screen.findByDisplayValue('my-bucket')

    const actions = document.querySelector('.settings-s3-actions-block')
    const feedback = document.querySelector('.settings-s3-feedback')
    const setupBox = document.querySelector('.settings-s3-setup-box')
    const setupContent = document.querySelector('.settings-s3-setup') as HTMLElement | null
    expect(actions).not.toBeNull()
    expect(feedback).not.toBeNull()
    expect(setupBox).not.toBeNull()
    expect(setupContent).not.toBeNull()

    expect(actions!.compareDocumentPosition(feedback!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(feedback!.compareDocumentPosition(setupBox!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(setupContent!.hasAttribute('inert')).toBe(true)
    expect(setupContent!.getAttribute('aria-hidden')).toBe('true')

    const toggle = screen.getByRole('button', { name: 'Show guide' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)

    expect(screen.getByRole('button', { name: 'Hide guide' }).getAttribute('aria-expanded')).toBe('true')
    expect(setupContent!.hasAttribute('inert')).toBe(false)
    expect(setupContent!.getAttribute('aria-hidden')).toBe('false')
    expect(setupContent!.textContent).toContain('Paste the Role ARN into the field above')
  })
})
