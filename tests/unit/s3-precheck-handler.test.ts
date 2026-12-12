import { expect, it } from 'vitest'
import * as route from '../../functions/api/s3/precheck'

it('retires the server-side precheck endpoint', async () => {
  for (const handler of Object.values(route)) {
    expect((await handler({} as never)).status).toBe(410)
  }
})
