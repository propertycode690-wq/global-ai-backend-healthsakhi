import crypto from 'node:crypto';
import { normalizePdfArtifacts, chunkTextWithPages } from './pdfService.js';

/**
 * Header patterns observed in GlobalHealthAI / Health Orbit Pro clinical card batches:
 *  1) "001 | Newborn is not feeding well"
 *  2) "Card 001 — Restricted physician library (20 insights)" / "Card 001 | Title" / "## Card 001: Title"
 *  3) "CARD-001 | Title" / "H-001 | Title"
 */
const CARD_HEADER_REGEX = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:(Card|CARD|H)[-\s]+(\d{1,4})\s*[|\-–—:]\s*(.+?)|(\d{3})\s*\|\s*(.+?))(?:\*\*)?\s*$/i;
const PAGE_MARKER_REGEX = /^\s*(?:\[\s*Page\s+(\d+)\s*\]|---\s*Page\s+(\d+)\s*---)\s*$/i;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeCardId(numStr) {
  const digits = String(numStr || '').trim();
  const padded = digits.length < 3 ? digits.padStart(3, '0') : digits;
  return `CARD-${padded}`;
}

function extractSection(blockText, sectionPatterns) {
  const lines = blockText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    for (const pattern of sectionPatterns) {
      const m = line.match(pattern);
      if (m) {
        const inline = (m[1] || '').trim();
        const collected = inline ? [inline] : [];
        // Collect continuation lines until next numbered section or blank-line boundary
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j].trim();
          if (!next) break;
          if (/^\d{1,2}\.\s+[A-Z]/.test(next) || /^Warning signs\s*[—\-:]/i.test(next) || /^Physician-only review/i.test(next) || /^Index priority:/i.test(next)) {
            break;
          }
          collected.push(next);
        }
        return collected.join(' ').trim();
      }
    }
  }
  return '';
}

function extractAllSections(blockText, sectionPatterns) {
  const lines = blockText.split('\n');
  const results = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    for (const pattern of sectionPatterns) {
      const m = line.match(pattern);
      if (m) {
        const inline = (m[1] || '').trim();
        if (inline) results.push(inline);
        break;
      }
    }
  }
  return results;
}

