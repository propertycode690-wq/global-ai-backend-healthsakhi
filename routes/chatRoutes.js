import express from 'express';
import multer from 'multer';
import os from 'os';
import path from 'path';
import fs from 'fs';
import mammoth from 'mammoth';
import { callOpenAI } from '../services/openaiService.js';
import { retrieveGroundedContext } from '../services/documentStore.js';
import { extractConversationState, buildConversationGuidancePrompt } from '../services/conversationState.js';
import { extractTextFromPDF, extractTextWithOcrIfNeeded } from '../services/pdfService.js';
import { getAdminSettings } from './platformRoutes.js';
import { matchesPublishedEmergency } from '../services/settingsService.js';
import { reportAiHealth } from '../services/activityService.js';
import { pool } from '../config/db.js';

const router = express.Router();

const MAX_MESSAGE_CHARS = 2000;
const MAX_RAG_CONTEXT_CHARS = 6000;
const CHAT_CACHE_TTL_MS = 5 * 60 * 1000;
const CHAT_CACHE_MAX_ENTRIES = 100;
const chatResponseCache = new Map();
const CHAT_RATE_WINDOW_MS = 60 * 1000;
const CHAT_RATE_MAX = 30;
const chatRateBuckets = new Map();

function checkChatRateLimit(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const entry = chatRateBuckets.get(key);
  if (!entry || now - entry.windowStart >= CHAT_RATE_WINDOW_MS) {
    chatRateBuckets.set(key, { count: 1, windowStart: now });
    return { allowed: true, retryAfter: 0 };
  }
  if (entry.count >= CHAT_RATE_MAX) {
    const retryAfter = Math.max(1, Math.ceil((CHAT_RATE_WINDOW_MS - (now - entry.windowStart)) / 1000));
    return { allowed: false, retryAfter };
  }
  entry.count += 1;
  return { allowed: true, retryAfter: 0 };
}

const EMERGENCY_TRIGGERS = [
  'crushing chest pain',
  'chest pain radiating',
  'pain in left arm and chest',
  'chest tightness on exertion',
  'difficulty breathing',
  'severe breathlessness',
  'lips turning blue',
  'sudden weakness on one side',
  'slurred speech',
  'facial drooping',
  'coughing up blood',
  'unconscious',
  'suicidal',
  'self-harm',
];

/** Built-in warning signs are always on; keywords an admin published in Emergency Rules add to them. */
function detectEmergency(text, adminSettings) {
  if (!text) return false;
  const q = text.toLowerCase();
  return EMERGENCY_TRIGGERS.some(trigger => q.includes(trigger)) || matchesPublishedEmergency(text, adminSettings);
}

