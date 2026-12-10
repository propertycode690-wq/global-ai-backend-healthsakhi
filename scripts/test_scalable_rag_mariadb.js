import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../config/db.js';

after(async () => {
  await pool.end();
});
import { normalizePdfArtifacts, chunkTextWithPages } from '../services/pdfService.js';
import { parseClinicalCards } from '../services/clinicalCardParser.js';
import {
  saveDocument,
  updateDocumentApproval,
  reprocessDocument,
  getDocumentChunksAndCards,
  retrieveGroundedContext,
} from '../services/documentStore.js';

test('PDF ligature normalization & page-aware chunking prevent truncation and wrong page labels', () => {
  const raw = 'Speci fi c fl uctuant mass with fi rst episode of de fi ciency and re fl ex loss; red fl ags.';
  const normalized = normalizePdfArtifacts(raw);
  assert.equal(
    normalized,
    'Specific fluctuant mass with first episode of deficiency and reflex loss; red flags.'
  );

  // Build > 70,000 chars across 5 pages to verify no 65KB truncation and accurate pageStart/pageEnd
  const pages = [1, 2, 3, 4, 5].map((p) => ({
    pageNumber: p,
    text: `[Page ${p}] Clinical guidance paragraph for page ${p}. ` + `Detail ${p} `.repeat(1800),
  }));
  const fullText = pages.map((p) => `[Page ${p.pageNumber}]\n${p.text}`).join('\n');
  const parsed = parseClinicalCards(fullText, {
    sourceDocument: 'Large_Unstructured_Test.pdf',
    documentId: 'doc-unit-large',
  });

  assert.ok(parsed.chunks.length > 40, `Expected >40 chunks, got ${parsed.chunks.length}`);
  assert.ok(parsed.chunks.every((c) => c.content.length <= 2000), 'No giant PREAMBLE chunk allowed');
  const pageStarts = new Set(parsed.chunks.map((c) => c.pageStart));
  assert.deepEqual([...pageStarts].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('Tabular PDF numbered symptom entries parse into structured clinical cards with accurate pages', () => {
  const tabularPdfText = [
    '[Page 1]',
    'Part 1: Summary Table 001 - 035 35 General',
    '[Page 2]',
    '001 General & Constitutional Persistent unexplained fever + night sweats + weight loss RED FLAG: Sepsis or occult malignancy; urgent blood cultures and CBC.',
    '002 Neurological Thunderclap headache reaching peak within 1 minute EMERGENCY: Subarachnoid hemorrhage until proven otherwise; immediate non-contrast CT head.',
  ].join('\n');

  const parsed = parseClinicalCards(tabularPdfText, {
    sourceDocument: 'Tabular_Test.pdf',
    documentId: 'doc-unit-tab',
  });

  assert.equal(parsed.totalCardsDetected, 2);
  assert.equal(parsed.validCardsCount, 2);
  assert.equal(parsed.cards[0].cardId, 'CARD-001');
  assert.equal(parsed.cards[0].pageStart, 2);
  assert.equal(parsed.cards[1].cardId, 'CARD-002');
  assert.equal(parsed.cards[1].pageStart, 2);
});

test('Real local MariaDB integration: saveDocument -> inspect -> approve -> FULLTEXT retrieve -> reprocess -> cleanup', async () => {
  const disposableId = `doc-test-rag-${Date.now()}`;
  const largeText = [
    '[Page 1]',
    '101 Cardiology Acute crushing chest pain radiating to jaw with diaphoresis RED FLAG: Acute ST-elevation myocardial infarction; call emergency 108/112 immediately and obtain 12-lead ECG.',
    '[Page 2]',
    'Unstructured clinical notes on zymurgycardiac987 monitoring and serial troponin intervals. ' + 'Clinical note detail. '.repeat(2500),
  ].join('\n');

  const pages = [
    { pageNumber: 1, text: '101 Cardiology Acute crushing chest pain radiating to jaw with diaphoresis RED FLAG: Acute ST-elevation myocardial infarction; call emergency 108/112 immediately and obtain 12-lead ECG.' },
    { pageNumber: 2, text: 'Unstructured clinical notes on zymurgycardiac987 monitoring and serial troponin intervals. ' + 'Clinical note detail. '.repeat(2500) },
  ];

  try {
    // 1. Save as pending_review
    const saveRes = await saveDocument({
      id: disposableId,
      title: 'Disposable MariaDB RAG Test Doc',
      category: 'Cardiology',
      sourceType: 'PDF Document',
      fileName: 'disposable_test.pdf',
      filePath: null,
      fileSize: '0.10 MB',
      extractedText: largeText,
      pages,
      chunksCount: 999, // Intentionally wrong estimate; saveDocument must sync to actual persisted chunks!
      ingestionStatus: 'extracted',
      language: 'EN',
    });

    assert.equal(saveRes.saved, true);
    assert.ok(saveRes.chunksStored > 1, `Expected >1 chunks, got ${saveRes.chunksStored}`);
    assert.equal(saveRes.cardsDetected, 1);

    // Verify documents.chunks_count matches actual document_chunks count in MariaDB
    const [[docRow]] = await pool.query(
      'SELECT chunks_count, approval_status, ingestion_status, page_count FROM documents WHERE id = ?',
      [disposableId]
    );
    const inspected = await getDocumentChunksAndCards(disposableId);
    assert.equal(docRow.chunks_count, inspected.chunks.length);
    assert.equal(docRow.approval_status, 'pending_review');
    assert.equal(docRow.page_count, 2);
    assert.equal(inspected.cards.length, 1);

    // 2. Unapproved document MUST NOT appear in retrieval
    const preApprove = await retrieveGroundedContext('zymurgycardiac987', { documentId: disposableId });
    assert.equal(preApprove.matchedCount, 0);

    // 3. Approve document -> MUST appear in FULLTEXT retrieval with accurate page citation
    const approved = await updateDocumentApproval({
      id: disposableId,
      newStatus: 'approved',
      changedBy: 'test-runner',
      reason: 'Disposable integration test',
    });
    assert.equal(approved.approval_status, 'approved');

    // Poll briefly for InnoDB FTS background sync to flush newly committed chunks
    let postApprove = { matchedCount: 0, sources: [] };
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((r) => setTimeout(r, 250));
      postApprove = await retrieveGroundedContext('zymurgycardiac987', { documentId: disposableId });
      if (postApprove.matchedCount >= 1) break;
    }
    assert.ok(postApprove.matchedCount >= 1);
    assert.ok(postApprove.sources.some((s) => s.includes('p. 2')));

    // 4. Reprocessing an approved document without allowApprovedOverwrite MUST fail
    await assert.rejects(
      () => reprocessDocument({ id: disposableId, changedBy: 'test-runner', allowApprovedOverwrite: false }),
      /approved document/i
    );

    // 5. Explicit reprocess with allowApprovedOverwrite resets to pending_review safely
    const reprocessed = await reprocessDocument({
      id: disposableId,
      changedBy: 'test-runner',
      allowApprovedOverwrite: true,
    });
    assert.equal(reprocessed.approval_status, 'pending_review');
    assert.equal(reprocessed.chunksStored, inspected.chunks.length);
  } finally {
    // Clean up disposable test document in FK-safe order
    await pool.query('DELETE FROM document_approval_history WHERE document_id = ?', [disposableId]).catch(() => {});
    await pool.query('DELETE FROM clinical_cards WHERE document_id = ?', [disposableId]).catch(() => {});
    await pool.query('DELETE FROM document_chunks WHERE document_id = ?', [disposableId]).catch(() => {});
    await pool.query('DELETE FROM document_pages WHERE document_id = ?', [disposableId]).catch(() => {});
    await pool.query('DELETE FROM documents WHERE id = ?', [disposableId]).catch(() => {});
  }
});
