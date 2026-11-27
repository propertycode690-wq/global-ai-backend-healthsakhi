import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from '../config/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In-memory cache for fast retrieval (Matching user's const faqs = {})
export const faqs = {};
const inMemoryDocs = new Map();

/**
 * Loads all .md FAQs from disk into memory on server start (Matching user's exact code logic)
 */
export function loadMarkdownFaqs() {
  try {
    const faqsDir = path.join(__dirname, '../data/faqs');
    if (fs.existsSync(faqsDir)) {
      const files = fs.readdirSync(faqsDir);
      for (const file of files) {
        if (file.endsWith('.md')) {
          const key = file
            .toLowerCase()
            .replace(/_customer.*faq\.md/i, '')
            .replace(/_support.*faq\.md/i, '')
            .replace(/\.md$/i, '')
            .trim();
          const content = fs.readFileSync(path.join(faqsDir, file), 'utf-8');
          faqs[key] = content;
          inMemoryDocs.set('faq-' + key, {
            id: 'faq-' + key,
            title: file.replace(/\.md$/i, '').replace(/_/g, ' '),
            category: 'Knowledge Base (MD)',
            extracted_text: content,
            chunks_count: 1,
            status: 'Successfully Indexed',
            file_name: file,
          });
        }
      }
      console.log(`[Document Store] Successfully loaded ${Object.keys(faqs).length} Country/Knowledge FAQs from disk into memory.`);
    }
  } catch (error) {
    console.error('[Document Store] Failed to load Markdown FAQs:', error.message);
  }
}

/**
 * Loads all indexed documents from DB & .md FAQs into memory cache on startup
 */
export async function loadDocumentsToMemory() {
  // 1. Load all .md files from disk (exact user pattern)
  loadMarkdownFaqs();

  // 2. Load DB indexed documents
  try {
    const [rows] = await pool.query(
      `SELECT id, title, category, extracted_text, chunks_count, status, created_at 
       FROM documents 
       WHERE status = 'Successfully Indexed'`
    );

    for (const doc of rows) {
      inMemoryDocs.set(doc.id, doc);
    }
    console.log(`[Document Store] Total ${inMemoryDocs.size} indexed documents ready in memory.`);
  } catch (err) {
    console.warn('[Document Store] DB load skipped or empty:', err.message);
  }
}

/**
 * Save newly uploaded document to DB and update memory cache
 */
export async function saveDocument({ id, title, category, sourceType, fileName, filePath, fileSize, extractedText, chunksCount }) {
  try {
    await pool.query(
      `INSERT INTO documents 
        (id, title, category, source_type, file_name, file_path, file_size, extracted_text, chunks_count, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Successfully Indexed')
       ON DUPLICATE KEY UPDATE 
        title = VALUES(title),
        category = VALUES(category),
        extracted_text = VALUES(extracted_text),
        chunks_count = VALUES(chunks_count),
        status = 'Successfully Indexed'`,
      [id, title, category, sourceType, fileName, filePath, fileSize, extractedText, chunksCount]
    );

    inMemoryDocs.set(id, {
      id,
      title,
      category,
      extracted_text: extractedText,
      chunks_count: chunksCount,
      status: 'Successfully Indexed',
      file_name: fileName,
    });

    return true;
  } catch (err) {
    console.error('[Document Store] Failed to save document:', err.message);
    throw err;
  }
}

/**
 * Retrieve all document summaries for listing
 */
export async function getAllDocuments() {
  try {
    const [rows] = await pool.query(
      `SELECT id, title, category, source_type, file_name, file_size, chunks_count, status, created_at,
       LEFT(extracted_text, 300) AS extracted_text_preview
       FROM documents ORDER BY created_at DESC`
    );
    return rows;
  } catch (err) {
    // If DB fails, fallback to memory
    return Array.from(inMemoryDocs.values()).map(d => ({
      ...d,
      extracted_text_preview: d.extracted_text?.substring(0, 300),
    }));
  }
}

/**
 * Find relevant document content for a given question
 * @param {string} query
 * @param {string|null} specificDocId
 * @returns {string} Combined relevant context text
 */
export function getContextForQuery(query = '', specificDocId = null) {
  if (specificDocId && inMemoryDocs.has(specificDocId)) {
    return inMemoryDocs.get(specificDocId).extracted_text || '';
  }

  const queryTerms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
  let scoredDocs = [];

  for (const doc of inMemoryDocs.values()) {
    const text = doc.extracted_text || '';
    const lower = text.toLowerCase();
    let score = 0;

    for (const term of queryTerms) {
      if (lower.includes(term)) {
        score += 1;
      }
    }

    if (score > 0 || inMemoryDocs.size <= 3) {
      scoredDocs.push({ doc, score });
    }
  }

  scoredDocs.sort((a, b) => b.score - a.score);

  // Take top matching documents up to ~25,000 characters context window
  let contextParts = [];
  let totalLen = 0;
  const MAX_CONTEXT_CHARS = 25000;

  for (const item of scoredDocs) {
    const text = item.doc.extracted_text;
    if (!text) continue;
    const available = MAX_CONTEXT_CHARS - totalLen;
    if (available <= 0) break;

    const slice = text.length > available ? text.substring(0, available) + '\n[Truncated...]' : text;
    contextParts.push(`--- DOCUMENT: ${item.doc.title} (${item.doc.category || 'General'}) ---\n${slice}`);
    totalLen += slice.length;
  }

  return contextParts.join('\n\n');
}
