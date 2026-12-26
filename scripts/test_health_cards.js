import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { pool } from '../config/db.js';
import { approvedTranslations, buildCategoryCards, cardTextHash, getHealthCards, parseHealthCards, summarizeHealthCards } from '../services/healthCardsService.js';
import { reconstructPageLines } from '../services/pdfService.js';
import { healthCardsRouter } from '../routes/healthCardsRoutes.js';

const batch01 = fs.readFileSync(
  new URL('../data/faqs/GlobalHealthAI_Cards_001_020_v6_0_Consolidated_Clinical_Draft_Customer_Support_FAQ.md', import.meta.url),
  'utf8'
);
// Layout used by the later batches: heading on its own line, text below it
const laterBatch = `GlobalHealthAI | Cards 021–040
022 | Toddler has ear pain
Age: Child 1–3 years  |  Index priority: P3
1. Patient question
Toddler has ear pain What should I do?
2. Quick answer
A clinician can look inside the ear.
3. Six clues to notice
1. Is there fever?
4. Common causes
Ear infection; earwax.
6. Warning signs — emergency care now
Swelling behind the ear.
7. Warning signs — urgent medical assessment
Ear discharge.
8. Safe steps now
Offer comfort.
9. Do not do
Do not insert cotton buds.
10. Age-specific note
Ear pulling alone does not prove infection.
11. Dr Pratap’s practice story — fictional example
A parent noticed fever.
Restricted physician library — clinical review notes
SECRET physician note.
023 | Pregnant woman has itching
Age: Pregnant or after birth  |  P2
2. Quick answer
Contact maternity care.
6. Warning signs — emergency care now
Severe headache.
`;

