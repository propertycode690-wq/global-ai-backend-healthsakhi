import crypto from 'node:crypto';
import { pool } from '../config/db.js';

const MAX_FAILED_ATTEMPTS = 5;
const MAX_IP_FAILED_ATTEMPTS = 20;
const WINDOW_SECONDS = 900; // 15 minutes

export function buildRealAttemptKey(ip, email) {
  const normalizedIp = String(ip || 'unknown').trim();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`ip_email:${normalizedIp}:${normalizedEmail}`, 'utf8')
    .digest('hex');
}

export function buildRealIpAttemptKey(ip) {
  const normalizedIp = String(ip || 'unknown').trim();
  return crypto
    .createHash('sha256')
    .update(`ip_only:${normalizedIp}`, 'utf8')
    .digest('hex');
}

export async function checkRealLoginLockStatus(attemptKey, ipKey = null) {
  const keys = ipKey ? [attemptKey, ipKey] : [attemptKey];
  const placeholders = keys.map(() => '?').join(', ');
  const [rows] = await pool.query(
    `SELECT TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS retry_after
     FROM real_auth_rate_limits
     WHERE attempt_key IN (${placeholders}) AND locked_until IS NOT NULL AND locked_until > NOW()
     ORDER BY locked_until DESC
     LIMIT 1`,
    keys
  );

  if (rows.length > 0) {
    return {
      locked: true,
      retryAfter: Math.max(1, Number(rows[0].retry_after || WINDOW_SECONDS)),
    };
  }
  return { locked: false, retryAfter: 0 };
}

async function incrementBucketInTx(conn, bucketKey, maxAttempts) {
  await conn.query(
    `INSERT INTO real_auth_rate_limits (attempt_key, failure_count, window_start, locked_until)
     VALUES (?, 0, NOW(), NULL)
     ON DUPLICATE KEY UPDATE attempt_key = attempt_key`,
    [bucketKey]
  );

  const [rows] = await conn.query(
    `SELECT failure_count,
            TIMESTAMPDIFF(SECOND, window_start, NOW()) AS elapsed_sec,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS retry_after
     FROM real_auth_rate_limits
     WHERE attempt_key = ?
     FOR UPDATE`,
    [bucketKey]
  );

  const row = rows[0];
  if (row && Number(row.is_locked) === 1) {
    return {
      alreadyLocked: true,
      failureCount: Number(row.failure_count),
      retryAfter: Math.max(1, Number(row.retry_after || WINDOW_SECONDS)),
    };
  }

  const windowExpired = !row || Number(row.elapsed_sec) >= WINDOW_SECONDS;
  const nextCount = windowExpired ? 1 : Number(row.failure_count) + 1;
  const shouldLock = nextCount >= maxAttempts;

  await conn.query(
    `UPDATE real_auth_rate_limits
     SET failure_count = ?,
         window_start  = IF(?, NOW(), window_start),
         locked_until  = IF(?, DATE_ADD(NOW(), INTERVAL 15 MINUTE), NULL)
     WHERE attempt_key = ?`,
    [nextCount, windowExpired ? 1 : 0, shouldLock ? 1 : 0, bucketKey]
  );

  return {
    alreadyLocked: false,
    failureCount: nextCount,
    retryAfter: shouldLock ? WINDOW_SECONDS : 0,
  };
}

export async function recordRealFailedAttempt(attemptKey, ipKey = null) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Lock in deterministic sorted order to prevent deadlocks when updating two buckets
    const buckets = ipKey
      ? [
          { key: attemptKey, max: MAX_FAILED_ATTEMPTS },
          { key: ipKey, max: MAX_IP_FAILED_ATTEMPTS },
        ].sort((a, b) => a.key.localeCompare(b.key))
      : [{ key: attemptKey, max: MAX_FAILED_ATTEMPTS }];

    const results = [];
    for (const b of buckets) {
      results.push(await incrementBucketInTx(conn, b.key, b.max));
    }

    await conn.commit();
    const lockedRes = results.find((r) => r.alreadyLocked);
    if (lockedRes) return lockedRes;
    return results[0];
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

export async function resetRealRateLimitIfUnlocked(attemptKey, ipKey = null) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const keys = ipKey ? [attemptKey, ipKey].sort() : [attemptKey];
    const placeholders = keys.map(() => '?').join(', ');
    const [rows] = await conn.query(
      `SELECT attempt_key,
              (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
              TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS retry_after
       FROM real_auth_rate_limits
       WHERE attempt_key IN (${placeholders})
       ORDER BY attempt_key ASC
       FOR UPDATE`,
      keys
    );

    const lockedRow = rows.find((r) => Number(r.is_locked) === 1);
    if (lockedRow) {
      await conn.commit();
      return {
        locked: true,
        retryAfter: Math.max(1, Number(lockedRow.retry_after || WINDOW_SECONDS)),
      };
    }

    if (rows.some((r) => r.attempt_key === attemptKey)) {
      await conn.query('DELETE FROM real_auth_rate_limits WHERE attempt_key = ?', [attemptKey]);
    }

    await conn.commit();
    return { locked: false, retryAfter: 0 };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}
