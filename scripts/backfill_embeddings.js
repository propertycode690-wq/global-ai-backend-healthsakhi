import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { pool } from '../config/db.js';
import { generateEmbedding, getEmbeddingConfig, isEmbeddingConfigured } from '../services/embeddingService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

async function main() {
  if (!isEmbeddingConfigured()) {
    console.log(JSON.stringify({
      status: 'SKIPPED',
      reason: 'EMBEDDING_API_KEY is not configured. Keyword + FULLTEXT retrieval remains active.',
    }, null, 2));
    await pool.end();
    return;
  }

  const cfg = getEmbeddingConfig();
  const [chunks] = await pool.query(
    `SELECT c.chunk_id, c.title, c.content
     FROM document_chunks c
     INNER JOIN documents d ON d.id = c.document_id
     WHERE d.approval_status = 'approved'
       AND d.ingestion_status = 'extracted'
       AND c.embedding_json IS NULL
     LIMIT 500`
  );

  let updated = 0;
  for (const ch of chunks) {
    const vec = await generateEmbedding(`${ch.title ? ch.title + '\n' : ''}${ch.content}`);
    if (vec) {
      await pool.query(
        'UPDATE document_chunks SET embedding_json = ?, embedding_model = ? WHERE chunk_id = ?',
        [JSON.stringify(vec), cfg.model, ch.chunk_id]
      );
      updated++;
    }
  }

  console.log(JSON.stringify({ status: 'COMPLETED', model: cfg.model, processed: chunks.length, updated }, null, 2));
  await pool.end();
}

main().catch(async (err) => {
  console.error('[Embedding Backfill] Failed:', err.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
