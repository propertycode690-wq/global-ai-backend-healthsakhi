import fs from 'node:fs';
import pdfParse from 'pdf-parse';

/**
 * Normalizes common PDF ligature & spacing artifacts (e.g. "Speci fi c" -> "Specific",
 * "fl uctuant" -> "fluctuant", "de fi ciency" -> "deficiency") without altering clinical meaning.
 */
export function normalizePdfArtifacts(text = '') {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/\uFB00/g, 'ff')
    .replace(/\uFB01/g, 'fi')
    .replace(/\uFB02/g, 'fl')
    .replace(/\uFB03/g, 'ffi')
    .replace(/\uFB04/g, 'ffl')
    // Join split internal ligatures only for common bound prefixes (avoids merging "with fi rst" or "red fl ags")
    .replace(/\b(speci|de|re|in|noti|identi|modi|veri|classi|signi|uni|con|dif|suf|ef|af|pro|per|super|anti|hyper|hypo|trans|sub|pre|post)\s+(fi|fl|ffi|ffl)\s+([a-z]{1,})\b/gi, '$1$2$3')
    // Join split word-initial ligatures: "fi rst", "fl uctuant", "fl uid", "fl ags"
    .replace(/\b(fi|fl|ffi|ffl)\s+([a-z]{2,})\b/g, '$1$2');
}

/**
 * Joins the text pieces of one line. PDFs often store a word in several pieces to adjust
 * letter spacing, so a space is added only where the page really shows a gap.
 */
function joinLinePieces(pieces) {
  let text = '';
  let previous = null;
  for (const piece of [...pieces].sort((a, b) => a.x - b.x)) {
    if (previous) {
      const gap = (piece.x - previous.x - previous.width) / piece.size;
      const isSameWord = previous.width > 0 && piece.size > 0 && gap > -0.3 && gap < 0.1;
      if (!isSameWord) text += ' ';
    }
    text += piece.str;
    previous = piece;
  }
  return text.replace(/[ \t]+/g, ' ').trim();
}

/**
 * Reconstructs lines from pdf.js textContent items using Y/X coordinates
 * so table rows, headings, and numbered entries keep their line boundaries.
 */
export function reconstructPageLines(items = []) {
  if (!Array.isArray(items) || items.length === 0) return '';

  const lines = [];
  let currentLine = [];
  let currentY = null;

  for (const item of items) {
    const str = item?.str ?? '';
    if (!str) continue;
    const y = Array.isArray(item.transform) ? item.transform[5] : null;
    const x = Array.isArray(item.transform) ? item.transform[4] : 0;

    if (currentY !== null && y !== null && Math.abs(y - currentY) > 2.5) {
      if (currentLine.length > 0) {
        lines.push(joinLinePieces(currentLine));
        currentLine = [];
      }
    }
    currentY = y ?? currentY;
    const size = Array.isArray(item.transform) ? Math.hypot(item.transform[2], item.transform[3]) : 0;
    currentLine.push({ x, str, size, width: item.width || 0 });
  }

  if (currentLine.length > 0) {
    lines.push(joinLinePieces(currentLine));
  }

  return normalizePdfArtifacts(lines.filter(Boolean).join('\n'));
}

/**
 * Extracts page-by-page text from a PDF file or Buffer using pdf-parse's pagerender hook.
 * Preserves [Page N] boundaries and line breaks without inventing page numbers.
 */
export async function extractTextFromPDF(source) {
  try {
    let dataBuffer;
    if (Buffer.isBuffer(source)) {
      dataBuffer = source;
    } else if (typeof source === 'string') {
      dataBuffer = fs.readFileSync(source);
    } else {
      throw new Error('Invalid source provided for PDF extraction.');
    }

    const pages = [];
    const options = {
      pagerender: async (pageData) => {
        const textContent = await pageData.getTextContent();
        const pageText = reconstructPageLines(textContent.items || []);
        const pageNum = pages.length + 1;
        pages.push({ pageNumber: pageNum, text: pageText });
        return `\n[Page ${pageNum}]\n${pageText}\n`;
      },
    };

    const data = await pdfParse(dataBuffer, options);
    const cleanedText = normalizePdfArtifacts(data.text || '')
      .replace(/\r\n/g, '\n')
      .replace(/\t/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const nonEmptyPages = pages.filter((p) => p.text.length > 0);
    const numPages = data.numpages || pages.length || 1;
    const isScannedLikely = numPages > 0 && nonEmptyPages.length === 0;

    return {
      text: cleanedText,
      pages,
      numPages,
      isScannedLikely,
      info: data.info || {},
    };
  } catch (error) {
    console.error('[PDF Service] Error parsing PDF:', error.message);
    throw new Error(`Failed to parse PDF document: ${error.message}`);
  }
}

/**
 * Optional OCR interface for scanned PDFs.
 * Requires explicit OCR_API_URL (+ optional OCR_API_KEY); fails explicitly when unconfigured.
 */
export async function extractTextWithOcrIfNeeded(filePath, pdfResult) {
  if (!pdfResult?.isScannedLikely) {
    return { usedOcr: false, ...pdfResult };
  }

  const ocrUrl = process.env.OCR_API_URL && process.env.OCR_API_URL.trim();
  if (!ocrUrl) {
    return {
      usedOcr: false,
      ocrError: 'Scanned PDF detected (no selectable text), and no OCR provider (OCR_API_URL) is configured.',
      ...pdfResult,
    };
  }

  try {
    const fileBuffer = fs.readFileSync(filePath);
    const headers = { 'Content-Type': 'application/pdf' };
    if (process.env.OCR_API_KEY) {
      headers.Authorization = `Bearer ${process.env.OCR_API_KEY.trim()}`;
    }
    const res = await fetch(ocrUrl, { method: 'POST', headers, body: fileBuffer });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.text) {
      throw new Error(data?.error || `OCR provider returned HTTP ${res.status}`);
    }
    return {
      usedOcr: true,
      text: normalizePdfArtifacts(String(data.text).trim()),
      pages: Array.isArray(data.pages)
        ? data.pages.map((p) => ({
          pageNumber: p.pageNumber,
          text: normalizePdfArtifacts(String(p.text || '')),
        }))
        : [],
      numPages: pdfResult.numPages,
      isScannedLikely: false,
      info: pdfResult.info,
    };
  } catch (err) {
    return {
      usedOcr: false,
      ocrError: `OCR extraction failed: ${err.message}`,
      ...pdfResult,
    };
  }
}

