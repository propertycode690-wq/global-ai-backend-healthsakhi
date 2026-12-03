import { pool } from '../config/db.js';

let cachedConfig = null;
let lastFetch = 0;
const CACHE_TTL_MS = 60 * 1000; // 1 minute cache

/**
 * Fetch active AI configuration from database
 */
export async function getAiConfig() {
  const now = Date.now();
  if (cachedConfig && now - lastFetch < CACHE_TTL_MS) {
    return cachedConfig;
  }

  try {
    const [rows] = await pool.query('SELECT * FROM ai_config ORDER BY id DESC LIMIT 1');
    if (rows && rows.length > 0) {
      cachedConfig = rows[0];
      lastFetch = now;
      return cachedConfig;
    }
  } catch (err) {
    console.warn('[AI Config Service] Database fetch error, using default config:', err.message);
  }

  // Fallback defaults
  return {
    model: process.env.OPENAI_MODEL || 'gpt-4o',
    temperature: 0.20,
    max_tokens: 2000,
    enabled_modules: JSON.stringify({ chat: true, documents: true, scoring: true }),
    system_prompt_chat: 'You are a certified, accurate Document AI Assistant for Global Health AI. Answer only from the provided document context.',
  };
}

/**
 * Update AI configuration in database
 */
export async function updateAiConfig(updates) {
  try {
    const {
      model = null,
      temperature = null,
      max_tokens = null,
      enabled_modules = null,
      system_prompt_chat = null,
    } = updates || {};
    const serializedModules = enabled_modules != null ? JSON.stringify(enabled_modules) : null;

    const [existing] = await pool.query('SELECT id FROM ai_config ORDER BY id DESC LIMIT 1');
    if (!existing || existing.length === 0) {
      await pool.query(
        `INSERT INTO ai_config (model, temperature, max_tokens, enabled_modules, system_prompt_chat)
         VALUES (?, ?, ?, ?, ?)`,
        [
          model ?? 'gpt-4o',
          temperature ?? 0.2,
          max_tokens ?? 2000,
          serializedModules ?? JSON.stringify({ chat: true, documents: true, scoring: true }),
          system_prompt_chat ?? 'You are a certified, accurate Document AI Assistant for Global Health AI. Answer only from the provided document context.',
        ]
      );
    } else {
      await pool.query(
        `UPDATE ai_config SET 
          model = COALESCE(?, model),
          temperature = COALESCE(?, temperature),
          max_tokens = COALESCE(?, max_tokens),
          enabled_modules = COALESCE(?, enabled_modules),
          system_prompt_chat = COALESCE(?, system_prompt_chat)
         WHERE id = ?`,
        [model, temperature, max_tokens, serializedModules, system_prompt_chat, existing[0].id]
      );
    }
    cachedConfig = null; // Invalidate cache
    return true;
  } catch (err) {
    console.error('[AI Config Service] Update error:', err.message);
    throw err;
  }
}
