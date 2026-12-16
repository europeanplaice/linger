import type { LoadedDiaryEntry } from '../types'

export class EntryConflictError extends Error {
  remote: LoadedDiaryEntry | null

  constructor(remote: LoadedDiaryEntry | null, options?: ErrorOptions) {
    super('Entry was changed on another device', options)
    this.name = 'EntryConflictError'
    this.remote = remote
  }
}
