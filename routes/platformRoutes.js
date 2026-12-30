import express from 'express';
import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { isAdminRequest, requireAdminAccess } from '../middleware/realAuthMiddleware.js';
import { clearSettingsCache, getSettings, publicSiteConfig, readSavedSettings, settingsProblem } from '../services/settingsService.js';
import { recordActivity } from '../services/activityService.js';

let platformTablesReady = null;

export async function ensurePlatformTables() {
  if (!platformTablesReady) {
    platformTablesReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS patient_feedback (
          id VARCHAR(64) PRIMARY KEY,
          name VARCHAR(150) NULL,
          email VARCHAR(190) NULL,
          rating TINYINT NOT NULL DEFAULT 5,
          category VARCHAR(100) DEFAULT 'General',
          message TEXT NOT NULL,
          status ENUM('new', 'reviewed', 'resolved') NOT NULL DEFAULT 'new',
          admin_notes TEXT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS admin_settings (
          id INT PRIMARY KEY,
          settings_json LONGTEXT NOT NULL,
          updated_by VARCHAR(150) NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS admin_activities (
          id VARCHAR(64) PRIMARY KEY,
          action VARCHAR(120) NOT NULL,
          target VARCHAR(255) NOT NULL,
          category VARCHAR(100) DEFAULT 'System',
          status VARCHAR(50) DEFAULT 'Completed',
          actor VARCHAR(150) DEFAULT 'Admin',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
    })().catch((err) => {
      platformTablesReady = null;
      throw err;
    });
  }
  return platformTablesReady;
}

// Simple per-IP rate limiter for public feedback submissions (15 req / 5 min)
const feedbackBuckets = new Map();
function checkFeedbackRateLimit(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entry = feedbackBuckets.get(key);
  if (!entry || now - entry.start >= windowMs) {
    feedbackBuckets.set(key, { count: 1, start: now });
    return true;
  }
  if (entry.count >= 15) return false;
  entry.count += 1;
  return true;
}

export const feedbackRouter = express.Router();

/**
 * POST /api/feedback
 * Public/patient clinical feedback submission persisted to MariaDB.
 */
feedbackRouter.post('/', async (req, res) => {
  try {
    if (!checkFeedbackRateLimit(req.ip)) {
      return res.status(429).json({ success: false, error: 'Too many feedback submissions. Please try again later.' });
    }
    await ensurePlatformTables();

    const name = req.body?.name ? String(req.body.name).trim().slice(0, 150) : null;
    const email = req.body?.email ? String(req.body.email).trim().slice(0, 190) : null;
    const category = String(req.body?.category || 'General').trim().slice(0, 100);
    const message = String(req.body?.message || req.body?.comment || '').trim();
    const ratingNum = Number(req.body?.rating || 5);
    const rating = Number.isInteger(ratingNum) && ratingNum >= 1 && ratingNum <= 5 ? ratingNum : 5;

    if (!message || message.length > 2000) {
      return res.status(400).json({ success: false, error: 'Feedback message is required (max 2000 characters).' });
    }

    const id = 'fb-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    await pool.query(
      'INSERT INTO patient_feedback (id, name, email, rating, category, message, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, name, email, rating, category, message, 'new']
    );

    return res.status(201).json({ success: true, id, message: 'Thank you! Feedback saved.' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/feedback (Admin only)
 */
feedbackRouter.get('/', requireAdminAccess, async (req, res) => {
  try {
    await ensurePlatformTables();
    const [rows] = await pool.query('SELECT * FROM patient_feedback ORDER BY created_at DESC LIMIT 100');
    return res.json({ success: true, feedback: rows });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PATCH /api/feedback/:id (Admin only)
 */
feedbackRouter.patch('/:id', requireAdminAccess, async (req, res) => {
  try {
    await ensurePlatformTables();
    const status = ['new', 'reviewed', 'resolved'].includes(req.body?.status) ? req.body.status : 'reviewed';
    const adminNotes = req.body?.admin_notes !== undefined ? String(req.body.admin_notes).slice(0, 2000) : null;
    const [result] = await pool.query(
      'UPDATE patient_feedback SET status = ?, admin_notes = COALESCE(?, admin_notes) WHERE id = ?',
      [status, adminNotes, req.params.id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Feedback entry not found.' });
    }
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export const settingsRouter = express.Router();
settingsRouter.use(requireAdminAccess);

export async function getAdminSettings() {
  try {
    await ensurePlatformTables();
    const [rows] = await pool.query('SELECT settings_json FROM admin_settings WHERE id = 1 LIMIT 1');
    if (rows.length === 0 || !rows[0].settings_json) return null;
    return JSON.parse(rows[0].settings_json);
  } catch {
    return null;
  }
}

settingsRouter.get('/', async (req, res) => {
  try {
    await ensurePlatformTables();
    const [rows] = await pool.query('SELECT settings_json, updated_by, updated_at FROM admin_settings WHERE id = 1 LIMIT 1');
    if (rows.length === 0) {
      return res.json({ success: true, settings: null });
    }
    const parsed = JSON.parse(rows[0].settings_json);
    return res.json({ success: true, settings: parsed, updatedAt: rows[0].updated_at });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

settingsRouter.put('/', async (req, res) => {
  try {
    await ensurePlatformTables();
    const settingsObj = req.body?.settings && typeof req.body.settings === 'object' ? req.body.settings : req.body;
    if (!settingsObj || typeof settingsObj !== 'object') {
      return res.status(400).json({ success: false, error: 'Valid settings object is required.' });
    }
    const problem = settingsProblem(settingsObj);
    if (problem) return res.status(400).json({ success: false, error: problem });
    const actor = req.realUser?.email || 'admin';
    // Each admin screen sends only its own sections, so the others must be kept
    const merged = { ...(await readSavedSettings()), ...settingsObj };
    await pool.query(
      `INSERT INTO admin_settings (id, settings_json, updated_by)
       VALUES (1, ?, ?)
       ON DUPLICATE KEY UPDATE settings_json = VALUES(settings_json), updated_by = VALUES(updated_by)`,
      [JSON.stringify(merged), actor]
    );
    clearSettingsCache();
    return res.json({ success: true, settings: merged });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export const siteConfigRouter = express.Router();

/** GET /api/site-config: name, default language, maintenance and emergency words for every visitor. */
siteConfigRouter.get('/', async (_req, res) => {
  try {
    return res.json({ success: true, config: publicSiteConfig(await getSettings()) });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/** While maintenance mode is on, visitors can read but not chat, register or save. Admins still can. */
const PAUSED_IN_MAINTENANCE = /^\/(?:chat|portal|feedback|auth\/register|real-auth\/(?:register|google))(?:\/|$)/;

export async function maintenanceGate(req, res, next) {
  if (req.method === 'OPTIONS' || !PAUSED_IN_MAINTENANCE.test(req.path)) return next();
  try {
    const settings = await getSettings();
    if (settings.systemLimits.maintenanceMode !== true || isAdminRequest(req)) return next();
    return res.status(503).json({
      success: false,
      code: 'maintenance',
      error: 'HealthSakhi is under maintenance. Please try again later. In an emergency call 108 or 112.',
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

export const activitiesRouter = express.Router();
activitiesRouter.use(requireAdminAccess);

activitiesRouter.get('/', async (req, res) => {
  try {
    await ensurePlatformTables();
    const [rows] = await pool.query('SELECT * FROM admin_activities ORDER BY created_at DESC LIMIT 50');
    const activities = rows.map((r) => ({
      id: r.id,
      action: r.action,
      target: r.target,
      category: r.category,
      status: r.status,
      user: r.actor,
      timestamp: r.created_at ? new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 16) : '',
    }));
    return res.json({ success: true, activities });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

activitiesRouter.post('/', async (req, res) => {
  try {
    await ensurePlatformTables();
    const action = String(req.body?.action || '').trim().slice(0, 120);
    const target = String(req.body?.target || '').trim().slice(0, 255);
    const category = String(req.body?.category || 'System').trim().slice(0, 100);
    const status = String(req.body?.status || 'Completed').trim().slice(0, 50);
    const actor = String(req.body?.user || req.realUser?.email || 'Admin').trim().slice(0, 150);
    if (!action || !target) {
      return res.status(400).json({ success: false, error: 'Action and target are required.' });
    }
    const id = await recordActivity({ action, target, category, status, actor });
    return res.status(201).json({ success: true, id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

activitiesRouter.delete('/', async (req, res) => {
  try {
    await ensurePlatformTables();
    await pool.query('DELETE FROM admin_activities');
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});
