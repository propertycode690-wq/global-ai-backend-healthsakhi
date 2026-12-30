import express from 'express';
import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { getValidatedJwtSecret, signJwt, verifyJwt } from '../utils/realAuthUtils.js';
import { requireRealAdmin } from '../middleware/realAuthMiddleware.js';
import { getSettings, passwordProblem } from '../services/settingsService.js';
import { recordActivityInBackground } from '../services/activityService.js';
import {
  checkAdminSignIn, disableTwoFactor, enableTwoFactor, forgetAdminSecurity, isTwoFactorOn, recordPasswordChange, startTwoFactor,
} from '../services/adminSecurityService.js';

const MAX_SESSION_SECONDS = 60 * 60 * 12;

/**
 * An admin session ends after the idle time chosen in Settings: the panel asks for a fresh
 * token while the admin is working (POST /refresh), up to 12 hours from signing in.
 */
function issueSessionTokenIfConfigured(user, settings, startedAt = Math.floor(Date.now() / 1000)) {
  const secret = getValidatedJwtSecret();
  if (!secret) return null;
  const left = startedAt + MAX_SESSION_SECONDS - Math.floor(Date.now() / 1000);
  const lifetime = user.role === 'admin' ? Math.min(left, settings.security.sessionTimeoutMins * 60) : MAX_SESSION_SECONDS;
  if (lifetime <= 0) return null;
  return signJwt(
    {
      sub: user.email,
      email: user.email,
      name: user.name,
      role: user.role,
      userId: user.id,
      startedAt,
    },
    secret,
    lifetime
  );
}

let tableReadyPromise = null;

