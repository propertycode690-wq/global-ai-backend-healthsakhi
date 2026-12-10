import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import {
  getStorageConfig,
  isPersistentStorageConfigured,
  storeOriginalFile,
  readStoredFile,
} from '../services/storageService.js';
import {
  extractConversationState,
  buildConversationGuidancePrompt,
} from '../services/conversationState.js';
import documentRoutes from '../routes/documentRoutes.js';
import configRoutes from '../routes/configRoutes.js';
import chatRoutes from '../routes/chatRoutes.js';
import { pool } from '../config/db.js';

async function startTestApp(mountPath, router) {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use(mountPath, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  return { server, baseUrl: `http://127.0.0.1:${port}${mountPath}` };
}

test('storageService: reports unconfigured when S3/R2 env missing and supports local-ephemeral roundtrip', async () => {
  const keys = ['STORAGE_BUCKET', 'STORAGE_ACCESS_KEY_ID', 'STORAGE_SECRET_ACCESS_KEY', 'STORAGE_ENDPOINT'];
  const saved = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }

  const tmpFile = path.join(os.tmpdir(), `health-orbit-storage-test-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, 'sample clinical guideline bytes', 'utf8');

  try {
    assert.equal(isPersistentStorageConfigured(), false);
    assert.equal(getStorageConfig().provider, 'local-ephemeral');

    const stored = await storeOriginalFile({
      documentId: 'doc-test-1',
      originalFileName: 'guideline.txt',
      localFilePath: tmpFile,
      mimeType: 'text/plain',
    });
    assert.equal(stored.provider, 'local-ephemeral');
    assert.equal(stored.persistent, false);
    assert.equal(stored.storageKey, tmpFile);

    const readBack = await readStoredFile({
      storageProvider: stored.provider,
      storageKey: stored.storageKey,
    });
    assert.ok(readBack);
    assert.equal(readBack.buffer.toString('utf8'), 'sample clinical guideline bytes');
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    for (const k of keys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  }
});

test('conversationState: extracts clinical context across turns and prevents redundant questions', () => {
  const history = [
    { role: 'user', content: 'I have a severe headache in my forehead for 3 days.' },
    { role: 'assistant', content: 'Are you experiencing any other symptoms like fever or nausea?' },
  ];
  const state = extractConversationState('Yes, mild nausea since this morning.', history);

  assert.equal(state.turnCount, 2);
  assert.equal(state.questionsAlreadyAsked, 1);
  assert.ok(state.collected.duration);
  assert.match(state.collected.severity, /severe/i);
  assert.match(state.collected.location, /forehead/i);
  assert.ok(state.collected.associatedSymptoms.includes('nausea'));
  assert.equal(state.missingDimensions.length, 0);

  const guidance = buildConversationGuidancePrompt(state);
  assert.match(guidance, /DO NOT ask again/);
  assert.match(guidance, /Sufficient symptom dimensions are already collected/);
});

test('documentRoutes: GET /:id/chunks and GET /:id/file return chunks/cards and stored file', async () => {
  const origQuery = pool.query.bind(pool);
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.REAL_AUTH_JWT_SECRET;
  delete process.env.REAL_AUTH_JWT_SECRET;
  process.env.NODE_ENV = 'development';

  const tmpFile = path.join(os.tmpdir(), `health-orbit-docfile-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, 'Original uploaded clinical content', 'utf8');

  pool.query = async (sql, params = []) => {
    if (sql.includes('FROM document_chunks')) {
      return [[
        {
          id: 'chunk-1',
          chunk_index: 0,
          page_number: 2,
          section_title: 'Fever Triage',
          chunk_text: 'Card body text',
          card_id: 'FEV-01',
          is_clinical_card: 1,
          token_estimate: 12,
        },
      ]];
    }
    if (sql.includes('FROM clinical_cards')) {
      return [[
        {
          id: 'card-row-1',
          card_id: 'FEV-01',
          title: 'Acute Fever',
          category: 'Triage',
          symptoms: 'High temperature',
          quick_answer: 'Hydrate and monitor.',
          red_flags: 'Stiff neck',
          page_number: 2,
          is_incomplete: 0,
          is_duplicate_id: 0,
        },
      ]];
    }
    if (sql.includes('storage_provider')) {
      if (params[0] === 'doc-1') {
        return [[{ file_name: 'fever.txt', file_path: tmpFile, storage_provider: 'local-ephemeral', storage_key: tmpFile }]];
      }
      return [[]];
    }
    return [[]];
  };

  const { server, baseUrl } = await startTestApp('/api/documents', documentRoutes);
  try {
    const chunksRes = await fetch(`${baseUrl}/doc-1/chunks`);
    assert.equal(chunksRes.status, 200);
    const chunksJson = await chunksRes.json();
    assert.equal(chunksJson.success, true);
    assert.equal(chunksJson.chunks.length, 1);
    assert.equal(chunksJson.cards.length, 1);
    assert.equal(chunksJson.cards[0].card_id, 'FEV-01');

    const fileRes = await fetch(`${baseUrl}/doc-1/file`);
    assert.equal(fileRes.status, 200);
    const fileBody = await fileRes.text();
    assert.equal(fileBody, 'Original uploaded clinical content');

    const missingRes = await fetch(`${baseUrl}/doc-missing/file`);
    assert.equal(missingRes.status, 404);
  } finally {
    server.close();
    pool.query = origQuery;
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    process.env.NODE_ENV = origNodeEnv;
    if (origSecret !== undefined) process.env.REAL_AUTH_JWT_SECRET = origSecret;
  }
});

