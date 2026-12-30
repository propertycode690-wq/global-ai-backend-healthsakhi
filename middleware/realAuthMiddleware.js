import { pool } from '../config/db.js';
import { getValidatedJwtSecret, verifyJwt } from '../utils/realAuthUtils.js';

/**
 * Middleware: Verifies Bearer JWT for the separate Real Auth system.
 * Checks secret strength, signature, iss/aud, expiry, role, and real_revoked_tokens.
 */
export async function requireRealAuth(req, res, next) {
  const jwtSecret = getValidatedJwtSecret();
  if (!jwtSecret) {
    return res.status(503).json({
      success: false,
      error: 'Real authentication is not configured on the server.',
    });
  }

  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required.',
    });
  }

  const token = authHeader.slice(7).trim();
  let payload;
  try {
    payload = verifyJwt(token, jwtSecret);
  } catch (err) {
    return res.status(401).json({
      success: false,
      error: err.message || 'Invalid or expired token.',
    });
  }

  if (payload.role !== 'admin' && payload.role !== 'user') {
    return res.status(403).json({
      success: false,
      error: 'Invalid account role.',
    });
  }

  try {
    const [rows] = await pool.query(
      'SELECT 1 FROM real_revoked_tokens WHERE jti = ? LIMIT 1',
      [payload.jti]
    );
    if (rows.length > 0) {
      return res.status(401).json({
        success: false,
        error: 'Session has been revoked. Please sign in again.',
      });
    }
  } catch (dbErr) {
    console.error('[RealAuth Middleware] Revocation store unavailable:', dbErr.message);
    return res.status(503).json({
      success: false,
      error: 'Authentication service temporarily unavailable.',
    });
  }

  req.realUser = {
    id: payload.userId || null,
    email: payload.email || payload.sub,
    name: payload.name || (payload.role === 'admin' ? 'Administrator' : 'Patient'),
    role: payload.role,
    jti: payload.jti,
    exp: payload.exp,
  };

  return next();
}

/**
 * Middleware: Enforces server-verified admin role on real-auth routes.
 */
export async function requireRealAdmin(req, res, next) {
  return requireRealAuth(req, res, () => {
    if (!req.realUser || req.realUser.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Administrator privileges required.',
      });
    }
    return next();
  });
}

/** True when the request carries a valid admin session. For choosing behaviour, not for protecting a route. */
export function isAdminRequest(req) {
  const secret = getValidatedJwtSecret();
  const header = req.headers.authorization || '';
  if (!secret || !header.startsWith('Bearer ')) return false;
  try {
    return verifyJwt(header.slice(7).trim(), secret).role === 'admin';
  } catch {
    return false;
  }
}

/**
 * Reversible Admin API protection for /api/documents/* and /api/config/*:
 * - If REAL_AUTH_JWT_SECRET is configured, enforces strict requireRealAdmin.
 * - Otherwise, if ADMIN_API_KEY is configured, requires matching x-admin-api-key / Bearer token.
 * - In production without either configured, fails closed (503) so sensitive endpoints are never publicly exposed.
 * - In local development (NODE_ENV !== 'production' on loopback), preserves Demo Auth workflow.
 */
export async function requireAdminAccess(req, res, next) {
  if (getValidatedJwtSecret()) {
    return requireRealAdmin(req, res, next);
  }

  const adminApiKey = (process.env.ADMIN_API_KEY || '').trim();
  if (adminApiKey) {
    const headerKey = (req.headers['x-admin-api-key'] || '').toString().trim();
    const bearer = (req.headers.authorization || '').startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : '';
    if (headerKey === adminApiKey || bearer === adminApiKey) {
      req.realUser = { email: 'admin-api-key', role: 'admin' };
      return next();
    }
    return res.status(401).json({ success: false, error: 'Valid admin authorization required.' });
  }

  const isProd = process.env.NODE_ENV === 'production';
  const ip = (req.ip || '').replace('::ffff:', '');
  const isLoopback = ip === '127.0.0.1' || ip === '::1' || req.hostname === 'localhost';

  if (!isProd && isLoopback) {
    req.realUser = { email: 'local-demo-admin', role: 'admin' };
    return next();
  }

  return res.status(503).json({
    success: false,
    error: 'Admin APIs require REAL_AUTH_JWT_SECRET or ADMIN_API_KEY in non-local environments.',
  });
}
