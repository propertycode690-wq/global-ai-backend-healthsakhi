import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { summarizeHealthCards } from './healthCardsService.js';
import { parseClinicalCards } from './clinicalCardParser.js';
import { chunkingOptions, readSavedSettings } from './settingsService.js';
import { cosineSimilarity, generateEmbedding, getEmbeddingConfig, isEmbeddingConfigured } from './embeddingService.js';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'when', 'where', 'which',
  'how', 'can', 'does', 'are', 'was', 'were', 'have', 'has', 'had', 'from', 'about',
  'into', 'your', 'you', 'should', 'could', 'would', 'they', 'them', 'their', 'not',
]);

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

async function embedChunksForDocument(documentId) {
  if (!isEmbeddingConfigured()) return { embedded: 0, skipped: true };
  const cfg = getEmbeddingConfig();
  const [chunks] = await pool.query(
    'SELECT chunk_id, title, content FROM document_chunks WHERE document_id = ? AND embedding_json IS NULL',
    [documentId]
  ).catch(() => [[]]);
  let embedded = 0;
  for (const ch of chunks) {
    const vec = await generateEmbedding(`${ch.title ? ch.title + '\n' : ''}${ch.content}`);
    if (vec) {
      await pool.query(
        'UPDATE document_chunks SET embedding_json = ?, embedding_model = ? WHERE chunk_id = ?',
        [JSON.stringify(vec), cfg.model, ch.chunk_id]
      ).catch(() => {});
      embedded += 1;
    }
  }
  return { embedded, skipped: false };
}

/**
 * Extract normalized card IDs (e.g. CARD-001) mentioned in a user query.
 */
export function extractQueryCardIds(query = '') {
  const ids = new Set();
  const matches = String(query).matchAll(/\b(?:CARD[-\s]?|Card\s+|H[-\s]?)?(\d{1,4})\b/gi);
  for (const m of matches) {
    const raw = m[1];
    // Only treat bare numbers as card IDs if 3 digits (e.g. 001) or prefixed with Card/CARD/H
    if (m[0].toLowerCase().includes('card') || m[0].toLowerCase().startsWith('h') || raw.length === 3) {
      ids.add(`CARD-${raw.padStart(3, '0')}`);
    }
  }
  return Array.from(ids);
}

const REGIONAL_CLINICAL_TERMS = [
  [/बुखार|ताप|તાવ|জ্বর|حمى|حرارة/g, 'fever pyrexia'],
  [/सिरदर्द|माथादुखी|માથાનો દુખાવો|মাথাব্যথা|صداع/g, 'headache migraine'],
  [/सीने में दर्द|छातीत दुखणे|છાતીમાં દુખાવો|বুকে ব্যথা|ألم الصدر/g, 'chest pain cardiac'],
  [/खांसी|खोकला|ઉધરસ|কাশি|سعال|كحة/g, 'cough respiratory'],
  [/रक्तचाप|बीपी|ब्लड प्रेशर|બ્લડ પ્રેશર|রক্তচাপ|ضغط الدم/g, 'blood pressure hypertension'],
  [/मधुमेह|शुगर|डायबिटीज|ડાયાબિટીસ|ডায়াবেটিস|السكري/g, 'diabetes hba1c glucose'],
  [/थायराइड|थायरॉईड|થાઇરોઇડ|থাইরয়েড|الغدة الدرقية/g, 'thyroid'],
  [/नींद|अनिद्रा|झोप|ઊંઘ|ঘুম|نوم|أرق/g, 'sleep insomnia'],
  [/त्वचा|दाने|खाज|ત્વચા|ত্বক|جلد|طفح/g, 'skin rash dermatology'],
  [/दवा|औषध|દવા|ওষুধ|دواء/g, 'medicine medication drug'],
  [/जांच|टेस्ट|रिपोर्ट|तपासणी|રિપોર્ટ|পরীক্ষা|فحص|تحليل/g, 'lab test report cbc'],
  [/बच्चा|शिशु|बाल|બાળક|শিশু|طفل/g, 'pediatric child infant'],
];

export function extractSearchTerms(query = '') {
  let normalized = String(query || '').toLowerCase();
  const extraTerms = [];
  for (const [pattern, englishEquiv] of REGIONAL_CLINICAL_TERMS) {
    if (pattern.test(normalized)) {
      extraTerms.push(...englishEquiv.split(' '));
    }
  }
  const asciiTerms = normalized
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
  return Array.from(new Set([...asciiTerms, ...extraTerms]));
}

const CATEGORY_DOMAIN_KEYWORDS = {
  'symptoms': [],
  'personal-health': ['hypertension', 'blood pressure', 'diabetes', 'hba1c', 'thyroid', 'lipid', 'cholesterol', 'vitals', 'fever', 'pain', 'wellness', 'preventive'],
  'family': ['family', 'elderly', 'senior', 'flu', 'joint', 'immunity', 'household', 'infection'],
  'family-health': ['family', 'elderly', 'senior', 'flu', 'joint', 'immunity', 'household', 'infection'],
  'parenting': ['newborn', 'infant', 'baby', 'child', 'pediatric', 'paediatric', 'nappies', 'diaper', 'breastfeed', 'teething', 'colic', 'vaccination', 'limp'],
  'food-nutrition': ['diet', 'nutrition', 'food', 'sodium', 'fiber', 'gut', 'anemia', 'vitamin', 'meal', 'hydration', 'calorie', 'sugar'],
  'mind-emotions': ['mental', 'anxiety', 'depression', 'stress', 'burnout', 'panic', 'mood', 'psychiatric', 'psychological', 'cognitive'],
  'sleep': ['sleep', 'insomnia', 'snoring', 'apnea', 'circadian', 'rem', 'fatigue'],
  'beauty': ['skin', 'dermatology', 'acne', 'eczema', 'rash', 'hair', 'scalp', 'sun', 'nail'],
  'medicine-tests': ['lab', 'cbc', 'lipid', 'hba1c', 'lft', 'kft', 'creatinine', 'esr', 'wbc', 'crp', 'hemoglobin', 'test', 'biomarker', 'blood'],
  'medicines': ['medicine', 'medication', 'drug', 'paracetamol', 'ibuprofen', 'antibiotic', 'antacid', 'dose', 'dosing', 'aspirin', 'contraindicated'],
  'private-health': ['reproductive', 'hormonal', 'sti', 'sexual', 'pelvic', 'menstrual', 'prostate', 'fertility', 'urogenital'],
  'health-schemes-india': ['ayushman', 'pm-jay', 'pmjay', 'cghs', 'esic', 'scheme', 'insurance', 'government', 'yojana'],
  'nri-health': ['nri', 'travel', 'vaccine', 'abroad', 'overseas', 'international', 'telehealth', 'parent care'],
  'my-research': ['trial', 'study', 'research', 'guideline', 'who', 'icmr', 'ada', 'protocol', 'evidence'],
};

