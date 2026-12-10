import OpenAI from 'openai';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAiConfig } from './aiConfigService.js';
import { logAiRequest } from './aiLoggerService.js';
import { checkCostLimits } from './costService.js';
import { getGeminiConfig, callGeminiInteraction } from './geminiService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

/**
 * Retrieve the AI API credentials (Configured for Kimi AI / Moonshot AI)
 */
export function getAiCredentials() {
  const preferred = (process.env.AI_PROVIDER || '').trim().toLowerCase();
  const geminiCfg = getGeminiConfig();

  // Explicit Gemini primary provider (do not silently fall back to other providers if key is missing)
  if (preferred === 'gemini') {
    return {
      apiKey: geminiCfg.apiKey,
      baseURL: 'https://generativelanguage.googleapis.com',
      defaultModel: geminiCfg.model,
      provider: geminiCfg.provider,
      type: 'gemini',
    };
  }

  // 1. Kimi AI (Kimi Code / LightLab Creation Pro or Moonshot)
  if (preferred !== 'openai' && process.env.KIMI_API_KEY && process.env.KIMI_API_KEY.trim()) {
    const isKimiCode = process.env.KIMI_API_KEY.startsWith('sk-kimi-');
    return {
      apiKey: process.env.KIMI_API_KEY.trim(),
      baseURL: process.env.KIMI_BASE_URL || (isKimiCode ? 'https://api.kimi.ai/coding/v1' : 'https://api.moonshot.cn/v1'),
      defaultModel: process.env.KIMI_MODEL || (isKimiCode ? 'k2.8-preview' : 'moonshot-v1-8k'),
      provider: 'Kimi AI (Fast)',
      type: 'openai-compatible',
    };
  }
  if (preferred !== 'openai' && process.env.MOONSHOT_API_KEY && process.env.MOONSHOT_API_KEY.trim()) {
    return {
      apiKey: process.env.MOONSHOT_API_KEY.trim(),
      baseURL: process.env.KIMI_BASE_URL || 'https://api.kimi.ai/coding/v1',
      defaultModel: process.env.KIMI_MODEL || 'k3.1-pro',
      provider: 'Kimi AI (K3.1 Pro)',
      type: 'openai-compatible',
    };
  }

  // 2. Google Gemini API (when AI_PROVIDER=auto/unset and Kimi keys absent)
  if (geminiCfg.configured) {
    return {
      apiKey: geminiCfg.apiKey,
      baseURL: 'https://generativelanguage.googleapis.com',
      defaultModel: geminiCfg.model,
      provider: geminiCfg.provider,
      type: 'gemini',
    };
  }

  // 3. Fallback to OpenAI API Key
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) {
    return {
      apiKey: process.env.OPENAI_API_KEY.trim(),
      baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_MODEL || 'gpt-4o',
      provider: 'OpenAI',
      type: 'openai-compatible',
    };
  }
  if (process.env.ENCODED_OPENAI_API_KEY && process.env.ENCODED_OPENAI_API_KEY.trim()) {
    return {
      apiKey: Buffer.from(process.env.ENCODED_OPENAI_API_KEY.trim(), 'base64').toString('utf-8'),
      baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: process.env.OPENAI_MODEL || 'gpt-4o',
      provider: 'OpenAI',
      type: 'openai-compatible',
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

    // 3. Usage monitoring hook (Pay-as-you-go: no artificial local blocks)
    const costCheck = await checkCostLimits();
    if (!costCheck.allowed) {
      return {
        success: false,
        reply: null,
        error: costCheck.reason,
      };
    }

    const numericUserId = Number.isInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;

    // 4. API Credentials resolution (Gemini / Kimi AI / Moonshot / OpenAI)
    const creds = getAiCredentials();
    if (!creds || !creds.apiKey) {
      const missingVar = creds?.type === 'gemini' ? 'GEMINI_API_KEY' : 'GEMINI_API_KEY or KIMI_API_KEY';
      return {
        success: false,
        reply: null,
        error: `Missing API key. Please configure ${missingVar} in backend/.env`,
      };
    }

    const model = overrides.model || ((creds.type === 'gemini' || creds.provider.includes('Kimi')) ? creds.defaultModel : (config.model || creds.defaultModel));
    const configuredTemp = process.env.KIMI_TEMPERATURE !== undefined
      ? parseFloat(process.env.KIMI_TEMPERATURE)
      : (parseFloat(config.temperature) || 0.20);
    const rawTemperature = overrides.temperature !== undefined ? overrides.temperature : configuredTemp;
    const temperature = String(model).toLowerCase().includes('k2.8') ? 1 : rawTemperature;
    const max_tokens = overrides.max_tokens || parseInt(config.max_tokens) || 2000;

    let reply = '';
    let usage = {};

    if (creds.type === 'gemini') {
      const geminiRes = await callGeminiInteraction({
        messages,
        model,
        apiKey: creds.apiKey,
        temperature,
        maxOutputTokens: max_tokens,
        timeoutMs: overrides.timeoutMs || 25000,
        maxRetries: overrides.maxRetries ?? 2,
        retryDelayMs: overrides.retryDelayMs ?? 300,
      });
      reply = geminiRes.reply || '';
      usage = geminiRes.usage || {};
    } else {
      // 5. Instantiate OpenAI-compatible Client
      const client = new OpenAI({
        apiKey: creds.apiKey,
        baseURL: creds.baseURL,
        timeout: overrides.timeoutMs || 25000,
        maxRetries: 0,
        fetch: (...args) => globalThis.fetch(...args),
      });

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

      reply = completion.choices[0]?.message?.content || '';
      usage = completion.usage || {};
    }

    const actualPromptTokens = Number(usage.prompt_tokens || 0);
    const actualCompletionTokens = Number(usage.completion_tokens || 0);
    const totalTokens = Number(usage.total_tokens ?? (actualPromptTokens + actualCompletionTokens));

    // 7. Log success to database
    await logAiRequest({
      userId: numericUserId,
      leadId,
      module,
      prompt: messages.map(m => `[${m.role}]: ${m.content}`).join('\n').substring(0, 5000),
      response: reply.substring(0, 5000),
      tokensUsed: totalTokens,
      promptTokens: actualPromptTokens,
      completionTokens: actualCompletionTokens,
      model,
      status: 'success',
    });

    return {
      success: true,
      reply,
      provider: creds.provider,
      model,
      usage: {
        total_tokens: totalTokens,
        prompt_tokens: actualPromptTokens,
        completion_tokens: actualCompletionTokens,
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
    const numericUserId = Number.isInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null;
    await logAiRequest({
      userId: numericUserId,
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
