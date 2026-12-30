import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { requireAdminAccess } from '../middleware/realAuthMiddleware.js';
import { saveDocument, updateDocumentApproval, rankChunksForQuery } from '../services/documentStore.js';
import { callOpenAI } from '../services/openaiService.js';
import documentRoutes from '../routes/documentRoutes.js';
import { pool } from '../config/db.js';
import { signJwt } from '../utils/realAuthUtils.js';

test('Admin API protection: fail-closed 503 in prod, 401/403 with JWT, local dev loopback allowed', async () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.REAL_AUTH_JWT_SECRET;
  const origApiKey = process.env.ADMIN_API_KEY;
  const origQuery = pool.query.bind(pool);

  const mockRes = () => {
    const r = { statusCode: 200, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  };

  try {
    // 1. Production without REAL_AUTH_JWT_SECRET or ADMIN_API_KEY -> 503 fail-closed
    delete process.env.REAL_AUTH_JWT_SECRET;
    delete process.env.ADMIN_API_KEY;
    process.env.NODE_ENV = 'production';
    let r = mockRes();
    let nextCalled = false;
    await requireAdminAccess({ headers: {}, ip: '203.0.113.5', hostname: 'api.example.com' }, r, () => { nextCalled = true; });
    assert.equal(r.statusCode, 503);
    assert.equal(nextCalled, false);

    // 2. Local dev loopback without Real Auth active -> allowed for Demo Auth dev
    process.env.NODE_ENV = 'development';
    r = mockRes();
    nextCalled = false;
    await requireAdminAccess({ headers: {}, ip: '127.0.0.1', hostname: 'localhost' }, r, () => { nextCalled = true; });
    assert.equal(nextCalled, true);

    // 3. When REAL_AUTH_JWT_SECRET is set -> enforces 401 / 403
    process.env.REAL_AUTH_JWT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
    r = mockRes();
    await requireAdminAccess({ headers: {}, ip: '127.0.0.1', hostname: 'localhost' }, r, () => {});
    assert.equal(r.statusCode, 401);

    pool.query = async () => [[]]; // not revoked
    const userTok = signJwt({ sub: 'p@test.com', email: 'p@test.com', role: 'user', userId: 1 }, process.env.REAL_AUTH_JWT_SECRET, 60);
    r = mockRes();
    await requireAdminAccess({ headers: { authorization: `Bearer ${userTok}` } }, r, () => {});
    assert.equal(r.statusCode, 403);
  } finally {
    process.env.NODE_ENV = origNodeEnv;
    if (origSecret !== undefined) process.env.REAL_AUTH_JWT_SECRET = origSecret; else delete process.env.REAL_AUTH_JWT_SECRET;
    if (origApiKey !== undefined) process.env.ADMIN_API_KEY = origApiKey; else delete process.env.ADMIN_API_KEY;
    pool.query = origQuery;
  }
});

test('Approval workflow: PATCH /api/documents/:id/approval approves valid doc and rejects broken doc', async () => {
  const origGetConn = pool.getConnection.bind(pool);
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.REAL_AUTH_JWT_SECRET;
  delete process.env.REAL_AUTH_JWT_SECRET;
  process.env.NODE_ENV = 'development';

  const docs = new Map([
    ['doc-valid', { id: 'doc-valid', title: 'Valid Guide', extracted_text: 'Clinical text here', status: 'Pending Review', approval_status: 'pending_review', ingestion_status: 'extracted' }],
    ['doc-broken', { id: 'doc-broken', title: 'Broken', extracted_text: '[Uploaded document: x.docx]', status: 'Processing Failed', approval_status: 'rejected', ingestion_status: 'parsing_failed' }],
  ]);

  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql, params = []) => {
      if (sql.includes('FOR UPDATE')) {
        const d = docs.get(params[0]);
        return [d ? [d] : []];
      }
      if (sql.startsWith('UPDATE documents')) {
        const [newStatus, legacyLabel, , , , id] = params;
        const d = docs.get(id);
        if (d) {
          d.approval_status = newStatus;
          d.status = legacyLabel;
        }
        return [{ affectedRows: 1 }];
      }
      return [[]];
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/documents', documentRoutes);
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const okRes = await fetch(`${baseUrl}/api/documents/doc-valid/approval`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approval_status: 'approved' }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.document.approval_status, 'approved');

    const badRes = await fetch(`${baseUrl}/api/documents/doc-broken/approval`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approval_status: 'approved' }),
    });
    assert.equal(badRes.status, 400);

    const direct = await updateDocumentApproval({ id: 'doc-valid', newStatus: 'archived', changedBy: 'tester' });
    assert.equal(direct.approval_status, 'archived');
  } finally {
    server.close();
    pool.getConnection = origGetConn;
    process.env.NODE_ENV = origNodeEnv;
    if (origSecret !== undefined) process.env.REAL_AUTH_JWT_SECRET = origSecret;
  }
});

