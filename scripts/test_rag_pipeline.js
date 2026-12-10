import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { parseClinicalCards } from '../services/clinicalCardParser.js';
import {
  extractQueryCardIds,
  rankChunksForQuery,
  retrieveGroundedContext,
} from '../services/documentStore.js';
import { cosineSimilarity, isEmbeddingConfigured } from '../services/embeddingService.js';
import { pool } from '../config/db.js';
import chatRoutes from '../routes/chatRoutes.js';

test('Parser supports CARD-001 and H-001 formats deterministically', () => {
  const sample = `
[Page 2]
CARD-045 | High fever in infant
Category: Pediatrics
2. Quick answer: Infants under 3 months with fever >= 38C require immediate hospital evaluation.
5. Warning signs — emergency: Temperature >= 38C; lethargy; seizure.
12. My Symptoms: □ Fever □ Lethargy.

[Page 3]
H-099 | Sudden chest tightness
2. Quick answer: Sudden chest tightness can be a cardiac emergency.
5. Warning signs — emergency: Pain radiating to jaw or left arm.
`;

  const r1 = parseClinicalCards(sample, { sourceDocument: 'Formats.pdf', documentId: 'doc-fmt' });
  const r2 = parseClinicalCards(sample, { sourceDocument: 'Formats.pdf', documentId: 'doc-fmt' });
  assert.deepEqual(r1, r2);
  assert.equal(r1.validCardsCount, 2);
  assert.equal(r1.cards[0].cardId, 'CARD-045');
  assert.equal(r1.cards[0].pageStart, 2);
  assert.equal(r1.cards[1].cardId, 'CARD-099');
  assert.equal(r1.cards[1].pageStart, 3);
});

test('Retrieval: exact card-ID, symptom search, deduplication, unapproved exclusion, and 5000+ card scale', () => {
  const candidates = [];
  for (let i = 1; i <= 5200; i++) {
    const pad = String(i).padStart(4, '0');
    candidates.push({
      chunk_id: `doc-bulk::CARD-${pad}::1`,
      document_id: 'doc-bulk',
      document_title: 'Master Clinical Compendium',
      file_name: 'compendium.pdf',
      chunk_type: 'clinical_card',
      card_id: `CARD-${pad}`,
      title: i === 4210 ? 'Acute Migraine with Visual Aura' : `Condition ${pad}`,
      page_start: Math.ceil(i / 5),
      page_end: Math.ceil(i / 5),
      content: i === 4210
        ? '4210 | Acute Migraine with Visual Aura\n2. Quick answer: Visual aura followed by throbbing headache.\n5. Warning signs: Sudden thunderclap onset.'
        : `Routine guidance for condition ${pad}.`,
      content_sha256: `hash-${pad}`,
      approval_status: 'approved',
      ingestion_status: 'extracted',
      is_incomplete: 0,
    });
  }

  // Add duplicate approved chunk (same content_sha256) and unapproved chunk
  candidates.push({ ...candidates[4209], chunk_id: 'doc-dup::CARD-4210::1', document_id: 'doc-dup' });
  candidates.push({
    chunk_id: 'doc-unapproved::CARD-9999::1',
    document_id: 'doc-unapproved',
    document_title: 'Unapproved Draft',
    chunk_type: 'clinical_card',
    card_id: 'CARD-9999',
    title: 'Acute Migraine Draft',
    content: 'Unapproved experimental migraine advice.',
    content_sha256: 'hash-unapproved',
    approval_status: 'pending_review',
    ingestion_status: 'extracted',
    is_incomplete: 0,
  });

  assert.deepEqual(extractQueryCardIds('Show me Card 4210'), ['CARD-4210']);

  const start = Date.now();
  const res = rankChunksForQuery(candidates, 'Card 4210 migraine visual aura', { topK: 5, approvedOnly: true });
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 500, `5200-card ranking took ${elapsed}ms`);
  assert.equal(res.sourceDetails[0].cardId, 'CARD-4210');
  assert.equal(res.sourceDetails.filter((s) => s.cardId === 'CARD-4210').length, 1); // duplicate excluded
  assert.ok(res.sourceDetails.every((s) => s.documentId !== 'doc-unapproved')); // unapproved excluded
  assert.ok(res.sources[0].includes('p. 842'));

  // No-result handling
  const empty = rankChunksForQuery(candidates, 'xyznonexistentterm999', { topK: 5, approvedOnly: true });
  assert.equal(empty.matchedCount, 0);
  assert.equal(empty.sources.length, 0);
});

