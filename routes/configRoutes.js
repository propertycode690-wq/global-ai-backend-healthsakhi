import express from 'express';
import { getAiConfig, updateAiConfig } from '../services/aiConfigService.js';
import { pool } from '../config/db.js';

const router = express.Router();

/**
 * GET /api/config
 */
router.get('/', async (req, res) => {
  try {
    const config = await getAiConfig();
    return res.json({ success: true, config });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/config
 */
router.post('/', async (req, res) => {
  try {
    await updateAiConfig(req.body);
    const updated = await getAiConfig();
    return res.json({ success: true, message: 'AI configuration updated.', config: updated });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/config/logs
 */
router.get('/logs', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM ai_logs ORDER BY created_at DESC LIMIT 50');
    return res.json({ success: true, logs: rows });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
