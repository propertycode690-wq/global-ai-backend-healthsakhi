import { pool } from '../config/db.js';

/**
 * Logs an AI completion request into global_db.ai_logs
 */
export async function logAiRequest({
  userId = null,
  leadId = null,
  module = 'chat',
  prompt = '',
  response = '',
  tokensUsed = 0,
  promptTokens = 0,
  completionTokens = 0,
  model = 'gpt-4o',
  status = 'success',
  errorMessage = null,
}) {
  try {
    await pool.query(
      `INSERT INTO ai_logs 
        (user_id, lead_id, module, prompt, response, tokens_used, prompt_tokens, completion_tokens, model, status, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        leadId,
        module,
        prompt.substring(0, 10000),
        response.substring(0, 10000),
        tokensUsed,
        promptTokens,
        completionTokens,
        model,
        status,
        errorMessage,
      ]
    );
  } catch (err) {
    console.warn('[AI Logger] Failed to write log to DB:', err.message);
  }
}
