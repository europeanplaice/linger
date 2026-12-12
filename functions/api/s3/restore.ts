import { jsonResponse } from '../../_shared/session'

// Old clients must reload. Never proxy AWS requests or diary text.
export const onRequestPost: PagesFunction = () => jsonResponse({ error: 'Direct browser access to S3 is required' }, 410)
export const onRequestGet = onRequestPost