test('saveDocument persists clinical_cards + document_chunks idempotently on repeated ingestion', async () => {
  const origGetConn = pool.getConnection.bind(pool);
  const origQuery = pool.query.bind(pool);
  pool.query = async () => [[]]; // no saved admin settings
  const chunksMap = new Map();
  const cardsMap = new Map();

  pool.getConnection = async () => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql, params = []) => {
      if (sql.includes('INSERT INTO document_chunks')) {
        chunksMap.set(params[0], params);
        return [{}];
      }
      if (sql.includes('INSERT INTO clinical_cards')) {
        cardsMap.set(params[0], params);
        return [{}];
      }
      return [[]];
    },
  });

  const sampleText = `
[Page 1]
001 | Newborn feeding check
Population: Newborn
2. Quick answer: Urgent assessment needed.
5. Warning signs — emergency: Cannot feed; floppy.
12. My Symptoms: □ Weak suck □ Lethargy.
`;

  try {
    await saveDocument({
      id: 'doc-p0-test',
      title: 'Test Batch',
      category: 'Pediatrics',
      sourceType: 'PDF Document',
      fileName: 'batch.pdf',
      filePath: '/tmp/batch.pdf',
      fileSize: '0.10 MB',
      extractedText: sampleText,
      pages: [{ pageNumber: 1, text: sampleText }],
      chunksCount: 1,
      ingestionStatus: 'extracted',
    });
    // Repeat ingestion of same document ID must upsert without duplicating
    await saveDocument({
      id: 'doc-p0-test',
      title: 'Test Batch',
      category: 'Pediatrics',
      sourceType: 'PDF Document',
      fileName: 'batch.pdf',
      filePath: '/tmp/batch.pdf',
      fileSize: '0.10 MB',
      extractedText: sampleText,
      pages: [{ pageNumber: 1, text: sampleText }],
      chunksCount: 1,
      ingestionStatus: 'extracted',
    });

    assert.equal(chunksMap.size, 1);
    assert.equal(cardsMap.size, 1);
    const savedCard = cardsMap.get('doc-p0-test::CARD-001::1');
    assert.ok(savedCard);
    assert.equal(savedCard[2], 'CARD-001');
    assert.equal(savedCard[9], 1); // page_start
  } finally {
    pool.query = origQuery;
    pool.getConnection = origGetConn;
  }
});

test('Kimi API reliability: retries transient 503 and does not retry 401 auth failure', async () => {
  const origQuery = pool.query.bind(pool);
  const origFetch = global.fetch;
  const origKimiKey = process.env.KIMI_API_KEY;
  const origAiProvider = process.env.AI_PROVIDER;
  delete process.env.AI_PROVIDER;

  pool.query = async (sql) => {
    if (String(sql).includes('FROM ai_config')) {
      return [[{ model: 'k2.8-preview', temperature: 0.2, max_tokens: 500, enabled_modules: '{"chat":true}' }]];
    }
    if (String(sql).includes('FROM ai_logs')) {
      return [[{ total_tokens: 0 }]];
    }
    return [[]];
  };

  process.env.KIMI_API_KEY = 'sk-kimi-secret-do-not-expose';

  try {
    // 1. Transient 503 twice, then 200 on 3rd attempt
    let attempts = 0;
    global.fetch = async () => {
      attempts++;
      if (attempts < 3) {
        return new Response(JSON.stringify({ error: { message: 'Temporary overload' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        id: 'cmpl-retry-ok',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered reply' } }],
        usage: { total_tokens: 20, prompt_tokens: 10, completion_tokens: 10 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const ok = await callOpenAI({
      messages: [{ role: 'user', content: 'hi' }],
      overrides: { retryDelayMs: 5, timeoutMs: 25000 },
    });
    assert.equal(ok.success, true);
    assert.equal(attempts, 3);

    // 2. Non-retryable 401 -> must stop at 1 attempt and hide secrets
    let authAttempts = 0;
    global.fetch = async () => {
      authAttempts++;
      return new Response(JSON.stringify({ error: { message: 'Bad key sk-kimi-secret-do-not-expose' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    };

    const fail = await callOpenAI({
      messages: [{ role: 'user', content: 'hi' }],
      overrides: { retryDelayMs: 5, timeoutMs: 25000 },
    });
    assert.equal(fail.success, false);
    assert.equal(authAttempts, 1);
    assert.equal(fail.error, 'AI provider authentication failed.');
    assert.ok(!fail.error.includes('sk-kimi-secret'));
  } finally {
    pool.query = origQuery;
    global.fetch = origFetch;
    if (origKimiKey !== undefined) process.env.KIMI_API_KEY = origKimiKey; else delete process.env.KIMI_API_KEY;
    if (origAiProvider !== undefined) process.env.AI_PROVIDER = origAiProvider; else delete process.env.AI_PROVIDER;
  }
});

test('Duplicate retrieval deduplication preserves unique relevant records', () => {
  const candidates = [];
  for (let i = 1; i <= 30; i++) {
    candidates.push({
      chunk_id: `dup-${i}`,
      document_id: `doc-dup-${i}`,
      document_title: 'Repeated Hypertension Doc',
      card_id: 'CARD-100',
      title: 'Hypertension Guideline',
      content: 'Hypertension threshold is >= 140/90 mmHg.',
      content_sha256: 'same-hash',
      approval_status: 'approved',
      ingestion_status: 'extracted',
      is_incomplete: 0,
    });
  }
  candidates.push({
    chunk_id: 'unique-2',
    document_id: 'doc-unique',
    document_title: 'Secondary Hypertension Workup',
    card_id: 'CARD-101',
    title: 'Hypertension Red Flags',
    content: 'Hypertension with chest pain or vision loss is an emergency.',
    content_sha256: 'unique-hash',
    approval_status: 'approved',
    ingestion_status: 'extracted',
    is_incomplete: 0,
  });

  const ranked = rankChunksForQuery(candidates, 'hypertension', { topK: 5 });
  assert.equal(ranked.matchedCount, 2);
  assert.deepEqual(ranked.sourceDetails.map((s) => s.cardId), ['CARD-100', 'CARD-101']);
});
