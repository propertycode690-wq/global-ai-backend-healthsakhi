import OpenAI from 'openai';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAiConfig } from './aiConfigService.js';
import { logAiRequest } from './aiLoggerService.js';
import { checkCostLimits } from './costService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

/**
 * Retrieve the AI API credentials (Configured for Kimi AI / Moonshot AI)
 */
export function getAiCredentials() {
  // 1. Kimi AI (Kimi Code / LightLab Creation Pro or Moonshot)
  if (process.env.KIMI_API_KEY && process.env.KIMI_API_KEY.trim()) {
    const isKimiCode = process.env.KIMI_API_KEY.startsWith('sk-kimi-');
    return {
      apiKey: process.env.KIMI_API_KEY.trim(),
      baseURL: process.env.KIMI_BASE_URL || (isKimiCode ? 'https://api.kimi.ai/coding/v1' : 'https://api.moonshot.cn/v1'),
      defaultModel: process.env.KIMI_MODEL || (isKimiCode ? 'k2.8-preview' : 'moonshot-v1-8k'),
      provider: 'Kimi AI (Fast)',
    };
  }
  if (process.env.MOONSHOT_API_KEY && process.env.MOONSHOT_API_KEY.trim()) {
    return {
      apiKey: process.env.MOONSHOT_API_KEY.trim(),
      baseURL: process.env.KIMI_BASE_URL || 'https://api.kimi.ai/coding/v1',
      defaultModel: process.env.KIMI_MODEL || 'k3.1-pro',
      provider: 'Kimi AI (K3.1 Pro)',
    };
  }

  // 2. Fallback to OpenAI API Key
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) {
    return {
      apiKey: process.env.OPENAI_API_KEY.trim(),
      baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_MODEL || 'gpt-4o',
      provider: 'OpenAI',
    };
  }
  if (process.env.ENCODED_OPENAI_API_KEY && process.env.ENCODED_OPENAI_API_KEY.trim()) {
    return {
      apiKey: Buffer.from(process.env.ENCODED_OPENAI_API_KEY.trim(), 'base64').toString('utf-8'),
      baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_MODEL || 'gpt-4o',
      provider: 'OpenAI',
    };
  }

  return null;
}

/**
 * Centralized AI Service (Supports Kimi AI / OpenAI seamlessly)
 * Handles Database Configuration, Cost Checks, Logging and Robust Error Handling.
 */
