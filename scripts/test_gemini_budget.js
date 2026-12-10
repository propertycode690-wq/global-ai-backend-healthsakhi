import test from 'node:test';
import assert from 'node:assert/strict';
import { callGeminiInteraction, getGeminiConfig } from '../services/geminiService.js';
import { checkCostLimits, getUsageTelemetry } from '../services/costService.js';
import { getAiCredentials, callOpenAI } from '../services/openaiService.js';
import { pool } from '../config/db.js';

test.after(async () => {
  await pool.end().catch(() => {});
});

test('Gemini SDK configuration defaults to gemini-3.5-flash-lite', () => {
  const origModel = process.env.GEMINI_MODEL;
  try {
    delete process.env.GEMINI_MODEL;
    const cfg = getGeminiConfig();
    assert.equal(cfg.model, 'gemini-3.5-flash-lite');
    assert.equal(cfg.provider, 'Google Gemini API');
  } finally {
    if (origModel !== undefined) process.env.GEMINI_MODEL = origModel;
  }
});

test('Gemini Interactions API wrapper passes gemini-3.5-flash-lite and extracts input/output tokens', async () => {
  let capturedParams = null;
  const mockClientFactory = () => ({
    interactions: {
      create: async (params) => {
        capturedParams = params;
        return {
          id: 'inter-123',
          model: params.model,
          output_text: 'Grounded answer [Source: Doc | CARD-001]',
          usage: {
            total_input_tokens: 1500,
            total_output_tokens: 300,
            total_tokens: 1800,
          },
        };
      },
    },
  });

  const res = await callGeminiInteraction({
    messages: [
      { role: 'system', content: 'Clinical safety prompt' },
      { role: 'user', content: 'What are fever red flags?' },
    ],
    model: 'gemini-3.5-flash-lite',
    apiKey: 'test-key-only',
    temperature: 0.2,
    maxOutputTokens: 800,
    clientFactory: mockClientFactory,
  });

  assert.equal(capturedParams.model, 'gemini-3.5-flash-lite');
  assert.equal(capturedParams.system_instruction, 'Clinical safety prompt');
  assert.equal(capturedParams.input, 'What are fever red flags?');
  assert.equal(res.usage.prompt_tokens, 1500);
  assert.equal(res.usage.completion_tokens, 300);
  assert.equal(res.usage.total_tokens, 1800);
});

test('AI_PROVIDER=gemini selects Gemini without silent fallback and reports missing GEMINI_API_KEY', async () => {
  const origProv = process.env.AI_PROVIDER;
  const origGem = process.env.GEMINI_API_KEY;
  const origKimi = process.env.KIMI_API_KEY;
  try {
    process.env.AI_PROVIDER = 'gemini';
    delete process.env.GEMINI_API_KEY;
    process.env.KIMI_API_KEY = 'sk-kimi-test-key';

    const creds = getAiCredentials();
    assert.equal(creds.type, 'gemini');
    assert.equal(creds.apiKey, '');
    assert.equal(creds.defaultModel, 'gemini-3.5-flash-lite');

    const res = await callOpenAI({
      messages: [{ role: 'user', content: 'Hello' }],
      module: 'chat',
    });
    assert.equal(res.success, false);
    assert.ok(res.error.includes('GEMINI_API_KEY'));
  } finally {
    if (origProv !== undefined) process.env.AI_PROVIDER = origProv; else delete process.env.AI_PROVIDER;
    if (origGem !== undefined) process.env.GEMINI_API_KEY = origGem; else delete process.env.GEMINI_API_KEY;
    if (origKimi !== undefined) process.env.KIMI_API_KEY = origKimi; else delete process.env.KIMI_API_KEY;
  }
});

test('Pay-as-you-go usage monitoring allows requests without artificial ₹1,000 or per-user caps', async () => {
  const check = await checkCostLimits();
  assert.equal(check.allowed, true);
  assert.equal(check.billingMode, 'pay-as-you-go');

  const telemetry = await getUsageTelemetry();
  assert.equal(telemetry.billingMode, 'pay-as-you-go');
});