export async function ensureAppUsersTable() {
  if (!tableReadyPromise) {
    tableReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS app_users (
          id VARCHAR(64) PRIMARY KEY,
          name VARCHAR(150) NOT NULL,
          email VARCHAR(190) NOT NULL UNIQUE,
          password_hash VARCHAR(255) NOT NULL,
          role ENUM('Admin', 'User') NOT NULL DEFAULT 'User',
          status ENUM('Active', 'Inactive') NOT NULL DEFAULT 'Active',
          avatar VARCHAR(8) NULL,
          last_login TIMESTAMP NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        );
      `);
      // First admin comes from env (DEFAULT_ADMIN_EMAIL / DEFAULT_ADMIN_PASSWORD), never a password in code.
      // INSERT IGNORE: an existing account is never overwritten.
      const seedAdminEmail = String(process.env.DEFAULT_ADMIN_EMAIL || '').trim().toLowerCase();
      const seedAdminPassword = String(process.env.DEFAULT_ADMIN_PASSWORD || '').trim();
      if (seedAdminEmail && seedAdminPassword.length >= 8) {
        await pool.query(
          `INSERT IGNORE INTO app_users (id, name, email, password_hash, role, status, avatar)
           VALUES (?, ?, ?, ?, ?, 'Active', ?)`,
          ['usr-default-admin', 'Dr. Pratap Madhukar', seedAdminEmail, hashPassword(seedAdminPassword), 'Admin', 'PM']
        );
      } else if (seedAdminEmail || seedAdminPassword) {
        console.warn('[Auth] DEFAULT_ADMIN_EMAIL/DEFAULT_ADMIN_PASSWORD ignored: both are required and the password needs 8+ characters.');
      }
      await pool.query(
        `INSERT IGNORE INTO app_users (id, name, email, password_hash, role, status, avatar)
         VALUES (?, ?, ?, ?, ?, 'Active', ?)`,
        ['usr-default-user', 'Patient / Family User', 'user@gmail.com', hashPassword('12345678'), 'User', 'PF']
      );
      await pool.query(
        `INSERT IGNORE INTO app_users (id, name, email, password_hash, role, status, avatar)
         VALUES (?, ?, ?, ?, ?, 'Active', ?)`,
        ['usr-demo-patient', 'Demo Patient', 'demo@health2app.com', hashPassword('DemoUser@123'), 'User', 'DP']
      );
      // Demo patient used by the login page's "Fill Demo Patient Credentials" quick login
      await pool.query(
        `INSERT IGNORE INTO app_users (id, name, email, password_hash, role, status, avatar)
         VALUES (?, ?, ?, ?, ?, 'Active', ?)`,
        ['usr-demo-patient', 'Demo Patient', 'demo@health2app.com', hashPassword('DemoUser@123'), 'User', 'DP']
      );
    })().catch((err) => {
      tableReadyPromise = null;
      throw err;
    });
  }
  return tableReadyPromise;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

async function savePassword(userId, password) {
  await pool.query('UPDATE app_users SET password_hash = ? WHERE id = ?', [hashPassword(password), userId]);
  await recordPasswordChange(userId);
}

/** A random password that satisfies every rule an admin can switch on. */
function createTemporaryPassword() {
  return `${crypto.randomBytes(9).toString('base64url')}Aa7!`;
}

function normalizeRole(role) {
  return String(role || '').trim().toLowerCase() === 'admin' ? 'Admin' : 'User';
}

function toFrontendUser(row) {
  const created = row.created_at ? new Date(row.created_at) : null;
  const lastLogin = row.last_login ? new Date(row.last_login) : null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status,
    avatar: row.avatar || (row.name || 'U').split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase(),
    registeredDate: created && !Number.isNaN(created.getTime()) ? created.toISOString().slice(0, 10) : '—',
    lastLogin: lastLogin && !Number.isNaN(lastLogin.getTime()) ? lastLogin.toISOString().replace('T', ' ').slice(0, 16) : 'Never',
  };
}

export const authRouter = express.Router();

const authRateBuckets = new Map();
function checkAuthRateLimit(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const entry = authRateBuckets.get(key);
  if (!entry || now - entry.start >= 60_000) {
    authRateBuckets.set(key, { count: 1, start: now });
    return true;
  }
  if (entry.count >= 30) return false;
  entry.count += 1;
  return true;
}

/**
 * POST /api/auth/login
 * Authenticates backend-managed Admin/User accounts (Demo logins remain intact on frontend).
 */
authRouter.post('/login', async (req, res) => {
  try {
    if (!checkAuthRateLimit(req.ip)) {
      return res.status(429).json({ success: false, error: 'Too many login attempts. Please wait a minute.' });
    }
    await ensureAppUsersTable();
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    const cleanPass = String(req.body?.password || '').trim();
    const requestedRole = String(req.body?.role || '').trim().toLowerCase();

    if (!cleanEmail || !cleanPass) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, password_hash, role, status, avatar FROM app_users WHERE email = ? LIMIT 1',
      [cleanEmail]
    );
    if (rows.length === 0) {
      return res.status(401).json({ success: false, error: 'Incorrect email or password. Please check your details and try again.' });
    }

    const userRow = rows[0];
    if (userRow.status !== 'Active') {
      return res.status(403).json({ success: false, error: 'This account is inactive. Contact an administrator.' });
    }
    if (!verifyPassword(cleanPass, userRow.password_hash)) {
      return res.status(401).json({ success: false, error: 'Incorrect email or password. Please check your details and try again.' });
    }
    if (requestedRole === 'admin' && userRow.role !== 'Admin') {
      return res.status(403).json({ success: false, error: 'Admin access required for this account.' });
    }

    const settings = await getSettings();
    if (userRow.role === 'Admin') {
      const missing = await checkAdminSignIn({
        user: userRow,
        body: req.body,
        settings,
        isSamePassword: (value) => verifyPassword(value, userRow.password_hash),
        savePassword: (value) => savePassword(userRow.id, value),
      });
      if (missing) return res.status(401).json({ success: false, ...missing });
    }

    await pool.query('UPDATE app_users SET last_login = NOW() WHERE id = ?', [userRow.id]).catch(() => {});

    const userPayload = {
      id: userRow.id,
      name: userRow.name,
      email: userRow.email,
      role: userRow.role.toLowerCase(),
    };
    return res.json({
      success: true,
      user: userPayload,
      token: issueSessionTokenIfConfigured(userPayload, settings),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/auth/register
 * Registers a new User account into app_users.
 */
authRouter.post('/register', async (req, res) => {
  try {
    if (!checkAuthRateLimit(req.ip)) {
      return res.status(429).json({ success: false, error: 'Too many registration attempts. Please wait a minute.' });
    }
    await ensureAppUsersTable();
    const cleanName = String(req.body?.name || '').trim();
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    const cleanPass = String(req.body?.password || '').trim();

    if (!cleanName || !cleanEmail || !cleanPass) {
      return res.status(400).json({ success: false, error: 'All fields are required.' });
    }
    const settings = await getSettings();
    const problem = passwordProblem(cleanPass, settings);
    if (problem) return res.status(400).json({ success: false, error: problem });
    if (cleanEmail === 'admin@gmail.com' || cleanEmail === 'user@gmail.com') {
      return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
    }

    const [existing] = await pool.query('SELECT id FROM app_users WHERE email = ? LIMIT 1', [cleanEmail]);
    if (existing.length > 0) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
    }

    const id = 'usr-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    const avatar = cleanName.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();
    const passwordHash = hashPassword(cleanPass);

    await pool.query(
      'INSERT INTO app_users (id, name, email, password_hash, role, status, avatar, last_login) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())',
      [id, cleanName, cleanEmail, passwordHash, 'User', 'Active', avatar]
    );

    recordActivityInBackground({ action: 'New User Registered', target: `${cleanName} (${cleanEmail})`, category: 'User Registration' });

    const userPayload = { id, name: cleanName, email: cleanEmail, role: 'user' };
    return res.status(201).json({
      success: true,
      user: userPayload,
      token: issueSessionTokenIfConfigured(userPayload, settings),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/auth/change-password
 * Verifies currentPassword against app_users and updates password_hash.
 */
authRouter.post('/change-password', async (req, res) => {
  try {
    const ip = (req.ip || 'unknown').replace('::ffff:', '');
    if (!checkAuthRateLimit(`chg:${ip}`)) {
      return res.status(429).json({ success: false, error: 'Too many password change attempts. Please wait a minute.' });
    }
    await ensureAppUsersTable();
    let cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    const jwtSecret = getValidatedJwtSecret();
    if (jwtSecret) {
      const authHeader = req.headers.authorization || '';
      if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: 'Authentication required to change password.' });
      }
      try {
        const payload = verifyJwt(authHeader.slice(7).trim(), jwtSecret);
        const tokenEmail = String(payload.email || payload.sub || '').trim().toLowerCase();
        if (!tokenEmail || (cleanEmail && tokenEmail !== cleanEmail)) {
          return res.status(403).json({ success: false, error: 'You can only change your own account password.' });
        }
        cleanEmail = tokenEmail;
      } catch (err) {
        return res.status(401).json({ success: false, error: err.message || 'Invalid or expired token.' });
      }
    }

    if (!cleanEmail || !currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: 'Email, current password, and new password are required.' });
    }
    const problem = passwordProblem(newPassword, await getSettings());
    if (problem) return res.status(400).json({ success: false, error: problem });

    const [rows] = await pool.query('SELECT id, password_hash FROM app_users WHERE email = ? LIMIT 1', [cleanEmail]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Account not found.' });
    }
    if (!verifyPassword(currentPassword, rows[0].password_hash)) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
    }

    await savePassword(rows[0].id, newPassword);
    return res.json({ success: true, message: 'Password updated successfully.' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/auth/me
 * Validates Bearer JWT session if REAL_AUTH_JWT_SECRET is configured.
 */
authRouter.get('/me', async (req, res) => {
  const jwtSecret = getValidatedJwtSecret();
  if (!jwtSecret) {
    return res.status(401).json({ success: false, error: 'Token verification is not configured.' });
  }
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Authentication required.' });
  }
  try {
    const payload = verifyJwt(authHeader.slice(7).trim(), jwtSecret);
    return res.json({
      success: true,
      user: {
        id: payload.userId || null,
        email: payload.email || payload.sub,
        name: payload.name || 'User',
        role: payload.role,
      },
    });
  } catch (err) {
    return res.status(401).json({ success: false, error: err?.message || 'Invalid or expired token.' });
  }
});

/** The admin's own row, read again so that a removed or paused account cannot continue. */
async function readActiveAdmin(req) {
  const [rows] = await pool.query(
    "SELECT id, name, email FROM app_users WHERE id = ? AND role = 'Admin' AND status = 'Active' LIMIT 1",
    [req.realUser.id]
  );
  return rows[0] ? { ...rows[0], role: 'admin' } : null;
}

/** Wraps the signed-in admin's own account actions below. */
const adminAction = (handler) => [requireRealAdmin, async (req, res) => {
  try {
    if (!checkAuthRateLimit(`self:${req.ip}`)) {
      return res.status(429).json({ success: false, error: 'Too many attempts. Please wait a minute.' });
    }
    await ensureAppUsersTable();
    const admin = await readActiveAdmin(req);
    if (!admin) return res.status(403).json({ success: false, error: 'This admin account is not active.' });
    return await handler(req, res, admin);
  } catch (error) {
    if (error?.code === 'ER_NO_SUCH_TABLE') {
      return res.status(503).json({ success: false, error: 'governance_migration_pending' });
    }
    return res.status(500).json({ success: false, error: error.message });
  }
}];

const sessionStart = (req) => {
  const payload = verifyJwt(req.headers.authorization.slice(7).trim(), getValidatedJwtSecret());
  return payload.startedAt || payload.iat;
};

/** POST /api/auth/refresh: continues the session of an admin who is still working. */
authRouter.post('/refresh', ...adminAction(async (req, res, admin) => {
  const token = issueSessionTokenIfConfigured(admin, await getSettings(), sessionStart(req));
  if (!token) return res.status(401).json({ success: false, error: 'Please sign in again.' });
  return res.json({ success: true, token });
}));

/** PATCH /api/auth/profile: the admin's own display name. */
authRouter.patch('/profile', ...adminAction(async (req, res, admin) => {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 150) return res.status(400).json({ success: false, error: 'Please enter your name.' });
  const avatar = name.split(/\s+/).map((n) => n[0]).join('').slice(0, 2).toUpperCase();
  await pool.query('UPDATE app_users SET name = ?, avatar = ? WHERE id = ?', [name, avatar, admin.id]);
  const user = { ...admin, name };
  return res.json({ success: true, user, token: issueSessionTokenIfConfigured(user, await getSettings(), sessionStart(req)) });
}));

authRouter.get('/2fa', ...adminAction(async (_req, res, admin) => res.json({ success: true, enabled: await isTwoFactorOn(admin.id) })));

authRouter.post('/2fa/setup', ...adminAction(async (_req, res, admin) => {
  const secret = await startTwoFactor(admin.id);
  if (!secret) return res.status(409).json({ success: false, error: 'Two-factor authentication is already on.' });
  const { appName } = (await getSettings()).general;
  const label = encodeURIComponent(`${appName}:${admin.email}`);
  return res.json({ success: true, secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(appName)}` });
}));

