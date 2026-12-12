import { expect, it } from 'vitest'
import * as route from '../../functions/api/s3/restore'

it('retires the server-side restore endpoint', async () => {
  for (const handler of Object.values(route)) {
    expect((await handler({} as never)).status).toBe(410)
  }
})
