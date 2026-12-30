/**
 * Additive migration for Language Approvals, Content Versions and admin sign-in security
 * (dry-run by default). Works on MySQL and MariaDB. Never drops, renames or empties anything.
 * Usage:
 *   node scripts/migrate_content_governance.js          (dry-run only)
 *   node scripts/migrate_content_governance.js --apply
 */
import { pool } from '../config/db.js';

const APPLY = process.argv.includes('--apply');

const TABLES = {
  document_language_approvals: `CREATE TABLE IF NOT EXISTS document_language_approvals (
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
  document_versions: `CREATE TABLE IF NOT EXISTS document_versions (
    id VARCHAR(64) PRIMARY KEY,
    document_id VARCHAR(64) NOT NULL,
    version_number VARCHAR(16) NOT NULL,
    content_snapshot LONGTEXT NULL,
    created_by VARCHAR(120) NOT NULL,
    rollback_from_version VARCHAR(16) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_doc_versions_doc (document_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  admin_security: `CREATE TABLE IF NOT EXISTS admin_security (
    user_id VARCHAR(64) PRIMARY KEY,
    totp_secret VARCHAR(64) NULL,
    totp_enabled TINYINT(1) NOT NULL DEFAULT 0,
    totp_last_step BIGINT NULL,
    recovery_codes_json TEXT NULL,
    password_changed_at DATETIME NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

const COLUMNS = {
  documents: {
    content_id: 'VARCHAR(32) NULL',
    content_version: "VARCHAR(16) NOT NULL DEFAULT '1.0'",
    reviewer_name: 'VARCHAR(120) NULL',
    last_reviewed_at: 'DATETIME NULL',
    next_review_due_at: 'DATETIME NULL',
    en_approved: 'TINYINT(1) NOT NULL DEFAULT 0',
    hi_approved: 'TINYINT(1) NOT NULL DEFAULT 0',
    mr_approved: 'TINYINT(1) NOT NULL DEFAULT 0',
    gu_approved: 'TINYINT(1) NOT NULL DEFAULT 0',
    bn_approved: 'TINYINT(1) NOT NULL DEFAULT 0',
    ar_approved: 'TINYINT(1) NOT NULL DEFAULT 0',
  },
  // The original file of each version, so that bringing one back also brings back its file
  document_versions: {
    file_name: 'VARCHAR(255) NULL',
    file_path: 'VARCHAR(500) NULL',
    file_size: 'VARCHAR(50) NULL',
    storage_provider: 'VARCHAR(50) NULL',
    storage_key: 'VARCHAR(500) NULL',
  },
};

async function step(description, sql) {
  if (APPLY) await pool.query(sql);
  console.log(`${APPLY ? 'Applied' : 'Would apply'}: ${description}`);
}

async function columnsOf(table) {
  const [rows] = await pool.query(
    'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?',
    [table]
  );
  return new Set(rows.map((r) => r.name));
}

async function run() {
  const [[target]] = await pool.query('SELECT DATABASE() AS db, @@hostname AS host');
  console.log(`[migrate_content_governance] Mode: ${APPLY ? 'APPLY' : 'DRY-RUN'} | database ${target.db} on ${target.host}`);
  for (const [table, sql] of Object.entries(TABLES)) {
    if ((await columnsOf(table)).size > 0) console.log(`Already present: table ${table}`);
    else await step(`create table ${table}`, sql);
  }
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const existing = await columnsOf(table);
    for (const [name, definition] of Object.entries(columns)) {
      if (existing.has(name)) console.log(`Already present: ${table}.${name}`);
      else await step(`add column ${table}.${name}`, `ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
}

run()
  .then(() => pool.end())
  .catch((err) => {
    console.error('[migrate_content_governance] Error:', err.message);
    process.exit(1);
  });
