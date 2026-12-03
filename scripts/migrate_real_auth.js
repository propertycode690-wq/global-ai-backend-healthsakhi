import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { pool } from '../config/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

const isApply = process.argv.includes('--apply');

async function tableExists(conn, tableName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
    [tableName]
  );
  return rows.length > 0;
}

async function columnExists(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [tableName, columnName]
  );
  return rows.length > 0;
}

async function main() {
  const conn = await pool.getConnection();
  try {
    const [[ver]] = await conn.query('SELECT VERSION() AS version, DATABASE() AS dbName');
    const status = {
      real_users: await tableExists(conn, 'real_users'),
      real_users_google_sub: await columnExists(conn, 'real_users', 'google_sub'),
      real_revoked_tokens: await tableExists(conn, 'real_revoked_tokens'),
      real_auth_rate_limits: await tableExists(conn, 'real_auth_rate_limits'),
    };

    if (!isApply) {
      console.log(JSON.stringify({ mode: 'DRY_RUN', db: ver, existingSchema: status }, null, 2));
      return;
    }

    await conn.query(`
      CREATE TABLE IF NOT EXISTS real_users (
        id INT PRIMARY KEY AUTO_INCREMENT,
        name VARCHAR(150) NOT NULL,
        email VARCHAR(255) NOT NULL UNIQUE,
        google_sub VARCHAR(64) NULL UNIQUE,
        password_hash VARCHAR(255) NULL,
        role ENUM('user', 'admin') NOT NULL DEFAULT 'user',
        auth_provider ENUM('local', 'google') NOT NULL DEFAULT 'local',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      );
    `);

    if (!(await columnExists(conn, 'real_users', 'google_sub'))) {
      await conn.query('ALTER TABLE real_users ADD COLUMN google_sub VARCHAR(64) NULL UNIQUE AFTER email');
    }

    await conn.query(`
      CREATE TABLE IF NOT EXISTS real_revoked_tokens (
        jti VARCHAR(64) PRIMARY KEY,
        expires_at DATETIME NOT NULL,
        revoked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_real_revoked_expires (expires_at)
      );
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS real_auth_rate_limits (
        attempt_key VARCHAR(255) PRIMARY KEY,
        failure_count INT NOT NULL DEFAULT 0,
        window_start DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        locked_until DATETIME NULL
      );
    `);

    console.log('[RealAuth Migration] Completed successfully.');
  } finally {
    conn.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[RealAuth Migration] Failed:', err.message);
  process.exit(1);
});
