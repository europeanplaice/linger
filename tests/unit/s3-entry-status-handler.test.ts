import { expect, it } from 'vitest'
import * as route from '../../functions/api/s3/entry-status'

it('retires the server-side entry-status endpoint', async () => {
  for (const handler of Object.values(route)) {
    expect((await handler({} as never)).status).toBe(410)
  }
})
