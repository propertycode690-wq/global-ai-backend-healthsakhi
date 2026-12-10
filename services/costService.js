import { pool } from '../config/db.js';

/**
 * Pay-as-you-go billing mode:
 * Google Gemini billing and spending limits are managed in Google AI Studio / Cloud Billing.
 * This service monitors and reports actual input/output token consumption from ai_logs
 * without imposing artificial local monthly or per-user message blocks.
 */
export async function checkCostLimits() {
  try {
    const [rows] = await pool.query(
      `SELECT
         COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
         COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
         COALESCE(SUM(tokens_used), 0) AS total_tokens
       FROM ai_logs
       WHERE status = 'success' AND created_at >= CURDATE()`
    );
    return {
      allowed: true,
      billingMode: 'pay-as-you-go',
      totalTokensToday: Number(rows[0]?.total_tokens || 0),
      promptTokensToday: Number(rows[0]?.prompt_tokens || 0),
      completionTokensToday: Number(rows[0]?.completion_tokens || 0),
    };
  } catch {
    return { allowed: true, billingMode: 'pay-as-you-go' };
  }
}

/**
 * Returns actual input/output token consumption from ai_logs for monitoring.
 */
export async function getUsageTelemetry() {
  try {
    const [[monthRow]] = await pool.query(
      `SELECT
         COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
         COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
         COALESCE(SUM(tokens_used), 0) AS total_tokens,
         COUNT(*) AS req_count
       FROM ai_logs
       WHERE status = 'success' AND created_at >= DATE_FORMAT(CURDATE(), '%Y-%m-01')`
    );
    const [[dayRow]] = await pool.query(
      `SELECT
         COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
         COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
         COALESCE(SUM(tokens_used), 0) AS total_tokens,
         COUNT(*) AS req_count
       FROM ai_logs
       WHERE status = 'success' AND created_at >= CURDATE()`
    );

    return {
      billingMode: 'pay-as-you-go',
      daily: {
        requests: Number(dayRow?.req_count || 0),
        inputTokens: Number(dayRow?.prompt_tokens || 0),
        outputTokens: Number(dayRow?.completion_tokens || 0),
        totalTokens: Number(dayRow?.total_tokens || 0),
      },
      monthly: {
        requests: Number(monthRow?.req_count || 0),
        inputTokens: Number(monthRow?.prompt_tokens || 0),
        outputTokens: Number(monthRow?.completion_tokens || 0),
        totalTokens: Number(monthRow?.total_tokens || 0),
      },
    };
  } catch (err) {
    return {
      billingMode: 'pay-as-you-go',
      error: err.message,
    };
  }
}
