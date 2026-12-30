import express from 'express';
import { pool } from '../config/db.js';
import { requireRealAuth, requireRealAdmin } from '../middleware/realAuthMiddleware.js';
import {
  buildRealAttemptKey,
  buildRealIpAttemptKey,
  checkRealLoginLockStatus,
  recordRealFailedAttempt,
  resetRealRateLimitIfUnlocked,
} from '../middleware/realRateLimitMiddleware.js';
import { isTwoFactorOnForEmail } from '../services/adminSecurityService.js';
import { recordActivityInBackground } from '../services/activityService.js';
import { getValidatedJwtSecret, hashPassword, signJwt, verifyPassword } from '../utils/realAuthUtils.js';

const router = express.Router();

/**
 * POST /api/real-auth/register
 * Public Patient/User registration. Always assigns role = 'user' server-side.
 */
router.post('/register', async (req, res) => {
  const jwtSecret = getValidatedJwtSecret();
  if (!jwtSecret) {
    return res.status(503).json({
      success: false,
      error: 'Real authentication is not configured on the server.',
    });
  }

  const { name, email, password } = req.body || {};
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanPass = typeof password === 'string' ? password.trim() : '';

  if (!cleanName || !cleanEmail || !cleanPass) {
    return res.status(400).json({
      success: false,
      error: 'Name, email, and password are required.',
    });
  }
  if (cleanPass.length < 8) {
    return res.status(400).json({
      success: false,
      error: 'Password must be at least 8 characters.',
    });
  }

  try {
    const [existing] = await pool.query(
      'SELECT id FROM real_users WHERE email = ? LIMIT 1',
      [cleanEmail]
    );
    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'An account with this email already exists.',
      });
    }

    const passwordHash = hashPassword(cleanPass);
    const [result] = await pool.query(
      `INSERT INTO real_users (name, email, password_hash, role, auth_provider)
       VALUES (?, ?, ?, 'user', 'local')`,
      [cleanName, cleanEmail, passwordHash]
    );
    recordActivityInBackground({ action: 'New User Registered', target: `${cleanName} (${cleanEmail})`, category: 'User Registration' });

    const expiresInSeconds = Number(process.env.REAL_AUTH_JWT_EXPIRES_SECONDS) || 7200;
    const user = {
      id: result.insertId,
      email: cleanEmail,
      name: cleanName,
      role: 'user',
    };
    const token = signJwt({ sub: cleanEmail, userId: user.id, ...user }, jwtSecret, expiresInSeconds);

    return res.status(201).json({
      success: true,
      token,
      expiresIn: expiresInSeconds,
      user,
    });
  } catch (err) {
    console.error('[RealAuth] Registration error:', err.message);
    return res.status(503).json({
      success: false,
      error: 'Registration service temporarily unavailable.',
    });
  }
});

/**
 * POST /api/real-auth/login
 * Authenticates Admin and Patient accounts against real_users using scrypt + rate limiting.
 * Never trusts a role supplied by the client.
 */