export const callOpenAI = async ({
  messages,
  module = 'chat',
  userId = null,
  leadId = null,
  overrides = {},
}) => {
  const startTime = Date.now();

  try {
    // 1. Get dynamic config from database
    const config = await getAiConfig();

    // 2. Check if this module is enabled
    let enabledModules = {};
    try {
      enabledModules = typeof config.enabled_modules === 'string'
        ? JSON.parse(config.enabled_modules)
        : (config.enabled_modules || {});
    } catch {
      enabledModules = { chat: true };
    }

    if (enabledModules[module] === false) {
      return {
        success: false,
        reply: null,
        error: `AI module "${module}" is currently disabled.`,
      };
    }

    // 3. Check cost limits
    const costCheck = await checkCostLimits();
    if (!costCheck.allowed) {
      return {
        success: false,
        reply: null,
        error: costCheck.reason,
      };
    }

    // 4. API Credentials resolution (Kimi AI / Moonshot / OpenAI)
    const creds = getAiCredentials();
    if (!creds || !creds.apiKey) {
      return {
        success: false,
        reply: null,
        error: 'Missing API key. Please add KIMI_API_KEY in backend/.env',
      };
    }

    // 5. Instantiate Client with explicit 25s timeout (retries handled explicitly below)
    const client = new OpenAI({
      apiKey: creds.apiKey,
      baseURL: creds.baseURL,
      timeout: overrides.timeoutMs || 25000,
      maxRetries: 0,
      fetch: (...args) => globalThis.fetch(...args),
    });

    const model = overrides.model || (creds.provider.includes('Kimi') ? creds.defaultModel : (config.model || creds.defaultModel));
    const configuredTemp = process.env.KIMI_TEMPERATURE !== undefined
      ? parseFloat(process.env.KIMI_TEMPERATURE)
      : (parseFloat(config.temperature) || 0.20);
    const rawTemperature = overrides.temperature !== undefined ? overrides.temperature : configuredTemp;
    // Kimi reasoning model k2.8-preview strictly requires temperature = 1
    const temperature = String(model).toLowerCase().includes('k2.8') ? 1 : rawTemperature;
    const max_tokens = overrides.max_tokens || parseInt(config.max_tokens) || 2000;

    // 6. Make Chat Completions call with bounded retries for transient/429/5xx errors only
    const maxRetries = overrides.maxRetries ?? 2;
    const baseDelayMs = overrides.retryDelayMs ?? 300;
    let completion = null;
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        completion = await client.chat.completions.create({
          model,
          messages,
          temperature,
          max_tokens,
        });
        break;
      } catch (callErr) {
        lastError = callErr;
        const status = callErr?.status ?? callErr?.response?.status ?? null;
        const code = callErr?.code || callErr?.name || '';
        const msgLower = String(callErr?.message || '').toLowerCase();

        const isNonRetryable = status !== null && [400, 401, 403, 404, 422].includes(Number(status));
        const isRetryable =
          !isNonRetryable &&
          (status === 429 ||
            (status !== null && Number(status) >= 500) ||
            ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'AbortError', 'APIConnectionTimeoutError'].includes(code) ||
            msgLower.includes('timeout') ||
            msgLower.includes('fetch failed') ||
            msgLower.includes('rate limit'));

        if (!isRetryable || attempt >= maxRetries) {
          throw callErr;
        }

        const waitMs = baseDelayMs * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }

    if (!completion && lastError) {
      throw lastError;
    }

    const reply = completion.choices[0]?.message?.content || '';
    const usage = completion.usage || {};

    // 7. Log success to database
    await logAiRequest({
      userId,
      leadId,
      module,
      prompt: messages.map(m => `[${m.role}]: ${m.content}`).join('\n').substring(0, 5000),
      response: reply.substring(0, 5000),
      tokensUsed: usage.total_tokens || 0,
      promptTokens: usage.prompt_tokens || 0,
      completionTokens: usage.completion_tokens || 0,
      model,
      status: 'success',
    });

    return {
      success: true,
      reply,
      provider: creds.provider,
      model,
      usage: {
        total_tokens: usage.total_tokens || 0,
        prompt_tokens: usage.prompt_tokens || 0,
        completion_tokens: usage.completion_tokens || 0,
      },
    };
  } catch (err) {
    const status = err?.status ?? err?.response?.status ?? null;
    const safeErrorMsg =
      status === 401 || status === 403
        ? 'AI provider authentication failed.'
        : status === 429
        ? 'AI provider rate limit exceeded. Please try again shortly.'
        : err?.name === 'APIConnectionTimeoutError' || String(err?.message || '').toLowerCase().includes('timeout')
        ? 'AI provider request timed out.'
        : 'AI service temporarily unavailable.';
    const creds = getAiCredentials();

    // Log failure to database
    await logAiRequest({
      userId,
      leadId,
      module,
      prompt: messages.map(m => `[${m.role}]: ${m.content}`).join('\n').substring(0, 5000),
      response: '',
      tokensUsed: 0,
      promptTokens: 0,
      completionTokens: 0,
      model: overrides.model || creds?.defaultModel || 'unknown',
      status: 'error',
      errorMessage: `${status || 'ERR'}: ${safeErrorMsg}`,
    });

    console.error(`[AI Service] Error in module "${module}":`, safeErrorMsg);
    return {
      success: false,
      reply: null,
      error: safeErrorMsg,
    };
  }
};
