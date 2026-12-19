import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { describeError, isAtLeast, isS3Failure, S3Error, safeProviderCode } from '../../functions/_shared/s3'
import { DriveHttpError, SaveConflictError, TokenExpiredError } from '../../src/api/driveEntries'
import { ResponseTooLargeError } from '../../src/api/limitedResponse'
import { s3Failure, S3TransferBusyError, S3TransferError } from '../../src/api/s3Errors'
import { folderNameForHostname, folderNameForOrigin } from '../../src/utils/folderName'
import {
  getHolidayDisplayName,
  HOLIDAY_COUNTRY_CODES,
  isHolidayCountry,
  isHolidayCountryCode,
} from '../../src/utils/holidays'
import { pbtParams } from './_helpers/pbt'

const SAFE_ERROR_CODES = new Set([
  'AccessDenied', 'InvalidIdentityToken', 'ExpiredToken', 'ExpiredTokenException',
  'Throttling', 'ThrottlingException', 'SlowDown', 'RequestTimeout',
  'SignatureDoesNotMatch', 'NoSuchBucket', 'NoSuchKey', 'InternalError',
])

describe('pure guards and sanitizers property tests', () => {
  it('folderNameForOrigin never treats lookalike domains such as localhost.example.com as dev', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('localhost', '127.0.0.1', '[::1]'),
        fc.constantFrom('example.com', 'linger.app', 'my-domain.org'),
        fc.constantFrom('http', 'https'),
        (devHost, suffixDomain, scheme) => {
          const cleanDevHost = devHost.replace(/^\[|\]$/g, '')
          expect(folderNameForHostname(devHost)).toBe('linger_diary_dev')
          expect(folderNameForOrigin(`${scheme}://${devHost}:8788/path`)).toBe('linger_diary_dev')

          if (cleanDevHost !== '::1') {
            const lookalike = `${cleanDevHost}.${suffixDomain}`
            expect(folderNameForOrigin(`${scheme}://${lookalike}`)).toBe('linger_diary')
          }

          const stagingHost = `staging.${suffixDomain}`
          expect(folderNameForOrigin(`${scheme}://${stagingHost}`)).toBe('linger_diary_staging')
        },
      ),
      pbtParams(60),
    )

    await fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (arbitrary) => {
        const result = folderNameForOrigin(arbitrary)
        expect(['linger_diary', 'linger_diary_dev', 'linger_diary_staging']).toContain(result)
      }),
      pbtParams(150),
    )
  })

  it('describeError and safeProviderCode never leak arbitrary error text or diary content', async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 160 }),
        fc.integer({ min: 100, max: 599 }),
        (secretMessage, status) => {
          const err = new S3Error(status, secretMessage)
          const described = describeError(err)
          if (SAFE_ERROR_CODES.has(described)) {
            expect(safeProviderCode(secretMessage)).toBe(described)
          } else {
            expect(described).toBe(`Request failed (HTTP ${status})`)
          }

          const generic = describeError(new Error(secretMessage))
          const validGeneric = SAFE_ERROR_CODES.has(generic)
            || generic === 'Error occurred'
            || generic === 'No Google ID token in this session — sign out and sign in again'
          expect(validGeneric).toBe(true)
        },
      ),
      pbtParams(200),
    )
  })

  it('isAtLeast compares arbitrary non-negative integer strings numerically (not lexicographically)', async () => {
    await fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 30n }),
        fc.bigInt({ min: 0n, max: 10n ** 30n }),
        (a, b) => {
          expect(isAtLeast(a.toString(), b.toString())).toBe(a >= b)
        },
      ),
      pbtParams(200),
    )

    await fc.assert(
      fc.property(
        fc.string({ maxLength: 30 }).filter(s => {
          try { BigInt(s); return false } catch { return true }
        }),
        fc.string({ maxLength: 30 }),
        (bad, other) => {
          expect(isAtLeast(bad, other)).toBe(false)
        },
      ),
      pbtParams(100),
    )
  })

  it('s3Failure always returns a valid S3Failure code for arbitrary errors', async () => {
    const errorArb = fc.oneof(
      fc.anything(),
      fc.constant(new ResponseTooLargeError()),
      fc.constant(new TokenExpiredError()),
      fc.constant(new S3TransferBusyError()),
      fc.constant(new SaveConflictError(null)),
      fc.constant(new TypeError('Failed to fetch')),
      fc.constantFrom('auth', 'denied', 'network', 'timeout', 'busy', 'conflict', 'missing', 'bucket', 'throttled', 'too_large', 'unknown')
        .map(code => new S3TransferError(code)),
      fc.tuple(fc.integer({ min: 400, max: 599 }), fc.string({ maxLength: 30 }))
        .map(([status, msg]) => new S3Error(status, msg)),
      fc.tuple(fc.integer({ min: 400, max: 599 }), fc.boolean())
        .map(([status, busy]) => new DriveHttpError(status, 'err', busy)),
    )

    await fc.assert(
      fc.property(errorArb, (err) => {
        expect(isS3Failure(s3Failure(err))).toBe(true)
      }),
      pbtParams(200),
    )
  })

  it('holidays helpers select localName iff country matches primary language regardless of BCP-47 casing/region', async () => {
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 30 }),
        fc.string({ minLength: 1, maxLength: 30 }),
        fc.constantFrom<'off' | 'JP' | 'US' | 'GB' | 'DE' | 'FR'>('off', ...HOLIDAY_COUNTRY_CODES),
        fc.constantFrom('ja', 'ja-JP', 'JA-jp', 'en', 'en-US', 'en-GB', 'de', 'de-AT', 'fr', 'fr-CA', 'es'),
        (localName, name, country, uiLanguage) => {
          expect(isHolidayCountry(country)).toBe(true)
          expect(isHolidayCountryCode(country)).toBe(country !== 'off')

          const display = getHolidayDisplayName({ localName, name }, country, uiLanguage)
          expect([localName, name]).toContain(display)

          const base = uiLanguage.split('-')[0].toLowerCase()
          const matchesPrimary =
            (country === 'JP' && base === 'ja') ||
            ((country === 'US' || country === 'GB') && base === 'en') ||
            (country === 'DE' && base === 'de') ||
            (country === 'FR' && base === 'fr')
          expect(display).toBe(matchesPrimary ? localName : name)
        },
      ),
      pbtParams(150),
    )
  })
})