function extractSymptoms(blockText) {
  const symptomsLine = extractSection(blockText, [
    /^12\.\s*My Symptoms[^:]*:\s*(.*)$/i,
    /^Symptoms?\s*:\s*(.*)$/i,
  ]);
  if (!symptomsLine) return [];

  // Checkbox format: "□ Feeds less than usual □ Cannot latch ..."
  if (symptomsLine.includes('□')) {
    return symptomsLine
      .split('□')
      .map((s) => s.replace(/Unchecked\s*=.*$/i, '').replace(/Record exact.*$/i, '').trim().replace(/[.;]+$/, ''))
      .filter((s) => s.length > 0);
  }

  return symptomsLine
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function extractRedFlags(blockText) {
  const emergencyBlocks = extractAllSections(blockText, [
    /^5\.\s*Warning signs\s*(?:—|-)?\s*emergency[^:]*:\s*(.*)$/i,
    /^5\.\s*Warning signs[^:]*:\s*(.*)$/i,
    /^Warning signs\s*(?:—|-)?\s*urgent[^:]*:\s*(.*)$/i,
    /^Warning signs\s*(?:—|-)?\s*prompt[^:]*:\s*(.*)$/i,
    /^Red\s*Flags?\s*:\s*(.*)$/i,
  ]);

  const flags = [];
  for (const raw of emergencyBlocks) {
    const parts = raw
      .split(/[;•]/)
      .map((p) => p.trim().replace(/\.$/, ''))
      .filter((p) => p.length > 0);
    flags.push(...parts);
  }
  return flags;
}

function extractCategory(blockText, fallbackCategory = null) {
  const line = blockText
    .split('\n')
    .find((l) => /Population:|Category:|System Category:/i.test(l));
  if (line) {
    const popMatch = line.match(/(?:Population|Category|System Category)\s*:\s*([^|\n]+)/i);
    if (popMatch && popMatch[1]) {
      return popMatch[1].trim();
    }
  }
  return fallbackCategory || null;
}

/**
 * Parse individual clinical cards from Markdown/text document batches.
 * Preserves all content (preamble, cards, duplicates, incomplete cards) without discarding data
 * or inventing missing metadata/page numbers.
 */
export function parseClinicalCards(rawText, options = {}) {
  const {
    sourceDocument = null,
    documentId = null,
    category: defaultCategory = null,
    pageNumber: defaultPageNumber = null,
    chunking = {},
  } = options;

  const warnings = [];
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    warnings.push('Empty or non-string document text provided.');
    return {
      sourceDocument,
      documentId,
      totalCardsDetected: 0,
      validCardsCount: 0,
      incompleteCardsCount: 0,
      duplicateIds: [],
      malformedBlocks: [],
      cards: [],
      chunks: [],
      warnings,
    };
  }

  const normalizedText = normalizePdfArtifacts(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalizedText.split('\n');

  let currentPage = Number.isInteger(defaultPageNumber) && defaultPageNumber > 0 ? defaultPageNumber : null;
  const preambleLines = [];
  const preamblePageBuckets = [];
  let currentPreambleBucket = { pageNumber: currentPage, lines: [] };
  const rawBlocks = [];
  let activeBlock = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];

    const pageMatch = line.match(PAGE_MARKER_REGEX);
    if (pageMatch) {
      const parsedPage = Number(pageMatch[1] || pageMatch[2]);
      if (Number.isInteger(parsedPage) && parsedPage > 0) {
        if (currentPreambleBucket.lines.length > 0) {
          preamblePageBuckets.push({
            pageNumber: currentPreambleBucket.pageNumber,
            text: currentPreambleBucket.lines.join('\n').trim(),
          });
        }
        currentPage = parsedPage;
        currentPreambleBucket = { pageNumber: currentPage, lines: [] };
        if (activeBlock) {
          activeBlock.pageEnd = parsedPage;
        }
      }
      continue;
    }

    const headerMatch = line.match(CARD_HEADER_REGEX);
    if (headerMatch) {
      if (activeBlock) {
        rawBlocks.push(activeBlock);
      }
      const rawCardNumber = (headerMatch[2] || headerMatch[4] || '').trim();
      const title = (headerMatch[3] || headerMatch[5] || '').trim();
      activeBlock = {
        rawCardNumber,
        cardId: normalizeCardId(rawCardNumber),
        title,
        startLine: idx + 1,
        pageNumber: currentPage,
        pageEnd: currentPage,
        lines: [line],
      };
    } else if (activeBlock) {
      activeBlock.lines.push(line);
    } else {
      preambleLines.push(line);
      currentPreambleBucket.lines.push(line);
    }
  }

  if (currentPreambleBucket.lines.length > 0) {
    preamblePageBuckets.push({
      pageNumber: currentPreambleBucket.pageNumber,
      text: currentPreambleBucket.lines.join('\n').trim(),
    });
  }

  if (activeBlock) {
    rawBlocks.push(activeBlock);
  }

  // Secondary pass for tabular / inline numbered clinical entries (e.g., "001 General ... RED FLAG: ...")
  // Only runs when line-based card headers matched 0 cards so existing TXT batches remain 100% untouched.
  const tabularBlocks = [];
  const remainingPreambleBuckets = [];
  if (rawBlocks.length === 0 && preamblePageBuckets.length > 0) {
    const TABULAR_ENTRY_SPLIT = /(?:^|\s)(?=\d{3}\s+[A-Z][A-Za-z &/\-]{2,50}\s+)/g;
    const TABULAR_ENTRY_MATCH = /^(\d{3})\s+([A-Z][A-Za-z &/\-]{2,50}?)\s+(.+)$/s;
    for (const bucket of preamblePageBuckets) {
      const flat = bucket.text.replace(/\n+/g, ' ').trim();
      const parts = flat.split(TABULAR_ENTRY_SPLIT).map((s) => s.trim()).filter(Boolean);
      const nonCardParts = [];
      for (const part of parts) {
        const m = part.match(TABULAR_ENTRY_MATCH);
        const hasClinicalFlag = /\b(?:RED\s*FLAG|EMERGENCY|URGENT|CAUTION)\s*:/i.test(part);
        if (m && hasClinicalFlag && m[3].length >= 20) {
          const rawNum = m[1];
          const domain = m[2].trim();
          const body = m[3].trim();
          const flagMatch = body.match(/\b(RED\s*FLAG|EMERGENCY|URGENT|CAUTION)\s*:\s*(.+)$/i);
          const symptomsPart = flagMatch ? body.slice(0, flagMatch.index).trim() : body;
          const flagText = flagMatch ? flagMatch[2].trim() : '';
          tabularBlocks.push({
            rawCardNumber: rawNum,
            cardId: normalizeCardId(rawNum),
            title: symptomsPart.slice(0, 120) || `${domain} Entry ${rawNum}`,
            category: domain,
            symptoms: symptomsPart ? symptomsPart.split(/\s*\+\s*|;/).map((s) => s.trim()).filter(Boolean) : [],
            quickAnswer: flagText || body,
            redFlags: flagText ? [flagText] : [],
            pageNumber: bucket.pageNumber,
            pageEnd: bucket.pageNumber,
            content: part,
          });
        } else {
          nonCardParts.push(part);
        }
      }
      if (nonCardParts.length > 0) {
        remainingPreambleBuckets.push({
          pageNumber: bucket.pageNumber,
          text: nonCardParts.join('\n').trim(),
        });
      }
    }
  }

  const effectivePreambleBuckets = tabularBlocks.length > 0 ? remainingPreambleBuckets : preamblePageBuckets;
  const chunks = [];
  const malformedBlocks = [];
  let chunkIndex = 0;

  const preambleText = effectivePreambleBuckets.map((b) => b.text).join('\n\n').trim() ||
    (tabularBlocks.length === 0 ? preambleLines.join('\n').trim() : '');
  if (preambleText.length > 0) {
    const isLargeOrMultiPage =
      (rawBlocks.length === 0 && tabularBlocks.length === 0 && (preambleText.length > (chunking.chunkSize ?? 1800) || effectivePreambleBuckets.length > 1)) ||
      preambleText.length > 12000;
    if (!isLargeOrMultiPage) {
      const firstPage = effectivePreambleBuckets.find((b) => b.pageNumber !== null)?.pageNumber ?? currentPage;
      chunks.push({
        chunkId: `${documentId || 'doc'}::PREAMBLE::0`,
        chunkIndex: chunkIndex++,
        chunkType: rawBlocks.length === 0 && tabularBlocks.length === 0 ? 'unstructured_fallback' : 'batch_preamble',
        cardId: null,
        rawCardNumber: null,
        title: rawBlocks.length === 0 && tabularBlocks.length === 0 ? (sourceDocument || 'Document Content') : 'Batch Rules & Preamble',
        category: defaultCategory || null,
        symptoms: [],
        quickAnswer: '',
        redFlags: [],
        sourceDocument,
        pageNumber: firstPage,
        pageStart: firstPage,
        pageEnd: firstPage,
        content: preambleText,
        contentSha256: sha256(preambleText),
        isDuplicateId: false,
        isIncomplete: false,
        missingFields: [],
      });
    } else {
      const pagedSlices = chunkTextWithPages(effectivePreambleBuckets, preambleText, chunking);
      for (const slice of pagedSlices) {
        const idxNow = chunkIndex++;
        chunks.push({
          chunkId: `${documentId || 'doc'}::CHUNK::${idxNow}`,
          chunkIndex: idxNow,
          chunkType: rawBlocks.length === 0 ? 'unstructured_fallback' : 'batch_preamble',
          cardId: null,
          rawCardNumber: null,
          title: sourceDocument || 'Document Content',
          category: defaultCategory || null,
          symptoms: [],
          quickAnswer: '',
          redFlags: [],
          sourceDocument,
          pageNumber: slice.pageStart,
          pageStart: slice.pageStart,
          pageEnd: slice.pageEnd,
          content: slice.content,
          contentSha256: sha256(slice.content),
          isDuplicateId: false,
          isIncomplete: false,
          missingFields: [],
        });
      }
    }
  }

  // Count occurrences of each cardId to detect duplicates deterministically
  const allCardBlocks = rawBlocks.length > 0 ? rawBlocks : tabularBlocks;
  const idCounts = new Map();
  for (const blk of allCardBlocks) {
    idCounts.set(blk.cardId, (idCounts.get(blk.cardId) || 0) + 1);
  }

  const occurrenceTracker = new Map();
  const cards = [];
  let validCardsCount = 0;
  let incompleteCardsCount = 0;

  for (const blk of allCardBlocks) {
    const occ = (occurrenceTracker.get(blk.cardId) || 0) + 1;
    occurrenceTracker.set(blk.cardId, occ);

    const content = blk.lines ? blk.lines.join('\n').trim() : String(blk.content || '').trim();
    const isDuplicateId = (idCounts.get(blk.cardId) || 0) > 1;

    const quickAnswer = blk.quickAnswer !== undefined
      ? blk.quickAnswer
      : extractSection(content, [
        /^2\.\s*Quick answer\s*:\s*(.*)$/i,
        /^Quick answer\s*:\s*(.*)$/i,
      ]);
    const symptoms = blk.symptoms !== undefined ? blk.symptoms : extractSymptoms(content);
    const redFlags = blk.redFlags !== undefined ? blk.redFlags : extractRedFlags(content);
    const category = blk.category !== undefined ? blk.category : extractCategory(content, defaultCategory);

    const missingFields = [];
    if (!blk.title) missingFields.push('title');
    if (!category) missingFields.push('category');
    if (!quickAnswer) missingFields.push('quickAnswer');
    if (symptoms.length === 0) missingFields.push('symptoms');
    if (redFlags.length === 0) missingFields.push('redFlags');
    if (!sourceDocument) missingFields.push('sourceDocument');
    if (blk.pageNumber === null) missingFields.push('pageNumber');

    // A card is clinically incomplete if core triage fields are missing
    const isIncomplete = !blk.title || !quickAnswer || redFlags.length === 0;
    if (isIncomplete) {
      incompleteCardsCount++;
      malformedBlocks.push({
        cardId: blk.cardId,
        title: blk.title || null,
        startLine: blk.startLine,
        reason: 'Missing core clinical card fields (title, quickAnswer, or redFlags).',
        missingFields,
      });
    } else {
      validCardsCount++;
    }

    const parsedCard = {
      chunkId: `${documentId || 'doc'}::${blk.cardId}::${occ}`,
      chunkIndex: chunkIndex++,
      chunkType: 'clinical_card',
      cardId: blk.cardId,
      rawCardNumber: blk.rawCardNumber,
      title: blk.title,
      category,
      symptoms,
      quickAnswer,
      redFlags,
      sourceDocument,
      pageNumber: blk.pageNumber,
      pageStart: blk.pageNumber,
      pageEnd: blk.pageEnd ?? blk.pageNumber,
      content,
      contentSha256: sha256(content),
      isDuplicateId,
      isIncomplete,
      parsingStatus: isIncomplete ? 'incomplete' : 'complete',
      missingFields,
    };

    cards.push(parsedCard);
    chunks.push(parsedCard);
  }

  const duplicateIds = [];
  for (const [cardId, count] of idCounts.entries()) {
    if (count > 1) {
      duplicateIds.push({
        cardId,
        occurrences: count,
        titles: cards.filter((c) => c.cardId === cardId).map((c) => c.title),
      });
    }
  }

  if (duplicateIds.length > 0) {
    warnings.push(`Detected ${duplicateIds.length} duplicate card ID(s); all occurrences preserved with unique chunkIds.`);
  }
  if (incompleteCardsCount > 0) {
    warnings.push(`Detected ${incompleteCardsCount} incomplete/supplemental card block(s); preserved without discarding.`);
  }

  return {
    sourceDocument,
    documentId,
    totalCardsDetected: cards.length,
    validCardsCount,
    incompleteCardsCount,
    duplicateIds,
    malformedBlocks,
    cards,
    chunks,
    warnings,
  };
}
