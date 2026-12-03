import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

// Railway and Cloud MySQL Support:
// Railway provides either MYSQL_URL / DATABASE_URL or MYSQLHOST, MYSQLUSER, etc.
const dbUrl = process.env.MYSQL_URL || process.env.DATABASE_URL;

export const pool = dbUrl
  ? mysql.createPool(dbUrl)
  : mysql.createPool({
      host: process.env.MYSQLHOST || process.env.DB_HOST || 'localhost',
      user: process.env.MYSQLUSER || process.env.DB_USER || 'root',
      password: process.env.MYSQLPASSWORD !== undefined ? process.env.MYSQLPASSWORD : (process.env.DB_PASSWORD || ''),
      database: process.env.MYSQLDATABASE || process.env.DB_NAME || 'global_db',
      port: Number(process.env.MYSQLPORT || process.env.DB_PORT) || 3306,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
    });

/**
 * Initialize global_db and required tables automatically
 */
export async function initializeDatabase() {
  try {
    const dbName = process.env.MYSQLDATABASE || process.env.DB_NAME || 'global_db';

    // 1. Check/create database if running locally without existing cloud database
    if (!dbUrl && (!process.env.MYSQLHOST || process.env.DB_HOST === 'localhost')) {
      try {
        const tempConn = await mysql.createConnection({
          host: process.env.DB_HOST || 'localhost',
          user: process.env.DB_USER || 'root',
          password: process.env.DB_PASSWORD || '',
          port: Number(process.env.DB_PORT) || 3306,
        });
        await tempConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\`;`);
        await tempConn.end();
      } catch (localDbErr) {
        // Ignored if permissions are restricted or DB already exists
      }
    }

    // 2. Create tables inside database using pool connection
    const connection = await pool.getConnection();

    // AI Configuration table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS ai_config (
        id INT PRIMARY KEY AUTO_INCREMENT,
        model VARCHAR(50) DEFAULT 'gpt-4o',
        temperature DECIMAL(3,2) DEFAULT 0.20,
        max_tokens INT DEFAULT 2000,
        enabled_modules JSON,
        system_prompt_chat TEXT,
        daily_cost_limit DECIMAL(10,2) DEFAULT 50.00,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      );
    `);

    // Insert default config if empty
    const [configRows] = await connection.query('SELECT id FROM ai_config LIMIT 1');
    if (configRows.length === 0) {
      const defaultModules = JSON.stringify({ chat: true, documents: true, scoring: true });
      await connection.query(`
        INSERT INTO ai_config (model, temperature, max_tokens, enabled_modules, system_prompt_chat)
        VALUES ('gpt-4o', 0.20, 2000, ?, 'You are a certified, accurate Document AI Assistant for Global Health AI. Answer only from the provided document context.')
      `, [defaultModules]);
    }

    // Documents table (stores uploaded PDFs & extracted text)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS documents (
        id VARCHAR(64) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        category VARCHAR(100) DEFAULT 'General',
        source_type VARCHAR(100) DEFAULT 'PDF',
        file_name VARCHAR(255),
        file_path VARCHAR(500),
        file_size VARCHAR(50),
        extracted_text LONGTEXT,
        chunks_count INT DEFAULT 0,
        status VARCHAR(50) DEFAULT 'Successfully Indexed',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const [docCols] = await connection.query('SHOW COLUMNS FROM documents');
    const docColNames = docCols.map((c) => c.Field);
    if (!docColNames.includes('tags')) {
      await connection.query('ALTER TABLE documents ADD COLUMN tags TEXT NULL').catch(() => {});
    }
    if (!docColNames.includes('description')) {
      await connection.query('ALTER TABLE documents ADD COLUMN description TEXT NULL').catch(() => {});
    }

    // Seed default baseline documents if table is empty
    const [docRows] = await connection.query('SELECT id FROM documents LIMIT 1');
    if (docRows.length === 0) {
      await connection.query(`
        INSERT INTO documents (id, title, category, source_type, file_name, file_size, extracted_text, chunks_count, status)
        VALUES 
        ('doc-001', 'WHO Guidelines on Hypertension Management in Adults', 'Cardiology', 'PDF Document', 'WHO_Hypertension_2026.pdf', '2.4 MB', 
        'Hypertension is clinically defined as persistent systolic blood pressure >= 140 mmHg or diastolic blood pressure >= 90 mmHg. Pharmacological treatment is recommended for adults with confirmed diagnosis of hypertension when systolic blood pressure is >= 140 mmHg or diastolic blood pressure is >= 90 mmHg. Baseline lifestyle interventions include strict dietary sodium restriction (< 2 g/day or < 5 g/day salt), regular aerobic exercise (150 mins/week), potassium-rich nutrition, weight reduction, and moderation of alcohol consumption. First-line pharmacological drug classes include ACE inhibitors, Angiotensin-receptor blockers (ARBs), dihydropyridine calcium channel blockers (CCBs), and thiazide-like diuretics.', 148, 'Successfully Indexed'),
        
        ('doc-002', 'ADA Standards of Medical Care in Type 2 Diabetes 2026', 'Endocrinology', 'PDF Document', 'ADA_Diabetes_Standards_2026.pdf', '4.8 MB',
        'The recommended HbA1c goal for most nonpregnant adult patients with type 2 diabetes is < 7.0% (53 mmol/mol) without significant hypoglycemia. Metformin remains the first-line therapy alongside comprehensive lifestyle modifications. In patients with established atherosclerotic cardiovascular disease, heart failure, or chronic kidney disease, an SGLT2 inhibitor or GLP-1 receptor agonist with proven CVD benefit is recommended. Routine self-monitoring of blood glucose (SMBG) or continuous glucose monitoring (CGM) is indicated for insulin-treated individuals.', 312, 'Successfully Indexed'),

        ('doc-003', 'Pediatric Acute Respiratory Infections & Fever Triaging Protocol', 'Pediatrics', 'PDF Document', 'Pediatric_Fever_Protocol.pdf', '1.2 MB',
        'Immediate emergency medical evaluation is mandated when a child exhibits chest indrawing, central cyanosis, stridor while calm, inability to feed, or extreme lethargy. For benign febrile episodes, paracetamol (10-15 mg/kg every 4-6 hours, max 60 mg/kg/day) remains the antipyretic agent of choice. Aspirin is strictly contraindicated in children and adolescents due to the risk of fatal Reye syndrome. Encourage oral fluid hydration and monitor for signs of dehydration.', 86, 'Successfully Indexed')
      `);
      console.log('[Database] Seeded 3 baseline clinical documents into global_db.');
    }

    // AI Usage and audit logs
    await connection.query(`
      CREATE TABLE IF NOT EXISTS ai_logs (
        id INT PRIMARY KEY AUTO_INCREMENT,
        user_id INT NULL,
        lead_id INT NULL,
        module VARCHAR(100) DEFAULT 'chat',
        prompt MEDIUMTEXT,
        response MEDIUMTEXT,
        tokens_used INT DEFAULT 0,
        prompt_tokens INT DEFAULT 0,
        completion_tokens INT DEFAULT 0,
        model VARCHAR(50),
        status VARCHAR(20) DEFAULT 'success',
        error_message TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Chat leads / appointments table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS chat_leads (
        id INT PRIMARY KEY AUTO_INCREMENT,
        name VARCHAR(150),
        whatsapp_number VARCHAR(50),
        lead_score INT DEFAULT 0,
        category VARCHAR(100),
        priority VARCHAR(20) DEFAULT 'cold',
        intent VARCHAR(50) DEFAULT 'exploring',
        appointment_date DATETIME NULL,
        appointment_type VARCHAR(50) NULL,
        extracted_json JSON,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    connection.release();
    console.log(`[Database] global_db initialized successfully with all tables.`);
    return true;
  } catch (error) {
    console.error(`[Database] Failed to initialize global_db:`, error.message);
    // Don't crash server if MySQL is offline or password needs configuration
    return false;
  }
}
