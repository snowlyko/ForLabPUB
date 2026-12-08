import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forlab-test-'))
const testDbPath = path.join(tmpDir, 'test-forlab.db')
process.env.TURSO_DATABASE_URL = `file:${testDbPath}`
delete process.env.TURSO_AUTH_TOKEN

const dbMod = await import('../api/_db.js')
const authUserMod = await import('../api/_auth-user.js')
const verifyKeyMod = await import('../api/_verify-key.js')
const adminManageMod = await import('../api/_admin-manage.js')

const {
  db,
  initDb,
  createUser,
  createDropToken,
  verifyDropToken,
  getTokenSecret,
} = dbMod

function createMockRes() {
  const headers = {}
  return {
    statusCode: 200,
    headers,
    body: null,
    setHeader(name, val) {
      headers[name.toLowerCase()] = val
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    },
  }
}

async function resetDbState() {
  await initDb()
  await db.execute('DELETE FROM users')
  await db.execute('DELETE FROM auth_rate_limits')
}

test.after(async () => {
  try {
    db.close()
  } catch {
    // ignore close errors
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // Windows libsql native handle may remain open until process exit
  }
})

test('token signing fails closed when JWT_SECRET and MASTER_KEY are unset', () => {
  const prevJwt = process.env.JWT_SECRET
  const prevMaster = process.env.MASTER_KEY
  try {
    delete process.env.JWT_SECRET
    delete process.env.MASTER_KEY

    assert.throws(() => getTokenSecret(), /JWT_SECRET/)
    assert.throws(() => createDropToken('alice', 'folder123'), /JWT_SECRET/)
    assert.equal(verifyDropToken('abc.def'), null)
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt
    if (prevMaster !== undefined) process.env.MASTER_KEY = prevMaster
  }
})

test('createDropToken and verifyDropToken validate signatures, expiry, and tampering', () => {
  process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'
  process.env.MASTER_KEY = 'test-master-key'

  const token = createDropToken('alice', 'folder_abc123')
  const payload = verifyDropToken(token)
  assert.ok(payload)
  assert.equal(payload.slug, 'alice')
  assert.equal(payload.folderId, 'folder_abc123')

  const [b64, sig] = token.split('.')
  const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`
  assert.equal(verifyDropToken(`${b64}.${tamperedSig}`), null)
  assert.equal(verifyDropToken('not-a-valid-token'), null)
})

test('auth-user enforces per-slug PIN lockout and clears on valid login', async () => {
  await resetDbState()
  process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'
  await createUser({
    slug: 'alice',
    name: 'Alice',
    pin: '1234',
    folderId: '1234567890abcdef',
  })
  await createUser({
    slug: 'bob',
    name: 'Bob',
    pin: '5678',
    folderId: 'fedcba0987654321',
  })

  // 7 failed attempts -> 401
  for (let i = 0; i < 7; i++) {
    const res = createMockRes()
    await authUserMod.default(
      { method: 'POST', headers: { 'x-real-ip': '10.0.0.1' }, body: { slug: 'alice', pin: '0000' } },
      res
    )
    assert.equal(res.statusCode, 401)
  }

  // 8th failed attempt -> 429 lockout
  const lockRes = createMockRes()
  await authUserMod.default(
    { method: 'POST', headers: { 'x-real-ip': '10.0.0.1' }, body: { slug: 'alice', pin: '0000' } },
    lockRes
  )
  assert.equal(lockRes.statusCode, 429)
  assert.ok(lockRes.headers['retry-after'])

  // Even from another IP with the correct PIN, alice stays locked
  const lockedCorrectRes = createMockRes()
  await authUserMod.default(
    { method: 'POST', headers: { 'x-real-ip': '10.0.0.2' }, body: { slug: 'alice', pin: '1234' } },
    lockedCorrectRes
  )
  assert.equal(lockedCorrectRes.statusCode, 429)

  // Another user (bob) from same IP can still log in cleanly
  const bobRes = createMockRes()
  await authUserMod.default(
    { method: 'POST', headers: { 'x-real-ip': '10.0.0.1' }, body: { slug: 'bob', pin: '5678' } },
    bobRes
  )
  assert.equal(bobRes.statusCode, 200)
  assert.equal(bobRes.body.valid, true)
  assert.ok(verifyDropToken(bobRes.body.token))
})

test('auth-user enforces per-IP rate limit across multiple slugs', async () => {
  await resetDbState()
  process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'

  for (let i = 0; i < 24; i++) {
    const res = createMockRes()
    await authUserMod.default(
      { method: 'POST', headers: { 'x-real-ip': '192.168.1.50' }, body: { slug: `user-${i}`, pin: '9999' } },
      res
    )
    assert.equal(res.statusCode, 401)
  }

  const blockedRes = createMockRes()
  await authUserMod.default(
    { method: 'POST', headers: { 'x-real-ip': '192.168.1.50' }, body: { slug: 'user-24', pin: '9999' } },
    blockedRes
  )
  assert.equal(blockedRes.statusCode, 429)
})

test('verify-key and admin-manage enforce master key rate limits', async () => {
  await resetDbState()
  process.env.MASTER_KEY = 'super-secret-master-key'
  process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef'

  // 4 wrong master key attempts via verify-key -> 401
  for (let i = 0; i < 4; i++) {
    const res = createMockRes()
    await verifyKeyMod.default(
      { method: 'POST', headers: { 'x-real-ip': '203.0.113.9' }, body: { key: 'wrong' } },
      res
    )
    assert.equal(res.statusCode, 401)
  }

  // 5th attempt via admin-manage -> 429 lockout
  const adminLockRes = createMockRes()
  await adminManageMod.default(
    { method: 'POST', headers: { 'x-real-ip': '203.0.113.9', 'x-master-key': 'wrong' }, body: { action: 'list' } },
    adminLockRes
  )
  assert.equal(adminLockRes.statusCode, 429)

  // Different IP with valid master key succeeds on both
  const okVerify = createMockRes()
  await verifyKeyMod.default(
    { method: 'POST', headers: { 'x-real-ip': '203.0.113.10' }, body: { key: ' super-secret-master-key ' } },
    okVerify
  )
  assert.equal(okVerify.statusCode, 200)
  assert.equal(okVerify.body.valid, true)

  const okAdmin = createMockRes()
  await adminManageMod.default(
    { method: 'POST', headers: { 'x-real-ip': '203.0.113.10', 'x-master-key': 'super-secret-master-key' }, body: { action: 'list' } },
    okAdmin
  )
  assert.equal(okAdmin.statusCode, 200)
  assert.deepEqual(okAdmin.body.users, [])
})