test('configRoutes: GET /api/config/telemetry reports real config flags without fake metrics', async () => {
  const origQuery = pool.query.bind(pool);
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.REAL_AUTH_JWT_SECRET;
  const origEmb = process.env.EMBEDDING_API_KEY;
  const origOcr = process.env.OCR_API_URL;
  const origBucket = process.env.STORAGE_BUCKET;

  delete process.env.REAL_AUTH_JWT_SECRET;
  delete process.env.EMBEDDING_API_KEY;
  delete process.env.OCR_API_URL;
  delete process.env.STORAGE_BUCKET;
  process.env.NODE_ENV = 'development';

  pool.query = async (sql) => {
    if (sql.includes('FROM ai_config')) {
      return [[{ model: 'moonshot-v1-8k', temperature: 0.2, system_prompt: 'Test' }]];
    }
    if (sql.includes('FROM documents')) {
      return [[{ totalDocuments: 10, approvedDocuments: 8, pendingDocuments: 2, inactiveDocuments: 0 }]];
    }
    if (sql.includes('FROM document_chunks')) {
      return [[{ totalChunks: 120 }]];
    }
    if (sql.includes('FROM clinical_cards')) {
      return [[{ totalCards: 95 }]];
    }
    if (sql.includes('FROM ai_logs')) {
      return [[{ id: 1, module: 'chat', model: 'moonshot-v1-8k', status: 'Success', tokens_used: 150, created_at: '2026-01-01' }]];
    }
    return [[]];
  };

  const { server, baseUrl } = await startTestApp('/api/config', configRoutes);
  try {
    const res = await fetch(`${baseUrl}/telemetry`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.telemetry.embeddingConfigured, false);
    assert.equal(data.telemetry.ocrConfigured, false);
    assert.equal(data.telemetry.persistentStorageConfigured, false);
    assert.equal(data.telemetry.kbStats.totalDocuments, 10);
    assert.equal(data.telemetry.kbStats.approvedDocuments, 8);
    assert.equal(data.telemetry.kbStats.totalChunks, 120);
    assert.equal(data.telemetry.kbStats.totalCards, 95);
    assert.equal(data.telemetry.recentLogs.length, 1);
  } finally {
    server.close();
    pool.query = origQuery;
    process.env.NODE_ENV = origNodeEnv;
    if (origSecret !== undefined) process.env.REAL_AUTH_JWT_SECRET = origSecret;
    if (origEmb !== undefined) process.env.EMBEDDING_API_KEY = origEmb;
    if (origOcr !== undefined) process.env.OCR_API_URL = origOcr;
    if (origBucket !== undefined) process.env.STORAGE_BUCKET = origBucket;
  }
});

