import { expect, test } from '@playwright/test'
import type { LocalDirectoryHandle } from '../src/lib/localFolderStorage'

declare global {
  interface Window {
    storage: typeof import('../src/lib/localFolderStorage')
  }
}

test('two tabs sharing a real directory serialize conflicting writes and reject a stale delete', async ({ page, context }) => {
  const peer = await context.newPage()
  const date = '2026-12-16'
  const tabs = [page, peer]
  await Promise.all(tabs.map(tab => tab.goto('/tests/localFolderHarness.html')))
  const base = await page.evaluate(async day => {
    const dir: LocalDirectoryHandle = await navigator.storage.getDirectory()
    return (await window.storage.saveLocalEntry(dir, day, 'before', null)).meta
  }, date)
  const results = await Promise.all(tabs.map((tab, i) =>
    tab.evaluate(async ({ day, version, content }) => {
      const dir = await navigator.storage.getDirectory()
      try {
        await window.storage.saveLocalEntry(dir, day, content, version)
        return content
      } catch (error) {
        if (error instanceof Error && error.name === 'EntryConflictError') return null
        throw error
      }
    }, { day: date, version: base.version!, content: '日記 ' + i }),
  ))
  const winners = results.filter(Boolean)
  expect(winners).toHaveLength(1)
  const disk = await peer.evaluate(async ({ day, meta }) => {
    const dir = await navigator.storage.getDirectory()
    try {
      await window.storage.deleteLocalEntry(dir, day, meta.version, meta.id)
      throw new Error('Stale delete succeeded')
    } catch (error) {
      if (!(error instanceof Error && error.name === 'EntryConflictError')) throw error
    }
    return (await (await dir.getFileHandle(meta.name)).getFile()).text()
  }, { day: date, meta: base })
  expect(disk).toBe(winners[0])
})

test('Markdown cannot be opened, replaced or removed by local storage', async ({ page }) => {
  await page.goto('/tests/localFolderHarness.html')
  const result = await page.evaluate(async () => {
    const dir = await navigator.storage.getDirectory()
    const day = '2026-12-16'
    const file = await dir.getFileHandle(`diary-${day}.md`, { create: true })
    const stream = await file.createWritable()
    await stream.write('untouched')
    await stream.close()
    const api = window.storage
    const errors = []
    for (const action of [
      () => api.readLocalEntry(dir, day),
      () => api.saveLocalEntry(dir, day, 'edit', null, true),
      () => api.deleteLocalEntry(dir, day, 'version'),
    ]) {
      try {
        await action()
      } catch (error) {
        if (!(error instanceof api.UnsupportedDiaryFormatError)) throw error
        errors.push(error.date)
      }
    }
    const names = []
    for await (const entry of dir.values()) names.push(entry.name)
    return { errors, names, content: await (await file.getFile()).text() }
  })
  expect(result).toEqual({
    errors: Array(3).fill('2026-12-16'),
    names: ['diary-2026-12-16.md'],
    content: 'untouched',
  })
})
