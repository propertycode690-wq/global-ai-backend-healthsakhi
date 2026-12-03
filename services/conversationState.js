/**
 * Maintainable Conversation-State Extractor for Medical Triage Continuity.
 * Tracks what clinical context has already been provided so the AI:
 *  - Asks at most ONE relevant follow-up question at a time
 *  - Avoids repeating questions already answered in conversation history
 */

const DURATION_REGEX = /\b(\d+\s*(?:min(?:ute)?s?|hours?|hrs?|days?|weeks?|months?|years?)|since\s+(?:yesterday|today|this\s+morning|last\s+night)|for\s+(?:a\s+few|several)\s+(?:days|hours|weeks))\b/i;
const SEVERITY_REGEX = /\b(mild|moderate|severe|extreme|worst[- ]ever|intense|unbearable|slight|light|\b(?:[1-9]|10)\s*\/\s*10\b)\b/i;
const LOCATION_REGEX = /\b(chest|left\s+arm|right\s+arm|head|temple|forehead|abdomen|stomach|belly|throat|back|neck|ear|eye|lung|leg|foot|skin)\b/i;
const AGE_GROUP_REGEX = /\b(newborn|infant|baby|toddler|child|pregnant|elderly|\b\d{1,2}\s*(?:days?|weeks?|months?|years?|yrs?)\s+old\b)\b/i;
const ASSOCIATED_REGEX = /\b(fever|nausea|vomiting|dizziness|cough|shortness\s+of\s+breath|rash|chills|sweating|photophobia|light\s+sensitivity|stiff\s+neck|diarrhea|lethargy|fatigue)\b/i;

export function extractConversationState(currentMessage = '', history = []) {
  const userTurns = [
    ...history.filter((h) => h.role === 'user').map((h) => h.content || ''),
    String(currentMessage || ''),
  ];
  const combinedUserText = userTurns.join(' ');

  const assistantTurns = history.filter((h) => h.role === 'assistant').map((h) => h.content || '');
  const questionsAlreadyAsked = assistantTurns.filter((t) => t.includes('?')).length;

  const collected = {
    duration: (combinedUserText.match(DURATION_REGEX) || [])[0] || null,
    severity: (combinedUserText.match(SEVERITY_REGEX) || [])[0] || null,
    location: (combinedUserText.match(LOCATION_REGEX) || [])[0] || null,
    ageGroup: (combinedUserText.match(AGE_GROUP_REGEX) || [])[0] || null,
    associatedSymptoms: Array.from(
      new Set(
        (combinedUserText.match(new RegExp(ASSOCIATED_REGEX.source, 'gi')) || []).map((s) => s.toLowerCase())
      )
    ),
  };

  const missingDimensions = [];
  if (!collected.duration) missingDimensions.push('duration/onset');
  if (!collected.severity) missingDimensions.push('severity');
  if (!collected.location) missingDimensions.push('location');
  if (collected.associatedSymptoms.length === 0) missingDimensions.push('associated symptoms');

  return {
    turnCount: userTurns.length,
    questionsAlreadyAsked,
    collected,
    missingDimensions,
  };
}

export function buildConversationGuidancePrompt(state) {
  const known = [];
  if (state.collected.duration) known.push(`duration=${state.collected.duration}`);
  if (state.collected.severity) known.push(`severity=${state.collected.severity}`);
  if (state.collected.location) known.push(`location=${state.collected.location}`);
  if (state.collected.ageGroup) known.push(`age/group=${state.collected.ageGroup}`);
  if (state.collected.associatedSymptoms.length > 0) {
    known.push(`associated=${state.collected.associatedSymptoms.join(', ')}`);
  }

  return [
    '[CONVERSATIONAL CLINICAL GUIDANCE RULES]',
    known.length > 0
      ? `- Already provided by user (DO NOT ask again): ${known.join('; ')}.`
      : '- No prior symptom details collected yet.',
    state.missingDimensions.length > 0
      ? `- If clinically helpful, ask AT MOST ONE short follow-up question focusing on one missing detail (${state.missingDimensions.slice(0, 2).join(' or ')}).`
      : '- Sufficient symptom dimensions are already collected; summarize clearly and advise appropriate medical care without asking redundant questions.',
    '- Clearly state general educational guidance is not a medical diagnosis or replacement for a qualified doctor.',
  ].join('\n');
}
