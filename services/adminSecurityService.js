import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { passwordProblem } from './settingsService.js';

/**
 * Second sign-in step (authenticator app) and password age for admin accounts.
 * Stored in admin_security, created by scripts/migrate_content_governance.js. Without that
 * table nobody can have switched 2FA on, so sign-in works as before.
 */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECOVERY_CODE_COUNT = 8;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

export function createTotpSecret() {
  return Array.from(crypto.randomBytes(32), (byte) => BASE32[byte % 32]).join('');
}

function decodeBase32(secret) {
  let bits = '';
  for (const char of secret) bits += BASE32.indexOf(char).toString(2).padStart(5, '0');
  return Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
}

/** RFC 6238 code (SHA-1, 6 digits, 30 seconds), which every authenticator app uses. */
export function totpCode(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The time step a code belongs to (one step of clock difference allowed), or null. */
export function matchTotp(secret, code, lastUsedStep = 0, now = Date.now()) {
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  // A step that was already used is refused, so a code seen over someone's shoulder is worthless
  return [current, current - 1, current + 1].find((step) => step > lastUsedStep && totpCode(secret, step) === code) ?? null;
}

async function readRow(userId) {
  try {
    const [rows] = await pool.query('SELECT * FROM admin_security WHERE user_id = ? LIMIT 1', [userId]);
    return rows?.[0] ?? null;
  } catch (err) {
    if (err?.code === 'ER_NO_SUCH_TABLE') return null;
    throw err;
  }
}

async function readRequired(userId) {
  await pool.query('INSERT INTO admin_security (user_id) VALUES (?) ON DUPLICATE KEY UPDATE user_id = user_id', [userId]);
  return readRow(userId);
}

export async function isTwoFactorOn(userId) {
  return Boolean((await readRow(userId))?.totp_enabled);
}

export async function isTwoFactorOnForEmail(email) {
  const [rows] = await pool.query('SELECT id FROM app_users WHERE email = ? LIMIT 1', [email]).catch((err) => {
    if (err?.code === 'ER_NO_SUCH_TABLE') return [[]];
    throw err;
  });
  return rows.length > 0 && isTwoFactorOn(rows[0].id);
}

/** Saves a new secret that stays off until the admin proves the app shows the right code. */
export async function startTwoFactor(userId) {
  const row = await readRequired(userId);
  if (row.totp_enabled) return null;
  const secret = createTotpSecret();
  await pool.query('UPDATE admin_security SET totp_secret = ? WHERE user_id = ?', [secret, userId]);
  return secret;
}

export async function enableTwoFactor(userId, code) {
  const row = await readRequired(userId);
  const step = row.totp_secret && !row.totp_enabled ? matchTotp(row.totp_secret, code) : null;
  if (!step) return null;
  const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => crypto.randomBytes(5).toString('hex'));
  await pool.query(
    'UPDATE admin_security SET totp_enabled = 1, totp_last_step = ?, recovery_codes_json = ? WHERE user_id = ?',
    [step, JSON.stringify(recoveryCodes.map(sha256)), userId]
  );
  return recoveryCodes;
}

/** Checks an app code or a recovery code. Returns how to mark it used, or null when it is wrong. */
function checkCode(row, rawCode) {
  const code = String(rawCode || '').replace(/[\s-]/g, '').toLowerCase();
  const step = matchTotp(row.totp_secret, code, Number(row.totp_last_step) || 0);
  if (step) {
    // The condition makes the first of two simultaneous uses win
    return () => pool.query(
      'UPDATE admin_security SET totp_last_step = ? WHERE user_id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)',
      [step, row.user_id, step]
    );
  }
  const hashes = JSON.parse(row.recovery_codes_json || '[]');
  if (!hashes.includes(sha256(code))) return null;
  return () => pool.query(
    'UPDATE admin_security SET recovery_codes_json = ? WHERE user_id = ? AND recovery_codes_json = ?',
    [JSON.stringify(hashes.filter((h) => h !== sha256(code))), row.user_id, row.recovery_codes_json]
  );
}

export async function disableTwoFactor(userId, code) {
  const row = await readRow(userId);
  if (!row?.totp_enabled || !checkCode(row, code)) return false;
  await pool.query(
    'UPDATE admin_security SET totp_enabled = 0, totp_secret = NULL, totp_last_step = NULL, recovery_codes_json = NULL WHERE user_id = ?',
    [userId]
  );
  return true;
}

export async function recordPasswordChange(userId) {
  await pool.query(
    'INSERT INTO admin_security (user_id, password_changed_at) VALUES (?, NOW()) ON DUPLICATE KEY UPDATE password_changed_at = NOW()',
    [userId]
  ).catch((err) => {
    if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
  });
}

export async function forgetAdminSecurity(userId) {
  await pool.query('DELETE FROM admin_security WHERE user_id = ?', [userId]).catch((err) => {
    if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
  });
}

/**
 * Extra checks after an admin's password was correct. Returns { error, code } for the sign-in
 * page to ask for what is missing, or null when the admin may enter. savePassword is called
 * only when an expired password is being replaced.
 */
export async function checkAdminSignIn({ user, body, settings, isSamePassword, savePassword }) {
  const row = await readRow(user.id);
  let useCode = null;
  if (row?.totp_enabled) {
    useCode = checkCode(row, body.code);
    if (!useCode) {
      return {
        code: 'two_factor_required',
        error: body.code ? 'That code is not correct. Please try the newest code from your app.' : 'Enter the 6-digit code from your authenticator app.',
      };
    }
  }

  const maxDays = settings.security.passwordExpirationDays;
  // An account whose password age is unknown starts counting today
  if (maxDays > 0 && !row?.password_changed_at) await recordPasswordChange(user.id);
  const isExpired = maxDays > 0 && row?.password_changed_at && Date.now() - new Date(row.password_changed_at).getTime() > maxDays * DAY_MS;
  let newPassword = null;
  if (isExpired) {
    newPassword = String(body.newPassword || '').trim();
    if (!newPassword) return { code: 'password_expired', error: 'Your password has expired. Please choose a new one.' };
    const problem = isSamePassword(newPassword) ? 'The new password must be different from the old one.' : passwordProblem(newPassword, settings);
    if (problem) return { code: 'password_expired', error: problem };
  }

  if (useCode) {
    const [result] = await useCode();
    if (result.affectedRows === 0) return { code: 'two_factor_required', error: 'That code was already used. Please wait for the next one.' };
  }
  if (newPassword) await savePassword(newPassword);
  return null;
}
