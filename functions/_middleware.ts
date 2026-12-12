import { verificationOrigin } from '../src/utils/verificationOrigin'
import type { Env } from './_shared/session'

// Root middleware: attach a per-request CSP nonce to HTML responses.
//
// Cloudflare Bot Fight Mode (JavaScript Detections) injects an inline script
// (/cdn-cgi/challenge-platform/.../jsd/main.js) whose token changes on every
// request, so it cannot be allow-listed with a static hash. Cloudflare documents
// that when the CSP *response header* carries a script nonce, it stamps that same
// nonce onto the scripts it injects (by parsing the header). So we attach a fresh
// nonce to every HTML response; our own inline scripts keep being allow-listed by
// their build-time hashes (hashes and nonces coexist in script-src).
//
// Non-HTML responses (the JSON /api/* and /auth/* endpoints, static assets) are
// passed through untouched.

// Keep the static Pages header short. Allow only regional STS and S3
// virtual-host endpoints, without granting all AWS services connect access.
const awsConnections = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'af-south-1',
  'ap-east-1', 'ap-east-2', 'ap-south-1', 'ap-south-2', 'ap-northeast-1',
  'ap-northeast-2', 'ap-northeast-3', 'ap-southeast-1', 'ap-southeast-2',
  'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-6', 'ap-southeast-7',
  'ca-central-1', 'ca-west-1', 'eu-central-1', 'eu-central-2', 'eu-west-1',
  'eu-west-2', 'eu-west-3', 'eu-north-1', 'eu-south-1', 'eu-south-2',
  'il-central-1', 'me-central-1', 'me-south-1', 'mx-central-1', 'sa-east-1',
].flatMap(region => [`https://sts.${region}.amazonaws.com`, `https://*.s3.${region}.amazonaws.com`]).join(' ')

function randomNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

export const onRequest: PagesFunction<Env> = async (context) => {
  const origin = verificationOrigin(context.env?.VITE_TURNSTILE_FRAME_ORIGIN)
  const url = new URL(context.request.url)
  if (origin && url.origin === origin && url.pathname !== '/verify-human') {
    return new Response(null, { status: 404 })
  }
  const response = await context.next()

  const contentType = response.headers.get('Content-Type') ?? ''
  if (!contentType.includes('text/html')) return response

  const csp = response.headers.get('Content-Security-Policy')
  // Only touch responses that already define a script-src without an existing nonce.
  const scriptSrcMatch = csp ? /script-src ([^;]*)/.exec(csp) : null
  if (!csp || !scriptSrcMatch || /'nonce-/.test(scriptSrcMatch[1])) return response

  const nonce = randomNonce()
  const withNonce = csp.replace(
    /script-src ([^;]*)/,
    (_match, sources: string) => `script-src ${sources.trim()} 'nonce-${nonce}'`,
  )

  const headers = new Headers(response.headers)
  headers.set('Content-Security-Policy', withNonce
    .replace("frame-src 'self'", `frame-src ${origin ?? url.origin}/verify-human`)
    .replace(/connect-src 'self'/, `connect-src 'self' ${awsConnections}`))
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
