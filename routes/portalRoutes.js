import express from 'express';
import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { getValidatedJwtSecret, verifyJwt } from '../utils/realAuthUtils.js';

let portalTablesReady = null;

export async function ensurePortalTables() {
  if (!portalTablesReady) {
    portalTablesReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS patient_profiles (
          user_email VARCHAR(190) PRIMARY KEY,
          profile_json LONGTEXT NOT NULL,
          settings_json LONGTEXT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS patient_conversations (
          id VARCHAR(64) PRIMARY KEY,
          user_email VARCHAR(190) NOT NULL,
          title VARCHAR(255) NOT NULL,
          category VARCHAR(100) NULL,
          category_name VARCHAR(150) NULL,
          urgency VARCHAR(32) DEFAULT 'GREEN',
          preview TEXT NULL,
          messages_json LONGTEXT NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_pconv_email (user_email, updated_at)
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS patient_reports (
          id VARCHAR(64) PRIMARY KEY,
          user_email VARCHAR(190) NOT NULL,
          title VARCHAR(255) NOT NULL,
          category VARCHAR(100) NULL,
          urgency VARCHAR(32) DEFAULT 'GREEN',
          report_json LONGTEXT NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_prep_email (user_email, created_at)
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS dpdp_consent_audit (
          id VARCHAR(64) PRIMARY KEY,
          user_email VARCHAR(190) NULL,
          consent_type VARCHAR(64) NOT NULL,
          consent_status VARCHAR(32) NOT NULL,
          consent_version VARCHAR(32) NOT NULL DEFAULT 'v1.0',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_dpdp_type_created (consent_type, created_at)
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS dpdp_nominations (
          user_email VARCHAR(190) PRIMARY KEY,
          nominee_name VARCHAR(150) NOT NULL,
          relationship VARCHAR(80) NOT NULL,
          nominee_contact VARCHAR(190) NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS dpdp_grievances (
          id VARCHAR(64) PRIMARY KEY,
          user_email VARCHAR(190) NOT NULL,
          category VARCHAR(80) NOT NULL,
          description TEXT NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'Submitted',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_dpdp_griev_email (user_email, created_at)
        );
      `);
    })().catch((err) => {
      portalTablesReady = null;
      throw err;
    });
  }
  return portalTablesReady;
}

function requirePortalUser(req, res, next) {
  const jwtSecret = getValidatedJwtSecret();
  const authHeader = req.headers.authorization || '';
  if (jwtSecret) {
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }
    try {
      const payload = verifyJwt(authHeader.slice(7).trim(), jwtSecret);
      req.portalEmail = String(payload.email || payload.sub || '').trim().toLowerCase();
      if (!req.portalEmail) {
        return res.status(401).json({ success: false, error: 'Invalid user identity.' });
      }
      return next();
    } catch (err) {
      return res.status(401).json({ success: false, error: err.message || 'Invalid or expired token.' });
    }
  }

  const isProd = process.env.NODE_ENV === 'production';
  const ip = (req.ip || '').replace('::ffff:', '');
  const isLoopback = ip === '127.0.0.1' || ip === '::1' || req.hostname === 'localhost';
  if (!isProd && isLoopback) {
    const email = String(req.headers['x-portal-user'] || req.query?.email || req.body?.email || '')
      .trim()
      .toLowerCase();
    if (!email) {
      return res.status(400).json({ success: false, error: 'Portal user email is required.' });
    }
    req.portalEmail = email;
    return next();
  }

  return res.status(503).json({ success: false, error: 'Portal authentication requires REAL_AUTH_JWT_SECRET in production.' });
}

export const portalRouter = express.Router();

const consentRateWindow = new Map();
function checkConsentRateLimit(ip) {
  const now = Date.now();
  const entry = consentRateWindow.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60_000;
  }
  entry.count += 1;
  consentRateWindow.set(ip, entry);
  return entry.count <= 30;
}

/**
 * POST /api/portal/consent
 * Minimal server-side DPDP consent audit log (supports both authenticated and public landing visitors).
 */
portalRouter.post('/consent', async (req, res) => {
  try {
    const ip = (req.ip || 'unknown').replace('::ffff:', '');
    if (!checkConsentRateLimit(ip)) {
      return res.status(429).json({ success: false, error: 'Too many consent requests.' });
    }
    await ensurePortalTables();
    let userEmail = null;
    const jwtSecret = getValidatedJwtSecret();
    const authHeader = req.headers.authorization || '';
    if (jwtSecret && authHeader.startsWith('Bearer ')) {
      try {
        const payload = verifyJwt(authHeader.slice(7).trim(), jwtSecret);
        userEmail = String(payload.email || payload.sub || '').trim().toLowerCase() || null;
      } catch {
        userEmail = null;
      }
    }
    const consentType = String(req.body?.consentType || 'dpdp_session_storage').slice(0, 64);
    const consentStatus = req.body?.consentStatus === 'withdrawn' ? 'withdrawn' : 'granted';
    const consentVersion = String(req.body?.consentVersion || '2023-v1').slice(0, 32);
    const id = 'cons-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');

    await pool.query(
      'INSERT INTO dpdp_consent_audit (id, user_email, consent_type, consent_status, consent_version) VALUES (?, ?, ?, ?, ?)',
      [id, userEmail, consentType, consentStatus, consentVersion]
    );
    return res.status(201).json({ success: true, id, consentStatus });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.use(requirePortalUser);

// Profile & Settings
portalRouter.get('/profile', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT profile_json, settings_json FROM patient_profiles WHERE user_email = ? LIMIT 1',
      [req.portalEmail]
    );
    if (rows.length === 0) {
      return res.json({ success: true, profile: null, settings: null });
    }
    return res.json({
      success: true,
      profile: JSON.parse(rows[0].profile_json),
      settings: rows[0].settings_json ? JSON.parse(rows[0].settings_json) : null,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.put('/profile', async (req, res) => {
  try {
    await ensurePortalTables();
    const profileObj = req.body?.profile || {};
    const settingsObj = req.body?.settings || null;
    await pool.query(
      `INSERT INTO patient_profiles (user_email, profile_json, settings_json)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         profile_json = VALUES(profile_json),
         settings_json = COALESCE(VALUES(settings_json), settings_json)`,
      [req.portalEmail, JSON.stringify(profileObj), settingsObj ? JSON.stringify(settingsObj) : null]
    );
    return res.json({ success: true, profile: profileObj, settings: settingsObj });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Conversations
portalRouter.get('/conversations', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT * FROM patient_conversations WHERE user_email = ? ORDER BY updated_at DESC LIMIT 50',
      [req.portalEmail]
    );
    const conversations = rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      categoryName: r.category_name,
      urgency: r.urgency,
      preview: r.preview,
      messages: JSON.parse(r.messages_json || '[]'),
      date: r.created_at,
      updatedAt: r.updated_at,
    }));
    return res.json({ success: true, conversations });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.post('/conversations', async (req, res) => {
  try {
    await ensurePortalTables();
    const conv = req.body?.conversation || req.body || {};
    const id = String(conv.id || `conv-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`).slice(0, 64);
    const title = String(conv.title || 'Health Consultation').slice(0, 255);
    const category = conv.category ? String(conv.category).slice(0, 100) : null;
    const categoryName = conv.categoryName ? String(conv.categoryName).slice(0, 150) : null;
    const urgency = String(conv.urgency || 'GREEN').slice(0, 32);
    const preview = conv.preview ? String(conv.preview).slice(0, 1000) : null;
    const messagesJson = JSON.stringify(Array.isArray(conv.messages) ? conv.messages : []);

    const [existingConv] = await pool.query(
      'SELECT user_email FROM patient_conversations WHERE id = ? LIMIT 1',
      [id]
    );
    if (existingConv.length > 0 && existingConv[0].user_email !== req.portalEmail) {
      return res.status(403).json({ success: false, error: 'Access denied for this conversation.' });
    }

    await pool.query(
      `INSERT INTO patient_conversations (id, user_email, title, category, category_name, urgency, preview, messages_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         title = VALUES(title),
         urgency = VALUES(urgency),
         preview = VALUES(preview),
         messages_json = VALUES(messages_json)`,
      [id, req.portalEmail, title, category, categoryName, urgency, preview, messagesJson]
    );
    return res.status(201).json({ success: true, id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.delete('/conversations/:id', async (req, res) => {
  try {
    await ensurePortalTables();
    const [result] = await pool.query(
      'DELETE FROM patient_conversations WHERE id = ? AND user_email = ?',
      [req.params.id, req.portalEmail]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Conversation not found.' });
    }
    return res.json({ success: true, deletedId: req.params.id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Right to Access / Data Export (authenticated user's own data only)
portalRouter.get('/export', async (req, res) => {
  try {
    await ensurePortalTables();
    const email = req.portalEmail;
    const [[profiles], [conversations], [reports], [consents]] = await Promise.all([
      pool.query('SELECT profile_json, settings_json, updated_at FROM patient_profiles WHERE user_email = ?', [email]),
      pool.query('SELECT id, title, messages_json, updated_at FROM patient_conversations WHERE user_email = ?', [email]),
      pool.query('SELECT id, title, summary, category, created_at FROM patient_reports WHERE user_email = ?', [email]),
      pool.query('SELECT id, consent_type, consent_status, consent_version, created_at FROM dpdp_consent_audit WHERE user_email = ? ORDER BY created_at DESC', [email]),
    ]);
    return res.json({
      success: true,
      exportedAt: new Date().toISOString(),
      userEmail: email,
      aiDataSharingNotice: 'Symptom queries sent to the AI chatbot are processed by the configured external AI provider when active; no personal profile fields are attached to AI prompts.',
      data: {
        profile: profiles[0] || null,
        conversations,
        reports,
        consentAudit: consents,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Right to Erasure / Account Data Deletion (authenticated user's own data only)
portalRouter.delete('/account', async (req, res) => {
  try {
    await ensurePortalTables();
    const email = req.portalEmail;
    const [convRes] = await pool.query('DELETE FROM patient_conversations WHERE user_email = ?', [email]);
    const [repRes] = await pool.query('DELETE FROM patient_reports WHERE user_email = ?', [email]);
    const [profRes] = await pool.query('DELETE FROM patient_profiles WHERE user_email = ?', [email]);
    const [nomRes] = await pool.query('DELETE FROM dpdp_nominations WHERE user_email = ?', [email]);
    const auditId = 'cons-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    await pool.query(
      'INSERT INTO dpdp_consent_audit (id, user_email, consent_type, consent_status, consent_version) VALUES (?, ?, ?, ?, ?)',
      [auditId, email, 'dpdp_erasure', 'withdrawn', '2023-v1']
    );
    return res.json({
      success: true,
      deleted: {
        conversations: convRes.affectedRows || 0,
        reports: repRes.affectedRows || 0,
        profiles: profRes.affectedRows || 0,
        nominations: nomRes.affectedRows || 0,
      },
      auditId,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Statutory Nomination Right (get & upsert nominee)
portalRouter.get('/nomination', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT nominee_name, relationship, nominee_contact, updated_at FROM dpdp_nominations WHERE user_email = ? LIMIT 1',
      [req.portalEmail]
    );
    return res.json({ success: true, nomination: rows[0] || null });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.post('/nomination', async (req, res) => {
  try {
    await ensurePortalTables();
    const nomineeName = String(req.body?.nomineeName || '').trim();
    const relationship = String(req.body?.relationship || '').trim();
    const nomineeContact = String(req.body?.nomineeContact || '').trim();
    if (!nomineeName || !relationship || !nomineeContact) {
      return res.status(400).json({ success: false, error: 'Nominee name, relationship, and contact are required.' });
    }
    await pool.query(
      `INSERT INTO dpdp_nominations (user_email, nominee_name, relationship, nominee_contact)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE nominee_name = VALUES(nominee_name), relationship = VALUES(relationship), nominee_contact = VALUES(nominee_contact)`,
      [req.portalEmail, nomineeName.slice(0, 150), relationship.slice(0, 80), nomineeContact.slice(0, 190)]
    );
    return res.json({
      success: true,
      nomination: { nominee_name: nomineeName, relationship, nominee_contact: nomineeContact },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Privacy Grievance Submission
portalRouter.get('/grievance', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT id, category, description, status, created_at FROM dpdp_grievances WHERE user_email = ? ORDER BY created_at DESC LIMIT 20',
      [req.portalEmail]
    );
    return res.json({ success: true, grievances: rows });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.post('/grievance', async (req, res) => {
  try {
    await ensurePortalTables();
    const category = String(req.body?.category || 'Privacy Concern').trim().slice(0, 80);
    const description = String(req.body?.description || '').trim();
    if (!description || description.length < 10) {
      return res.status(400).json({ success: false, error: 'Please describe your privacy concern (at least 10 characters).' });
    }
    const id = 'grv-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    await pool.query(
      'INSERT INTO dpdp_grievances (id, user_email, category, description) VALUES (?, ?, ?, ?)',
      [id, req.portalEmail, category, description.slice(0, 2000)]
    );
    return res.status(201).json({ success: true, id, status: 'Submitted' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Reports
portalRouter.get('/reports', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT * FROM patient_reports WHERE user_email = ? ORDER BY created_at DESC LIMIT 50',
      [req.portalEmail]
    );
    const reports = rows.map((r) => ({
      ...JSON.parse(r.report_json || '{}'),
      id: r.id,
      title: r.title,
      category: r.category,
      urgency: r.urgency,
      createdAt: r.created_at,
    }));
    return res.json({ success: true, reports });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.post('/reports', async (req, res) => {
  try {
    await ensurePortalTables();
    const rep = req.body?.report || req.body || {};
    const id = String(rep.id || `rep-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`).slice(0, 64);
    const title = String(rep.title || 'Clinical Summary Report').slice(0, 255);
    const category = rep.category ? String(rep.category).slice(0, 100) : null;
    const urgency = String(rep.urgency || 'GREEN').slice(0, 32);

    const [existingRep] = await pool.query(
      'SELECT user_email FROM patient_reports WHERE id = ? LIMIT 1',
      [id]
    );
    if (existingRep.length > 0 && existingRep[0].user_email !== req.portalEmail) {
      return res.status(403).json({ success: false, error: 'Access denied for this report.' });
    }

    await pool.query(
      `INSERT INTO patient_reports (id, user_email, title, category, urgency, report_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE title = VALUES(title), urgency = VALUES(urgency), report_json = VALUES(report_json)`,
      [id, req.portalEmail, title, category, urgency, JSON.stringify(rep)]
    );
    return res.status(201).json({ success: true, id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.delete('/reports/:id', async (req, res) => {
  try {
    await ensurePortalTables();
    const [result] = await pool.query(
      'DELETE FROM patient_reports WHERE id = ? AND user_email = ?',
      [req.params.id, req.portalEmail]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Report not found.' });
    }
    return res.json({ success: true, deletedId: req.params.id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Right to Access / Data Export (authenticated user's own data only)
portalRouter.get('/export', async (req, res) => {
  try {
    await ensurePortalTables();
    const email = req.portalEmail;
    const [[profiles], [conversations], [reports], [consents]] = await Promise.all([
      pool.query('SELECT profile_json, settings_json, updated_at FROM patient_profiles WHERE user_email = ?', [email]),
      pool.query('SELECT id, title, messages_json, updated_at FROM patient_conversations WHERE user_email = ?', [email]),
      pool.query('SELECT id, title, summary, category, created_at FROM patient_reports WHERE user_email = ?', [email]),
      pool.query('SELECT id, consent_type, consent_status, consent_version, created_at FROM dpdp_consent_audit WHERE user_email = ? ORDER BY created_at DESC', [email]),
    ]);
    return res.json({
      success: true,
      exportedAt: new Date().toISOString(),
      userEmail: email,
      aiDataSharingNotice: 'Symptom queries sent to the AI chatbot are processed by the configured external AI provider when active; no personal profile fields are attached to AI prompts.',
      data: {
        profile: profiles[0] || null,
        conversations,
        reports,
        consentAudit: consents,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Right to Erasure / Account Data Deletion (authenticated user's own data only)
portalRouter.delete('/account', async (req, res) => {
  try {
    await ensurePortalTables();
    const email = req.portalEmail;
    const [convRes] = await pool.query('DELETE FROM patient_conversations WHERE user_email = ?', [email]);
    const [repRes] = await pool.query('DELETE FROM patient_reports WHERE user_email = ?', [email]);
    const [profRes] = await pool.query('DELETE FROM patient_profiles WHERE user_email = ?', [email]);
    const [nomRes] = await pool.query('DELETE FROM dpdp_nominations WHERE user_email = ?', [email]);
    const auditId = 'cons-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    await pool.query(
      'INSERT INTO dpdp_consent_audit (id, user_email, consent_type, consent_status, consent_version) VALUES (?, ?, ?, ?, ?)',
      [auditId, email, 'dpdp_erasure', 'withdrawn', '2023-v1']
    );
    return res.json({
      success: true,
      deleted: {
        conversations: convRes.affectedRows || 0,
        reports: repRes.affectedRows || 0,
        profiles: profRes.affectedRows || 0,
        nominations: nomRes.affectedRows || 0,
      },
      auditId,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Statutory Nomination Right (get & upsert nominee)
portalRouter.get('/nomination', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT nominee_name, relationship, nominee_contact, updated_at FROM dpdp_nominations WHERE user_email = ? LIMIT 1',
      [req.portalEmail]
    );
    return res.json({ success: true, nomination: rows[0] || null });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.post('/nomination', async (req, res) => {
  try {
    await ensurePortalTables();
    const nomineeName = String(req.body?.nomineeName || '').trim();
    const relationship = String(req.body?.relationship || '').trim();
    const nomineeContact = String(req.body?.nomineeContact || '').trim();
    if (!nomineeName || !relationship || !nomineeContact) {
      return res.status(400).json({ success: false, error: 'Nominee name, relationship, and contact are required.' });
    }
    await pool.query(
      `INSERT INTO dpdp_nominations (user_email, nominee_name, relationship, nominee_contact)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE nominee_name = VALUES(nominee_name), relationship = VALUES(relationship), nominee_contact = VALUES(nominee_contact)`,
      [req.portalEmail, nomineeName.slice(0, 150), relationship.slice(0, 80), nomineeContact.slice(0, 190)]
    );
    return res.json({
      success: true,
      nomination: { nominee_name: nomineeName, relationship, nominee_contact: nomineeContact },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// DPDP Privacy Grievance Submission
portalRouter.get('/grievance', async (req, res) => {
  try {
    await ensurePortalTables();
    const [rows] = await pool.query(
      'SELECT id, category, description, status, created_at FROM dpdp_grievances WHERE user_email = ? ORDER BY created_at DESC LIMIT 20',
      [req.portalEmail]
    );
    return res.json({ success: true, grievances: rows });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

portalRouter.post('/grievance', async (req, res) => {
  try {
    await ensurePortalTables();
    const category = String(req.body?.category || 'Privacy Concern').trim().slice(0, 80);
    const description = String(req.body?.description || '').trim();
    if (!description || description.length < 10) {
      return res.status(400).json({ success: false, error: 'Please describe your privacy concern (at least 10 characters).' });
    }
    const id = 'grv-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    await pool.query(
      'INSERT INTO dpdp_grievances (id, user_email, category, description) VALUES (?, ?, ?, ?)',
      [id, req.portalEmail, category, description.slice(0, 2000)]
    );
    return res.status(201).json({ success: true, id, status: 'Submitted' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});
