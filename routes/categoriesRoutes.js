import express from 'express';
import crypto from 'node:crypto';
import { pool } from '../config/db.js';
import { requireAdminAccess } from '../middleware/realAuthMiddleware.js';

const DEFAULT_CATEGORIES = [
  {
    id: 'symptoms',
    title: 'My Symptoms',
    badge: '1,000+ Health Cards',
    description: 'Immediate emergency triage, red-flag detection, and 1,000+ acute clinical symptom checklists.',
    tags: ['Headache', 'Chest Pain', 'Fever', 'Cough'],
    sub_items: [],
    is_main: 1,
    sort_order: 1,
  },
  {
    id: 'personal-health',
    title: 'My Personal Health',
    badge: 'Merged Wellness Suite',
    description: 'Vitals regulation, family care, parenting, nutrition, mind, sleep, and dermatology guidance in one unified hub.',
    tags: ['Hypertension', 'Diabetes', 'Thyroid', 'Lipids'],
    sub_items: [
      { id: 'family', title: 'My Family' },
      { id: 'parenting', title: 'My Parenting' },
      { id: 'food-nutrition', title: 'My Food' },
      { id: 'mind-emotions', title: 'My Mind' },
      { id: 'sleep', title: 'My Sleep' },
      { id: 'beauty', title: 'My Beauty' },
    ],
    is_main: 0,
    sort_order: 2,
  },
  {
    id: 'private-health',
    title: 'My Private Health',
    badge: 'Confidential Care',
    description: 'Discreet, private guidance for reproductive, sexual, hormonal, and sensitive personal health concerns.',
    tags: ['Reproductive', 'Hormonal', 'Confidential', 'STI Screening'],
    sub_items: [],
    is_main: 0,
    sort_order: 3,
  },
  {
    id: 'health-schemes-india',
    title: 'Health Schemes of India',
    badge: 'Govt & Insurance',
    description: 'Eligibility, coverage, and hospital benefits for Ayushman Bharat (PM-JAY), CGHS, ESIC, and state health schemes.',
    tags: ['Ayushman Bharat', 'PM-JAY', 'CGHS', 'ESIC'],
    sub_items: [],
    is_main: 0,
    sort_order: 4,
  },
  {
    id: 'nri-health',
    title: 'NRI Health',
    badge: 'Global & India Care',
    description: 'Cross-border medical coordination, elderly parent care in India, travel vaccines, and insurance guidance for NRIs.',
    tags: ['Parent Care India', 'Travel Vaccines', 'Telehealth', 'Insurance'],
    sub_items: [],
    is_main: 0,
    sort_order: 5,
  },
  {
    id: 'family-health',
    title: 'My Family Health',
    badge: '95+ Family Topics',
    description: 'Multigenerational family health, senior citizen care, chronic monitoring, and household infection prevention.',
    tags: ['Elderly Care', 'Seasonal Flu', 'Joint Care', 'Immunity'],
    sub_items: [],
    is_main: 0,
    sort_order: 6,
  },
  {
    id: 'my-research',
    title: 'My Research',
    badge: 'Evidence & Trials',
    description: 'Clinical studies, medical guidelines, diagnostic evidence summaries, and peer-reviewed health research.',
    tags: ['Clinical Trials', 'WHO Guidelines', 'Evidence', 'Protocols'],
    sub_items: [],
    is_main: 0,
    sort_order: 7,
  },
  {
    id: 'medicine-tests',
    title: 'My Lab Tests',
    badge: '150+ Lab Explanations',
    description: 'Decoding CBC, lipid profile, liver function, and diagnostic biomarker ranges.',
    tags: ['CBC Panel', 'Lipid Profile', 'HbA1c', 'LFT / KFT'],
    sub_items: [],
    is_main: 0,
    sort_order: 8,
  },
  {
    id: 'medicines',
    title: 'My Medicines',
    badge: '200+ Drug Overviews',
    description: 'Medication usage rules, potential interactions, common side effects, and safety.',
    tags: ['Paracetamol', 'Antibiotics', 'Antacids', 'Safety'],
    sub_items: [],
    is_main: 0,
    sort_order: 9,
  },
];

let categoriesReadyPromise = null;

export async function ensureClinicalCategoriesTable() {
  if (!categoriesReadyPromise) {
    categoriesReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS clinical_categories (
          id VARCHAR(64) PRIMARY KEY,
          title VARCHAR(120) NOT NULL,
          badge VARCHAR(100) NULL,
          description TEXT NULL,
          tags_json LONGTEXT NULL,
          sub_items_json LONGTEXT NULL,
          is_main TINYINT(1) NOT NULL DEFAULT 0,
          sort_order INT NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        );
      `);
      const [[cnt]] = await pool.query('SELECT COUNT(*) AS c FROM clinical_categories');
      if (Number(cnt.c) === 0) {
        for (const cat of DEFAULT_CATEGORIES) {
          await pool.query(
            `INSERT INTO clinical_categories (id, title, badge, description, tags_json, sub_items_json, is_main, sort_order, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              cat.id,
              cat.title,
              cat.badge,
              cat.description,
              JSON.stringify(cat.tags),
              JSON.stringify(cat.sub_items),
              cat.is_main,
              cat.sort_order,
            ]
          );
        }
      }
    })().catch((err) => {
      categoriesReadyPromise = null;
      throw err;
    });
  }
  return categoriesReadyPromise;
}

