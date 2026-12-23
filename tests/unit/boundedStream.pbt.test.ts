import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { readBoundedJson, readBoundedText } from '../../functions/_shared/requestBody'
import { readLimitedBytes, readLimitedText, ResponseTooLargeError } from '../../src/api/limitedResponse'
import { pbtParams } from './_helpers/pbt'

function chunkBytes(bytes: Uint8Array, splitPoints: number[]): Uint8Array[] {
  if (bytes.length === 0) return []
  const points = [...new Set(splitPoints.map(p => Math.max(0, Math.min(bytes.length, p))))].sort((a, b) => a - b)
  const chunks: Uint8Array[] = []
  let prev = 0
  for (const p of points) {
    chunks.push(bytes.slice(prev, p))
    prev = p
  }
  if (prev < bytes.length) chunks.push(bytes.slice(prev))
  return chunks
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let idx = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(chunks[idx++])
    },
  })
}

const utf8TextArb = fc.string({ maxLength: 300 })
const jsonSafeArb = fc.jsonValue().map(v => JSON.parse(JSON.stringify(v)))

describe('bounded stream reading property tests', () => {
  it('readBoundedText is invariant under arbitrary chunk boundaries and enforces maxBytes', async () => {
    await fc.assert(
      fc.asyncProperty(
        utf8TextArb,
        fc.array(fc.integer({ min: 0, max: 1200 }), { maxLength: 30 }),
        async (text, splitPoints) => {
          const encoded = new TextEncoder().encode(text)
          const chunks = chunkBytes(encoded, splitPoints)

          const okRes = await readBoundedText(
            new Request('https://example.com', { method: 'POST', body: streamFromChunks(chunks), duplex: 'half' } as RequestInit),
            encoded.byteLength,
          )
          expect(okRes).toEqual({ ok: true, text })

          if (encoded.byteLength > 0) {
            const tooLargeRes = await readBoundedText(
              new Request('https://example.com', { method: 'POST', body: streamFromChunks(chunks), duplex: 'half' } as RequestInit),
              encoded.byteLength - 1,
            )
            expect(tooLargeRes).toEqual({ ok: false, reason: 'too_large' })
          }
        },
      ),
      pbtParams(120),
    )
  })

  it('readBoundedText rejects invalid UTF-8 sequences across arbitrary chunk splits', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 1, maxLength: 60 }),
        fc.integer({ min: 0, max: 59 }),
        fc.array(fc.integer({ min: 0, max: 64 }), { maxLength: 12 }),
        async (prefix, pos, splitPoints) => {
          const bytes = new Uint8Array(prefix.length + 1)
          bytes.set(prefix)
          const insertAt = pos % bytes.length
          bytes.copyWithin(insertAt + 1, insertAt, prefix.length)
          // 0xfe and 0xff are never valid in UTF-8
          bytes[insertAt] = 0xff

          const chunks = chunkBytes(bytes, splitPoints)
          const res = await readBoundedText(
            new Request('https://example.com', { method: 'POST', body: streamFromChunks(chunks), duplex: 'half' } as RequestInit),
            bytes.byteLength + 10,
          )
          expect(res).toEqual({ ok: false, reason: 'invalid' })
        },
      ),
      pbtParams(80),
    )
  })

  it('readBoundedJson round-trips arbitrary JSON values across arbitrary chunk splits', async () => {
    await fc.assert(
      fc.asyncProperty(
        jsonSafeArb,
        fc.array(fc.integer({ min: 0, max: 500 }), { maxLength: 20 }),
        async (value, splitPoints) => {
          const encoded = new TextEncoder().encode(JSON.stringify(value))
          const chunks = chunkBytes(encoded, splitPoints)
          const res = await readBoundedJson(
            new Request('https://example.com', { method: 'POST', body: streamFromChunks(chunks), duplex: 'half' } as RequestInit),
            encoded.byteLength,
          )
          expect(res).toEqual({ ok: true, value })
        },
      ),
      pbtParams(100),
    )
  })

  it('readLimitedBytes / readLimitedText is chunk-invariant and throws ResponseTooLargeError when exceeding limit', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 5000 }),
        fc.array(fc.integer({ min: 0, max: 5000 }), { maxLength: 40 }),
        async (bytes, splitPoints) => {
          const chunks = chunkBytes(bytes, splitPoints)
          const actual = new Uint8Array(
            await readLimitedBytes(new Response(streamFromChunks(chunks)), bytes.byteLength),
          )
          expect(actual).toEqual(bytes)

          if (bytes.byteLength > 0) {
            await expect(
              readLimitedBytes(new Response(streamFromChunks(chunks)), bytes.byteLength - 1),
            ).rejects.toBeInstanceOf(ResponseTooLargeError)
          }
        },
      ),
      pbtParams(100),
    )

    await fc.assert(
      fc.asyncProperty(
        utf8TextArb,
        fc.array(fc.integer({ min: 0, max: 1200 }), { maxLength: 25 }),
        async (text, splitPoints) => {
          const encoded = new TextEncoder().encode(text)
          const chunks = chunkBytes(encoded, splitPoints)
          const decoded = await readLimitedText(new Response(streamFromChunks(chunks)), encoded.byteLength)
          expect(decoded).toBe(text)
        },
      ),
      pbtParams(80),
    )
  })
})
