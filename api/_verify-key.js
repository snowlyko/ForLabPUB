import { timingSafeEqualStrings } from './_db.js'
import {
  getClientIp,
  checkRateLimit,
  recordFailedAttempt,
  clearRateLimit,
  sendRateLimitResponse,
  MASTER_IP_MAX_ATTEMPTS,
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
    const { key } = body
    const masterKey = process.env.MASTER_KEY

    if (!masterKey || !masterKey.trim()) {
      console.error('[ForLab] Server Error: MASTER_KEY environment variable is not configured!')
      return res.status(500).json({
        valid: false,
        error: 'MASTER_KEY is not configured in Vercel Environment Variables. Please add MASTER_KEY in Vercel Project Settings.',
      })
    }

    const ip = getClientIp(req)
    const masterIpKey = `ip:${ip}:master`
    const limitCheck = await checkRateLimit([masterIpKey])
    if (!limitCheck.allowed) {
      return sendRateLimitResponse(res, limitCheck.retryAfterSeconds)
    }

    if (typeof key === 'string' && key.trim().length > 0 && timingSafeEqualStrings(key.trim(), masterKey.trim())) {
      await clearRateLimit([masterIpKey])
      return res.status(200).json({ valid: true })
    }

    const failure = await recordFailedAttempt([
      { key: masterIpKey, maxAttempts: MASTER_IP_MAX_ATTEMPTS, windowMs: AUTH_WINDOW_MS, lockMs: AUTH_LOCK_MS },
    ])
    if (failure.locked) {
      return sendRateLimitResponse(res, failure.retryAfterSeconds)
    }
    return res.status(401).json({ valid: false, error: 'Incorrect master key' })
  } catch (err) {
    return res.status(500).json({ valid: false, error: err.message || 'Server authentication error' })
  }
}
