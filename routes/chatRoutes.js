import express from 'express';
import { callOpenAI } from '../services/openaiService.js';
import { getContextForQuery, faqs } from '../services/documentStore.js';
import { pool } from '../config/db.js';

const router = express.Router();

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

function detectEmergency(text) {
  if (!text) return false;
  const q = text.toLowerCase();
  return EMERGENCY_TRIGGERS.some(trigger => q.includes(trigger));
}

const STRICT_DOCUMENT_SYSTEM_PROMPT = `You are the certified GlobalHealth AI Clinical & Document Guidance Assistant.

CRITICAL RULES FOR ACCURACY AND SAFETY:
1. You must answer the user's question PRIMARILY and STRICTLY using the provided DOCUMENT CONTEXT below.
2. If the user's question cannot be found or answered using the provided DOCUMENT CONTEXT, politely reply in the selected language (for English: "I'm sorry, information about this topic is not available in the provided verified documents."). Do NOT fabricate clinical facts, invent drug dosages, or speculate outside the verified document.
3. STRICT LANGUAGE RULE: You MUST reply ONLY in the Selected UI Language specified in the prompt (currently English). Do NOT use Hinglish, Hindi, or any other language.
4. Document Citation: When answering from the document, always cite the document name at the end, e.g. [Source: <Document Title>].
5. NEVER prescribe medications or give definitive disease diagnoses.
6. CONCISE & DIRECT: Keep replies SHORT, clear, and direct. Do NOT overwhelm the user with long paragraphs, lengthy lists, or excessive text.
7. CLINICAL CARD & CONVERSATIONAL TRIAGE FLOW:
   - When the user's question matches a Clinical Card ("Patient question"), provide the exact verified paragraph from section "2. Quick answer", followed by 1–2 short, helpful follow-up triage questions from that card (e.g., asking for measured temperature, baby's age, or whether the baby is feeding/responsive) to assess urgency properly.
   - STRICTLY FORBIDDEN: Do NOT dump long checklists, "What you can do", "Do not do", or multiple cards (e.g. Card 001, 002, 003...).
   - End with the source tag [Source: <Document/Card Title>].
   - If the user asks a short follow-up (such as "Want to know more?", "tell me more", etc.), answer strictly for that same single card already being discussed.
8. You MUST output a valid JSON object at the very end of your response, enclosed in triple backticks:
\`\`\`json
{
  "answered_from_pdf": true,
  "confidence_score": 90,
  "topic": null,
  "urgency": "GREEN",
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
    const { message, history = [], documentId = null, category = 'General', userId = null, language = 'EN' } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Field "message" is required and cannot be empty.' });
    }

    const trimmedMsg = message.trim();
    const isEmergency = detectEmergency(trimmedMsg);

    // Assemble safe history
    const safeHistory = Array.isArray(history)
      ? history.slice(-6).map(h => ({
        role: h.role === 'assistant' || h.role === 'model' || h.sender === 'ai' ? 'assistant' : 'user',
        content: h.content || h.text || h.message || '',
      })).filter(h => h.content)
      : [];

    // 1. Retrieve document context from memory/database
    const searchQuery = (safeHistory.length > 0 && trimmedMsg.split(/\s+/).length <= 5)
      ? `${safeHistory[safeHistory.length - 1].content} ${trimmedMsg}`
      : trimmedMsg;
    let documentContext = getContextForQuery(searchQuery, documentId) || '';

    // 2. Detect mentioned topics/countries to append relevant .md FAQ (Exact user code pattern)
    const langLabel = (!language || language.toUpperCase() === 'EN')
      ? 'English ONLY (Respond strictly in pure English. NEVER use Hinglish, Hindi, or any other language.)'
      : language;
    let dynamicSystemPrompt = STRICT_DOCUMENT_SYSTEM_PROMPT + `\n\n[SELECTED UI LANGUAGE]: ${langLabel}`;
    const allText = trimmedMsg.toLowerCase() + ' ' + safeHistory.map(c => (c.content || '').toLowerCase()).join(' ');
    const mentionedTopics = [];

    for (const key of Object.keys(faqs)) {
      if (allText.includes(key)) {
        mentionedTopics.push(key);
      }
    }

    if (mentionedTopics.length > 0) {
      dynamicSystemPrompt += '\n\n[DETAILED FAQs FOR CONTEXT]\n';
      for (const topic of mentionedTopics) {
        if (faqs[topic]) {
          dynamicSystemPrompt += `\n--- ${topic.toUpperCase()} FAQ ---\n${faqs[topic]}\n`;
        }
      }
      dynamicSystemPrompt += '\nUse the detailed FAQ above to answer the user questions accurately.';
    } else if (documentContext) {
      dynamicSystemPrompt += `\n\n[VERIFIED DOCUMENT CONTEXT FROM DATABASE/PDFs]\n${documentContext}\n`;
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
    const aiResponse = await callOpenAI({
      messages,
      module: 'chat',
      userId,
    });

    if (!aiResponse.success) {
      return res.status(500).json({
        success: false,
        error: aiResponse.error || 'Failed to generate response from OpenAI.',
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

    return res.json({
      success: true,
      replyText: cleanReply,
      reply: cleanReply,
      metadata,
      extractedData: metadata,
      urgency: metadata.urgency || (isEmergency ? 'RED' : 'GREEN'),
      tokensUsed: aiResponse.usage?.total_tokens || 0,
    });
  } catch (error) {
    console.error('[Chat Route] Unhandled error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Internal server error.',
    });
  }
});

export default router;