function mapCategoryRow(row) {
  let tags = [];
  let subItems = [];
  try { tags = JSON.parse(row.tags_json || '[]'); } catch {}
  try { subItems = JSON.parse(row.sub_items_json || '[]'); } catch {}
  return {
    id: row.id,
    title: row.title,
    badge: row.badge || '',
    desc: row.description || '',
    tags: Array.isArray(tags) ? tags : [],
    subItems: Array.isArray(subItems) ? subItems : [],
    isMain: Boolean(row.is_main),
    sortOrder: Number(row.sort_order || 0),
    isActive: Boolean(row.is_active),
    // null until scripts/migrate_category_tiles.js has been applied
    section: row.section ?? null,
    imageUrl: row.image_url || '',
  };
}

const SECTIONS = ['life-stage', 'library'];
const MAX_IMAGE_BYTES = 1024 * 1024;
const IMAGE_SIGNATURES = {
  'image/jpeg': (b) => b.subarray(0, 3).toString('hex') === 'ffd8ff',
  'image/png': (b) => b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
  'image/webp': (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

class CategoryInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const sendError = (res, error) =>
  res.status(error.status || 500).json({ success: false, error: error.message });

/** Reads the optional tile fields (section, imageData) from a request body. */
async function readTileInput(body) {
  if (body?.section === undefined && body?.imageData === undefined) return {};
  const [columns] = await pool.query("SHOW COLUMNS FROM clinical_categories LIKE 'section'");
  if (columns.length === 0) {
    throw new CategoryInputError('Landing page tiles are not set up in this database yet. Run: node scripts/migrate_category_tiles.js --apply', 503);
  }
  if (body.section !== undefined && !SECTIONS.includes(body.section)) {
    throw new CategoryInputError('Unknown category section.');
  }
  if (body.imageData === undefined) return { section: body.section };

  const [, mime, base64] = String(body.imageData).match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/) || [];
  const data = Buffer.from(base64 || '', 'base64');
  if (!mime || !IMAGE_SIGNATURES[mime](data)) {
    throw new CategoryInputError('Photo must be a JPG, PNG or WebP image.');
  }
  if (data.length > MAX_IMAGE_BYTES) {
    throw new CategoryInputError('Photo is too large (maximum 1 MB).');
  }
  return { section: body.section, image: { mime, data } };
}

/** Documents are linked to a category by its title, so titles must stay unique. */
async function assertTitleAvailable(title, ownId = '') {
  if (title.length > 100) throw new CategoryInputError('Category title can have at most 100 characters.');
  const [taken] = await pool.query('SELECT id FROM clinical_categories WHERE title = ? AND id <> ? LIMIT 1', [title, ownId]);
  if (taken.length > 0) throw new CategoryInputError('A category with this title already exists.', 409);
}

async function saveTileInput(id, { section, image }) {
  if (section) await pool.query('UPDATE clinical_categories SET section = ? WHERE id = ?', [section, id]);
  if (image) {
    await pool.query(
      'INSERT INTO category_images (category_id, mime_type, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE mime_type = VALUES(mime_type), data = VALUES(data)',
      [id, image.mime, image.data]
    );
    // The changing "v" makes browsers fetch the new photo after a replacement
    await pool.query('UPDATE clinical_categories SET image_url = ? WHERE id = ?', [
      `/api/categories/${encodeURIComponent(id)}/image?v=${Date.now()}`,
      id,
    ]);
  }
}

export const categoriesRouter = express.Router();

/**
 * GET /api/categories
 * Public endpoint returning active clinical category cards ordered by sort_order.
 */
categoriesRouter.get('/', async (req, res) => {
  try {
    await ensureClinicalCategoriesTable();
    const includeInactive = req.query.all === '1';
    const [rows] = await pool.query(
      includeInactive
        ? 'SELECT * FROM clinical_categories ORDER BY sort_order ASC, created_at ASC'
        : 'SELECT * FROM clinical_categories WHERE is_active = 1 ORDER BY sort_order ASC, created_at ASC'
    );
    return res.json({ success: true, categories: rows.map(mapCategoryRow) });
  } catch (error) {
    return sendError(res, error);
  }
});

/**
 * GET /api/categories/:id/image
 * Public: tile photo uploaded by an admin.
 */
categoriesRouter.get('/:id/image', async (req, res) => {
  try {
    const [[image]] = await pool.query('SELECT mime_type, data FROM category_images WHERE category_id = ?', [req.params.id]);
    if (!image) return res.status(404).json({ success: false, error: 'Photo not found.' });
    res.set({
      'Content-Type': image.mime_type,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(image.data);
  } catch (error) {
    return sendError(res, error);
  }
});

/**
 * POST /api/categories (Admin only)
 */
categoriesRouter.post('/', requireAdminAccess, async (req, res) => {
  try {
    await ensureClinicalCategoriesTable();
    const title = String(req.body?.title || '').trim();
    if (!title) {
      return res.status(400).json({ success: false, error: 'Category title is required.' });
    }
    await assertTitleAvailable(title);
    const tileInput = await readTileInput(req.body);
    const rawId = String(req.body?.id || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    const id = rawId || `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'category'}-${crypto.randomBytes(2).toString('hex')}`;
    const badge = String(req.body?.badge || 'Clinical Guide').trim().slice(0, 100);
    const description = String(req.body?.desc || req.body?.description || '').trim();
    const tags = Array.isArray(req.body?.tags)
      ? req.body.tags.map((t) => String(t).trim()).filter(Boolean)
      : String(req.body?.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
    const subItems = Array.isArray(req.body?.subItems) ? req.body.subItems : [];
    const isMain = req.body?.isMain ? 1 : 0;
    const [[maxRow]] = await pool.query('SELECT COALESCE(MAX(sort_order), 0) AS maxOrd FROM clinical_categories');
    const sortOrder = req.body?.sortOrder !== undefined ? Number(req.body.sortOrder) : Number(maxRow.maxOrd) + 1;

    await pool.query(
      `INSERT INTO clinical_categories (id, title, badge, description, tags_json, sub_items_json, is_main, sort_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [id, title, badge, description, JSON.stringify(tags), JSON.stringify(subItems), isMain, sortOrder]
    );
    await saveTileInput(id, tileInput);
    const [[created]] = await pool.query('SELECT * FROM clinical_categories WHERE id = ?', [id]);
    return res.status(201).json({ success: true, category: mapCategoryRow(created) });
  } catch (error) {
    return sendError(res, error);
  }
});

/**
 * PATCH /api/categories/:id (Admin only)
 */
categoriesRouter.patch('/:id', requireAdminAccess, async (req, res) => {
  try {
    await ensureClinicalCategoriesTable();
    const [[existing]] = await pool.query('SELECT * FROM clinical_categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Category not found.' });
    }

    const nextTitle = req.body?.title !== undefined ? String(req.body.title).trim() : existing.title;
    if (!nextTitle) {
      return res.status(400).json({ success: false, error: 'Category title cannot be empty.' });
    }
    if (nextTitle !== existing.title) await assertTitleAvailable(nextTitle, existing.id);
    const tileInput = await readTileInput(req.body);
    const nextBadge = req.body?.badge !== undefined ? String(req.body.badge).trim() : existing.badge;
    const nextDesc = (req.body?.desc ?? req.body?.description) !== undefined
      ? String(req.body.desc ?? req.body.description).trim()
      : existing.description;
    const nextTags = req.body?.tags !== undefined
      ? JSON.stringify(
          Array.isArray(req.body.tags)
            ? req.body.tags.map((t) => String(t).trim()).filter(Boolean)
            : String(req.body.tags).split(',').map((t) => t.trim()).filter(Boolean)
        )
      : existing.tags_json;
    const nextSubItems = req.body?.subItems !== undefined ? JSON.stringify(req.body.subItems) : existing.sub_items_json;
    const nextIsMain = req.body?.isMain !== undefined ? (req.body.isMain ? 1 : 0) : existing.is_main;
    const nextSortOrder = req.body?.sortOrder !== undefined ? Number(req.body.sortOrder) : existing.sort_order;
    const nextIsActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : existing.is_active;

    await pool.query(
      `UPDATE clinical_categories
       SET title = ?, badge = ?, description = ?, tags_json = ?, sub_items_json = ?, is_main = ?, sort_order = ?, is_active = ?
       WHERE id = ?`,
      [nextTitle, nextBadge, nextDesc, nextTags, nextSubItems, nextIsMain, nextSortOrder, nextIsActive, req.params.id]
    );
    if (nextTitle !== existing.title) {
      await pool.query('UPDATE documents SET category = ? WHERE category = ?', [nextTitle, existing.title]);
    }
    await saveTileInput(existing.id, tileInput);
    const [[updated]] = await pool.query('SELECT * FROM clinical_categories WHERE id = ?', [req.params.id]);
    return res.json({ success: true, category: mapCategoryRow(updated) });
  } catch (error) {
    return sendError(res, error);
  }
});

/**
 * DELETE /api/categories/:id (Admin only)
 */
categoriesRouter.delete('/:id', requireAdminAccess, async (req, res) => {
  try {
    await ensureClinicalCategoriesTable();
    const [result] = await pool.query('DELETE FROM clinical_categories WHERE id = ?', [req.params.id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'Category not found.' });
    }
    // category_images exists only after the tile migration
    const [imageTable] = await pool.query("SHOW TABLES LIKE 'category_images'");
    if (imageTable.length > 0) {
      await pool.query('DELETE FROM category_images WHERE category_id = ?', [req.params.id]);
    }
    return res.json({ success: true, deletedId: req.params.id });
  } catch (error) {
    return sendError(res, error);
  }
});