router.post('/login', async (req, res) => {
  const jwtSecret = getValidatedJwtSecret();
  if (!jwtSecret) {
    return res.status(503).json({
      success: false,
      error: 'Real authentication is not configured on the server.',
    });
  }

  const { email, password } = req.body || {};
  if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({
      success: false,
      error: 'Email and password are required.',
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const attemptKey = buildRealAttemptKey(req.ip, normalizedEmail);
  const ipKey = buildRealIpAttemptKey(req.ip);

  try {
    const lockState = await checkRealLoginLockStatus(attemptKey, ipKey);
    if (lockState.locked) {
      res.set('Retry-After', String(lockState.retryAfter));
      return res.status(429).json({
        success: false,
        error: 'Too many failed login attempts. Please try again later.',
      });
    }
  } catch (err) {
    console.error('[RealAuth] Rate-limit store unavailable:', err.message);
    return res.status(503).json({
      success: false,
      error: 'Authentication service temporarily unavailable.',
    });
  }

  let authenticatedUser = null;
  try {
    const [rows] = await pool.query(
      'SELECT id, name, email, password_hash, role FROM real_users WHERE email = ? LIMIT 1',
      [normalizedEmail]
    );
    if (rows.length > 0 && rows[0].password_hash && verifyPassword(password.trim(), rows[0].password_hash)) {
      authenticatedUser = {
        id: rows[0].id,
        email: rows[0].email,
        name: rows[0].name,
        role: rows[0].role === 'admin' ? 'admin' : 'user',
      };
    }
  } catch (dbErr) {
    console.error('[RealAuth] User lookup failed:', dbErr.message);
    return res.status(503).json({
      success: false,
      error: 'Authentication service temporarily unavailable.',
    });
  }

  if (!authenticatedUser) {
    try {
      const failResult = await recordRealFailedAttempt(attemptKey, ipKey);
      if (failResult.alreadyLocked) {
        res.set('Retry-After', String(failResult.retryAfter));
        return res.status(429).json({
          success: false,
          error: 'Too many failed login attempts. Please try again later.',
        });
      }
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password.',
      });
    } catch (err) {
      console.error('[RealAuth] Rate-limit update failed:', err.message);
      return res.status(503).json({
        success: false,
        error: 'Authentication service temporarily unavailable.',
      });
    }
  }

  try {
    const resetResult = await resetRealRateLimitIfUnlocked(attemptKey, ipKey);
    if (resetResult.locked) {
      res.set('Retry-After', String(resetResult.retryAfter));
      return res.status(429).json({
        success: false,
        error: 'Account temporarily locked due to failed attempts.',
      });
    }
  } catch (err) {
    console.error('[RealAuth] Rate-limit reset failed:', err.message);
    return res.status(503).json({
      success: false,
      error: 'Authentication service temporarily unavailable.',
    });
  }

  // This page has no field for the second step, so it must not be a way around it
  if (authenticatedUser.role === 'admin') {
    try {
      if (await isTwoFactorOnForEmail(authenticatedUser.email)) {
        return res.status(403).json({
          success: false,
          error: 'This account uses an authenticator app. Please use the main sign-in page.',
        });
      }
    } catch (err) {
      console.error('[RealAuth] Two-factor check failed:', err.message);
      return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable.' });
    }
  }

  const expiresInSeconds = Number(process.env.REAL_AUTH_JWT_EXPIRES_SECONDS) || 7200;
  const token = signJwt(
    {
      sub: authenticatedUser.email,
      userId: authenticatedUser.id,
      email: authenticatedUser.email,
      name: authenticatedUser.name,
      role: authenticatedUser.role,
    },
    jwtSecret,
    expiresInSeconds
  );

  return res.json({
    success: true,
    token,
    expiresIn: expiresInSeconds,
    user: authenticatedUser,
  });
});

/**
 * POST /api/real-auth/google
 * Real Google ID token verification; always assigns role = 'user' for new users and blocks admin accounts.
 */
router.post('/google', async (req, res) => {
  const jwtSecret = getValidatedJwtSecret();
  const googleClientId = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_ID.trim();

  if (!jwtSecret || !googleClientId) {
    return res.status(503).json({
      success: false,
      error: 'Google Sign-In is not configured on the server.',
    });
  }

  const { credential } = req.body || {};
  if (!credential || typeof credential !== 'string') {
    return res.status(400).json({
      success: false,
      error: 'Google ID token (credential) is required.',
    });
  }

  let tokenInfo;
  try {
    const verifyRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
    );
    tokenInfo = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok || tokenInfo.aud !== googleClientId) {
      return res.status(401).json({
        success: false,
        error: 'Invalid Google ID token.',
      });
    }
    const emailVerified = tokenInfo.email_verified === true || tokenInfo.email_verified === 'true';
    const googleSub = typeof tokenInfo.sub === 'string' ? tokenInfo.sub.trim() : '';
    const validIssuers = new Set(['accounts.google.com', 'https://accounts.google.com']);
    const issuerValid = !tokenInfo.iss || validIssuers.has(tokenInfo.iss);
    const notExpired = !tokenInfo.exp || Number(tokenInfo.exp) > Math.floor(Date.now() / 1000);

    if (!emailVerified || !tokenInfo.email || !googleSub || !issuerValid || !notExpired) {
      return res.status(401).json({
        success: false,
        error: 'Google account verification failed.',
      });
    }
  } catch (err) {
    console.error('[RealAuth] Google token verification error:', err.message);
    return res.status(503).json({
      success: false,
      error: 'Unable to verify Google token right now.',
    });
  }

  const googleSub = tokenInfo.sub.trim();
  const email = tokenInfo.email.trim().toLowerCase();
  const name = (tokenInfo.name || email.split('@')[0]).trim();

  try {
    // 1. Primary lookup by stable Google subject (sub)
    const [existingBySub] = await pool.query(
      'SELECT id, name, email, role FROM real_users WHERE google_sub = ? LIMIT 1',
      [googleSub]
    );

    let userId;
    let userName = name;
    let userEmail = email;

    if (existingBySub.length > 0) {
      if (existingBySub[0].role === 'admin') {
        return res.status(403).json({
          success: false,
          error: 'Administrator accounts must sign in with email and password.',
        });
      }
      userId = existingBySub[0].id;
      userName = existingBySub[0].name || name;

      // Sync changed Google email if it does not collide with another account
      if (existingBySub[0].email !== email) {
        const [emailOwner] = await pool.query(
          'SELECT id FROM real_users WHERE email = ? AND id <> ? LIMIT 1',
          [email, userId]
        );
        if (emailOwner.length > 0) {
          return res.status(409).json({
            success: false,
            code: 'ACCOUNT_LINKING_REQUIRED',
            error: 'This email is already associated with another account.',
          });
        }
        await pool.query('UPDATE real_users SET email = ? WHERE id = ?', [email, userId]);
      }
    } else {
      // 2. Do NOT silently link an existing local account by email
      const [existingByEmail] = await pool.query(
        'SELECT id, auth_provider, google_sub FROM real_users WHERE email = ? LIMIT 1',
        [email]
      );
      if (existingByEmail.length > 0) {
        return res.status(409).json({
          success: false,
          code: 'ACCOUNT_LINKING_REQUIRED',
          error: 'An account with this email already exists. Please sign in with your email and password.',
        });
      }

      const [insertRes] = await pool.query(
        `INSERT INTO real_users (name, email, google_sub, password_hash, role, auth_provider)
         VALUES (?, ?, ?, NULL, 'user', 'google')`,
        [name, email, googleSub]
      );
      userId = insertRes.insertId;
      recordActivityInBackground({ action: 'New User Registered', target: `${name} (${email})`, category: 'User Registration' });
    }

    const expiresInSeconds = Number(process.env.REAL_AUTH_JWT_EXPIRES_SECONDS) || 7200;
    const user = { id: userId, email: userEmail, name: userName, role: 'user', provider: 'google' };
    const token = signJwt(
      { sub: email, userId, email, name: userName, role: 'user' },
      jwtSecret,
      expiresInSeconds
    );

    return res.json({
      success: true,
      token,
      expiresIn: expiresInSeconds,
      user,
    });
  } catch (err) {
    console.error('[RealAuth] Google user upsert failed:', err.message);
    return res.status(503).json({
      success: false,
      error: 'Authentication service temporarily unavailable.',
    });
  }
});

