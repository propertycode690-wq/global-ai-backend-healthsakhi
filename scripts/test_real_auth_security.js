import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  getValidatedJwtSecret,
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  REAL_AUTH_JWT_ISSUER,
  REAL_AUTH_JWT_AUDIENCE,
} from '../utils/realAuthUtils.js';
import {
  buildRealAttemptKey,
  buildRealIpAttemptKey,
  recordRealFailedAttempt,
} from '../middleware/realRateLimitMiddleware.js';
import { requireRealAuth, requireRealAdmin } from '../middleware/realAuthMiddleware.js';
import { pool } from '../config/db.js';
import realAuthRoutes from '../routes/realAuthRoutes.js';

const VALID_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

test('JWT secret minimum length and iss/aud validation', () => {
  delete process.env.REAL_AUTH_JWT_SECRET;
  assert.equal(getValidatedJwtSecret(), null);

  process.env.REAL_AUTH_JWT_SECRET = 'too-short-secret';
  assert.equal(getValidatedJwtSecret(), null);

  process.env.REAL_AUTH_JWT_SECRET = VALID_SECRET;
  assert.equal(getValidatedJwtSecret(), VALID_SECRET);

  const tok = signJwt({ sub: 'u@test.com', role: 'user' }, VALID_SECRET, 60);
  const payload = verifyJwt(tok, VALID_SECRET);
  assert.equal(payload.iss, REAL_AUTH_JWT_ISSUER);
  assert.equal(payload.aud, REAL_AUTH_JWT_AUDIENCE);
  assert.ok(payload.jti);

  // Tampered payload with wrong iss/aud must be rejected
  const [h, , s] = tok.split('.');
  const badBody = Buffer.from(JSON.stringify({ ...payload, iss: 'wrong-iss' })).toString('base64url');
  assert.throws(() => verifyJwt(`${h}.${badBody}.${s}`, VALID_SECRET));

  const hPwd = hashPassword('StrongPass#2026');
  assert.equal(verifyPassword('StrongPass#2026', hPwd), true);
  assert.equal(verifyPassword('WrongPass#2026', hPwd), false);
});

