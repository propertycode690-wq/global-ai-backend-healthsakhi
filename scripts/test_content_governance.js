import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../config/db.js';
import documentRoutes from '../routes/documentRoutes.js';
import { signJwt } from '../utils/realAuthUtils.js';

const adminToken = signJwt(
  { id: 1, email: 'admin@gmail.com', role: 'admin', name: 'Test Admin' },
  process.env.REAL_AUTH_JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef',
  300
);
const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` };

after(async () => {
  await pool.end();
});

async function startTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/documents', documentRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('PATCH /api/documents/:id/language-approval validates language, action, and rejection reason', async () => {
  const { server, base } = await startTestApp();
  try {
    const unauth = await fetch(`${base}/api/documents/doc-1/language-approval`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language: 'en', action: 'approve' }),
    });
    assert.equal(unauth.status, 401);

    const badLang = await fetch(`${base}/api/documents/doc-1/language-approval`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ language: 'fr', action: 'approve' }),
    });
    assert.equal(badLang.status, 400);

    const badAction = await fetch(`${base}/api/documents/doc-1/language-approval`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ language: 'en', action: 'publish' }),
    });
    assert.equal(badAction.status, 400);

    const missingReason = await fetch(`${base}/api/documents/doc-1/language-approval`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ language: 'hi', action: 'reject', reason: '' }),
    });
    assert.equal(missingReason.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('POST /api/documents/:id/rollback requires confirm: true and targetVersionId', async () => {
  const { server, base } = await startTestApp();
  try {
    const noConfirm = await fetch(`${base}/api/documents/doc-1/rollback`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ targetVersionId: 'ver-1', confirm: false }),
    });
    assert.equal(noConfirm.status, 400);

    const noTarget = await fetch(`${base}/api/documents/doc-1/rollback`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(noTarget.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('Real MariaDB: independent EN/HI/MR approvals, version history, and transactional rollback', async () => {
  const { server, base } = await startTestApp();
  const docId = `doc-gov-${Date.now()}`;
  const v1Id = `ver-1-${Date.now()}`;
  const v2Id = `ver-2-${Date.now()}`;

  try {
    await pool.query(
      "INSERT INTO documents (id, title, category, source_type, file_name, extracted_text, chunks_count, approval_status, ingestion_status, content_version) VALUES (?, 'Gov Test Doc', 'General', 'TXT', 'gov.txt', 'v1 text', 1, 'pending_review', 'extracted', '1.0')",
      [docId]
    );
    await pool.query(
      "INSERT INTO document_versions (id, document_id, version_number, content_snapshot, created_by) VALUES (?, ?, '1.0', 'v1 text', 'admin@gmail.com'), (?, ?, '2.0', 'v2 text', 'admin@gmail.com')",
      [v1Id, docId, v2Id, docId]
    );

    // Independent EN approval does not approve HI or MR
    const enRes = await fetch(`${base}/api/documents/${docId}/language-approval`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ language: 'en', action: 'approve' }),
    });
    const enJson = await enRes.json();
    assert.equal(enRes.status, 200, `Expected 200, got ${enRes.status}: ${JSON.stringify(enJson)}`);
    const [[afterEn]] = await pool.query('SELECT en_approved, hi_approved, mr_approved, reviewer_name FROM documents WHERE id = ?', [docId]);
    assert.equal(afterEn.en_approved, 1);
    assert.equal(afterEn.hi_approved, 0);
    assert.equal(afterEn.mr_approved, 0);
    assert.equal(afterEn.reviewer_name, 'admin@gmail.com');

    // Version history retrieval
    const verRes = await fetch(`${base}/api/documents/${docId}/versions`, { headers: adminHeaders });
    assert.equal(verRes.status, 200);
    const verJson = await verRes.json();
    assert.equal(verJson.versions.length, 2);

    // Cross-document rollback rejected
    const crossRes = await fetch(`${base}/api/documents/other-doc-id/rollback`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ targetVersionId: v1Id, confirm: true }),
    });
    assert.equal(crossRes.status, 404);

    // Transactional rollback creates v3 (1.0-rb) and resets language approvals
    const rbRes = await fetch(`${base}/api/documents/${docId}/rollback`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ targetVersionId: v1Id, confirm: true }),
    });
    assert.equal(rbRes.status, 200);
    const rbJson = await rbRes.json();
    assert.equal(rbJson.versionNumber, '1.0-rb');
    assert.equal(rbJson.approvalsReset, true);

    const [[afterRb]] = await pool.query('SELECT content_version, en_approved, hi_approved, mr_approved FROM documents WHERE id = ?', [docId]);
    assert.equal(afterRb.content_version, '1.0-rb');
    assert.equal(afterRb.en_approved, 0);
  } finally {
    await pool.query('DELETE FROM document_versions WHERE document_id = ?', [docId]).catch(() => {});
    await pool.query('DELETE FROM documents WHERE id = ?', [docId]).catch(() => {});
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