function matchesCategoryDomain(chunk, categoryKey) {
  const keywords = CATEGORY_DOMAIN_KEYWORDS[categoryKey];
  if (!keywords || keywords.length === 0) return true;
  const haystack = `${chunk.category || ''} ${chunk.document_title || ''} ${chunk.title || ''} ${chunk.content || ''}`.toLowerCase();
  return keywords.some((kw) => haystack.includes(kw));
}

/**
 * Pure ranking, deduplication, and citation builder for candidate chunks.
 * Works identically for MySQL FULLTEXT candidates and unit-test fixtures.
 */
export function rankChunksForQuery(candidateChunks, query, options = {}) {
  const { topK = 5, queryEmbedding = null, approvedOnly = true, category = null } = options;
  const queryCardIds = extractQueryCardIds(query);
  const terms = extractSearchTerms(query);
  const normalizedCat = category ? String(category).trim().toLowerCase() : null;
  const isStrictCategory = Boolean(
    normalizedCat &&
    normalizedCat !== 'general' &&
    normalizedCat !== 'all' &&
    CATEGORY_DOMAIN_KEYWORDS[normalizedCat] &&
    CATEGORY_DOMAIN_KEYWORDS[normalizedCat].length > 0
  );

  const scored = [];
  for (const ch of candidateChunks) {
    if (approvedOnly && ch.approval_status && ch.approval_status !== 'approved') continue;
    if (ch.ingestion_status && ch.ingestion_status !== 'extracted') continue;
    if (ch.is_incomplete) continue;

    const content = typeof ch.content === 'string' ? ch.content.trim() : '';
    if (!content || content.startsWith('[Uploaded document:')) continue;

    const lowerTitle = (ch.title || '').toLowerCase();
    const lowerContent = content.toLowerCase();
    const lowerCardId = (ch.card_id || '').toLowerCase();

    let keywordScore = 0;
    if (ch.card_id && queryCardIds.includes(ch.card_id)) {
      keywordScore += 50;
    }

    for (const term of terms) {
      if (lowerCardId.includes(term)) keywordScore += 20;
      if (lowerTitle.includes(term)) keywordScore += 8;
      if (lowerContent.includes(term)) keywordScore += 3;
    }

    const chunkCatNorm = (ch.category || '').trim().toLowerCase().replace(/[-_]+/g, ' ');
    const targetCatNorm = normalizedCat ? normalizedCat.replace(/[-_]+/g, ' ') : '';
    const directCategoryMatch = Boolean(targetCatNorm && chunkCatNorm && chunkCatNorm === targetCatNorm);

    const catMatched = isStrictCategory ? (directCategoryMatch || matchesCategoryDomain(ch, normalizedCat)) : true;
    if (isStrictCategory && !catMatched) {
      continue;
    }
    if ((directCategoryMatch || (isStrictCategory && catMatched)) && keywordScore > 0) {
      keywordScore += directCategoryMatch ? 15 : 10;
    }

    let semanticScore = 0;
    if (queryEmbedding && Array.isArray(ch.embedding)) {
      const sim = cosineSimilarity(queryEmbedding, ch.embedding);
      if (sim > 0.25) {
        semanticScore = sim * 30;
      }
    }

    const totalScore = keywordScore + semanticScore;
    if (totalScore > 0) {
      scored.push({ chunk: ch, score: Number(totalScore.toFixed(3)) });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  // Filter out weak single-keyword noise when a strong match exists
  const topScore = scored[0]?.score || 0;
  const minScoreThreshold = topScore >= 12 ? topScore * 0.35 : 0;
  const relevantScored = scored.filter((item) => item.score >= minScoreThreshold);

  // Deduplicate by content_sha256 (or content hash) so repeated uploads don't crowd out top-K
  const seenHashes = new Set();
  const selected = [];
  for (const item of relevantScored) {
    const hash = item.chunk.content_sha256 || sha256(item.chunk.content);
    if (seenHashes.has(hash)) continue;
    seenHashes.add(hash);
    selected.push(item);
    if (selected.length >= topK) break;
  }

  // Detect potential conflicting card versions if same card_id appears from multiple distinct sources
  const cardIdSources = new Map();
  for (const { chunk } of selected) {
    if (chunk.card_id) {
      if (!cardIdSources.has(chunk.card_id)) cardIdSources.set(chunk.card_id, new Set());
      cardIdSources.get(chunk.card_id).add(chunk.document_id);
    }
  }
  const hasConflict = Array.from(cardIdSources.values()).some((s) => s.size > 1);

  const sourceDetails = [];
  const sources = [];
  const contextParts = [];

  for (const { chunk, score } of selected) {
    const docTitle = chunk.document_title || chunk.source_document || chunk.file_name || 'Approved Clinical Document';
    const pageStart = Number.isInteger(chunk.page_start) ? chunk.page_start : null;
    const pageEnd = Number.isInteger(chunk.page_end) ? chunk.page_end : pageStart;

    const detail = {
      documentId: chunk.document_id,
      documentTitle: docTitle,
      fileName: chunk.file_name || null,
      cardId: chunk.card_id || null,
      cardTitle: chunk.title || null,
      chunkId: chunk.chunk_id,
      score,
    };
    if (pageStart !== null) {
      detail.pageStart = pageStart;
      detail.pageEnd = pageEnd;
    }
    sourceDetails.push(detail);

    const cardLabel = chunk.card_id ? `${chunk.card_id}${chunk.title ? `: ${chunk.title}` : ''}` : (chunk.title || null);
    const pageLabel = pageStart !== null
      ? (pageEnd && pageEnd !== pageStart ? `pp. ${pageStart}-${pageEnd}` : `p. ${pageStart}`)
      : null;

    const labelParts = [docTitle];
    if (cardLabel) labelParts.push(cardLabel);
    if (pageLabel) labelParts.push(pageLabel);
    sources.push(labelParts.join(' — '));

    const header = `[Source: ${labelParts.join(' | ')}]`;
    contextParts.push(`${header}\n${chunk.content}`);
  }

  return {
    contextText: contextParts.join('\n\n'),
    sources,
    sourceDetails,
    hasConflict,
    matchedCount: selected.length,
  };
}

/**
 * Startup hook: Does NOT load full knowledge base or static .md FAQs into Node RAM.
 */
export async function loadDocumentsToMemory() {
  console.log('[Document Store] Chunk-level indexed retrieval active (zero full-KB RAM load).');
}

const SUPPORTED_LANGUAGES = new Set(['EN', 'HI', 'MR', 'GU', 'BN', 'AR']);

function normalizeLanguage(lang) {
  const code = String(lang || 'EN').trim().toUpperCase();
  return SUPPORTED_LANGUAGES.has(code) ? code : 'EN';
}

function ignoreOnlyMissingTable(err) {
  if (err?.code === 'ER_NO_SUCH_TABLE' || err?.code === 'ER_BAD_FIELD_ERROR') {
    return;
  }
  throw err;
}

/**
 * Save newly uploaded document + parsed pages/chunks/cards into MySQL.
 * New uploads default to approval_status = 'pending_review' and never enter chatbot retrieval until approved.
 */
export async function saveDocument({
  id,
  title,
  category,
  sourceType,
  fileName,
  filePath,
  fileSize,
  extractedText,
  pages = [],
  chunksCount = 0,
  ingestionStatus = 'extracted',
  ingestionError = null,
  storageProvider = 'local-ephemeral',
  storageKey = null,
  language = 'EN',
  tags = null,
  description = null,
}) {
  const docLanguage = normalizeLanguage(language);
  const serializedTags = Array.isArray(tags)
    ? JSON.stringify(tags)
    : (tags && String(tags).trim() ? String(tags).trim() : null);
  const cleanDescription = description && String(description).trim() ? String(description).trim() : null;
  const contentSha256 = sha256(extractedText || '');
  const chunking = chunkingOptions(await readSavedSettings());
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Check if document with same content_sha256 already exists
    const [dupRows] = await conn.query(
      'SELECT id FROM documents WHERE content_sha256 = ? LIMIT 1',
      [contentSha256]
    ).catch((err) => {
      if (err?.code === 'ER_BAD_FIELD_ERROR') return [[]];
      throw err;
    });
    const isDuplicateContent = dupRows.length > 0;

    await conn.query(
      `INSERT INTO documents
        (id, title, category, source_type, file_name, file_path, file_size, extracted_text, chunks_count, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        title,
        category,
        sourceType,
        fileName,
        filePath,
        fileSize,
        extractedText,
        chunksCount,
        ingestionStatus === 'extracted' ? 'Pending Review' : 'Processing Failed',
      ]
    );

    // Update extended RAG columns if present (safe on both pre- and post-migration DBs)
    await conn.query(
      `UPDATE documents
       SET approval_status = ?,
           ingestion_status = ?,
           ingestion_error = ?,
           content_sha256 = ?,
           page_count = ?,
           language = ?,
           storage_provider = ?,
           storage_key = ?
       WHERE id = ?`,
      [
        ingestionStatus === 'extracted' ? 'pending_review' : 'rejected',
        ingestionStatus,
        ingestionError,
        contentSha256,
        pages.length > 0 ? pages.length : null,
        docLanguage,
        storageProvider,
        storageKey,
        id,
      ]
    ).catch(ignoreOnlyMissingTable);

    await conn.query(
      'UPDATE documents SET tags = ?, description = ? WHERE id = ?',
      [serializedTags, cleanDescription, id]
    ).catch(ignoreOnlyMissingTable);

    if (ingestionStatus === 'extracted') {
      const parsed = parseClinicalCards(extractedText, {
        sourceDocument: fileName || title,
        documentId: id,
        category,
        chunking,
      });

      for (const p of pages) {
        await conn.query(
          `INSERT INTO document_pages (document_id, page_number, page_text, content_sha256)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE page_text = VALUES(page_text), content_sha256 = VALUES(content_sha256)`,
          [id, p.pageNumber, p.text, sha256(p.text)]
        ).catch(ignoreOnlyMissingTable);
      }

      for (const ch of parsed.chunks) {
        await conn.query(
          `INSERT INTO document_chunks
             (chunk_id, document_id, chunk_index, chunk_type, card_id, title, category, page_start, page_end, language, content, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE content = VALUES(content), page_start = VALUES(page_start), page_end = VALUES(page_end), language = VALUES(language), content_sha256 = VALUES(content_sha256), is_duplicate_id = VALUES(is_duplicate_id), is_incomplete = VALUES(is_incomplete), missing_fields_json = VALUES(missing_fields_json)`,
          [
            ch.chunkId,
            id,
            ch.chunkIndex,
            ch.chunkType,
            ch.cardId,
            ch.title,
            ch.category,
            ch.pageStart ?? ch.pageNumber ?? null,
            ch.pageEnd ?? ch.pageNumber ?? null,
            docLanguage,
            ch.content,
            ch.contentSha256,
            ch.isDuplicateId ? 1 : 0,
            ch.isIncomplete ? 1 : 0,
            JSON.stringify(ch.missingFields || []),
          ]
        ).catch(ignoreOnlyMissingTable);

        if (ch.chunkType === 'clinical_card') {
          await conn.query(
            `INSERT INTO clinical_cards
               (chunk_id, document_id, card_id, title, category, symptoms_json, quick_answer, red_flags_json, source_document, page_start, page_end, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               title = VALUES(title),
               category = VALUES(category),
               symptoms_json = VALUES(symptoms_json),
               quick_answer = VALUES(quick_answer),
               red_flags_json = VALUES(red_flags_json),
               page_start = VALUES(page_start),
               page_end = VALUES(page_end),
               content_sha256 = VALUES(content_sha256),
               is_duplicate_id = VALUES(is_duplicate_id),
               is_incomplete = VALUES(is_incomplete),
               missing_fields_json = VALUES(missing_fields_json)`,
            [
              ch.chunkId,
              id,
              ch.cardId,
              ch.title || 'Untitled Card',
              ch.category,
              JSON.stringify(ch.symptoms || []),
              ch.quickAnswer || '',
              JSON.stringify(ch.redFlags || []),
              ch.sourceDocument,
              ch.pageStart ?? ch.pageNumber ?? null,
              ch.pageEnd ?? ch.pageNumber ?? null,
              ch.contentSha256,
              ch.isDuplicateId ? 1 : 0,
              ch.isIncomplete ? 1 : 0,
              JSON.stringify(ch.missingFields || []),
            ]
          ).catch(ignoreOnlyMissingTable);
        }
      }

      // Keep documents.chunks_count in exact sync with persisted document_chunks count
      await conn.query(
        'UPDATE documents SET chunks_count = ? WHERE id = ?',
        [parsed.chunks.length, id]
      );

      await conn.commit();
      await embedChunksForDocument(id).catch(() => {});
      return {
        saved: true,
        isDuplicateContent,
        cardsDetected: parsed.totalCardsDetected,
        validCards: parsed.validCardsCount,
        incompleteCards: parsed.incompleteCardsCount,
        chunksStored: parsed.chunks.length,
      };
    }

    await conn.commit();
    return { saved: true, isDuplicateContent, cardsDetected: 0, validCards: 0, incompleteCards: 0, chunksStored: 0 };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

export const VALID_APPROVAL_STATUSES = ['pending_review', 'approved', 'rejected', 'archived'];

export async function updateDocumentApproval({ id, newStatus, changedBy = 'admin', reason = null }) {
  if (!VALID_APPROVAL_STATUSES.includes(newStatus)) {
    throw new Error(`Invalid approval_status. Allowed: ${VALID_APPROVAL_STATUSES.join(', ')}`);
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT id, title, extracted_text, status, approval_status, ingestion_status
       FROM documents
       WHERE id = ?
       FOR UPDATE`,
      [id]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return null;
    }

    const doc = rows[0];
    const text = typeof doc.extracted_text === 'string' ? doc.extracted_text.trim() : '';
    const canApprove =
      (doc.ingestion_status ? doc.ingestion_status === 'extracted' : true) &&
      text.length > 0 &&
      !text.startsWith('[Uploaded document:');

    if (newStatus === 'approved' && !canApprove) {
      await conn.rollback();
      throw new Error('Cannot approve a document without valid extracted text.');
    }

    const legacyStatusLabel =
      newStatus === 'approved'
        ? 'Successfully Indexed'
        : newStatus === 'rejected'
        ? 'Rejected'
        : newStatus === 'archived'
        ? 'Archived'
        : 'Pending Review';

    await conn.query(
      `UPDATE documents
       SET approval_status = ?,
           status = ?,
           approved_by = IF(? = 'approved', ?, approved_by),
           approved_at = IF(? = 'approved', NOW(), approved_at)
       WHERE id = ?`,
      [newStatus, legacyStatusLabel, newStatus, changedBy, newStatus, id]
    );

    await conn.query(
      `INSERT INTO document_approval_history (document_id, previous_status, new_status, changed_by, reason)
       VALUES (?, ?, ?, ?, ?)`,
      [id, doc.approval_status || null, newStatus, changedBy, reason || null]
    ).catch(ignoreOnlyMissingTable);

    await conn.commit();
    return {
      id: doc.id,
      title: doc.title,
      approval_status: newStatus,
      ingestion_status: doc.ingestion_status || 'extracted',
      status: legacyStatusLabel,
      approved_by: newStatus === 'approved' ? changedBy : doc.approved_by,
      questionCards: summarizeHealthCards(text),
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Explicit admin-controlled reprocessing of an existing document's extracted text
 * into normalized chunks and clinical cards. Resets approval_status to pending_review.
 */
export async function reprocessDocument({ id, changedBy = 'admin', allowApprovedOverwrite = false }) {
  const chunking = chunkingOptions(await readSavedSettings());
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT id, title, category, file_name, extracted_text, approval_status, ingestion_status, language
       FROM documents WHERE id = ? FOR UPDATE`,
      [id]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return null;
    }

    const doc = rows[0];
    if (doc.approval_status === 'approved' && !allowApprovedOverwrite) {
      await conn.rollback();
      throw new Error('Cannot overwrite an approved document without explicit allowApprovedOverwrite=true.');
    }

    const text = typeof doc.extracted_text === 'string' ? doc.extracted_text.trim() : '';
    if (!text || text.startsWith('[Uploaded document:')) {
      await conn.rollback();
      throw new Error('Document has no valid extracted text to reprocess.');
    }

    const docLanguage = normalizeLanguage(doc.language);
    const parsed = parseClinicalCards(text, {
      sourceDocument: doc.file_name || doc.title,
      documentId: id,
      category: doc.category,
      chunking,
    });

    await conn.query('DELETE FROM clinical_cards WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_chunks WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);

    for (const ch of parsed.chunks) {
      await conn.query(
        `INSERT INTO document_chunks
           (chunk_id, document_id, chunk_index, chunk_type, card_id, title, category, page_start, page_end, language, content, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ch.chunkId,
          id,
          ch.chunkIndex,
          ch.chunkType,
          ch.cardId,
          ch.title,
          ch.category,
          ch.pageStart ?? ch.pageNumber ?? null,
          ch.pageEnd ?? ch.pageNumber ?? null,
          docLanguage,
          ch.content,
          ch.contentSha256,
          ch.isDuplicateId ? 1 : 0,
          ch.isIncomplete ? 1 : 0,
          JSON.stringify(ch.missingFields || []),
        ]
      );

      if (ch.chunkType === 'clinical_card') {
        await conn.query(
          `INSERT INTO clinical_cards
             (chunk_id, document_id, card_id, title, category, symptoms_json, quick_answer, red_flags_json, source_document, page_start, page_end, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ch.chunkId,
            id,
            ch.cardId,
            ch.title || 'Untitled Card',
            ch.category,
            JSON.stringify(ch.symptoms || []),
            ch.quickAnswer || '',
            JSON.stringify(ch.redFlags || []),
            ch.sourceDocument,
            ch.pageStart ?? ch.pageNumber ?? null,
            ch.pageEnd ?? ch.pageNumber ?? null,
            ch.contentSha256,
            ch.isDuplicateId ? 1 : 0,
            ch.isIncomplete ? 1 : 0,
            JSON.stringify(ch.missingFields || []),
          ]
        );
      }
    }

    await conn.query(
      `UPDATE documents
       SET chunks_count = ?,
           approval_status = 'pending_review',
           status = 'Pending Review',
           ingestion_status = 'extracted',
           ingestion_error = NULL
       WHERE id = ?`,
      [parsed.chunks.length, id]
    );

    await conn.query(
      `INSERT INTO document_approval_history (document_id, previous_status, new_status, changed_by, reason)
       VALUES (?, ?, 'pending_review', ?, 'Explicit admin reprocess')`,
      [id, doc.approval_status || null, changedBy]
    ).catch(ignoreOnlyMissingTable);

    await conn.commit();
    await embedChunksForDocument(id).catch(() => {});
    return {
      id: doc.id,
      title: doc.title,
      approval_status: 'pending_review',
      chunksStored: parsed.chunks.length,
      cardsDetected: parsed.totalCardsDetected,
      validCards: parsed.validCardsCount,
      incompleteCards: parsed.incompleteCardsCount,
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

let bulkReindexRunning = false;

/**
 * Bulk reprocess all eligible documents sequentially without duplicating chunks.
 */
export async function reprocessAllDocuments({ changedBy = 'admin' } = {}) {
  if (bulkReindexRunning) {
    const err = new Error('A bulk reindex operation is already in progress.');
    err.statusCode = 409;
    throw err;
  }
  bulkReindexRunning = true;
  try {
    const [docs] = await pool.query(
      `SELECT id, title, approval_status
       FROM documents
       WHERE extracted_text IS NOT NULL AND TRIM(extracted_text) <> ''
       ORDER BY created_at ASC`
    );
    let reindexed = 0;
    const errors = [];
    for (const doc of docs) {
      try {
        await reprocessDocument({
          id: doc.id,
          changedBy,
          allowApprovedOverwrite: true,
        });
        reindexed += 1;
      } catch (e) {
        errors.push({ id: doc.id, title: doc.title, error: e?.message || 'Reprocess failed' });
      }
    }
    return {
      total: docs.length,
      reindexed,
      failed: errors.length,
      errors,
    };
  } finally {
    bulkReindexRunning = false;
  }
}

/**
 * Update editable metadata (title, category, source_type) on an existing document.
 */
export async function updateDocumentMetadata(id, { title, category, sourceType }) {
  const cleanTitle = title !== undefined ? String(title).trim() : undefined;
  if (cleanTitle !== undefined && !cleanTitle) {
    throw new Error('Document title cannot be empty.');
  }
  const [rows] = await pool.query('SELECT id, title, category, source_type FROM documents WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) return null;

  const cur = rows[0];
  const nextTitle = cleanTitle !== undefined ? cleanTitle : cur.title;
  const nextCategory = category !== undefined ? String(category).trim() : cur.category;
  const nextSourceType = sourceType !== undefined ? String(sourceType).trim() : cur.source_type;

  await pool.query(
    'UPDATE documents SET title = ?, category = ?, source_type = ? WHERE id = ?',
    [nextTitle, nextCategory, nextSourceType, id]
  );
  return { id, title: nextTitle, category: nextCategory, source_type: nextSourceType };
}

/**
 * Replace the source file on an existing document and rebuild its pages, chunks, and cards.
 */
/** Pages from the [Page N] markers that a PDF's stored text carries. */
function pagesFromText(text) {
  const parts = String(text || '').split(/^\[Page (\d+)\]$/m);
  const pages = [];
  for (let i = 1; i < parts.length; i += 2) pages.push({ pageNumber: Number(parts[i]), text: parts[i + 1].trim() });
  return pages;
}

async function insertVersion(conn, { documentId, number, file, text, createdBy, createdAt = null, rollbackFrom = null }) {
  await conn.query(
    `INSERT INTO document_versions
       (id, document_id, version_number, content_snapshot, file_name, file_path, file_size, storage_provider, storage_key, created_by, rollback_from_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()))`,
    [
      `ver-${crypto.randomUUID()}`, documentId, number, text, file.fileName, file.filePath, file.fileSize,
      file.storageProvider, file.storageKey, createdBy, rollbackFrom, createdAt,
    ]
  );
}

/**
 * Keeps the text that is about to be replaced and gives the new text the next number.
 * Every language must be reviewed again, because the content is different.
 */
async function recordNewVersion(conn, { id, file, text, changedBy, rollbackFrom }) {
  const [[doc]] = await conn.query('SELECT * FROM documents WHERE id = ?', [id]);
  if (doc.content_version === undefined) return null; // migrate_content_governance.js has not run
  const [versions] = await conn.query('SELECT version_number FROM document_versions WHERE document_id = ?', [id]);
  const current = doc.content_version || '1.0';
  if (!versions.some((v) => v.version_number === current)) {
    await insertVersion(conn, {
      documentId: id,
      number: current,
      text: doc.extracted_text,
      file: {
        fileName: doc.file_name, filePath: doc.file_path, fileSize: doc.file_size,
        storageProvider: doc.storage_provider, storageKey: doc.storage_key,
      },
      createdBy: doc.approved_by || 'admin',
      createdAt: doc.created_at,
    });
  }
  const highest = Math.max(...[current, ...versions.map((v) => v.version_number)].map((v) => Number.parseInt(v, 10) || 1));
  const number = `${highest + 1}.0`;
  await insertVersion(conn, { documentId: id, number, file, text, createdBy: changedBy, rollbackFrom });
  await conn.query(
    `UPDATE documents
     SET content_version = ?, en_approved = 0, hi_approved = 0, mr_approved = 0, gu_approved = 0, bn_approved = 0, ar_approved = 0
     WHERE id = ?`,
    [number, id]
  );
  return number;
}

/** Brings back the text and file of an older version. The older versions all stay in the history. */
export async function rollbackDocument({ id, versionId, changedBy }) {
  const [[version]] = await pool.query('SELECT * FROM document_versions WHERE id = ? AND document_id = ? LIMIT 1', [versionId, id]);
  if (!version) return null;
  if (!String(version.content_snapshot || '').trim()) throw new Error('This version has no saved text to bring back.');
  const [[doc]] = await pool.query('SELECT * FROM documents WHERE id = ?', [id]);
  if (!doc) return null;
  // Versions saved before file details were kept fall back to the current file
  const source = version.file_name ? version : doc;
  return replaceDocumentFile({
    id,
    fileName: source.file_name,
    filePath: source.file_path,
    fileSize: source.file_size,
    extractedText: version.content_snapshot,
    pages: pagesFromText(version.content_snapshot),
    storageProvider: source.storage_provider,
    storageKey: source.storage_key,
    changedBy,
    rollbackFrom: version.version_number,
  });
}

export async function replaceDocumentFile({
  id,
  fileName,
  filePath,
  fileSize,
  extractedText,
  pages = [],
  chunksCount = 0,
  storageProvider = 'local-ephemeral',
  storageKey = null,
  changedBy = 'admin',
  rollbackFrom = null,
}) {
  const contentSha256 = sha256(extractedText || '');
  const chunking = chunkingOptions(await readSavedSettings());
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      'SELECT id, title, category, language FROM documents WHERE id = ? FOR UPDATE',
      [id]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return null;
    }
    const doc = rows[0];
    const docLanguage = normalizeLanguage(doc.language);
    const parsed = parseClinicalCards(extractedText, {
      sourceDocument: fileName || doc.title,
      documentId: id,
      category: doc.category,
      chunking,
    });
    const finalChunksCount = parsed.chunks.length || chunksCount;
    const versionNumber = await recordNewVersion(conn, {
      id,
      file: { fileName, filePath, fileSize, storageProvider, storageKey },
      text: extractedText,
      changedBy,
      rollbackFrom,
    });

    await conn.query(
      `UPDATE documents
       SET file_name = ?, file_path = ?, file_size = ?, extracted_text = ?, chunks_count = ?, status = 'Pending Review'
       WHERE id = ?`,
      [fileName, filePath, fileSize, extractedText, finalChunksCount, id]
    );

    await conn.query(
      `UPDATE documents
       SET approval_status = 'pending_review', ingestion_status = 'extracted', ingestion_error = NULL,
           content_sha256 = ?, page_count = ?, storage_provider = ?, storage_key = ?
       WHERE id = ?`,
      [contentSha256, pages.length > 0 ? pages.length : null, storageProvider, storageKey, id]
    ).catch(ignoreOnlyMissingTable);

    await conn.query('DELETE FROM clinical_cards WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_chunks WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_pages WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);

    for (const p of pages) {
      await conn.query(
        `INSERT INTO document_pages (document_id, page_number, page_text, content_sha256)
         VALUES (?, ?, ?, ?)`,
        [id, p.pageNumber, p.text, sha256(p.text)]
      ).catch(ignoreOnlyMissingTable);
    }

    for (const ch of parsed.chunks) {
      await conn.query(
        `INSERT INTO document_chunks
           (chunk_id, document_id, chunk_index, chunk_type, card_id, title, category, page_start, page_end, language, content, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ch.chunkId,
          id,
          ch.chunkIndex,
          ch.chunkType,
          ch.cardId || null,
          ch.title || null,
          ch.category || doc.category || null,
          ch.pageStart || null,
          ch.pageEnd || null,
          docLanguage,
          ch.content,
          ch.contentSha256,
          ch.isDuplicateId ? 1 : 0,
          ch.isIncomplete ? 1 : 0,
          ch.missingFields?.length ? JSON.stringify(ch.missingFields) : null,
        ]
      ).catch(ignoreOnlyMissingTable);

      if (ch.chunkType === 'clinical_card' && ch.cardId) {
        await conn.query(
          `INSERT INTO clinical_cards
             (chunk_id, document_id, card_id, title, category, symptoms_json, quick_answer, red_flags_json, source_document, page_start, page_end, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ch.chunkId,
            id,
            ch.cardId,
            ch.title || ch.cardId,
            ch.category || doc.category || null,
            ch.symptoms?.length ? JSON.stringify(ch.symptoms) : null,
            ch.quickAnswer || null,
            ch.redFlags?.length ? JSON.stringify(ch.redFlags) : null,
            fileName || doc.title,
            ch.pageStart || null,
            ch.pageEnd || null,
            ch.contentSha256,
            ch.isDuplicateId ? 1 : 0,
            ch.isIncomplete ? 1 : 0,
            ch.missingFields?.length ? JSON.stringify(ch.missingFields) : null,
          ]
        ).catch(ignoreOnlyMissingTable);
      }
    }

    await conn.commit();
    await embedChunksForDocument(id).catch(() => {});
    return {
      id,
      fileName,
      fileSize,
      chunksCount: finalChunksCount,
      versionNumber,
      approval_status: 'pending_review',
      ingestion_status: 'extracted',
    };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Safely delete a document and its child RAG records inside a transaction.
 */
export async function deleteDocumentById(id) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM document_approval_history WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM clinical_cards WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_chunks WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_pages WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_versions WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    await conn.query('DELETE FROM document_language_approvals WHERE document_id = ?', [id]).catch(ignoreOnlyMissingTable);
    const [result] = await conn.query('DELETE FROM documents WHERE id = ?', [id]);
    await conn.commit();
    return result.affectedRows > 0;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Version and language approvals, which exist only after migrate_content_governance.js has run. */
async function addGovernance(documents) {
  try {
    const [rows] = await pool.query(
      `SELECT id, content_id, content_version, reviewer_name, last_reviewed_at,
              en_approved, hi_approved, mr_approved, gu_approved, bn_approved, ar_approved FROM documents`
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return documents.map((doc) => ({ ...doc, ...byId.get(doc.id) }));
  } catch (err) {
    if (err?.code === 'ER_BAD_FIELD_ERROR') return documents;
    throw err;
  }
}

export async function getAllDocuments() {
  try {
    const [rows] = await pool.query(
      `SELECT id, title, category, source_type, file_name, file_size,
              (SELECT COUNT(*) FROM document_chunks dc WHERE dc.document_id = documents.id) AS chunks_count,
              status,
              approval_status, ingestion_status, ingestion_error, language, tags, description,
              storage_provider, approved_by, approved_at, updated_at, created_at,
              (SELECT COUNT(*) FROM document_chunks dc WHERE dc.document_id = documents.id AND dc.embedding_json IS NOT NULL) AS embedded_chunks_count,
              (SELECT dc.embedding_model FROM document_chunks dc WHERE dc.document_id = documents.id AND dc.embedding_json IS NOT NULL LIMIT 1) AS embedding_model,
              LEFT(extracted_text, 300) AS extracted_text_preview
       FROM documents
       ORDER BY created_at DESC`
    );
    return addGovernance(rows);
  } catch (err) {
    // Graceful fallback if pre-migration Railway DB does not yet have approval_status / ingestion_status columns
    if (err?.code === 'ER_BAD_FIELD_ERROR' || String(err?.message || '').includes('Unknown column')) {
      const [rows] = await pool.query(
        `SELECT id, title, category, source_type, file_name, file_size,
              (SELECT COUNT(*) FROM document_chunks dc WHERE dc.document_id = documents.id) AS chunks_count,
              status, created_at,
                LEFT(extracted_text, 300) AS extracted_text_preview
         FROM documents
         ORDER BY created_at DESC`
      );
      return rows;
    }
    throw err;
  }
}

/**
 * Retrieve ONLY approved, extracted, relevant chunks from MySQL (no full-KB RAM load).
 */
export async function retrieveGroundedContext(query = '', options = {}) {
  const { documentId = null, topK = 5, category = null } = options;
  const trimmed = String(query || '').trim();
  if (!trimmed) {
    return { contextText: '', sources: [], sourceDetails: [], hasConflict: false, matchedCount: 0, retrievalMode: 'empty_query' };
  }

  const cardIds = extractQueryCardIds(trimmed);
  const terms = extractSearchTerms(trimmed);
  const queryEmbedding = isEmbeddingConfigured() ? await generateEmbedding(trimmed) : null;

  try {
    // Primary path: indexed query against document_chunks + documents
    const whereClauses = [
      "d.approval_status = 'approved'",
      "d.ingestion_status = 'extracted'",
      'c.is_incomplete = 0',
      "c.chunk_type IN ('clinical_card', 'unstructured_fallback')",
    ];
    const params = [];

    if (documentId) {
      whereClauses.push('d.id = ?');
      params.push(documentId);
    }

    const matchConditions = [];
    if (cardIds.length > 0) {
      matchConditions.push(`c.card_id IN (${cardIds.map(() => '?').join(', ')})`);
      params.push(...cardIds);
    }
    if (terms.length > 0) {
      matchConditions.push('MATCH(c.title, c.card_id, c.content) AGAINST (? IN NATURAL LANGUAGE MODE)');
      params.push(terms.join(' '));
    }

    if (matchConditions.length > 0) {
      whereClauses.push(`(${matchConditions.join(' OR ')})`);
    }

    const orderClause = terms.length > 0
      ? 'ORDER BY MATCH(c.title, c.card_id, c.content) AGAINST (? IN NATURAL LANGUAGE MODE) DESC'
      : 'ORDER BY c.id DESC';
    const queryParams = terms.length > 0 ? [...params, terms.join(' ')] : params;

    let [rows] = await pool.query(
      `SELECT c.chunk_id, c.document_id, c.chunk_type, c.card_id, c.title, c.category,
              c.page_start, c.page_end, c.content, c.content_sha256, c.embedding_json, c.is_incomplete,
              d.title AS document_title, d.file_name, d.approval_status, d.ingestion_status
       FROM document_chunks c
       INNER JOIN documents d ON d.id = c.document_id
       WHERE ${whereClauses.join(' AND ')}
       ${orderClause}
       LIMIT 100`,
      queryParams
    );

    if (rows.length === 0 && terms.length > 0) {
      const likeWhere = [
        "d.approval_status = 'approved'",
        "d.ingestion_status = 'extracted'",
        'c.is_incomplete = 0',
        "c.chunk_type IN ('clinical_card', 'unstructured_fallback')",
      ];
      const likeParams = [];
      if (documentId) {
        likeWhere.push('d.id = ?');
        likeParams.push(documentId);
      }
      const termLikes = terms.slice(0, 6).map(() => '(c.title LIKE ? OR c.card_id LIKE ? OR c.content LIKE ?)');
      for (const term of terms.slice(0, 6)) {
        const pat = `%${term}%`;
        likeParams.push(pat, pat, pat);
      }
      likeWhere.push(`(${termLikes.join(' OR ')})`);
      const [likeRows] = await pool.query(
        `SELECT c.chunk_id, c.document_id, c.chunk_type, c.card_id, c.title, c.category,
                c.page_start, c.page_end, c.content, c.content_sha256, c.embedding_json, c.is_incomplete,
                d.title AS document_title, d.file_name, d.approval_status, d.ingestion_status
         FROM document_chunks c
         INNER JOIN documents d ON d.id = c.document_id
         WHERE ${likeWhere.join(' AND ')}
         ORDER BY c.id DESC
         LIMIT 100`,
        likeParams
      );
      rows = likeRows;
    }

    const candidates = rows.map((r) => {
      let embedding = null;
      if (typeof r.embedding_json === 'string' && r.embedding_json.trim()) {
        try {
          embedding = JSON.parse(r.embedding_json);
        } catch {
          embedding = null;
        }
      } else if (Array.isArray(r.embedding_json)) {
        embedding = r.embedding_json;
      }
      return { ...r, embedding };
    });

    const ranked = rankChunksForQuery(candidates, trimmed, { topK, queryEmbedding, approvedOnly: true, category });
    return {
      ...ranked,
      retrievalMode: queryEmbedding ? 'mysql_fulltext_hybrid' : 'mysql_fulltext',
    };
  } catch (err) {
    console.warn('[Document Store] Chunk retrieval unavailable or pre-migration DB:', err.message);
    return {
      contextText: '',
      sources: [],
      sourceDetails: [],
      hasConflict: false,
      matchedCount: 0,
      retrievalMode: 'unavailable',
    };
  }
}

export async function getContextForQuery(query = '', specificDocId = null) {
  const result = await retrieveGroundedContext(query, { documentId: specificDocId, topK: 5 });
  return result.contextText;
}

export async function getDocumentChunksAndCards(documentId) {
  try {
    const [chunks] = await pool.query(
      `SELECT chunk_id, chunk_index, chunk_type, card_id, title, category, page_start, page_end,
              content, is_duplicate_id, is_incomplete, missing_fields_json, embedding_model
       FROM document_chunks
       WHERE document_id = ?
       ORDER BY chunk_index ASC
       LIMIT 200`,
      [documentId]
    );
    const [cards] = await pool.query(
      `SELECT chunk_id, card_id, title, category, symptoms_json, quick_answer, red_flags_json,
              source_document, page_start, page_end, is_duplicate_id, is_incomplete, missing_fields_json
       FROM clinical_cards
       WHERE document_id = ?
       ORDER BY id ASC
       LIMIT 200`,
      [documentId]
    );
    return { available: true, chunks, cards };
  } catch (err) {
    return { available: false, chunks: [], cards: [], error: err.message };
  }
}

export async function getDocumentFileLocation(documentId) {
  try {
    const [rows] = await pool.query(
      `SELECT id, file_name, file_path, storage_provider, storage_key
       FROM documents
       WHERE id = ? LIMIT 1`,
      [documentId]
    );
    return rows[0] || null;
  } catch {
    const [rows] = await pool.query(
      `SELECT id, file_name, file_path FROM documents WHERE id = ? LIMIT 1`,
      [documentId]
    ).catch(() => [[]]);
    return rows[0] || null;
  }
}

export async function getKnowledgeBaseStats() {
  try {
    const [[docStats]] = await pool.query(
      `SELECT COUNT(*) AS totalDocuments,
              SUM(CASE WHEN approval_status = 'approved' THEN 1 ELSE 0 END) AS approvedDocuments,
              SUM(CASE WHEN approval_status = 'pending_review' THEN 1 ELSE 0 END) AS pendingDocuments,
              SUM(CASE WHEN approval_status IN ('rejected','archived') THEN 1 ELSE 0 END) AS inactiveDocuments
       FROM documents`
    ).catch(async () => {
      const [[legacy]] = await pool.query('SELECT COUNT(*) AS totalDocuments FROM documents');
      return [[{ totalDocuments: legacy.totalDocuments, approvedDocuments: null, pendingDocuments: null, inactiveDocuments: null }]];
    });

    const [[chunkRow]] = await pool.query('SELECT COUNT(*) AS totalChunks FROM document_chunks').catch(() => [[{ totalChunks: null }]]);
    const [[cardRow]] = await pool.query('SELECT COUNT(*) AS totalCards FROM clinical_cards').catch(() => [[{ totalCards: null }]]);

    return {
      totalDocuments: Number(docStats.totalDocuments || 0),
      approvedDocuments: docStats.approvedDocuments !== null ? Number(docStats.approvedDocuments) : null,
      pendingDocuments: docStats.pendingDocuments !== null ? Number(docStats.pendingDocuments) : null,
      inactiveDocuments: docStats.inactiveDocuments !== null ? Number(docStats.inactiveDocuments) : null,
      totalChunks: chunkRow.totalChunks !== null ? Number(chunkRow.totalChunks) : null,
      totalCards: cardRow.totalCards !== null ? Number(cardRow.totalCards) : null,
    };
  } catch {
    return null;
  }
}