/**
 * GET /api/real-auth/me
 */
router.get('/me', requireRealAuth, (req, res) => {
  return res.json({
    success: true,
    user: {
      id: req.realUser.id,
      email: req.realUser.email,
      name: req.realUser.name,
      role: req.realUser.role,
    },
  });
});

/**
 * POST /api/real-auth/logout
 */
router.post('/logout', requireRealAuth, async (req, res) => {
  try {
    await pool.query(
      `INSERT INTO real_revoked_tokens (jti, expires_at)
       VALUES (?, FROM_UNIXTIME(?))
       ON DUPLICATE KEY UPDATE jti = jti`,
      [req.realUser.jti, req.realUser.exp]
    );
    await pool.query('DELETE FROM real_revoked_tokens WHERE expires_at < NOW()').catch(() => {});
    return res.json({ success: true, message: 'Signed out and token revoked.' });
  } catch (err) {
    console.error('[RealAuth] Logout revocation failed:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Failed to revoke session token.',
    });
  }
});

/**
 * POST /api/real-auth/change-password
 * Authenticated password change for real_users; verifies current password and revokes active token.
 */
router.post('/change-password', requireRealAuth, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!currentPassword || !newPassword || newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        error: 'Current password and a new password of at least 8 characters are required.',
      });
    }
    const [rows] = await pool.query(
      'SELECT id, password_hash FROM real_users WHERE id = ? LIMIT 1',
      [req.realUser.id]
    );
    if (rows.length === 0 || !rows[0].password_hash || !verifyPassword(currentPassword, rows[0].password_hash)) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
    }
    const nextHash = hashPassword(newPassword);
    await pool.query('UPDATE real_users SET password_hash = ? WHERE id = ?', [nextHash, req.realUser.id]);
    await pool.query(
      'INSERT INTO real_revoked_tokens (jti, expires_at) VALUES (?, FROM_UNIXTIME(?)) ON DUPLICATE KEY UPDATE jti = jti',
      [req.realUser.jti, req.realUser.exp]
    ).catch(() => {});
    return res.json({ success: true, message: 'Password updated. Please sign in again.' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/real-auth/admin/status
 * Protected Admin-only endpoint for verifying server-side Admin role enforcement.
 */
router.get('/admin/status', requireRealAdmin, (req, res) => {
  return res.json({
    success: true,
    message: 'Admin authorization verified.',
    admin: {
      id: req.realUser.id,
      email: req.realUser.email,
      role: req.realUser.role,
    },
  });
});

export default router;
