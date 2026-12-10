import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClinicalCards } from '../services/clinicalCardParser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FAQS_DIR = path.join(__dirname, '../data/faqs');

test('Parses GlobalHealthAI_Cards_001_020 FAQ with 20 valid cards, 2 incomplete Card 001 appendices, and preamble', () => {
  const fileName = 'GlobalHealthAI_Cards_001_020_v6_0_Consolidated_Clinical_Draft_Customer_Support_FAQ.md';
  const raw = fs.readFileSync(path.join(FAQS_DIR, fileName), 'utf8');

  const result = parseClinicalCards(raw, {
    sourceDocument: fileName,
    documentId: 'doc-cards-001-020',
  });

  assert.equal(result.totalCardsDetected, 22);
  assert.equal(result.validCardsCount, 20);
  assert.equal(result.incompleteCardsCount, 2);
  assert.equal(result.chunks[0].chunkType, 'batch_preamble');
  assert.equal(result.chunks.length, 23); // 1 preamble + 22 card/appendix blocks

  // Check CARD-001 primary card
  const card1 = result.cards[0];
  assert.equal(card1.cardId, 'CARD-001');
  assert.equal(card1.title, 'Newborn is not feeding well');
  assert.ok(card1.quickAnswer.includes('urgent medical attention'));
  assert.ok(card1.symptoms.length >= 10);
  assert.ok(card1.redFlags.length >= 5);
  assert.equal(card1.sourceDocument, fileName);
  assert.equal(card1.pageNumber, null); // never invented for .md
  assert.equal(card1.isIncomplete, false);

  // Check duplicate ID tracking for CARD-001
  assert.equal(result.duplicateIds.length, 1);
  assert.equal(result.duplicateIds[0].cardId, 'CARD-001');
  assert.equal(result.duplicateIds[0].occurrences, 3);
  const dupChunks = result.chunks.filter((c) => c.cardId === 'CARD-001');
  assert.equal(new Set(dupChunks.map((c) => c.chunkId)).size, 3);
});

test('Preserves non-card Markdown documents as unstructured_fallback without discarding content', () => {
  const fileName = 'Diabetes_Customer_Support_FAQ.md';
  const raw = fs.readFileSync(path.join(FAQS_DIR, fileName), 'utf8');

  const result = parseClinicalCards(raw, {
    sourceDocument: fileName,
    documentId: 'faq-diabetes',
    category: 'Endocrinology',
  });

  assert.equal(result.totalCardsDetected, 0);
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].chunkType, 'unstructured_fallback');
  assert.equal(result.chunks[0].category, 'Endocrinology');
  assert.ok(result.chunks[0].content.length > 100);
});

test('Handles incomplete cards, duplicate IDs, explicit page markers, and empty input safely', () => {
  const sample = `
[Page 4]
041 | Chest pain on exertion
Population: Adult | Category: Cardiology
1. Patient question: Why does my chest hurt when walking?
2. Quick answer: Exertional chest pain can indicate reduced blood flow to the heart.
5. Warning signs — emergency: Crushing chest pain; pain radiating to left arm; shortness of breath.
12. My Symptoms — tap any: □ Chest tightness □ Sweating □ Dizziness.

[Page 5]
041 | Duplicate partial card without quick answer
5. Warning signs — emergency: Fainting.

042 | Incomplete card missing quick answer and red flags
1. Patient question: Mild skin rash?
`;

  const res = parseClinicalCards(sample, {
    sourceDocument: 'Batch_Sample.pdf',
    documentId: 'doc-sample',
  });

  assert.equal(res.totalCardsDetected, 3);
  assert.equal(res.validCardsCount, 1);
  assert.equal(res.incompleteCardsCount, 2);

  const c41 = res.cards[0];
  assert.equal(c41.cardId, 'CARD-041');
  assert.equal(c41.pageNumber, 4);
  assert.equal(c41.category, 'Adult');
  assert.deepEqual(c41.symptoms, ['Chest tightness', 'Sweating', 'Dizziness']);
  assert.equal(c41.isDuplicateId, true);
  assert.equal(c41.isIncomplete, false);

  const c41Dup = res.cards[1];
  assert.equal(c41Dup.pageNumber, 5);
  assert.equal(c41Dup.isDuplicateId, true);
  assert.equal(c41Dup.isIncomplete, true);
  assert.ok(c41Dup.missingFields.includes('quickAnswer'));
  assert.notEqual(c41.chunkId, c41Dup.chunkId);

  const c42 = res.cards[2];
  assert.equal(c42.isIncomplete, true);
  assert.ok(c42.missingFields.includes('quickAnswer'));
  assert.ok(c42.missingFields.includes('redFlags'));

  const emptyRes = parseClinicalCards('');
  assert.equal(emptyRes.totalCardsDetected, 0);
  assert.equal(emptyRes.chunks.length, 0);
  assert.equal(emptyRes.warnings.length, 1);
});
