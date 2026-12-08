import { verifyUserPin, createDropToken } from './_db.js'
import {
  getClientIp,
  checkRateLimit,
  recordFailedAttempt,
  clearRateLimit,
  sendRateLimitResponse,
  USER_PIN_MAX_ATTEMPTS,
  USER_IP_MAX_ATTEMPTS,
  AUTH_WINDOW_MS,
  AUTH_LOCK_MS,
} from './_rate-limit.js'

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: 'Method Not Allowed' })
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {})
    const { slug, pin } = body

    if (typeof slug !== 'string' || typeof pin !== 'string' || !slug.trim() || !pin.trim()) {
      return res.status(400).json({ error: 'Slug and PIN are required' })
    }

    const normalizedSlug = slug.trim().toLowerCase()
    const trimmedPin = pin.trim()
    if (normalizedSlug.length > 64 || trimmedPin.length > 64) {
      return res.status(400).json({ error: 'Invalid username or PIN format' })
    }

    const ip = getClientIp(req)
    const slugKey = `slug:${normalizedSlug}:user`
    const ipKey = `ip:${ip}:user`

    const limitCheck = await checkRateLimit([slugKey, ipKey])
    if (!limitCheck.allowed) {
      return sendRateLimitResponse(res, limitCheck.retryAfterSeconds)
    }

    const user = await verifyUserPin(normalizedSlug, trimmedPin)
    if (!user) {
      const failure = await recordFailedAttempt([
        { key: slugKey, maxAttempts: USER_PIN_MAX_ATTEMPTS, windowMs: AUTH_WINDOW_MS, lockMs: AUTH_LOCK_MS },
        { key: ipKey, maxAttempts: USER_IP_MAX_ATTEMPTS, windowMs: AUTH_WINDOW_MS, lockMs: AUTH_LOCK_MS },
      ])
      if (failure.locked) {
        return sendRateLimitResponse(res, failure.retryAfterSeconds)
      }
      return res.status(401).json({ valid: false, error: 'Invalid username or PIN' })
    }

    await clearRateLimit([slugKey])
    const token = createDropToken(user.slug, user.folderId)

    return res.status(200).json({
      valid: true,
      token,
      slug: user.slug,
      name: user.name,
    })
  } catch (error) {
    console.error('Error authenticating user:', error)
    return res.status(500).json({ valid: false, error: 'Authentication service error' })
  }
}
