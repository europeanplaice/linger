import type { FolderPermissionState, LocalDirectoryHandle } from '../../../src/lib/localFolderStorage'

interface FakeFileRecord {
  content: string
  lastModified: number
}

export function createMockDirectoryHandle(
  name = 'my-diary',
  initialFiles: Record<string, string> = {},
  initialPermission: FolderPermissionState = 'granted',
) {
  const files = new Map<string, FakeFileRecord>()
  let clock = 1_700_000_000_000
  let permission: FolderPermissionState = initialPermission
  let nextRequestPermission: FolderPermissionState = 'granted'

  for (const [filename, content] of Object.entries(initialFiles)) {
    files.set(filename, { content, lastModified: ++clock })
  }

  const assertGranted = () => {
    if (permission !== 'granted') {
      throw new DOMException('Permission denied', 'NotAllowedError')
    }
  }

  const makeFileHandle = (filename: string): FileSystemFileHandle => ({
    kind: 'file',
    name: filename,
    isSameEntry: async () => false,
    getFile: async () => {
      assertGranted()
      const record = files.get(filename)
      if (!record) throw new DOMException('Not found', 'NotFoundError')
      const text = record.content
      return {
        name: filename,
        size: new TextEncoder().encode(text).byteLength,
        lastModified: record.lastModified,
        text: async () => text,
      } as unknown as File
    },
    createWritable: async () => {
      assertGranted()
      let buffer = ''
      return {
        write: async (data: string) => {
          buffer = String(data)
        },
        close: async () => {
          assertGranted()
          files.set(filename, { content: buffer, lastModified: ++clock })
        },
        abort: async () => {},
      } as unknown as FileSystemWritableFileStream
    },
  } as unknown as FileSystemFileHandle)

  const handle: LocalDirectoryHandle = {
    kind: 'directory',
    name,
    async getFileHandle(filename, options) {
      assertGranted()
      if (!files.has(filename)) {
        if (!options?.create) throw new DOMException('Not found', 'NotFoundError')
        files.set(filename, { content: '', lastModified: ++clock })
      }
      return makeFileHandle(filename)
    },
    async removeEntry(filename) {
      assertGranted()
      if (!files.has(filename)) throw new DOMException('Not found', 'NotFoundError')
      files.delete(filename)
    },
    async *values() {
      assertGranted()
      for (const filename of files.keys()) {
        yield makeFileHandle(filename)
      }
    },
    async queryPermission() {
      return permission
    },
    async requestPermission() {
      permission = nextRequestPermission
      return permission
    },
  }

  return {
    handle,
    files,
    setPermission(next: FolderPermissionState) {
      permission = next
    },
    setNextRequestPermission(next: FolderPermissionState) {
      nextRequestPermission = next
    },
    writeExternal(filename: string, content: string) {
      files.set(filename, { content, lastModified: ++clock })
    },
  }
}
