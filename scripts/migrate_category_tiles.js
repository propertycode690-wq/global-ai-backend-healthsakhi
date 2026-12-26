/**
 * Additive migration: life-stage tiles managed from Admin > Categories (dry-run by default).
 * Adds clinical_categories.section + image_url, creates category_images, and adds the six
 * existing landing page tiles as categories. Never drops, renames or empties anything.
 * Usage:
 *   node scripts/migrate_category_tiles.js          (dry-run only)
 *   node scripts/migrate_category_tiles.js --apply
 */
import { pool } from '../config/db.js';
import { ensureClinicalCategoriesTable } from '../routes/categoriesRoutes.js';

const APPLY = process.argv.includes('--apply');

const COLUMNS = {
  section: "ALTER TABLE clinical_categories ADD COLUMN section VARCHAR(20) NOT NULL DEFAULT 'library'",
  image_url: 'ALTER TABLE clinical_categories ADD COLUMN image_url VARCHAR(255) NULL',
};

const IMAGES_TABLE = `CREATE TABLE IF NOT EXISTS category_images (
  category_id VARCHAR(64) PRIMARY KEY,
  mime_type VARCHAR(32) NOT NULL,
  data MEDIUMBLOB NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const TILES = [
  ['parenting', 'Baby & Child', 'age-baby-child', 'Child nutrition, pediatric fever safety, and developmental milestones.', 'Home care guidelines for toddler fever under 101F'],
  ['life-stages', 'Teenage Health', 'age-teenage', 'Growth, periods, skin, mood and safety for ages 13 to 17.', 'Healthy sleep and food habits for teenagers'],
  ['womens-health', 'Women’s Health', 'age-women', 'Hormonal cycles, thyroid care, and life stage transitions.', 'Understanding hormonal fluctuations and iron deficiency'],
  ['mens-health', 'Men’s Health', 'age-men', 'Cardiovascular vigilance, prostate awareness, and energy balance.', 'Cardiovascular risk factors for men over 40'],
  ['chronic-conditions', 'Health After 40', 'age-after-40', 'Hypertension monitoring, glycemic index, and asthma protocols.', 'Fasting glucose was 128 mg/dL. What are safe next steps?'],
  ['senior-health', 'Senior Health', 'age-senior', 'Bedside caregiver assistance, mobility support, and alert signs.', 'Home care precautions to prevent bed sores in elderly patients'],
];

async function step(description, sql, params = []) {
  if (APPLY) await pool.query(sql, params);
  console.log(`${APPLY ? 'Applied' : 'Would apply'}: ${description}`);
}

async function run() {
  const [[target]] = await pool.query('SELECT DATABASE() AS db, @@hostname AS host');
  console.log(`[migrate_category_tiles] Mode: ${APPLY ? 'APPLY' : 'DRY-RUN'} | database ${target.db} on ${target.host}`);
  if (APPLY) await ensureClinicalCategoriesTable();

  const [columns] = await pool.query(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'clinical_categories'"
  );
  const existing = new Set(columns.map((c) => c.name));
  for (const [name, sql] of Object.entries(COLUMNS)) {
    if (existing.has(name)) console.log(`Already present: clinical_categories.${name}`);
    else await step(`add column clinical_categories.${name}`, sql);
  }
  await step('create table category_images if missing', IMAGES_TABLE);

  // Only on the first run, so a tile the admin deleted later never comes back
  if (existing.has('section')) {
    const [[count]] = await pool.query("SELECT COUNT(*) AS c FROM clinical_categories WHERE section = 'life-stage'");
    if (Number(count.c) > 0) {
      console.log(`Already present: ${count.c} life-stage tiles`);
      return;
    }
  }
  for (const [index, [id, title, image, description, prompt]] of TILES.entries()) {
    await step(
      `tile "${title}" (${id})`,
      `INSERT INTO clinical_categories
         (id, title, badge, description, tags_json, sub_items_json, is_main, sort_order, is_active, section, image_url)
       VALUES (?, ?, 'Clinical Topic', ?, ?, '[]', 0, ?, 1, 'life-stage', ?)
       ON DUPLICATE KEY UPDATE section = VALUES(section), image_url = VALUES(image_url)`,
      [id, title, description, JSON.stringify([prompt]), 101 + index, `/assets/healthsakhi/${image}.png`]
    );
  }
}

run()
  .then(() => pool.end())
  .catch((err) => {
    console.error('[migrate_category_tiles] Error:', err.message);
    process.exit(1);
  });