/**
 * Splits unstructured text into overlapping chunks with configurable size & overlap.
 */
export function chunkText(
  text,
  chunkSize = Number(process.env.RAG_CHUNK_SIZE) || 1500,
  overlap = Number(process.env.RAG_CHUNK_OVERLAP) || 200
) {
  if (!text || typeof text !== 'string') return [];
  const safeSize = Math.max(200, Math.min(chunkSize, 16000));
  const safeOverlap = Math.max(0, Math.min(overlap, Math.floor(safeSize / 2)));
  const chunks = [];
  let startIndex = 0;

  while (startIndex < text.length) {
    let endIndex = Math.min(startIndex + safeSize, text.length);
    if (endIndex < text.length) {
      // Prefer breaking on newline or whitespace near the end of the window
      const nlBreak = text.lastIndexOf('\n', endIndex);
      const spBreak = text.lastIndexOf(' ', endIndex);
      const breakAt = nlBreak > startIndex + safeSize * 0.6
        ? nlBreak
        : (spBreak > startIndex + safeSize * 0.6 ? spBreak : endIndex);
      endIndex = breakAt;
    }

    const chunk = text.slice(startIndex, endIndex).trim();
    if (chunk) chunks.push(chunk);

    if (endIndex >= text.length) break;
    startIndex = Math.max(startIndex + 1, endIndex - safeOverlap);
  }

  return chunks;
}

/**
 * Splits text into page-aware chunks so every unstructured chunk retains accurate page_start/page_end.
 */
export function chunkTextWithPages(pages = [], fallbackText = '', options = {}) {
  const chunkSize = options.chunkSize || Number(process.env.RAG_CHUNK_SIZE) || 1500;
  const overlap = options.overlap ?? (Number(process.env.RAG_CHUNK_OVERLAP) || 200);

  if (Array.isArray(pages) && pages.length > 0) {
    const out = [];
    for (const p of pages) {
      const pNum = Number.isInteger(p?.pageNumber) ? p.pageNumber : null;
      const pText = normalizePdfArtifacts(String(p?.text || '')).trim();
      if (!pText) continue;
      const slices = chunkText(pText, chunkSize, overlap);
      for (const content of slices) {
        out.push({
          content,
          pageStart: pNum,
          pageEnd: pNum,
        });
      }
    }
    if (out.length > 0) return out;
  }

  // Fallback: split by embedded [Page N] markers if present
  const text = normalizePdfArtifacts(String(fallbackText || '')).trim();
  if (!text) return [];

  const pageSections = [];
  const markerRegex = /\[Page\s+(\d+)\]/gi;
  let match;
  let lastIdx = 0;
  let currentPage = null;

  while ((match = markerRegex.exec(text)) !== null) {
    const segment = text.slice(lastIdx, match.index).trim();
    if (segment) {
      pageSections.push({ pageNumber: currentPage, text: segment });
    }
    currentPage = Number(match[1]) || currentPage;
    lastIdx = match.index + match[0].length;
  }
  const tail = text.slice(lastIdx).trim();
  if (tail) {
    pageSections.push({ pageNumber: currentPage, text: tail });
  }

  if (pageSections.length > 0) {
    const out = [];
    for (const sec of pageSections) {
      for (const content of chunkText(sec.text, chunkSize, overlap)) {
        out.push({
          content,
          pageStart: sec.pageNumber,
          pageEnd: sec.pageNumber,
        });
      }
    }
    return out;
  }

  return chunkText(text, chunkSize, overlap).map((content) => ({
    content,
    pageStart: null,
    pageEnd: null,
  }));
}
