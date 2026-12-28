import { afterEach, describe, expect, it, vi } from 'vitest'
import { onRequestGet as onHolidays } from '../../functions/api/holidays/[country]/[year]'
import { HOLIDAY_COUNTRY_CODES } from '../../src/utils/holidays'

function makeContext(params: { country: string; year: string }, env: Record<string, unknown> = {}) {
  return {
    request: new Request('http://localhost/api/holidays'),
    params,
    data: { accessToken: 'tok', sessionId: 'sid', session: { access_token: 'tok' } },
    env: { ...env },
  }
}

function stubCache(matchResult: Response | undefined = undefined) {
  const match = vi.fn().mockResolvedValue(matchResult)
  const put = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('caches', { default: { match, put } })
  return { match, put }
}

const thisYear = String(new Date().getFullYear())

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('holidays handler — input validation', () => {
  it.each(HOLIDAY_COUNTRY_CODES)('accepts supported country %s from shared HOLIDAY_COUNTRY_CODES', async (country) => {
    stubCache(new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } }))
    const ctx = makeContext({ country, year: thisYear })
    const res = await onHolidays(ctx as any)
    expect(res.status).toBe(200)
  })

  it('rejects an unsupported country', async () => {
    const res = await onHolidays(makeContext({ country: 'ZZ', year: thisYear }) as any)
    expect(res.status).toBe(400)
  })

  it('rejects a non-numeric year', async () => {
    const res = await onHolidays(makeContext({ country: 'JP', year: 'abcd' }) as any)
    expect(res.status).toBe(400)
  })

  it('rejects a year far in the future', async () => {
    const res = await onHolidays(makeContext({ country: 'JP', year: String(new Date().getFullYear() + 6) }) as any)
    expect(res.status).toBe(400)
  })

  it('rejects a year before the minimum', async () => {
    const res = await onHolidays(makeContext({ country: 'JP', year: '1900' }) as any)
    expect(res.status).toBe(400)
  })

  it('returns 401 without a session', async () => {
    const ctx = makeContext({ country: 'JP', year: thisYear })
    ctx.data.session = undefined as any
    const res = await onHolidays(ctx as any)
    expect(res.status).toBe(401)
  })
})

describe('holidays handler — fetch + cache', () => {
  it('serves a cached value without hitting the upstream', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const cached = { '2026-01-01': { localName: '元日', name: "New Year's Day" } }
    stubCache(new Response(JSON.stringify(cached), { headers: { 'Content-Type': 'application/json' } }))
    const ctx = makeContext({ country: 'JP', year: '2026' })
    const res = await onHolidays(ctx as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ holidays: cached })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('fetches from upstream on a cache miss, drops regional-only days, and caches the result', async () => {
    const upstream = [
      { date: '2026-01-01', localName: '元日', name: "New Year's Day", global: true },
      { date: '2026-07-20', localName: '海の日', name: 'Marine Day', global: true },
      { date: '2026-05-05', localName: '県民の日', name: 'Regional Day', global: false },
    ]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(upstream), { status: 200 })))
    const { put } = stubCache(undefined)
    const ctx = makeContext({ country: 'JP', year: '2026' })
    const res = await onHolidays(ctx as any)
    expect(res.status).toBe(200)
    const body = await res.json() as { holidays: Record<string, unknown> }
    expect(Object.keys(body.holidays)).toEqual(['2026-01-01', '2026-07-20'])
    expect(put).toHaveBeenCalledOnce()
    expect((put.mock.calls[0][0] as Request).url).toBe('https://holidays-cache.internal/JP/2026')
    const cachedResponse = put.mock.calls[0][1] as Response
    expect(cachedResponse.headers.get('Cache-Control')).toContain('immutable')
  })

  it('treats an upstream 404 as no holidays', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })))
    const res = await onHolidays(makeContext({ country: 'JP', year: '2026' }) as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ holidays: {} })
  })

  it('returns 500 when the upstream errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })))
    const res = await onHolidays(makeContext({ country: 'JP', year: '2026' }) as any)
    expect(res.status).toBe(500)
  })

  it('passes a timeout AbortSignal to the upstream fetch and returns 500 on timeout', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new DOMException('Timed out', 'TimeoutError'))
    vi.stubGlobal('fetch', fetchSpy)
    const res = await onHolidays(makeContext({ country: 'JP', year: '2026' }) as any)
    expect(res.status).toBe(500)
    expect(fetchSpy).toHaveBeenCalledOnce()
    const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })
})
