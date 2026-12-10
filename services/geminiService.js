import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export function getGeminiConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const model = (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  return {
    configured: Boolean(apiKey),
    apiKey,
    model,
    provider: 'Google Gemini API',
  };
}

export function extractInteractionText(interaction) {
  if (!interaction) return '';
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text;
  }
  if (Array.isArray(interaction.outputs)) {
    const parts = [];
    for (const out of interaction.outputs) {
      if (out?.type === 'text' && typeof out.text === 'string') {
        parts.push(out.text);
      } else if (Array.isArray(out?.content)) {
        for (const item of out.content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            parts.push(item.text);
          }
        }
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function buildInteractionInput(messages = []) {
  const systemParts = [];
  const turns = [];

  for (const msg of messages) {
    if (!msg || typeof msg.content !== 'string') continue;
    const role = String(msg.role || 'user').toLowerCase();
    if (role === 'system') {
      systemParts.push(msg.content);
    } else {
      turns.push({
        role: role === 'assistant' ? 'model' : 'user',
        content: msg.content,
      });
    }
  }

  const systemInstruction = systemParts.join('\n\n').trim() || undefined;
  let input;
  if (turns.length === 1 && turns[0].role === 'user') {
    input = turns[0].content;
  } else if (turns.length > 0) {
    input = turns;
  } else {
    input = '';
  }

  return { systemInstruction, input };
}

/**
 * Calls Google Gemini API via the official @google/genai Interactions API (`client.interactions.create`).
 */
export async function callGeminiInteraction({
  messages = [],
  temperature = 0.2,
  maxOutputTokens = 1200,
  model = null,
  apiKey = null,
  timeoutMs = 25000,
  maxRetries = 2,
  retryDelayMs = 300,
  clientFactory = null,
}) {
  const cfg = getGeminiConfig();
  const resolvedKey = (apiKey || cfg.apiKey || '').trim();
  const resolvedModel = (model || cfg.model || DEFAULT_GEMINI_MODEL).trim();

  if (!resolvedKey) {
    const err = new Error('Missing GEMINI_API_KEY in backend environment.');
    err.status = 503;
    throw err;
  }

  const client = clientFactory
    ? clientFactory(resolvedKey)
    : new GoogleGenAI({ apiKey: resolvedKey });

  const { systemInstruction, input } = buildInteractionInput(messages);

  const params = {
    model: resolvedModel,
    input,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    generation_config: {
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2,
      max_output_tokens: Number.isFinite(Number(maxOutputTokens)) ? Number(maxOutputTokens) : 1200,
    },
  };

  let interaction = null;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        interaction = await client.interactions.create(params, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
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
          ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'AbortError'].includes(code) ||
          msgLower.includes('timeout') ||
          msgLower.includes('fetch failed') ||
          msgLower.includes('rate limit'));

      if (!isRetryable || attempt >= maxRetries) {
        throw callErr;
      }
      const waitMs = retryDelayMs * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  if (!interaction && lastError) {
    throw lastError;
  }

  const reply = extractInteractionText(interaction);
  const usageRaw = interaction?.usage || {};
  const promptTokens = Number(usageRaw.total_input_tokens ?? usageRaw.initial_input_tokens ?? 0);
  const completionTokens = Number(usageRaw.total_output_tokens ?? 0);
  const totalTokens = Number(usageRaw.total_tokens ?? (promptTokens + completionTokens));

  return {
    reply,
    model: interaction?.model || resolvedModel,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    },
    interactionId: interaction?.id || null,
  };
}
