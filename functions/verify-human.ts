import type { Env } from './_shared/session'
import { verificationFrame } from './_shared/verificationFrame'
import { verificationOrigin } from '../src/utils/verificationOrigin'

export const onRequestGet: PagesFunction<Env> = ({ request, env }) => {
  const origin = verificationOrigin(env.VITE_TURNSTILE_FRAME_ORIGIN)
  if (origin && new URL(request.url).origin !== origin) return new Response(null, { status: 404 })
  return verificationFrame(origin ? new URL(env.SESSION_DOMAIN).origin : undefined)
}

export const onRequest: PagesFunction<Env> = ({ request, env }) => {
  const origin = verificationOrigin(env.VITE_TURNSTILE_FRAME_ORIGIN)
  if (origin && new URL(request.url).origin !== origin) return new Response(null, { status: 404 })
  return new Response(null, { status: 405, headers: { Allow: 'GET' } })
}
