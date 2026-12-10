/**
 * Additive Content Governance Migration (Dry-Run by Default)
 * Prepares permanent H2A-[APP]-[0000] content IDs, versioning, and per-language approval columns.
 * Usage:
 *   node scripts/migrate_content_governance.js          (dry-run only)
 *   node scripts/migrate_content_governance.js --apply  (executes additive ALTERs)
 */
import { pool } from '../config/db.js';

const APPLY = process.argv.includes('--apply');

const STATEMENTS = [
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS content_id VARCHAR(32) NULL",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS content_version VARCHAR(16) NOT NULL DEFAULT '1.0'",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS reviewer_name VARCHAR(120) NULL",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS last_reviewed_at DATETIME NULL",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS next_review_due_at DATETIME NULL",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS en_approved TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS hi_approved TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS mr_approved TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS gu_approved TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS bn_approved TINYINT(1) NOT NULL DEFAULT 0",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS ar_approved TINYINT(1) NOT NULL DEFAULT 0",
  `CREATE TABLE IF NOT EXISTS document_language_approvals (
    id VARCHAR(64) PRIMARY KEY,
    document_id VARCHAR(64) NOT NULL,
    language_code VARCHAR(8) NOT NULL,
    translation_status VARCHAR(32) NOT NULL DEFAULT 'review_pending',
    approved_content_version VARCHAR(16) NULL,
    reviewer_name VARCHAR(120) NULL,
    reviewed_at DATETIME NULL,
    rejection_reason TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_doc_lang (document_id, language_code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS document_versions (
    id VARCHAR(64) PRIMARY KEY,
    document_id VARCHAR(64) NOT NULL,
    version_number VARCHAR(16) NOT NULL,
    content_snapshot LONGTEXT NULL,
    created_by VARCHAR(120) NOT NULL,
    rollback_from_version VARCHAR(16) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_doc_versions_doc (document_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

async function run() {
  console.log(`[migrate_content_governance] Mode: ${APPLY ? 'APPLY' : 'DRY-RUN'}`);
  for (const sql of STATEMENTS) {
    if (APPLY) {
      await pool.query(sql);
      console.log('Applied:', sql);
    } else {
      console.log('Dry-run SQL:', sql);
    }
  }
  await pool.end();
}

run().catch((err) => {
  console.error('[migrate_content_governance] Error:', err.message);
  process.exit(1);
});
