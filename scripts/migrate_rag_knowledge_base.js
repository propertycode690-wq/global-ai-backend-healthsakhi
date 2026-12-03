import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { pool } from '../config/db.js';
import { parseClinicalCards } from '../services/clinicalCardParser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

const isApply = process.argv.includes('--apply');
const isSchemaOnly = process.argv.includes('--schema-only');

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function isBrokenOrPlaceholder(text) {
  const t = (text || '').trim();
  return t.length === 0 || t.startsWith('[Uploaded document:');
}

async function columnExists(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE, CHARACTER_SET_NAME, COLLATION_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [tableName, columnName]
  );
  return rows[0] || null;
}

async function indexExists(conn, tableName, indexName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [tableName, indexName]
  );
  return rows.length > 0;
}

async function main() {
  const conn = await pool.getConnection();
  try {
    const [[ver]] = await conn.query('SELECT VERSION() AS version, DATABASE() AS dbName');
    const [tableRows] = await conn.query(
      `SELECT ENGINE, TABLE_COLLATION FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'documents'`
    );
    if (tableRows.length === 0) {
      throw new Error('Table "documents" does not exist.');
    }
    if (String(tableRows[0].ENGINE).toUpperCase() !== 'INNODB') {
      throw new Error(`Table "documents" must use InnoDB (found ${tableRows[0].ENGINE}).`);
    }
    const idCol = await columnExists(conn, 'documents', 'id');
    const fkType = `${idCol.COLUMN_TYPE} CHARACTER SET ${idCol.CHARACTER_SET_NAME || 'utf8mb4'} COLLATE ${idCol.COLLATION_NAME || tableRows[0].TABLE_COLLATION}`;

    const [docs] = await conn.query(
      'SELECT id, title, category, file_name, extracted_text, status FROM documents ORDER BY created_at ASC, id ASC'
    );

    if (!isApply && !isSchemaOnly) {
      const preview = docs.map((d) => {
        const broken = isBrokenOrPlaceholder(d.extracted_text);
        const parsed = broken ? { totalCardsDetected: 0, validCardsCount: 0, incompleteCardsCount: 0, duplicateIds: [], chunks: [] }
          : parseClinicalCards(d.extracted_text, { sourceDocument: d.file_name || d.title, documentId: d.id, category: d.category });
        return {
          id: d.id,
          title: d.title,
          brokenOrPlaceholder: broken,
          proposedIngestionStatus: broken ? 'parsing_failed' : 'extracted',
          proposedApprovalStatus: broken ? 'rejected' : 'pending_review',
          cardsDetected: parsed.totalCardsDetected,
          validCards: parsed.validCardsCount,
          incompleteCards: parsed.incompleteCardsCount,
          chunksToInsert: parsed.chunks.length,
        };
      });
      console.log(JSON.stringify({ mode: 'DRY_RUN', db: ver, documentCount: docs.length, preview }, null, 2));
      return;
    }

    // 1. Idempotent columns on `documents`
    const colDefs = [
      ['approval_status', "ENUM('pending_review', 'approved', 'rejected', 'archived') NOT NULL DEFAULT 'pending_review' AFTER status"],
      ['ingestion_status', "ENUM('uploaded', 'extraction_pending', 'extracted', 'parsing_failed') NOT NULL DEFAULT 'uploaded' AFTER approval_status"],
      ['ingestion_error', 'TEXT NULL AFTER ingestion_status'],
      ['content_sha256', 'CHAR(64) NULL AFTER ingestion_error'],
      ['page_count', 'INT NULL AFTER content_sha256'],
      ['language', "VARCHAR(16) NOT NULL DEFAULT 'EN' AFTER page_count"],
      ['storage_provider', 'VARCHAR(32) NULL AFTER language'],
      ['storage_key', 'VARCHAR(500) NULL AFTER storage_provider'],
      ['approved_by', 'VARCHAR(150) NULL AFTER storage_key'],
      ['approved_at', 'TIMESTAMP NULL AFTER approved_by'],
      ['updated_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER approved_at'],
    ];
    for (const [col, def] of colDefs) {
      if (!(await columnExists(conn, 'documents', col))) {
        await conn.query(`ALTER TABLE documents ADD COLUMN ${col} ${def}`);
      }
    }
    if (!(await indexExists(conn, 'documents', 'idx_docs_approval_ingestion'))) {
      await conn.query('CREATE INDEX idx_docs_approval_ingestion ON documents (approval_status, ingestion_status)');
    }

    // 2. Normalized RAG tables
    await conn.query(`
      CREATE TABLE IF NOT EXISTS document_pages (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        document_id ${fkType} NOT NULL,
        page_number INT NOT NULL,
        page_text MEDIUMTEXT NOT NULL,
        content_sha256 CHAR(64) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_doc_page (document_id, page_number),
        CONSTRAINT fk_page_doc FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT
      );
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS document_chunks (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        chunk_id VARCHAR(128) NOT NULL UNIQUE,
        document_id ${fkType} NOT NULL,
        chunk_index INT NOT NULL,
        chunk_type VARCHAR(32) NOT NULL DEFAULT 'clinical_card',
        card_id VARCHAR(32) NULL,
        title VARCHAR(255) NULL,
        category VARCHAR(100) NULL,
        page_start INT NULL,
        page_end INT NULL,
        language VARCHAR(16) NOT NULL DEFAULT 'EN',
        content MEDIUMTEXT NOT NULL,
        content_sha256 CHAR(64) NOT NULL,
        embedding_model VARCHAR(80) NULL,
        embedding_json JSON NULL,
        is_duplicate_id TINYINT(1) NOT NULL DEFAULT 0,
        is_incomplete TINYINT(1) NOT NULL DEFAULT 0,
        missing_fields_json JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_doc_chunk_idx (document_id, chunk_index),
        INDEX idx_chunk_card_id (card_id),
        INDEX idx_chunk_sha (content_sha256),
        FULLTEXT INDEX ft_chunk_search (title, card_id, content),
        CONSTRAINT fk_chunk_doc FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT
      );
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS clinical_cards (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        chunk_id VARCHAR(128) NOT NULL UNIQUE,
        document_id ${fkType} NOT NULL,
        card_id VARCHAR(32) NOT NULL,
        title VARCHAR(255) NOT NULL,
        category VARCHAR(100) NULL,
        symptoms_json JSON NULL,
        quick_answer TEXT NULL,
        red_flags_json JSON NULL,
        source_document VARCHAR(255) NULL,
        page_start INT NULL,
        page_end INT NULL,
        content_sha256 CHAR(64) NOT NULL,
        is_duplicate_id TINYINT(1) NOT NULL DEFAULT 0,
        is_incomplete TINYINT(1) NOT NULL DEFAULT 0,
        missing_fields_json JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_card_id (card_id),
        FULLTEXT INDEX ft_card_search (card_id, title, quick_answer),
        CONSTRAINT fk_card_doc FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT
      );
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS document_approval_history (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        document_id ${fkType} NOT NULL,
        previous_status VARCHAR(32) NULL,
        new_status VARCHAR(32) NOT NULL,
        changed_by VARCHAR(150) NOT NULL DEFAULT 'admin',
        reason TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_approval_hist_doc (document_id, created_at),
        CONSTRAINT fk_approval_hist_doc FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT
      );
    `);

    // Ensure existing document_chunks.content is MEDIUMTEXT (prevents 65KB truncation) and has language column
    const chunkContentCol = await columnExists(conn, 'document_chunks', 'content');
    if (chunkContentCol && String(chunkContentCol.COLUMN_TYPE).toLowerCase() === 'text') {
      await conn.query('ALTER TABLE document_chunks MODIFY COLUMN content MEDIUMTEXT NOT NULL');
    }
    if (!(await columnExists(conn, 'document_chunks', 'language'))) {
      await conn.query("ALTER TABLE document_chunks ADD COLUMN language VARCHAR(16) NOT NULL DEFAULT 'EN' AFTER page_end");
    }

    if (isSchemaOnly) {
      console.log(JSON.stringify({ mode: 'SCHEMA_ONLY_APPLIED', db: ver }, null, 2));
      return;
    }

    // 3. Idempotent backfill without auto-approving or overwriting existing decisions
    for (const d of docs) {
      await conn.beginTransaction();
      try {
        const broken = isBrokenOrPlaceholder(d.extracted_text);
        const hash = sha256(d.extracted_text || '');
        if (broken) {
          await conn.query(
            `UPDATE documents
             SET ingestion_status = 'parsing_failed',
                 ingestion_error = 'Empty or placeholder text only.',
                 approval_status = 'rejected',
                 content_sha256 = ?
             WHERE id = ?`,
            [hash, d.id]
          );
          await conn.commit();
          continue;
        }

        await conn.query(
          `UPDATE documents
           SET ingestion_status = 'extracted',
               content_sha256 = ?
           WHERE id = ?`,
          [hash, d.id]
        );

        const parsed = parseClinicalCards(d.extracted_text, {
          sourceDocument: d.file_name || d.title,
          documentId: d.id,
          category: d.category,
        });

        for (const ch of parsed.chunks) {
          await conn.query(
            `INSERT INTO document_chunks
               (chunk_id, document_id, chunk_index, chunk_type, card_id, title, category, page_start, page_end, content, content_sha256, is_duplicate_id, is_incomplete, missing_fields_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               content = VALUES(content),
               content_sha256 = VALUES(content_sha256),
               is_duplicate_id = VALUES(is_duplicate_id),
               is_incomplete = VALUES(is_incomplete),
               missing_fields_json = VALUES(missing_fields_json)`,
            [
              ch.chunkId,
              d.id,
              ch.chunkIndex,
              ch.chunkType,
              ch.cardId,
              ch.title,
              ch.category,
              ch.pageStart ?? ch.pageNumber ?? null,
              ch.pageEnd ?? ch.pageNumber ?? null,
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
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON DUPLICATE KEY UPDATE
                 title = VALUES(title),
                 quick_answer = VALUES(quick_answer),
                 symptoms_json = VALUES(symptoms_json),
                 red_flags_json = VALUES(red_flags_json),
                 content_sha256 = VALUES(content_sha256)`,
              [
                ch.chunkId,
                d.id,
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

        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    }

    console.log('[RAG Migration] Completed successfully.');
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[RAG Migration] Failed:', err.message);
  process.exit(1);
});
