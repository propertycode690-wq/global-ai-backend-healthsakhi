import crypto from 'node:crypto';
import fs from 'node:fs';
import { pool } from '../config/db.js';
import { normalizePdfArtifacts } from './pdfService.js';

/**
 * Public question cards, read straight from the text of approved documents.
 * Only the patient-facing sections listed in SECTIONS are ever returned; physician-only
 * notes, review status and form templates in the same documents are dropped.
 */

const BABY_CHILD_GROUPS = [
  { id: 'newborn', label: 'Newborn (0–28 days)', match: /newborn/i },
  { id: 'infant', label: 'Baby (1–11 months)', match: /infant/i },
  { id: 'toddler', label: 'Toddler (1–3 years)', match: /child\s*1\s*[–-]\s*3/i },
  { id: 'preschool', label: 'Preschool (4–5 years)', match: /child\s*4\s*[–-]\s*5/i },
  { id: 'school', label: 'School age (6–9 years)', match: /child\s*6\s*[–-]\s*9/i },
  { id: 'preteen', label: 'Preteen (10–12 years)', match: /child\s*10\s*[–-]\s*12/i },
];

const SENIOR_GROUPS = [{ id: 'senior', label: 'Older adults (60+)', match: /^older adult\b/i }];

// Website category id -> groups whose cards belong on that page.
// "match" is tested on the card's age/person line, or on its title when it has no such line.
const CATEGORY_GROUPS = new Map([
  ['parenting', BABY_CHILD_GROUPS],
  ['life-stages', [{ id: 'teen', label: 'Teenagers (13–17 years)', match: /^teen\b/i }]],
  ['womens-health', [
    { id: 'woman', label: 'Women (18+)', match: /^woman\b/i },
    { id: 'pregnancy', label: 'Pregnancy and after birth', match: /^pregnant\b/i },
    { id: 'breast', label: 'Breast health', match: /^(?:breast|nipple)\b/i },
  ]],
  ['mens-health', [{ id: 'man', label: 'Men (18+)', match: /^man\b/i }]],
  ['senior-health', SENIOR_GROUPS],
  ['family-health', SENIOR_GROUPS],
]);
const ALL_GROUPS = [...new Set([...CATEGORY_GROUPS.values()].flat())];
const GENERAL_GROUP = { id: 'general', label: 'General health' };

/**
 * The group a card is shown under on a category page, or null when it does not belong there.
 * A document the admin filed under this category brings all its cards, except that a page for
 * one kind of person never shows a card written for another (a man's card on Women's Health).
 */
function groupForPage(pageGroups, card, isFiledHere) {
  const matches = (g) => g.match.test(card.population || card.title);
  const own = pageGroups.find(matches);
  if (own || !isFiledHere) return own ?? null;
  const other = ALL_GROUPS.find(matches);
  if (!other) return GENERAL_GROUP;
  return pageGroups.length > 0 ? null : other;
}

const CARD_HEADER = /^(?:Card\s+)?(\d{3})\s*[|—–-]\s*(.+)$/i;
const PAGE_MARKER = /^\[\s*Page\s+\d+\s*\]$/i;
const POPULATION = /(?:Population|Age|Who)\s*:\s*([^|]+)/i;

// Heading text (after the optional number) -> field. Order matters: first match wins.
const SECTIONS = [
  ['question', /^Patient question$/i],
  ['quickAnswer', /^Quick answer$/i],
  ['emergency', /^(?:Warning signs\s*[—–-]\s*emergency|Emergency warning signs)/i],
  ['urgent', /^(?:Warning signs\s*[—–-]\s*(?:urgent|same-day|prompt)|Same-day or prompt)/i],
  ['commonCauses', /^Common causes$/i],
  ['otherCauses', /^(?:Less common|Uncommon)/i],
  ['safeSteps', /^Safe steps now$/i],
  ['avoid', /^Do not do$/i],
  ['ageNote', /^Age(?:-specific| and| or)/i],
];

// Headings that end a public section but are not shown
const HIDDEN_HEADING = /^(?:Six clues|Want to know more|Illustrative|Clinical example|Condition-specific|Dr Pratap|My symptoms|AMPLE|Doctor-ready|External resources|Restricted|Physician|Review decision|Emergency check|Independent danger|References?\b|Index )/i;

/** Splits a line into heading + inline text, or returns null when it is ordinary text. */
function readHeading(line) {
  const text = line.replace(/^\d{1,2}\.\s+/, '');
  const colon = text.indexOf(':');
  const heading = (colon === -1 ? text : text.slice(0, colon)).trim();
  const field = SECTIONS.find(([, pattern]) => pattern.test(heading))?.[0];
  if (field) return { field, inline: colon === -1 ? '' : text.slice(colon + 1).trim() };
  return HIDDEN_HEADING.test(text) ? { field: null, inline: '' } : null;
}

function readCards(rawText) {
  const cards = [];
  let card = null;
  let field = null;

  for (const rawLine of normalizePdfArtifacts(String(rawText || '')).split(/\r?\n/)) {
    // Project wording rule: "triage" is not shown to patients
    const line = rawLine.trim().replace(/\bmaternity triage\b/gi, 'maternity assessment unit');
    if (!line || PAGE_MARKER.test(line)) continue;

    const header = line.match(CARD_HEADER);
    if (header) {
      card = { number: header[1], title: header[2].trim(), population: '' };
      cards.push(card);
      field = null;
      continue;
    }
    if (!card) continue;

    if (!field && !card.population) {
      const population = line.match(POPULATION);
      if (population) {
        card.population = population[1].trim();
        continue;
      }
    }

    const heading = readHeading(line);
    if (heading) {
      field = heading.field;
      if (field && heading.inline) card[field] = [card[field], heading.inline].filter(Boolean).join(' ');
    } else if (field) {
      card[field] = [card[field], line].filter(Boolean).join(' ');
    }
  }

  return cards;
}