test('Batch 001-020: 20 baby cards with full answers and no physician-only text', () => {
  const { groups, cards } = buildCategoryCards('parenting', [{ extracted_text: batch01 }]);
  assert.equal(cards.length, 20);
  assert.deepEqual(groups.map((g) => g.id), ['newborn', 'infant']);
  for (const card of cards) {
    for (const field of ['title', 'question', 'quickAnswer', 'emergency', 'urgent', 'safeSteps', 'avoid']) {
      assert.ok(card[field], `${card.id} is missing ${field}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(cards), /physician|sign-off|not approved|practice story|unchecked|\[entered/i);
});

test('Later batch layout: right group, right sections, non-child cards excluded', () => {
  const { groups, cards } = buildCategoryCards('parenting', [{ extracted_text: laterBatch }]);
  assert.deepEqual(groups.map((g) => g.id), ['toddler']);
  assert.deepEqual(cards, [{
    id: 'CARD-022', group: 'toddler', title: 'Toddler has ear pain',
    question: 'Toddler has ear pain What should I do?',
    quickAnswer: 'A clinician can look inside the ear.',
    commonCauses: 'Ear infection; earwax.',
    emergency: 'Swelling behind the ear.', urgent: 'Ear discharge.',
    safeSteps: 'Offer comfort.', avoid: 'Do not insert cotton buds.',
    ageNote: 'Ear pulling alone does not prove infection.',
  }]);
});

test('Cards without emergency signs are dropped, and the newest copy of a card wins', () => {
  assert.equal(parseHealthCards('022 | X\nAge: Child 1–3 years\n2. Quick answer\nY').length, 0);
  const newer = laterBatch.replace('A clinician can look inside the ear.', 'Updated answer.');
  const { cards } = buildCategoryCards('parenting', [{ extracted_text: newer }, { extracted_text: laterBatch }]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].quickAnswer, 'Updated answer.');
});

test('Each card goes only to the page for its person', () => {
  const card = (n, title, who) =>
    `${n} | ${title}\n${who ? `Who: ${who}  |  P2\n` : ''}2. Quick answer\nAnswer.\n6. Warning signs — emergency\nSign.\n`;
  const extracted_text = [
    card('061', 'Teen has severe period pain', 'Teen 13–17 years'),
    card('067', 'Pregnant woman is leaking fluid', 'Pregnant or after birth'),
    card('071', 'Woman has bleeding between periods', 'Woman 18+'),
    card('081', 'Man has a weak urine stream', 'Man 18+'),
    card('093', 'Older adult has new trouble walking', 'Older adult 60+'),
    card('101', 'Hair is falling out', 'All ages'),
    card('205', 'Breast has a new lump'),
  ].join('');
  const ids = (category) => buildCategoryCards(category, [{ extracted_text }]).cards.map((c) => c.id);
  assert.deepEqual(ids('life-stages'), ['CARD-061']);
  assert.deepEqual(ids('womens-health'), ['CARD-067', 'CARD-071', 'CARD-205']);
  assert.deepEqual(ids('mens-health'), ['CARD-081']);
  assert.deepEqual(ids('family-health'), ['CARD-093']);
  assert.deepEqual(ids('parenting'), []);

  const [pregnancy] = parseHealthCards(
    '067 | X\nWho: Pregnant or after birth\n2. Quick answer\nContact maternity triage.\n6. Warning signs — emergency\nSign.'
  );
  assert.equal(pregnancy.quickAnswer, 'Contact maternity assessment unit.');
});

test('A document filed under a category brings its cards to that page', () => {
  const card = (n, title, who) =>
    `${n} | ${title}\nWho: ${who}\n2. Quick answer\nAnswer.\n6. Warning signs — emergency\nSign.\n`;
  const doc = {
    category: 'Women’s Health',
    extracted_text: card('001', 'Period cramps', 'All ages') + card('002', 'Man has a rash', 'Man 18+') + card('003', 'Woman is tired', 'Woman 18+'),
  };
  const women = buildCategoryCards('womens-health', [doc], 'Women’s Health');
  assert.deepEqual(women.cards.map((c) => [c.id, c.group]), [['CARD-001', 'general'], ['CARD-003', 'woman']]);
  assert.deepEqual(women.groups.map((g) => g.id), ['woman', 'general']);

  // A category the admin created has no fixed person, so every card is shown
  const dental = buildCategoryCards('dental-1a2b', [{ ...doc, category: 'Dental Care' }], 'Dental Care');
  assert.deepEqual(dental.cards.map((c) => c.group), ['general', 'man', 'woman']);
  assert.equal(buildCategoryCards('dental-1a2b', [doc], 'Dental Care').cards.length, 0);

  // Same card number, different question: both stay
  const other = { category: 'Dental Care', extracted_text: card('001', 'Tooth hurts', 'All ages') };
  const both = buildCategoryCards('dental-1a2b', [other, { ...doc, category: 'Dental Care' }], 'Dental Care');
  assert.deepEqual(both.cards.map((c) => c.id), ['CARD-001', 'CARD-001-2', 'CARD-002', 'CARD-003']);
});

test('Hindi is sent only when approved and the English is unchanged', () => {
  const [card] = parseHealthCards(laterBatch);
  const entry = { sourceHash: cardTextHash(card), hi: { title: 'कान में दर्द' } };
  const hiFor = (approved, text = laterBatch) =>
    buildCategoryCards('parenting', [{ extracted_text: text }], null, approvedTranslations([{ ...entry, approved }])).cards[0].hi;
  assert.deepEqual(hiFor(true), entry.hi);
  assert.equal(hiFor(false), undefined);
  assert.equal(hiFor('yes'), undefined);
  assert.equal(hiFor(true, laterBatch.replace('Ear discharge.', 'Ear discharge or fever.')), undefined);
});

test('Hindi file: every entry is complete and unique', () => {
  const entries = JSON.parse(fs.readFileSync(new URL('../data/health_cards_hi.json', import.meta.url), 'utf8'));
  assert.equal(new Set(entries.map((e) => e.sourceHash)).size, entries.length);
  for (const e of entries) {
    assert.equal(typeof e.approved, 'boolean', e.card);
    for (const f of ['title', 'quickAnswer', 'emergency', 'urgent', 'safeSteps', 'avoid']) assert.match(e.hi[f] || '', /[ऀ-ॿ]/, `${e.card} ${f}`);
    assert.doesNotMatch(JSON.stringify(e.hi), /ट्राइएज|triage/i);
  }
});

test('PDF text: a word stored in pieces stays whole, real gaps stay spaces', () => {
  const piece = (str, x, width) => ({ str, width, transform: [10, 0, 0, 10, x, 700] });
  const read = (...items) => reconstructPageLines(items);
  assert.equal(read(piece('Warning signs — emer', 0, 100), piece('gency', 100.2, 25)), 'Warning signs — emergency');
  assert.equal(read(piece('fever', 0, 25), piece('and', 27.8, 15)), 'fever and');
  assert.equal(read(piece('Column B', 200, 40), piece('Column A', 0, 40)), 'Column A Column B');
  assert.equal(read(piece('no', 0, 0), piece('width', 10, 0)), 'no width');
});

test('Admin summary: ready cards, incomplete cards, plain questions, index rows', () => {
  assert.deepEqual(summarizeHealthCards(laterBatch), { ready: 2, incomplete: [] });
  assert.deepEqual(summarizeHealthCards('022 | Ear pain\n2. Quick answer\nY'), { ready: 0, incomplete: ['022 Ear pain'] });
  assert.deepEqual(summarizeHealthCards('Q: Knee pain?\nA: Rest.'), { ready: 0, incomplete: [] });
  assert.deepEqual(summarizeHealthCards('001 | Fever\n002 | Cough'), { ready: 0, incomplete: [] });
  assert.deepEqual(summarizeHealthCards(null), { ready: 0, incomplete: [] });
});

test('Document text is loaded once, and again as soon as the approved documents change', async () => {
  const originalQuery = pool.query;
  let approved = [{ id: 'a', category: null, text_hash: '1', extracted_text: laterBatch }];
  let textLoads = 0;
  pool.query = async (q) => {
    if (q.includes('clinical_categories')) return [[]];
    if (q.includes('MD5(')) return [approved.map(({ extracted_text, ...row }) => row)];
    textLoads += 1;
    return [approved];
  };
  const titles = async (id) => (await getHealthCards(id)).cards.map((c) => c.title);
  try {
    assert.deepEqual(await titles('parenting'), ['Toddler has ear pain']);
    assert.deepEqual(await titles('womens-health'), ['Pregnant woman has itching']);
    assert.equal(textLoads, 1);
    approved = [{ ...approved[0], text_hash: '2', extracted_text: laterBatch.replace('Toddler has ear pain\nAge', 'Toddler has sore ear\nAge') }];
    assert.deepEqual(await titles('parenting'), ['Toddler has sore ear']);
    approved = [];
    assert.deepEqual(await titles('parenting'), []);
    assert.equal(textLoads, 3);
  } finally {
    pool.query = originalQuery;
  }
});

test('Route: approved documents only, empty for unknown category, 500 on database failure', async () => {
  const app = express().use('/api/health-cards', healthCardsRouter);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/health-cards`;
  const originalQuery = pool.query;
  try {
    let sql = '';
    pool.query = async (q) => {
      if (q.includes('clinical_categories')) return [[]];
      sql = q;
      return [[{ extracted_text: laterBatch }]];
    };
    const ok = await fetch(`${base}?category=parenting`);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).cards.length, 1);
    assert.match(sql, /approval_status = 'approved'/);
    assert.match(sql, /ingestion_status = 'extracted'/);
    assert.deepEqual((await (await fetch(`${base}?category=nope`)).json()).cards, []);
    assert.equal((await fetch(base)).status, 400);
    pool.query = async () => { throw new Error('secret db detail'); };
    const failed = await fetch(`${base}?category=parenting`);
    assert.equal(failed.status, 500);
    assert.doesNotMatch(await failed.text(), /secret db detail/);
  } finally {
    pool.query = originalQuery;
    server.close();
    await pool.end();
  }
});
