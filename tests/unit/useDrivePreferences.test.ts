import { act, renderHook } from '@testing-library/react'
import { clearCachedFolderId } from '../../src/api/driveEntries'
import { parsePreferences } from '../../src/api/drivePreferences'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { setActiveAccount } from '../../src/lib/accountSession'
import { useDrivePreferences } from '../../src/hooks/useDrivePreferences'
import { jsonResponse } from '../helpers/mockFetch'

const file = { id: 'settings-1', name: 'settings.json' }
const list = () => jsonResponse({ files: [file] })
const apply = vi.fn()
const notify = vi.fn()
const request = vi.fn()
const coordinate = vi.fn()
function usePreferences(enabled: boolean, owner = 'sub:person') {
  return useDrivePreferences(owner, enabled, { accent: 'indigo', font: 'sans' }, apply, notify)
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  setActiveAccount('sub:person')
  setOAuthCredentials({ accessToken: 'access', idToken: 'id', expiresAt: Date.now() + 120_000 })
  request.mockReset().mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1' }))
  coordinate.mockReset().mockResolvedValue(jsonResponse({ status: 'ok' }))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url === '/api/drive/preferences'
    ? coordinate(JSON.parse(init.body as string)) : request(url, init))
  apply.mockClear()
  notify.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearCachedFolderId()
  clearOAuthCredentials()
  setActiveAccount(null)
})

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

it('accepts only supported, portable values', () => {
  expect(parsePreferences({
    theme: 'dark', font: 'serif', fontSize: 'huge', accent: 'blue', language: 'ja',
    writingLanguage: 'auto', holidayCountry: 'off', autoSave: true, rememberDevice: true,
  })).toEqual({ theme: 'dark', font: 'serif', language: 'ja', writingLanguage: 'auto', holidayCountry: 'off' })
})

it('keeps offline edits across reload and merges them with newer choices from another browser', async () => {
  const first = renderHook(() => usePreferences(false))
  act(() => first.result.current.change({ font: 'serif' }))
  first.unmount()
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce(list())
    .mockResolvedValueOnce(jsonResponse({ accent: 'sage', font: 'system' }))
    .mockResolvedValueOnce(jsonResponse(file))
  renderHook(() => usePreferences(true))
  await tick()
  expect(request.mock.calls[3][1].method).toBe('PATCH')
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual({ accent: 'sage', font: 'serif' })
  expect(notify).toHaveBeenCalledOnce()
  expect(apply).toHaveBeenLastCalledWith({ accent: 'sage', font: 'serif' })
  expect(localStorage.length).toBe(0)
})

it('does not overwrite an edit made while the initial read was pending', async () => {
  let finish!: (response: ReturnType<typeof jsonResponse>) => void
  request.mockResolvedValueOnce(list())
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(list())
    .mockResolvedValueOnce(jsonResponse({ font: 'system' }))
    .mockResolvedValueOnce(jsonResponse(file))
  const { result } = renderHook(() => usePreferences(true))
  await tick()
  act(() => result.current.change({ font: 'serif' }))
  await tick(310)
  expect(request).toHaveBeenCalledTimes(3)
  finish(jsonResponse({ font: 'system' }))
  await tick()
  expect(apply).not.toHaveBeenCalledWith({ font: 'system' })
  expect(apply).toHaveBeenLastCalledWith({ font: 'serif' })
  expect(notify).toHaveBeenCalledOnce()
})

it('retains a failed edit for retry and keeps it out of another account', async () => {
  request.mockResolvedValueOnce(list()).mockResolvedValueOnce(jsonResponse(null))
  const first = renderHook(() => usePreferences(true))
  act(() => first.result.current.change({ accent: 'sage' }))
  await tick(310)
  expect(first.result.current.failed).toBe(true)
  expect(notify).not.toHaveBeenCalled()
  first.unmount()
  setActiveAccount('sub:other')
  request.mockResolvedValueOnce(jsonResponse({ folderId: 'other-folder' }))
    .mockResolvedValueOnce(jsonResponse({ files: [] }))
  const second = renderHook(() => usePreferences(true, 'sub:other'))
  await tick()
  expect(request).toHaveBeenCalledTimes(5)
  expect(notify).not.toHaveBeenCalled()
  second.unmount()
  setActiveAccount('sub:person')
  request.mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1' }))
    .mockResolvedValueOnce(list()).mockResolvedValueOnce(jsonResponse({})).mockResolvedValueOnce(jsonResponse(file))
  renderHook(() => usePreferences(true))
  await tick()
  expect(notify).toHaveBeenCalledOnce()
  expect(apply).toHaveBeenLastCalledWith({ accent: 'sage' })
})

