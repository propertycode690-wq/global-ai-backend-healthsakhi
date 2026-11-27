import fs from 'fs';
import pdfParse from 'pdf-parse';

/**
 * Extracts clean plain text from a PDF file or Buffer
 * @param {string|Buffer} source - File path string or Buffer of the PDF
 * @returns {Promise<{ text: string, numPages: number, info: any }>}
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

    const data = await pdfParse(dataBuffer);

    // Normalize whitespace and remove repeated blank lines
    const cleanedText = (data.text || '')
      .replace(/\r\n/g, '\n')
      .replace(/\t/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return {
      text: cleanedText,
      numPages: data.numpages || 1,
      info: data.info || {},
    };
  } catch (error) {
    console.error('[PDF Service] Error parsing PDF:', error.message);
    throw new Error(`Failed to parse PDF document: ${error.message}`);
  }
}

/**
 * Splits text into manageable chunks with overlap for retrieval
 * @param {string} text - The full extracted text
 * @param {number} chunkSize - Number of characters per chunk
 * @param {number} overlap - Overlapping character count
 * @returns {Array<string>}
 */
export function chunkText(text, chunkSize = 1500, overlap = 200) {
  if (!text || typeof text !== 'string') return [];
  const chunks = [];
  let startIndex = 0;

  while (startIndex < text.length) {
    let endIndex = startIndex + chunkSize;
    if (endIndex > text.length) endIndex = text.length;

    const chunk = text.slice(startIndex, endIndex).trim();
    if (chunk) chunks.push(chunk);

    if (endIndex >= text.length) break;
    startIndex += (chunkSize - overlap);
  }

  return chunks;
}
