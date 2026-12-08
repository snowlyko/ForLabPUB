import { db, initDb } from './_db.js'

export const USER_PIN_MAX_ATTEMPTS = 8
export const USER_IP_MAX_ATTEMPTS = 25
export const MASTER_IP_MAX_ATTEMPTS = 5
export const AUTH_WINDOW_MS = 15 * 60 * 1000
export const AUTH_LOCK_MS = 15 * 60 * 1000

/**
 * Extracts a normalized client IP from Vercel/Express request headers.
 */
export function getClientIp(req) {
  const realIp = req?.headers?.['x-real-ip']
  const forwardedFor = req?.headers?.['x-forwarded-for']
  const raw =
    (typeof realIp === 'string' && realIp) ||
    (typeof forwardedFor === 'string' && forwardedFor.split(',')[0]) ||
    req?.ip ||
    req?.socket?.remoteAddress ||
    'unknown'

  return String(raw).trim().replace(/^::ffff:/, '') || 'unknown'
}

/**
 * Checks whether any rate-limit key is currently locked.
 */
export async function checkRateLimit(keys, now = Date.now()) {
  if (!Array.isArray(keys) || keys.length === 0) {
    return { allowed: true, retryAfterSeconds: 0 }
  }

  await initDb()
  const placeholders = keys.map(() => '?').join(', ')
  const res = await db.execute({
    sql: `SELECT key, locked_until FROM auth_rate_limits WHERE key IN (${placeholders})`,
    args: keys,
  })

  let maxLockedUntil = 0
  for (const row of res.rows) {
    const lockedUntil = Number(row.locked_until || 0)
    if (lockedUntil > now && lockedUntil > maxLockedUntil) {
      maxLockedUntil = lockedUntil
    }
  }

  if (maxLockedUntil > now) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((maxLockedUntil - now) / 1000)),
    }
  }

  return { allowed: true, retryAfterSeconds: 0 }
}

/**
 * Records a failed authentication attempt across one or more rate-limit rules.
 */
export async function recordFailedAttempt(rules, now = Date.now()) {
  if (!Array.isArray(rules) || rules.length === 0) {
    return { locked: false, retryAfterSeconds: 0 }
  }

  await initDb()
  let maxLockedUntil = 0

  for (const rule of rules) {
    const { key, maxAttempts, windowMs, lockMs } = rule
    const existing = await db.execute({
      sql: 'SELECT attempts, window_start, locked_until FROM auth_rate_limits WHERE key = ?',
      args: [key],
    })

    let attempts = 1
    let windowStart = now
    let lockedUntil = 0

    if (existing.rows.length > 0) {
      const row = existing.rows[0]
      const prevLockedUntil = Number(row.locked_until || 0)
      const prevWindowStart = Number(row.window_start || 0)
      const prevAttempts = Number(row.attempts || 0)

      if (prevLockedUntil > now) {
        attempts = prevAttempts
        windowStart = prevWindowStart
        lockedUntil = prevLockedUntil
      } else if (now - prevWindowStart < windowMs) {
        attempts = prevAttempts + 1
        windowStart = prevWindowStart
        lockedUntil = attempts >= maxAttempts ? now + lockMs : 0
      } else {
        attempts = 1
        windowStart = now
        lockedUntil = attempts >= maxAttempts ? now + lockMs : 0
      }
    } else if (attempts >= maxAttempts) {
      lockedUntil = now + lockMs
    }

    await db.execute({
      sql: `
        INSERT INTO auth_rate_limits (key, attempts, window_start, locked_until)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          attempts = excluded.attempts,
          window_start = excluded.window_start,
          locked_until = excluded.locked_until
      `,
      args: [key, attempts, windowStart, lockedUntil],
    })

    if (lockedUntil > maxLockedUntil) {
      maxLockedUntil = lockedUntil
    }
  }

  if (maxLockedUntil > now) {
    return {
      locked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((maxLockedUntil - now) / 1000)),
    }
  }

  return { locked: false, retryAfterSeconds: 0 }
}

/**
 * Clears rate-limit state for the given keys after a successful login.
 */
export async function clearRateLimit(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return
  await initDb()
  const placeholders = keys.map(() => '?').join(', ')
  await db.execute({
    sql: `DELETE FROM auth_rate_limits WHERE key IN (${placeholders})`,
    args: keys,
  })
}

export function formatRetryMessage(retryAfterSeconds) {
  if (retryAfterSeconds >= 60) {
    const mins = Math.ceil(retryAfterSeconds / 60)
    return `Too many failed attempts. Please try again in ${mins} minute${mins === 1 ? '' : 's'}.`
  }
  return `Too many failed attempts. Please try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`
}

export function sendRateLimitResponse(res, retryAfterSeconds) {
  res.setHeader('Retry-After', String(retryAfterSeconds))
  return res.status(429).json({
    valid: false,
    error: formatRetryMessage(retryAfterSeconds),
  })
}