authRouter.post('/2fa/enable', ...adminAction(async (req, res, admin) => {
  const recoveryCodes = await enableTwoFactor(admin.id, String(req.body?.code || '').replace(/\s/g, ''));
  if (!recoveryCodes) return res.status(400).json({ success: false, error: 'That code is not correct. Please try the newest code from your app.' });
  return res.json({ success: true, recoveryCodes });
}));

authRouter.post('/2fa/disable', ...adminAction(async (req, res, admin) => {
  if (!(await disableTwoFactor(admin.id, req.body?.code))) {
    return res.status(400).json({ success: false, error: 'That code is not correct. Please try the newest code from your app.' });
  }
  return res.json({ success: true });
}));

export const usersRouter = express.Router();

/**
 * GET /api/users
 * Lists all backend-managed Admin & User accounts (password hashes excluded).
 */
usersRouter.get('/', async (req, res) => {
  try {
    await ensureAppUsersTable();
    const [rows] = await pool.query(
      'SELECT id, name, email, role, status, avatar, last_login, created_at FROM app_users ORDER BY created_at DESC'
    );
    return res.json({ success: true, users: rows.map(toFrontendUser) });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/users
 * Admin creates a new Admin or User account.
 */
usersRouter.post('/', async (req, res) => {
  try {
    await ensureAppUsersTable();
    const cleanName = String(req.body?.name || '').trim();
    const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
    const suppliedPass = String(req.body?.password || '').trim();
    // No password given: generate a temporary one (returned once to the admin), never a fixed default
    const rawPass = suppliedPass || createTemporaryPassword();
    const role = normalizeRole(req.body?.role);

    if (!cleanName || !cleanEmail) {
      return res.status(400).json({ success: false, error: 'Name and email are required.' });
    }
    const problem = passwordProblem(rawPass, await getSettings());
    if (problem) return res.status(400).json({ success: false, error: problem });

    const [existing] = await pool.query('SELECT id FROM app_users WHERE email = ? LIMIT 1', [cleanEmail]);
    if (existing.length > 0) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
    }

    const id = 'usr-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    const avatar = cleanName.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();
    const passwordHash = hashPassword(rawPass);

    await pool.query(
      'INSERT INTO app_users (id, name, email, password_hash, role, status, avatar) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, cleanName, cleanEmail, passwordHash, role, 'Active', avatar]
    );

    const [[created]] = await pool.query(
      'SELECT id, name, email, role, status, avatar, last_login, created_at FROM app_users WHERE id = ?',
      [id]
    );

    return res.status(201).json({
      success: true,
      user: toFrontendUser(created),
      ...(suppliedPass ? {} : { temporaryPassword: rawPass }),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/users/:id
 * Admin updates name, email, role, status, or password.
 */
usersRouter.patch('/:id', async (req, res) => {
  try {
    await ensureAppUsersTable();
    const { id } = req.params;
    const [[existing]] = await pool.query('SELECT * FROM app_users WHERE id = ? LIMIT 1', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const nextName = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    const nextEmail = req.body?.email !== undefined ? String(req.body.email).trim().toLowerCase() : existing.email;
    const nextRole = req.body?.role !== undefined ? normalizeRole(req.body.role) : existing.role;
    const nextStatus = req.body?.status === 'Inactive' ? 'Inactive' : (req.body?.status === 'Active' ? 'Active' : existing.status);
    const nextPassword = String(req.body?.password || '').trim();
    const problem = nextPassword && passwordProblem(nextPassword, await getSettings());
    if (problem) return res.status(400).json({ success: false, error: problem });
    const nextPassHash = nextPassword ? hashPassword(nextPassword) : existing.password_hash;
    const nextAvatar = nextName.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();

    await pool.query(
      'UPDATE app_users SET name = ?, email = ?, role = ?, status = ?, avatar = ?, password_hash = ? WHERE id = ?',
      [nextName, nextEmail, nextRole, nextStatus, nextAvatar, nextPassHash, id]
    );
    if (nextPassword) await recordPasswordChange(id);

    const [[updated]] = await pool.query(
      'SELECT id, name, email, role, status, avatar, last_login, created_at FROM app_users WHERE id = ?',
      [id]
    );
    return res.json({ success: true, user: toFrontendUser(updated) });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
    }
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/users/:id
 * Admin removes an Admin or User account.
 */
usersRouter.delete('/:id', async (req, res) => {
  try {
    await ensureAppUsersTable();
    const [result] = await pool.query('DELETE FROM app_users WHERE id = ?', [req.params.id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }
    await forgetAdminSecurity(req.params.id);
    return res.json({ success: true, deletedId: req.params.id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/users/:id/reset-password
 * Admin resets a user's password to a provided value or a newly generated temporary password.
 */
usersRouter.post('/:id/reset-password', async (req, res) => {
  try {
    await ensureAppUsersTable();
    const { id } = req.params;
    const [[existing]] = await pool.query('SELECT id, email FROM app_users WHERE id = ? LIMIT 1', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    const supplied = req.body?.newPassword !== undefined ? String(req.body.newPassword).trim() : '';
    const problem = supplied && passwordProblem(supplied, await getSettings());
    if (problem) return res.status(400).json({ success: false, error: problem });
    const temporaryPassword = supplied || createTemporaryPassword();

    await savePassword(id, temporaryPassword);
    return res.json({
      success: true,
      message: supplied ? 'Password updated.' : 'Temporary password generated.',
      ...(supplied ? {} : { temporaryPassword }),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});
