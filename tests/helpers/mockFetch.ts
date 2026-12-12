// Shared fetch-mocking helper for Playwright specs that exercise `src/api/*`
// client modules directly (no browser page) by stubbing `globalThis.fetch`.
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'

export type FetchCall = { url: string; init?: RequestInit }

export type MockResponse = {
  body?: ReadableStream<Uint8Array> | null
  status: number
  ok: boolean
  headers: Headers
  json: () => Promise<unknown>
  arrayBuffer?: () => Promise<ArrayBuffer>
  text: () => Promise<string>
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): MockResponse {
  return {
    body: new Response(JSON.stringify(body)).body,
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(extraHeaders),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

export function textResponse(body: string, status: number, extraHeaders?: Record<string, string>): MockResponse {
  return {
    body: new Response(body).body,
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(extraHeaders),
    json: async () => JSON.parse(body),
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    text: async () => body,
  }
}

export class FetchMock {
  calls: FetchCall[] = []
  private readonly originalFetch = globalThis.fetch
  private readonly originalWindow = (globalThis as typeof globalThis & { window?: Window }).window
  private responses: MockResponse[] = []

  /** Queue responses (returned in order) and install the fetch stub. */
  mock(...nextResponses: MockResponse[]): void {
    setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id-token', expiresAt: Date.now() + 60_000 })
    if (typeof window === 'undefined') {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'http://localhost' } } })
    }
    this.responses = [...nextResponses]
    this.calls = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      this.calls.push({ url: String(input), init })
      const response = this.responses.shift()
      if (!response) throw new Error(`Unexpected fetch: ${String(input)}`)
      return response as unknown as Response
    }) as typeof fetch
  }

  /** Clear recorded calls/queued responses without touching the installed stub. */
  reset(): void {
    this.calls = []
    this.responses = []
  }

  /** Restore the real global fetch; call from `test.afterEach`. */
  restore(): void {
    clearOAuthCredentials()
    globalThis.fetch = this.originalFetch
    if (this.originalWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: this.originalWindow })
  }
}
