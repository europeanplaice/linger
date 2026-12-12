// Count decoded bytes. Content-Length may be missing or refer to compressed data.
export const ENTRY_BYTES = 1_000_000
export const MILESTONE_BYTES = 256_000
export const PREFERENCE_BYTES = 64_000
export const ERROR_BYTES = 16_000

export class ResponseTooLargeError extends Error {
  constructor() {
    super('File exceeds the download limit')
    this.name = 'ResponseTooLargeError'
  }
}

export async function readLimitedBytes(response: Response, limit: number): Promise<ArrayBuffer> {
  if (!response.body) return new ArrayBuffer(0)
  const reader = response.body.getReader()
  let bytes = new Uint8Array(0)
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return size === bytes.length ? bytes.buffer : bytes.buffer.slice(0, size)
      const end = size + value.byteLength
      if (end > limit) {
        void reader.cancel().catch(() => {})
        throw new ResponseTooLargeError()
      }
      // Bound allocation even when a stream delivers many tiny chunks.
      if (end > bytes.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(end, bytes.length * 2, 4096)))
        next.set(bytes)
        bytes = next
      }
      bytes.set(value, size)
      size = end
    }
  } finally {
    reader.releaseLock()
  }
}

export async function readLimitedText(response: Response, limit: number): Promise<string> {
  return new TextDecoder().decode(await readLimitedBytes(response, limit))
}