// A card is only usable with an answer and its emergency warning signs
const isUsable = (card) => Boolean(card.quickAnswer && card.emergency);

export function parseHealthCards(rawText) {
  return readCards(rawText).filter(isUsable);
}

/** What the admin is told about a document: cards the website can show, and cards left out. */
export function summarizeHealthCards(rawText) {
  const cards = readCards(rawText);
  return {
    ready: cards.filter(isUsable).length,
    // A numbered line with no card section below it is an index row, not a broken card
    incomplete: cards
      .filter((c) => !isUsable(c) && SECTIONS.some(([field]) => c[field]))
      .map((c) => `${c.number} ${c.title}`),
  };
}

const SHOWN_FIELDS = [
  'title', 'quickAnswer', 'emergency', 'urgent', 'safeSteps', 'avoid', 'commonCauses', 'otherCauses', 'ageNote',
];

export function cardTextHash(card) {
  return crypto.createHash('sha256').update(SHOWN_FIELDS.map((f) => card[f] || '').join('\n')).digest('hex');
}

/**
 * Hindi card text by hash of the exact English it was translated from, so a card whose
 * English changes falls back to English. Only entries a doctor has approved are used.
 */
export function approvedTranslations(entries) {
  return new Map(entries.filter((e) => e.approved === true).map((e) => [e.sourceHash, e.hi]));
}

const HINDI_ENTRIES = JSON.parse(fs.readFileSync(new URL('../data/health_cards_hi.json', import.meta.url), 'utf8'));
const HINDI = approvedTranslations(HINDI_ENTRIES);
const ALL_HINDI = new Map(HINDI_ENTRIES.map((e) => [e.sourceHash, e.hi]));

/**
 * The cards of a document that have a Hindi translation, for the admin to read before
 * approving. isLive: already approved one by one in the data file.
 */
export function hindiCards(rawText) {
  const cards = parseHealthCards(rawText);
  const translated = cards
    .map((card) => ({ card, hash: cardTextHash(card) }))
    .filter(({ hash }) => ALL_HINDI.has(hash))
    .map(({ card, hash }) => ({ number: card.number, title: card.title, hi: ALL_HINDI.get(hash), isLive: HINDI.has(hash) }));
  return { total: cards.length, translated };
}

/**
 * Documents must be ordered newest first: the first copy of a card wins.
 * categoryTitle is what the admin picks when uploading (documents.category).
 * A document whose Hindi was approved in Language Approvals (hi_approved) shows all its Hindi.
 */
export function buildCategoryCards(categoryId, documents, categoryTitle = null, hindi = HINDI) {
  const pageGroups = CATEGORY_GROUPS.get(categoryId) || [];
  const cards = [];
  const seen = new Set();
  const idCounts = new Map();
  for (const doc of documents) {
    const isFiledHere = Boolean(doc.category) && (doc.category === categoryTitle || doc.category === categoryId);
    for (const card of parseHealthCards(doc.extracted_text)) {
      const group = groupForPage(pageGroups, card, isFiledHere);
      // Different documents may both start at card 001, so the title is part of the identity
      const key = `${card.number}|${card.title.toLowerCase()}`;
      if (!group || seen.has(key)) continue;
      seen.add(key);
      const count = (idCounts.get(card.number) || 0) + 1;
      idCounts.set(card.number, count);
      const { population, number, ...content } = card;
      const hi = (doc.hi_approved ? ALL_HINDI : hindi).get(cardTextHash(card));
      cards.push({ id: `CARD-${number}${count > 1 ? `-${count}` : ''}`, group: group.id, ...content, ...(hi && { hi }) });
    }
  }
  cards.sort((a, b) => a.id.localeCompare(b.id));
  return {
    groups: [...ALL_GROUPS, GENERAL_GROUP]
      .filter((g) => cards.some((c) => c.group === g.id))
      .map(({ id, label }) => ({ id, label })),
    cards,
  };
}

const CARD_DOCUMENTS = `FROM documents
     WHERE approval_status = 'approved'
       AND ingestion_status = 'extracted'
       AND extracted_text LIKE '%Patient question%'
     ORDER BY created_at DESC, id DESC`;

let cached = { version: null, documents: [] };

/** Before migrate_content_governance.js has run there is no hi_approved, so no Hindi was approved. */
function selectWithHindiApproval(columns) {
  return pool.query(`SELECT ${columns}, hi_approved ${CARD_DOCUMENTS}`).catch((err) => {
    if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
    return pool.query(`SELECT ${columns} ${CARD_DOCUMENTS}`);
  });
}

/**
 * The full text of these documents is large, so it is kept in memory. Every call still asks
 * the database for a small fingerprint of the approved documents, so an approval, archive,
 * edit or delete shows up on the next request, even when another server made the change.
 */
export async function loadCardDocuments() {
  const [rows] = await selectWithHindiApproval('id, category, MD5(extracted_text) AS text_hash');
  const version = JSON.stringify(rows);
  if (cached.version !== version) {
    const [documents] = await selectWithHindiApproval('category, extracted_text');
    cached = { version, documents };
    return documents;
  }
  return cached.documents;
}

export async function getHealthCards(categoryId) {
  const [[[category]], documents] = await Promise.all([
    pool.query('SELECT title FROM clinical_categories WHERE id = ?', [categoryId]),
    loadCardDocuments(),
  ]);
  if (!category && !CATEGORY_GROUPS.has(categoryId)) return { groups: [], cards: [] };
  return buildCategoryCards(categoryId, documents, category?.title);
}