it('retries only newer edits after an in-flight write succeeds', async () => {
  let finish!: (response: ReturnType<typeof jsonResponse>) => void
  request.mockResolvedValueOnce(list()).mockResolvedValueOnce(jsonResponse({}))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(list()).mockResolvedValueOnce(jsonResponse({ accent: 'terracotta' }))
    .mockResolvedValueOnce(jsonResponse(file))
  const { result } = renderHook(() => usePreferences(true))
  act(() => result.current.change({ accent: 'sage', font: 'serif' }))
  await tick(310)
  act(() => result.current.change({ font: 'system' }))
  finish(jsonResponse(file))
  await tick(310)
  expect(JSON.parse(request.mock.calls[6][1].body)).toEqual({ accent: 'terracotta', font: 'system' })
  expect(notify).toHaveBeenCalledTimes(2)
  expect(localStorage.length).toBe(0)
})

it('collects both tabs’ offline edits after reload, including repeated edits to the same field', async () => {
  const a = renderHook(() => usePreferences(false))
  const b = renderHook(() => usePreferences(false))
  act(() => {
    a.result.current.change({ font: 'system' })
    b.result.current.change({ accent: 'sage' })
    a.result.current.change({ font: 'serif' })
  })
  a.unmount()
  b.unmount()
  request.mockResolvedValueOnce(list()).mockResolvedValueOnce(jsonResponse({ theme: 'dark' })).mockResolvedValueOnce(jsonResponse(file))
  renderHook(() => usePreferences(true))
  await tick()
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual({ theme: 'dark', accent: 'sage', font: 'serif' })
  expect(localStorage.length).toBe(0)
})

it('waits for another device, then reads its latest settings before writing', async () => {
  coordinate.mockResolvedValueOnce(jsonResponse({ status: 'busy' }, 409))
  request.mockResolvedValueOnce(list()).mockResolvedValueOnce(jsonResponse({ font: 'serif' })).mockResolvedValueOnce(jsonResponse(file))
  const { result } = renderHook(() => usePreferences(true))
  act(() => result.current.change({ accent: 'sage' }))
  await tick(310)
  expect(request).toHaveBeenCalledOnce()
  expect(localStorage.length).toBe(1)
  await tick(250)
  expect(JSON.parse(request.mock.calls[3][1].body)).toEqual({ font: 'serif', accent: 'sage' })
  expect(coordinate.mock.calls.map(([cmd]) => cmd.action)).toEqual(['acquire', 'acquire', 'release'])
  expect(localStorage.length).toBe(0)
})

it('checks the reserved ID when the filename index lags and never creates a second file', async () => {
  coordinate.mockResolvedValueOnce(jsonResponse({ status: 'ok', reservedId: file.id }))
  request.mockResolvedValueOnce(jsonResponse({ files: [] }))
    .mockResolvedValueOnce(jsonResponse({ ...file, parents: ['folder-1'], mimeType: 'application/json' }))
    .mockResolvedValueOnce(jsonResponse({ font: 'serif' })).mockResolvedValueOnce(jsonResponse(file))
  const { result } = renderHook(() => usePreferences(true))
  act(() => result.current.change({ accent: 'sage' }))
  await tick(310)
  expect(request.mock.calls[4][1].method).toBe('PATCH')
  expect(JSON.parse(request.mock.calls[4][1].body)).toEqual({ accent: 'sage', font: 'serif' })
  expect(localStorage.length).toBe(0)
})