test('Hybrid ranking boosts semantic cosine similarity when embeddings are provided', () => {
  assert.equal(isEmbeddingConfigured(), false); // no key invented
  assert.ok(cosineSimilarity([1, 0], [1, 0]) > 0.99);

  const chunks = [
    {
      chunk_id: 'c1',
      document_id: 'd1',
      document_title: 'Doc 1',
      card_id: 'CARD-010',
      title: 'General Fatigue',
      content: 'Fatigue management.',
      content_sha256: 'h1',
      approval_status: 'approved',
      ingestion_status: 'extracted',
      is_incomplete: 0,
      embedding: [0.1, 0.9],
    },
    {
      chunk_id: 'c2',
      document_id: 'd2',
      document_title: 'Doc 2',
      card_id: 'CARD-011',
      title: 'Cardiac Chest Pain',
      content: 'Chest tightness and fatigue.',
      content_sha256: 'h2',
      approval_status: 'approved',
      ingestion_status: 'extracted',
      is_incomplete: 0,
      embedding: [0.99, 0.05],
    },
  ];

  const ranked = rankChunksForQuery(chunks, 'fatigue', { topK: 2, queryEmbedding: [1, 0] });
  assert.equal(ranked.sourceDetails[0].cardId, 'CARD-011');
});

test('Chatbot API: grounded approved answer, citations, missing-source short-circuit, emergency & no legacy FAQ bypass', async () => {
  const origQuery = pool.query.bind(pool);
  let llmCalls = 0;

  // Mock DB: return approved chunk only for "hypertension", empty for "cyprus" / "unknown"
  pool.query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM document_chunks c')) {
      const searchStr = params.join(' ').toLowerCase();
      if (searchStr.includes('hypertension')) {
        return [[{
          chunk_id: 'doc-001::CARD-101::1',
          document_id: 'doc-001',
          document_title: 'WHO Hypertension Guideline',
          file_name: 'WHO_Hypertension.pdf',
          chunk_type: 'clinical_card',
          card_id: 'CARD-101',
          title: 'Adult Hypertension Threshold',
          category: 'Cardiology',
          page_start: 12,
          page_end: 12,
          content: 'Hypertension is defined as >= 140/90 mmHg.',
          content_sha256: 'hash-htn',
          embedding_json: null,
          is_incomplete: 0,
          approval_status: 'approved',
          ingestion_status: 'extracted',
        }]];
      }
      return [[]];
    }
    if (s.includes('FROM ai_config')) {
      return [[{ model: 'k2.8-preview', temperature: 0.2, max_tokens: 1000, enabled_modules: '{"chat":true}', daily_cost_limit: 50 }]];
    }
    if (s.includes('FROM ai_logs')) {
      return [[{ total_tokens: 0 }]];
    }
    return [[]];
  };

  const origFetch = global.fetch;
  process.env.AI_PROVIDER = 'kimi';
  process.env.KIMI_API_KEY = 'test-mock-key';
  const origKimiKey = process.env.KIMI_API_KEY;
  // Mock Kimi AI response (if called)
  process.env.KIMI_API_KEY = 'sk-test-mock-key-for-unit-test';
  global.fetch = async (url, opts) => {
    if (String(url).includes('kimi.ai') || String(url).includes('chat/completions')) {
      llmCalls++;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hypertension is >= 140/90 mmHg.\n```json\n{"answered_from_pdf":true,"confidence_score":95,"urgency":"GREEN"}\n```' } }],
          usage: { total_tokens: 50, prompt_tokens: 30, completion_tokens: 20 },
        }),
      };
    }
    return origFetch(url, opts);
  };

  const app = express();
  app.use(express.json());
  app.use('/api', chatRoutes);
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Legacy FAQ bypass prevented ("Cyprus" must NOT return legacy study-abroad FAQ)
    const cyprusRes = await origFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Tell me about Cyprus', language: 'EN' }),
    });
    const cyprusData = await cyprusRes.json();
    assert.equal(cyprusRes.status, 200);
    assert.equal(cyprusData.sources.length, 0);
    assert.ok(cyprusData.replyText.includes('not available in our company-approved clinical documents'));
    assert.equal(llmCalls, 0); // LLM not called when no approved source matched!

    // 2. Approved grounded query returns structured citations + page number
    const htnRes = await origFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'What is hypertension threshold?', language: 'EN' }),
    });
    const htnData = await htnRes.json();
    assert.equal(htnRes.status, 200);
    assert.equal(htnData.sources.length, 1);
    assert.ok(htnData.sources[0].includes('WHO Hypertension Guideline'));
    assert.ok(htnData.sources[0].includes('CARD-101'));
    assert.ok(htnData.sources[0].includes('p. 12'));
    assert.equal(htnData.sourceDetails[0].pageStart, 12);
    assert.equal(llmCalls, 1);

    // 3. Emergency red-flag still escalates even if no DB chunks match
    const emgRes = await origFetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'I have crushing chest pain', language: 'EN' }),
    });
    const emgData = await emgRes.json();
    assert.equal(emgRes.status, 200);
    assert.equal(llmCalls, 2);
    assert.ok(emgData.replyText);

    // 4. retrieveGroundedContext API compatibility check
    const direct = await retrieveGroundedContext('hypertension', { topK: 5 });
    assert.equal(direct.matchedCount, 1);
  } finally {
    server.close();
    pool.query = origQuery;
    global.fetch = origFetch;
    if (origKimiKey !== undefined) {
      process.env.KIMI_API_KEY = origKimiKey;
    } else {
      delete process.env.KIMI_API_KEY;
    }
  }
});
