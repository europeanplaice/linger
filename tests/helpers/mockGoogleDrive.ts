import type { BrowserContext, Page } from '@playwright/test'

const origin = 'https://www.googleapis.com'

export function mockUploadUrl(operationId: string): string {
  return `${origin}/upload/drive/v3/files?upload_id=${encodeURIComponent(operationId)}`
}

export async function mockGoogleDrive(
  target: Page | BrowserContext,
  options: {
    read?: (fileId: string) => string | undefined
    save?: (operationId: string, content: string) => void
    search?: (query: string) => Array<{ id: string; name: string; version?: string }>
    createFile?: (body: string) => { id: string; name: string; version?: string }
    updateFile?: (fileId: string, body: string) => { id: string; name: string; version?: string }
  },
): Promise<void> {
  await target.route(/^https:\/\/www\.googleapis\.com\/(?:drive|upload\/drive)\/v3\/files(?:[/?]|$)/, async route => {
    const request = route.request()
    const url = new URL(request.url())
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (request.method() === 'PUT' && options.save && url.pathname === '/upload/drive/v3/files') {
      options.save(url.searchParams.get('upload_id') ?? '', request.postData() ?? '')
      return route.fulfill({ status: 200, headers, json: {} })
    }
    if (request.method() === 'POST' && options.createFile && url.pathname === '/upload/drive/v3/files') {
      const meta = options.createFile(request.postData() ?? '')
      return route.fulfill({ status: 200, headers, json: meta })
    }
    if (request.method() === 'PATCH' && options.updateFile && url.pathname.startsWith('/upload/drive/v3/files/')) {
      const fileId = decodeURIComponent(url.pathname.split('/').pop()!)
      const meta = options.updateFile(fileId, request.postData() ?? '')
      return route.fulfill({ status: 200, headers, json: meta })
    }
    if (request.method() === 'GET' && url.pathname === '/drive/v3/files' && options.search) {
      const files = options.search(url.searchParams.get('q') ?? '')
      return route.fulfill({ status: 200, headers, json: { files } })
    }
    if (request.method() === 'GET' && url.searchParams.get('alt') === 'media') {
      const body = options.read?.(decodeURIComponent(url.pathname.split('/').pop()!))
      if (body !== undefined) return route.fulfill({ body, headers, contentType: 'text/plain; charset=utf-8' })
    }
    return route.fulfill({ status: 404, headers })
  })
}
