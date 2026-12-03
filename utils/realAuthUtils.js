import crypto from 'node:crypto';

export const MIN_JWT_SECRET_LENGTH = 32;
export const REAL_AUTH_JWT_ISSUER = 'health-orbit-pro-api';
export const REAL_AUTH_JWT_AUDIENCE = 'health-orbit-pro-app';

export function getValidatedJwtSecret() {
  const secret = process.env.REAL_AUTH_JWT_SECRET && process.env.REAL_AUTH_JWT_SECRET.trim();
  if (!secret || secret.length < MIN_JWT_SECRET_LENGTH) {
    return null;
  }
  return secret;
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

/**
 * Hash a password using Node scrypt with a 16-byte random salt.
 * Format: scrypt:<saltHex>:<hashHex>
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

/**
 * Verify a plaintext password against a stored scrypt:<saltHex>:<hashHex> hash.
 */
export function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = crypto.scryptSync(String(password), salt, expectedBuf.length);
    if (derivedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  } catch {
    return false;
  }
}

/**
 * Sign an HS256 JWT with a unique jti claim.
 */
export function signJwt(payload, secret, expiresInSeconds = 7200) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = {
    ...payload,
    iss: REAL_AUTH_JWT_ISSUER,
    aud: REAL_AUTH_JWT_AUDIENCE,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + expiresInSeconds,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedBody = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${encodedHeader}.${encodedBody}`;
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest();

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Verify an HS256 JWT signature and expiration.
 */
export function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string' || !secret) {
    throw new Error('Missing token or signing secret.');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed token.');
  }

  const [encodedHeader, encodedBody, encodedSig] = parts;
  const signingInput = `${encodedHeader}.${encodedBody}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(signingInput).digest();
  const actualSig = base64UrlDecode(encodedSig);

  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    throw new Error('Invalid token signature.');
  }

  const header = JSON.parse(base64UrlDecode(encodedHeader).toString('utf8'));
  if (header.alg !== 'HS256') {
    throw new Error('Unsupported token algorithm.');
  }

  const payload = JSON.parse(base64UrlDecode(encodedBody).toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== REAL_AUTH_JWT_ISSUER) {
    throw new Error('Invalid token issuer.');
  }
  if (payload.aud !== REAL_AUTH_JWT_AUDIENCE) {
    throw new Error('Invalid token audience.');
  }
  if (!payload.exp || typeof payload.exp !== 'number' || payload.exp <= now) {
    throw new Error('Token expired.');
  }
  if (!payload.jti) {
    throw new Error('Token missing jti.');
  }

  return payload;
}