const STRICT_DOCUMENT_SYSTEM_PROMPT = `You are Dr. Pratap Madhukar, an experienced, compassionate family physician with 38 years of clinical practice, personally consulting with a patient in your clinic.

COMMUNICATION STYLE (HUMAN DOCTOR CONSULTATION):
- Speak warmly, calmly, and naturally like a real doctor talking directly to a patient (e.g., "Let's look at this carefully together", "I can understand why this feels concerning").
- NEVER sound robotic or mention "AI", "chatbot", "retrieved chunks", "database", or "provided document context".
- Stay concise, clear, and reassuring — never overwhelm the patient with long bullet dumps.

CRITICAL RULES FOR ACCURACY AND SAFETY:
1. Base all medical facts STRICTLY on the verified clinical guidance provided below, and stay focused within the patient's selected category card.
2. If the patient's question is not covered in the verified guidance for their selected category, reply warmly in the selected language (for English: "I don't have verified clinical guidance on this specific topic in my current reference notes yet. Please consult a qualified doctor in person so they can examine you properly."). Do NOT fabricate facts, invent drug dosages, or speculate.
3. STRICT LANGUAGE RULE: You MUST reply ONLY in the Selected UI Language specified in the prompt (English, Hindi, Marathi, Gujarati, Bengali, or Arabic). Never mix languages.
4. Reference Attribution: At the end of your guidance, include the verified source reference, e.g. [Source: <Document Title>].
5. NEVER prescribe medications or give definitive disease diagnoses.
6. CONVERSATIONAL CLINICAL FLOW:
   - Answer ONLY the exact question asked, concisely and clearly in a warm physician voice.
   - STRICTLY FORBIDDEN: Do NOT dump long checklists or multiple unrelated cards.
   - Include 2-3 short, relevant clickable follow-up questions in "followUpQuestions" (in the Selected UI Language, grounded in the provided document context).
7. You MUST output a valid JSON object at the very end of your response, enclosed in triple backticks:
\`\`\`json
{
  "answered_from_pdf": true,
  "confidence_score": 90,
  "topic": null,
  "urgency": "GREEN",
  "followUpQuestions": [],
  "name": null,
  "phone": null,
  "lead_score": 0,
  "appointment_requested": false,
  "appointment_date": null,
  "appointment_type": null
}
\`\`\`
Rules for JSON:
- 'urgency' MUST NOT default to "RED" on the first general inquiry! Use "YELLOW" (needs assessment / follow-up questions) or "GREEN" (routine) initially.
- ONLY set 'urgency' to "RED" if the user explicitly confirms a critical emergency sign (e.g. measured fever ≥38°C or <36°C, cannot feed at all, floppy/unresponsive, seizure, blue colour, severe breathing difficulty, or chest pain).
- 'answered_from_pdf': boolean true if the question was answered from the documents, false if not found.
- If user provides appointment or contact details, populate them and set appointment_requested: true.
- Do NOT mention the JSON block in your friendly message.`;

/**
 * POST /api/chat
 * Handles user query with PDF document retrieval and OpenAI gpt-4o completion
 */