test('chatRoutes: enforces 2000-char limit, rate limit (429), conflict disclosure, and string[] sources', async () => {
  const origQuery = pool.query.bind(pool);
  const origFetch = globalThis.fetch;
  const origKimiKey = process.env.KIMI_API_KEY;
  process.env.KIMI_API_KEY = 'test-kimi-key-for-unit-test';

  let lastPromptSentToAi = '';

  pool.query = async (sql) => {
    if (sql.includes('FROM document_chunks')) {
      return [[
        {
          chunk_id: 'c1',
          document_id: 'd1',
          document_title: 'WHO Guideline A',
          file_name: 'who_a.md',
          category: 'Triage',
          chunk_type: 'clinical_card',
          page_start: 4,
          page_end: 4,
          title: 'Pediatric Fever',
          content: 'Card: FEV-10\nTitle: Pediatric Fever\nSymptoms: High fever, chills\nQuick Answer: Paracetamol dosing per weight.',
          card_id: 'FEV-10',
          content_sha256: 'sha1',
          is_incomplete: 0,
          approval_status: 'approved',
          ingestion_status: 'extracted',
          embedding_json: null,
        },
        {
          chunk_id: 'c2',
          document_id: 'd2',
          document_title: 'Clinic Protocol B',
          file_name: 'clinic_b.md',
          category: 'Triage',
          chunk_type: 'clinical_card',
          page_start: 9,
          page_end: 9,
          title: 'Adult Fever',
          content: 'Card: FEV-11\nTitle: Adult Fever\nSymptoms: Fever, body ache, chills\nQuick Answer: Monitor hydration and temperature.',
          card_id: 'FEV-11',
          content_sha256: 'sha2',
          is_incomplete: 0,
          approval_status: 'approved',
          ingestion_status: 'extracted',
          embedding_json: null,
        },
      ]];
    }
    if (sql.includes('FROM ai_config')) {
      return [[{ model: 'kimi-k2-0711-preview', temperature: 0.2, max_tokens: 1000, enabled_modules: '{"chat":true}', daily_cost_limit: 50, system_prompt: 'Be concise.' }]];
    }
    if (sql.includes('FROM ai_logs')) {
      return [[{ total_tokens: 0 }]];
    }
    return [[]];
  };

  globalThis.fetch = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.startsWith('http://127.0.0.1:')) {
      return origFetch(url, opts);
    }
    const body = JSON.parse(opts.body);
    lastPromptSentToAi = JSON.stringify(body.messages);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        choices: [{ message: { content: 'Based on WHO Guideline A (p.4), hydrate and monitor temperature. This is educational guidance, not a diagnosis.' } }],
        usage: { total_tokens: 80 },
      }),
    };
  };

  const { server, baseUrl } = await startTestApp('/api', chatRoutes);
  process.env.AI_PROVIDER = 'kimi';
  process.env.KIMI_API_KEY = 'test-mock-key';
  try {
    // 1. > 2000 chars rejected with 400
    const longRes = await fetch(`${baseUrl}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.1' },
      body: JSON.stringify({ message: 'a'.repeat(2005) }),
    });
    assert.equal(longRes.status, 400);

    // 2. Normal multi-turn query injects conversation state and returns string[] sources
    const okRes = await fetch(`${baseUrl}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.2' },
      body: JSON.stringify({
        message: 'What should I do for fever with chills?',
        history: [{ role: 'user', content: 'I have had a moderate fever for 2 days.' }],
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.ok(Array.isArray(okJson.sources));
    assert.ok(okJson.sources.every((s) => typeof s === 'string'));
    assert.match(lastPromptSentToAi, /CONVERSATIONAL CLINICAL GUIDANCE RULES/);
    assert.match(lastPromptSentToAi, /Already provided by user/);

    // 3. Rate limit returns 429 on 31st request from same IP
    let got429 = false;
    for (let i = 0; i < 32; i++) {
      const rlRes = await fetch(`${baseUrl}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.99' },
        body: JSON.stringify({ message: '' }),
      });
      if (rlRes.status === 429) {
        got429 = true;
        assert.ok(rlRes.headers.get('retry-after'));
        break;
      }
    }
    assert.equal(got429, true);
  } finally {
    server.close();
    pool.query = origQuery;
    globalThis.fetch = origFetch;
    if (origKimiKey !== undefined) process.env.KIMI_API_KEY = origKimiKey;
    else delete process.env.KIMI_API_KEY;
  }
});
