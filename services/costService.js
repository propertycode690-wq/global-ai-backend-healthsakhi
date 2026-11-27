import { pool } from '../config/db.js';

/**
 * Checks whether the daily cost limit has been exceeded
 */
export async function checkCostLimits() {
  try {
    // Total tokens consumed today
    const [rows] = await pool.query(
      `SELECT SUM(tokens_used) as total_tokens 
       FROM ai_logs 
       WHERE created_at >= CURDATE()`
    );

    const totalTokensToday = rows[0]?.total_tokens || 0;
    
    // Default soft ceiling: 5,000,000 tokens/day (~$25 at gpt-4o rates)
    const MAX_DAILY_TOKENS = 5000000;
    if (totalTokensToday > MAX_DAILY_TOKENS) {
      return {
        allowed: false,
        reason: 'Daily AI token budget limit reached. Please contact administration.',
      };
    }

    return { allowed: true, totalTokensToday };
  } catch (err) {
    // If table isn't accessible, don't block
    return { allowed: true };
  }
}
