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

    // 5. Instantiate Client using Kimi AI (Moonshot) or OpenAI base URL
    const client = new OpenAI({
      apiKey: creds.apiKey,
      baseURL: creds.baseURL,
    });

    const model = overrides.model || (creds.provider.includes('Kimi') ? creds.defaultModel : (config.model || creds.defaultModel));
    const isKimiPro = model.includes('k3.1') || model.includes('k2.8') || creds.provider.includes('Kimi');
    const temperature = isKimiPro
      ? 1
      : (overrides.temperature !== undefined ? overrides.temperature : (parseFloat(config.temperature) || 0.20));
    const max_tokens = overrides.max_tokens || parseInt(config.max_tokens) || 2000;

    // 6. Make Chat Completions call
    const completion = await client.chat.completions.create({
      model,
      messages,
      temperature,
      max_tokens,
    });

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
    const errorMsg = err.response?.data?.error?.message || err.message;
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
      errorMessage: errorMsg,
    });

    console.error(`[AI Service] Error in module "${module}":`, errorMsg);
    return {
      success: false,
      reply: null,
      error: errorMsg,
    };
  }
};
