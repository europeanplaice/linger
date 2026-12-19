import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { sanitizeReturnPath } from '../../functions/_shared/returnPath'
import { pbtParams } from './_helpers/pbt'

const sessionDomainArb = fc.constantFrom(
  'https://linger.example',
  'https://staging.linger.example:8443',
  'http://localhost:5173',
  'http://127.0.0.1:8788',
)

const adversarialPathArb = fc.oneof(
  fc.string({ maxLength: 120 }),
  fc.array(
    fc.constantFrom('/', '//', '\\', '/\\', '..', '.', '%2e%2e', '%2f', '?next=', '#frag', '\t', '\n', '\r', 'https:', 'evil.com', 'notes', 'a'),
    { minLength: 1, maxLength: 12 },
  ).map(parts => parts.join('')),
)

describe('returnPath property tests', () => {
  it('never throws and always resolves to a single-slash path on the same origin', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(fc.anything(), adversarialPathArb),
        sessionDomainArb,
        (value, domain) => {
          const result = sanitizeReturnPath(value, domain)
          expect(result.startsWith('/')).toBe(true)
          expect(result.startsWith('//')).toBe(false)

          const expectedOrigin = new URL(domain).origin
          const resolved = new URL(result, expectedOrigin)
          expect(resolved.origin).toBe(expectedOrigin)
        },
      ),
      pbtParams(300),
    )
  })

  it('rejects any string not starting with a single slash or containing protocol-relative bypasses', async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }).filter(s => !s.startsWith('/') || s.startsWith('//')),
        sessionDomainArb,
        (value, domain) => {
          expect(sanitizeReturnPath(value, domain)).toBe('/')
        },
      ),
      pbtParams(200),
    )
  })

  it('is idempotent on its own output', async () => {
    await fc.assert(
      fc.property(adversarialPathArb, sessionDomainArb, (value, domain) => {
        const once = sanitizeReturnPath(value, domain)
        const twice = sanitizeReturnPath(once, domain)
        expect(twice).toBe(once)
      }),
      pbtParams(200),
    )
  })
})
