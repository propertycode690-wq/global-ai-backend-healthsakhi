import crypto from 'node:crypto';
import { pool } from '../config/db.js';

/** Adds a line to the admin activity list, which also feeds the notification bell. */
export async function recordActivity({ action, target, category = 'System', status = 'Completed', actor = 'System' }) {
  const id = 'act-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  await pool.query(
    'INSERT INTO admin_activities (id, action, target, category, status, actor) VALUES (?, ?, ?, ?, ?, ?)',
    [id, action, String(target).slice(0, 255), category, status, actor]
  );
  return id;
}

/** For events that must not fail the visitor's own request. */
export function recordActivityInBackground(activity) {
  recordActivity(activity).catch((err) => console.warn('[Activity] Could not record:', err.message));
}

const SLOW_ANSWER_MS = 10_000;
const REPEAT_AFTER_MS = 10 * 60 * 1000;
const lastReported = { failed: 0, slow: 0 };

/** Tells the admin when AI answers fail or are very slow, at most once in ten minutes for each. */
export function reportAiHealth({ failed, ms }) {
  const kind = failed ? 'failed' : ms > SLOW_ANSWER_MS ? 'slow' : null;
  if (!kind || Date.now() - lastReported[kind] < REPEAT_AFTER_MS) return;
  lastReported[kind] = Date.now();
  recordActivityInBackground({
    action: failed ? 'AI Answer Failed' : 'AI Answer Slow',
    target: failed ? 'The chat could not get an answer from the AI provider' : `An AI answer took ${Math.round(ms / 1000)} seconds`,
    category: 'System Health',
    status: 'Warning',
  });
}
