import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import mammoth from 'mammoth';
import { extractTextFromPDF, chunkText } from '../services/pdfService.js';
import { saveDocument, getAllDocuments } from '../services/documentStore.js';

const router = express.Router();

// Ensure upload directory exists
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Multer storage configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, `${uniqueSuffix}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB cap
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf', '.txt', '.docx'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext) || file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Only .pdf, .docx, and .txt files are allowed.'));
    }
  },
});

/**
 * POST /api/documents/upload
 * Uploads document, extracts text using pdf-parse, chunks it, and saves to global_db
 */
router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded.' });
    }

    const {
      title = req.file.originalname,
      category = 'General Health',
      sourceType = 'PDF Document',
    } = req.body;

    const filePath = req.file.path;
    const fileName = req.file.originalname;
    const fileSizeMB = (req.file.size / (1024 * 1024)).toFixed(2) + ' MB';
    const docId = 'doc-' + Date.now();

    let extractedText = '';
    const ext = path.extname(fileName).toLowerCase();

    if (ext === '.pdf') {
      const pdfData = await extractTextFromPDF(filePath);
      extractedText = pdfData.text;
    } else if (ext === '.docx') {
      const docxResult = await mammoth.extractRawText({ path: filePath });
      extractedText = docxResult.value || '';
    } else if (ext === '.txt') {
      extractedText = fs.readFileSync(filePath, 'utf-8');
    } else {
      extractedText = `[Uploaded document: ${fileName}]`;
    }

    if (!extractedText.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Could not extract text from document. Ensure PDF contains selectable text (not scanned images).',
      });
    }

    const chunks = chunkText(extractedText);

    // 1. Auto-save as Markdown (.md) file in backend/data/faqs (Matching user's exact architecture)
    const faqsDir = path.resolve(process.cwd(), 'data', 'faqs');
    if (!fs.existsSync(faqsDir)) {
      fs.mkdirSync(faqsDir, { recursive: true });
    }

    const cleanSafeName = title.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_{2,}/g, '_');
    const mdFileName = `${cleanSafeName}_Customer_Support_FAQ.md`;
    const mdFilePath = path.join(faqsDir, mdFileName);
    fs.writeFileSync(mdFilePath, `# ${title.toUpperCase()} FAQ\n\n${extractedText}`, 'utf-8');
    console.log(`[Document Route] Saved Markdown FAQ file: ${mdFilePath}`);

    // 2. Save to global_db.documents and in-memory cache
    await saveDocument({
      id: docId,
      title,
      category,
      sourceType,
      fileName: mdFileName,
      filePath: mdFilePath,
      fileSize: fileSizeMB,
      extractedText,
      chunksCount: chunks.length,
    });

    console.log(`[Document Route] Indexed "${title}" with ${chunks.length} chunks.`);

    return res.json({
      success: true,
      message: 'Document successfully parsed and indexed into global_db.',
      document: {
        id: docId,
        title,
        category,
        sourceType,
        fileName,
        fileSize: fileSizeMB,
        chunksCount: chunks.length,
        extractedTextSample: extractedText.substring(0, 400),
      },
    });
  } catch (error) {
    console.error('[Document Route] Upload error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to process document upload.',
    });
  }
});

/**
 * GET /api/documents
 * List all documents indexed in global_db
 */
router.get('/', async (req, res) => {
  try {
    const docs = await getAllDocuments();
    return res.json({ success: true, count: docs.length, documents: docs });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