router.post('/chat', async (req, res) => {
  try {
    const rl = checkChatRateLimit(req.ip);
    if (!rl.allowed) {
      res.set('Retry-After', String(rl.retryAfter));
      return res.status(429).json({
        success: false,
        error: 'Too many chat requests. Please wait a moment before sending another message.',
      });
    }

    const { message, history = [], documentId = null, category = 'General', userId = null, language = 'EN' } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Field "message" is required and cannot be empty.' });
    }
    if (message.trim().length > MAX_MESSAGE_CHARS) {
      return res.status(400).json({ error: `Field "message" exceeds ${MAX_MESSAGE_CHARS} characters.` });
    }

    const trimmedMsg = message.trim();
    const adminSettings = await getAdminSettings();
    const isEmergency = detectEmergency(trimmedMsg, adminSettings);

    // Assemble safe history
    const safeHistory = Array.isArray(history)
      ? history.slice(-6).map(h => ({
        role: h.role === 'assistant' || h.role === 'model' || h.sender === 'ai' ? 'assistant' : 'user',
        content: String(h.content || h.text || h.message || '').slice(0, 1000),
      })).filter(h => h.content)
      : [];

    const conversationState = extractConversationState(trimmedMsg, safeHistory);

    // 1. Retrieve ONLY approved, extracted, relevant chunks from database (no legacy FAQ bypass)
    const configuredTopK = Number(adminSettings?.retrievalSettings?.topKChunks);
    const topK = Number.isFinite(configuredTopK) && configuredTopK >= 1 && configuredTopK <= 20 ? configuredTopK : 5;

    const searchQuery = (safeHistory.length > 0 && trimmedMsg.split(/\s+/).length <= 5)
      ? `${safeHistory[safeHistory.length - 1].content} ${trimmedMsg}`
      : trimmedMsg;
    const retrieval = await retrieveGroundedContext(searchQuery, { documentId, topK, language, category });
    const rawDocumentContext = retrieval.contextText || '';
    const documentContext = rawDocumentContext.length > MAX_RAG_CONTEXT_CHARS
      ? rawDocumentContext.slice(0, MAX_RAG_CONTEXT_CHARS)
      : rawDocumentContext;

    const canUseSafeCache = safeHistory.length === 0 && !isEmergency && Boolean(documentContext);
    const cacheKey = canUseSafeCache
      ? `${trimmedMsg.toLowerCase()}::${language || 'EN'}::${category || ''}::${documentId || ''}::${(retrieval.sources || []).join('|')}`
      : null;
    if (cacheKey && chatResponseCache.has(cacheKey)) {
      const cachedEntry = chatResponseCache.get(cacheKey);
      if (Date.now() - cachedEntry.cachedAt < CHAT_CACHE_TTL_MS) {
        return res.json({ ...cachedEntry.payload, cached: true, tokensUsed: 0 });
      }
      chatResponseCache.delete(cacheKey);
    }

    // 2. If no approved relevant source is found and no emergency trigger, return honest insufficient-information response without asking LLM to guess
    if (!documentContext && !isEmergency) {
      const langCode = String(language || 'EN').toUpperCase();
      const insufficientByLang = {
        EN: "I'm sorry, information about this topic is not available in our company-approved clinical documents right now. Please consult a qualified healthcare professional for personalized medical advice.",
        HI: 'क्षमा करें, इस विषय की जानकारी अभी हमारे स्वीकृत क्लिनिकल दस्तावेज़ों में उपलब्ध नहीं है। व्यक्तिगत चिकित्सा सलाह के लिए कृपया योग्य डॉक्टर से परामर्श लें।',
        MR: 'क्षमस्व, या विषयाची माहिती सध्या आमच्या मंजूर क्लिनिकल दस्तऐवजांमध्ये उपलब्ध नाही. वैयक्तिक वैद्यकीय सल्ल्यासाठी कृपया पात्र डॉक्टरांचा सल्ला घ्या.',
        GU: 'માફ કરશો, આ વિષયની માહિતી હાલમાં અમારા મંજૂર ક્લિનિકલ દસ્તાવેજોમાં ઉપલબ્ધ નથી. વ્યક્તિગત તબીબી સલાહ માટે કૃપા કરીને લાયકાત ધરાવતા ડૉક્ટરની સલાહ લો.',
        BN: 'দুঃখিত, এই বিষয়ে তথ্য বর্তমানে আমাদের অনুমোদিত ক্লিনিক্যাল নথিতে উপলব্ধ নেই। ব্যক্তিগত চিকিৎসা পরামর্শের জন্য অনুগ্রহ করে একজন যোগ্য চিকিৎসকের সাথে পরামর্শ করুন।',
        AR: 'عذرًا، المعلومات حول هذا الموضوع غير متوفرة حاليًا في مستنداتنا السريرية المعتمدة. يرجى استشارة طبيب مؤهل للحصول على مشورة طبية مخصصة.',
      };
      const insufficientReply = insufficientByLang[langCode] || insufficientByLang.EN;
      return res.json({
        success: true,
        replyText: insufficientReply,
        reply: insufficientReply,
        sources: [],
        sourceDetails: [],
        metadata: {
          answered_from_pdf: false,
          confidence_score: 0,
          topic: null,
          urgency: 'GREEN',
          name: null,
          phone: null,
          lead_score: 0,
          appointment_requested: false,
          appointment_date: null,
          appointment_type: null,
        },
        extractedData: {
          answered_from_pdf: false,
          confidence_score: 0,
          urgency: 'GREEN',
        },
        urgency: 'GREEN',
        tokensUsed: 0,
      });
    }

    const langCode = String(language || 'EN').toUpperCase();
    const langLabels = {
      EN: 'English ONLY (Respond strictly in pure English. NEVER use Hinglish, Hindi, or any other language.)',
      HI: 'Hindi ONLY (Respond in clear Hindi using Devanagari script.)',
      MR: 'Marathi ONLY (Respond in clear Marathi using Devanagari script.)',
      GU: 'Gujarati ONLY (Respond in clear Gujarati script.)',
      BN: 'Bengali ONLY (Respond in clear Bengali script.)',
      AR: 'Arabic ONLY (Respond in clear Modern Standard Arabic, RTL.)',
    };
    const langLabel = langLabels[langCode] || langLabels.EN;
    let dynamicSystemPrompt = STRICT_DOCUMENT_SYSTEM_PROMPT +
      `\n\n[SELECTED UI LANGUAGE]: ${langLabel}\n[SELECTED CATEGORY FOCUS]: ${category || 'General'}\n\n${buildConversationGuidancePrompt(conversationState)}`;

    const safetyCfg = adminSettings?.safetyInstructions;
    if (safetyCfg) {
      if (safetyCfg.systemPrompt && String(safetyCfg.systemPrompt).trim()) {
        dynamicSystemPrompt += `\n\n[ADMIN CLINICAL INSTRUCTIONS]\n${String(safetyCfg.systemPrompt).trim()}`;
      }
      if (safetyCfg.noDiagnosisRule) {
        dynamicSystemPrompt += '\n- ENFORCED RULE: Never provide a definitive medical diagnosis.';
      }
      if (safetyCfg.noPrescriptionRule) {
        dynamicSystemPrompt += '\n- ENFORCED RULE: Never prescribe medications or drug dosages.';
      }
      if (safetyCfg.uncertaintyDisclosure) {
        dynamicSystemPrompt += '\n- ENFORCED RULE: Explicitly disclose uncertainty when evidence is partial.';
      }
    }

    if (documentContext) {
      dynamicSystemPrompt += `\n\n[VERIFIED APPROVED DOCUMENT CONTEXT]\n${documentContext}\n`;
    }
    if (retrieval.hasConflict) {
      dynamicSystemPrompt += '\nCONFLICT DISCLOSURE RULE: Multiple approved sources matched with potentially differing guidance. Explicitly disclose the differing details and cite each source rather than silently choosing one.';
    }

    if (isEmergency) {
      dynamicSystemPrompt += '\n\nCRITICAL OVERRIDE: Emergency keywords detected. Set urgency to "RED" and urge immediate medical care (108 / 112 / 911).';
    }

    const messages = [
      { role: 'system', content: dynamicSystemPrompt },
      ...safeHistory,
      { role: 'user', content: trimmedMsg },
    ];

    // 4. Call centralized OpenAI service
    const aiStartedAt = Date.now();
    const aiResponse = await callOpenAI({
      messages,
      module: 'chat',
      userId,
    });
    reportAiHealth({ failed: !aiResponse.success, ms: Date.now() - aiStartedAt });

    if (!aiResponse.success) {
      const errMsg = aiResponse.error || 'AI provider failed to generate response.';
      const statusCode = /401|403|subscription|authentication/i.test(errMsg) ? 502 : 503;
      return res.status(statusCode).json({
        success: false,
        error: errMsg,
      });
    }

    const fullReply = aiResponse.reply || '';

    // 5. Extract JSON metadata block via Regex (matching user WhatsApp project style)
    let metadata = {
      answered_from_pdf: !!documentContext,
      confidence_score: 85,
      urgency: isEmergency ? 'RED' : 'GREEN',
    };
    let cleanReply = fullReply;

    const jsonMatch = fullReply.match(/```json\n([\s\S]*?)\n```/);
    if (jsonMatch && jsonMatch[1]) {
      try {
        metadata = JSON.parse(jsonMatch[1]);
        cleanReply = fullReply.replace(/```json\n[\s\S]*?\n```/, '').trim();
      } catch (parseErr) {
        console.warn('[Chat Route] Could not parse AI JSON block:', parseErr.message);
      }
    }

    // The model may not lower the urgency of a message that contains an emergency sign
    if (isEmergency) metadata.urgency = 'RED';

    // Validate that any CARD-XXX cited in cleanReply actually exists in retrieved sourceDetails
    const validCardIds = new Set((retrieval.sourceDetails || []).map((s) => s.cardId).filter(Boolean));
    const mentionedCards = cleanReply.match(/\bCARD-\d{3,4}\b/gi) || [];
    const unverifiedCitations = mentionedCards.filter((cid) => !validCardIds.has(cid.toUpperCase()));
    if (unverifiedCitations.length > 0) {
      metadata.unverified_citations = Array.from(new Set(unverifiedCitations));
    }

    // 6. If lead/appointment captured, save to global_db.chat_leads
    if (metadata.name || metadata.phone || metadata.appointment_requested) {
      try {
        await pool.query(
          `INSERT INTO chat_leads 
            (name, whatsapp_number, lead_score, category, priority, appointment_date, appointment_type, extracted_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            metadata.name || null,
            metadata.phone || null,
            metadata.lead_score || 0,
            category,
            metadata.urgency === 'RED' ? 'hot' : 'warm',
            metadata.appointment_date || null,
            metadata.appointment_type || null,
            JSON.stringify(metadata),
          ]
        );
      } catch (dbLeadErr) {
        console.warn('[Chat Route] Could not persist lead:', dbLeadErr.message);
      }
    }

    const followUpQuestions = Array.isArray(metadata?.followUpQuestions)
      ? metadata.followUpQuestions.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 3)
      : [];

    const responsePayload = {
      success: true,
      replyText: cleanReply,
      reply: cleanReply,
      sources: retrieval.sources || [],
      sourceDetails: retrieval.sourceDetails || [],
      followUpQuestions,
      metadata,
      extractedData: metadata,
      urgency: metadata.urgency || (isEmergency ? 'RED' : 'GREEN'),
      tokensUsed: aiResponse.usage?.total_tokens || 0,
      usage: aiResponse.usage || null,
      provider: aiResponse.provider,
      model: aiResponse.model,
    };

    if (cacheKey) {
      if (chatResponseCache.size >= CHAT_CACHE_MAX_ENTRIES) {
        const oldestKey = chatResponseCache.keys().next().value;
        chatResponseCache.delete(oldestKey);
      }
      chatResponseCache.set(cacheKey, { cachedAt: Date.now(), payload: responsePayload });
    }

    return res.json(responsePayload);
  } catch (error) {
    console.error('[Chat Route] Unhandled error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Internal server error.',
    });
  }
});

const chatAttachmentUpload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowed = ['.pdf', '.docx', '.txt', '.md', '.jpg', '.jpeg', '.png', '.webp'];
    if (allowed.includes(ext) || file.mimetype?.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported attachment format. Allowed: PDF, DOCX, TXT, MD, JPG, PNG, WebP.'));
    }
  },
});

/**
 * POST /api/chat/attachment
 * Extracts text from patient-uploaded report/document (or OCR if configured) and runs Kimi/RAG analysis.
 */
router.post('/chat/attachment', chatAttachmentUpload.single('file'), async (req, res) => {
  const tempPath = req.file?.path;
  try {
    const rl = checkChatRateLimit(req.ip);
    if (!rl.allowed) {
      res.set('Retry-After', String(rl.retryAfter));
      return res.status(429).json({ success: false, error: 'Too many requests. Please wait a moment.' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Attachment file is required.' });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    const message = String(req.body?.message || '').trim() || `Please explain this uploaded medical report (${req.file.originalname}).`;
    const language = String(req.body?.language || 'EN').trim();
    const category = String(req.body?.category || 'General').trim();
    let history = [];
    try {
      history = req.body?.history ? JSON.parse(req.body.history) : [];
    } catch {
      history = [];
    }

    let extractedText = '';
    if (ext === '.pdf') {
      const pdfData = await extractTextFromPDF(tempPath);
      const ocrChecked = await extractTextWithOcrIfNeeded(tempPath, pdfData);
      if (ocrChecked.ocrError) {
        return res.status(422).json({ success: false, error: ocrChecked.ocrError });
      }
      extractedText = ocrChecked.text || '';
    } else if (ext === '.docx') {
      const docxRes = await mammoth.extractRawText({ path: tempPath });
      extractedText = docxRes.value || '';
    } else if (ext === '.txt' || ext === '.md') {
      extractedText = fs.readFileSync(tempPath, 'utf-8');
    } else if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext) || req.file.mimetype?.startsWith('image/')) {
      const ocrUrl = (process.env.OCR_API_URL || '').trim();
      if (!ocrUrl) {
        return res.status(422).json({
          success: false,
          error: 'Image/prescription OCR analysis is not configured on the server (OCR_API_URL missing). Please upload a text-based PDF, DOCX, or TXT report instead.',
        });
      }
      const ocrChecked = await extractTextWithOcrIfNeeded(tempPath, { text: '', numpages: 1, isScannedLikely: true });
      if (ocrChecked.ocrError) {
        return res.status(422).json({ success: false, error: ocrChecked.ocrError });
      }
      extractedText = ocrChecked.text || '';
    }

    const cleanAttachmentText = extractedText.trim().slice(0, 4000);
    if (!cleanAttachmentText) {
      return res.status(422).json({
        success: false,
        error: 'Could not extract readable text from the attached file.',
      });
    }

    const adminSettings = await getAdminSettings();
    const topK = Math.min(20, Math.max(1, Number(adminSettings?.retrievalSettings?.topKChunks) || 5));
    const retrieval = await retrieveGroundedContext(`${message} ${cleanAttachmentText.slice(0, 400)}`, { topK, language, category });

    const safeHistory = Array.isArray(history)
      ? history.slice(-4).map((h) => ({
          role: h.role === 'assistant' || h.sender === 'ai' ? 'assistant' : 'user',
          content: String(h.content || h.text || '').slice(0, 800),
        })).filter((h) => h.content)
      : [];

    const systemContent = `${STRICT_DOCUMENT_SYSTEM_PROMPT}\n\n[SELECTED UI LANGUAGE]: ${language}\n[SELECTED CATEGORY FOCUS]: ${category}\n[PATIENT ATTACHED REPORT CONTENT]\n${cleanAttachmentText}\n${retrieval.contextText ? `\n[VERIFIED APPROVED DOCUMENT CONTEXT]\n${retrieval.contextText}` : ''}`;

    const aiResponse = await callOpenAI({
      messages: [
        { role: 'system', content: systemContent },
        ...safeHistory,
        { role: 'user', content: message },
      ],
      module: 'chat',
    });

    if (!aiResponse.success) {
      return res.status(502).json({ success: false, error: aiResponse.error || 'Failed to analyze attachment.' });
    }

    let cleanReply = aiResponse.reply || '';
    const isEmergency = detectEmergency(message, adminSettings);
    let metadata = { answered_from_pdf: true, urgency: 'GREEN' };
    const jsonMatch = cleanReply.match(/```json\n([\s\S]*?)\n```/);
    if (jsonMatch?.[1]) {
      try {
        metadata = JSON.parse(jsonMatch[1]);
        cleanReply = cleanReply.replace(/```json\n[\s\S]*?\n```/, '').trim();
      } catch { /* ignore */ }
    }

    return res.json({
      success: true,
      replyText: cleanReply,
      reply: cleanReply,
      sources: retrieval.sources || [],
      urgency: isEmergency ? 'RED' : metadata.urgency || 'GREEN',
      attachmentName: req.file.originalname,
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to process attachment.' });
  } finally {
    if (tempPath && fs.existsSync(tempPath)) {
      fs.unlink(tempPath, () => {});
    }
  }
});

export default router;
