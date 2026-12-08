export type BoundedTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'invalid' }

export type BoundedJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'invalid' }

/** Read a UTF-8 request body without exceeding maxBytes. */
export async function readBoundedText(request: Request, maxBytes: number): Promise<BoundedTextResult> {
  const declared = Number(request.headers.get('Content-Length') ?? 0)
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, reason: 'too_large' }
  }
  if (!request.body) {
    return { ok: false, reason: 'invalid' }
  }

  try {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes) }
  } catch {
    return { ok: false, reason: 'invalid' }
  }
}

/** Read and parse a JSON request body without exceeding maxBytes. */
export async function readBoundedJson(request: Request, maxBytes: number): Promise<BoundedJsonResult> {
  const raw = await readBoundedText(request, maxBytes)
  if (!raw.ok) return raw
  try {
    return { ok: true, value: JSON.parse(raw.text) }
  } catch {
    return { ok: false, reason: 'invalid' }
  }
}
