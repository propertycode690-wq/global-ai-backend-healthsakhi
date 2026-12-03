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
  };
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
    return res.status(500).json({ success: false, error: error.message });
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
    const rawId = String(req.body?.id || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    const id = rawId || `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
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
    const [[created]] = await pool.query('SELECT * FROM clinical_categories WHERE id = ?', [id]);
    return res.status(201).json({ success: true, category: mapCategoryRow(created) });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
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
    const [[updated]] = await pool.query('SELECT * FROM clinical_categories WHERE id = ?', [req.params.id]);
    return res.json({ success: true, category: mapCategoryRow(updated) });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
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
    return res.json({ success: true, deletedId: req.params.id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});