test('requireRealAuth and requireRealAdmin enforce secret strength and fail-closed 503', async () => {
  const mockRes = () => {
    const r = { statusCode: 200, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  };

  process.env.REAL_AUTH_JWT_SECRET = 'short';
  const rShort = mockRes();
  await requireRealAuth({ headers: {} }, rShort, () => {});
  assert.equal(rShort.statusCode, 503);

  process.env.REAL_AUTH_JWT_SECRET = VALID_SECRET;
  const userTok = signJwt({ sub: 'p@test.com', email: 'p@test.com', role: 'user', userId: 1 }, VALID_SECRET, 60);

  const origQuery = pool.query.bind(pool);
  pool.query = async () => [[]]; // not revoked
  try {
    const rUserToAdmin = mockRes();
    await requireRealAdmin({ headers: { authorization: `Bearer ${userTok}` } }, rUserToAdmin, () => {});
    assert.equal(rUserToAdmin.statusCode, 403);
  } finally {
    pool.query = origQuery;
  }
});

test('Google sub binding: first login, repeat login, changed email, duplicate identity, local collision', async () => {
  process.env.REAL_AUTH_JWT_SECRET = VALID_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

  const users = [
    { id: 1, name: 'Local Patient', email: 'local@example.com', google_sub: null, role: 'user', auth_provider: 'local' },
    { id: 2, name: 'Other User', email: 'taken@example.com', google_sub: 'g-other', role: 'user', auth_provider: 'google' },
  ];
  let nextId = 3;

  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, params = []) => {
    if (sql.includes('WHERE google_sub = ?')) {
      return [users.filter((u) => u.google_sub === params[0])];
    }
    if (sql.includes('WHERE email = ? AND id <> ?')) {
      return [users.filter((u) => u.email === params[0] && u.id !== params[1])];
    }
    if (sql.includes('WHERE email = ?')) {
      return [users.filter((u) => u.email === params[0])];
    }
    if (sql.startsWith('UPDATE real_users SET email = ? WHERE id = ?')) {
      const u = users.find((x) => x.id === params[1]);
      if (u) u.email = params[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('INSERT INTO real_users')) {
      const row = {
        id: nextId++,
        name: params[0],
        email: params[1],
        google_sub: params[2],
        role: 'user',
        auth_provider: 'google',
      };
      users.push(row);
      return [{ insertId: row.id }];
    }
    return [[]];
  };

  let mockTokenInfo = {};
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/')) {
      return { ok: true, json: async () => mockTokenInfo };
    }
    return origFetch(url, opts);
  };

  const app = express();
  app.use(express.json());
  app.use('/api/real-auth', realAuthRoutes);
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. First Google login
    mockTokenInfo = {
      aud: process.env.GOOGLE_CLIENT_ID,
      iss: 'https://accounts.google.com',
      sub: 'g-sub-1',
      email: 'g1@gmail.com',
      email_verified: true,
      name: 'G1 User',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    let res = await fetch(`${baseUrl}/api/real-auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-1' }),
    });
    assert.equal(res.status, 200);
    let data = await res.json();
    assert.equal(data.user.role, 'user');
    assert.equal(users.find((u) => u.google_sub === 'g-sub-1')?.email, 'g1@gmail.com');

    // 2. Repeat Google login
    res = await fetch(`${baseUrl}/api/real-auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-1' }),
    });
    assert.equal(res.status, 200);
    assert.equal(users.filter((u) => u.google_sub === 'g-sub-1').length, 1);

    // 3. Changed email for same Google sub
    mockTokenInfo.email = 'g1-renamed@gmail.com';
    res = await fetch(`${baseUrl}/api/real-auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-2' }),
    });
    assert.equal(res.status, 200);
    assert.equal(users.find((u) => u.google_sub === 'g-sub-1')?.email, 'g1-renamed@gmail.com');

    // 4. Duplicate identity / email collision when sub changes email to another user's email
    mockTokenInfo.email = 'taken@example.com';
    res = await fetch(`${baseUrl}/api/real-auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-3' }),
    });
    assert.equal(res.status, 409);
    data = await res.json();
    assert.equal(data.code, 'ACCOUNT_LINKING_REQUIRED');

    // 5. Local account collision: new Google sub with existing local account email must NOT silently link
    mockTokenInfo.sub = 'g-sub-new';
    mockTokenInfo.email = 'local@example.com';
    res = await fetch(`${baseUrl}/api/real-auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-4' }),
    });
    assert.equal(res.status, 409);
    data = await res.json();
    assert.equal(data.code, 'ACCOUNT_LINKING_REQUIRED');
    assert.equal(users.find((u) => u.email === 'local@example.com')?.google_sub, null);
  } finally {
    server.close();
    pool.query = origQuery;
    global.fetch = origFetch;
  }
});

test('Per-IP and per-IP/email rate-limit buckets update atomically inside FOR UPDATE', async () => {
  const ipKey = buildRealIpAttemptKey('203.0.113.10');
  const pairKey = buildRealAttemptKey('203.0.113.10', 'victim@example.com');
  assert.notEqual(ipKey, pairKey);

  const buckets = new Map();
  const origGetConn = pool.getConnection.bind(pool);
  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql, params = []) => {
      if (sql.includes('INSERT INTO real_auth_rate_limits')) {
        if (!buckets.has(params[0])) {
          buckets.set(params[0], { failure_count: 0, elapsed_sec: 0, is_locked: 0 });
        }
        return [{}];
      }
      if (sql.includes('FOR UPDATE')) {
        const b = buckets.get(params[0]);
        return [[{ failure_count: b.failure_count, elapsed_sec: b.elapsed_sec, is_locked: b.is_locked, retry_after: 900 }]];
      }
      if (sql.includes('UPDATE real_auth_rate_limits')) {
        const [nextCount, , shouldLock, key] = params;
        buckets.set(key, { failure_count: nextCount, elapsed_sec: 0, is_locked: shouldLock });
        return [{}];
      }
      return [[]];
    },
  });

  try {
    for (let i = 1; i <= 5; i++) {
      await recordRealFailedAttempt(pairKey, ipKey);
    }
    assert.equal(buckets.get(pairKey).failure_count, 5);
    assert.equal(buckets.get(pairKey).is_locked, 1);
    assert.equal(buckets.get(ipKey).failure_count, 5);
    assert.equal(buckets.get(ipKey).is_locked, 0);

    // 6th attempt must not increment locked pairKey past 5
    const sixth = await recordRealFailedAttempt(pairKey, ipKey);
    assert.equal(sixth.alreadyLocked, true);
    assert.equal(buckets.get(pairKey).failure_count, 5);
  } finally {
    pool.getConnection = origGetConn;
  }
});
