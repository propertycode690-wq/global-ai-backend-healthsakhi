import { pool } from '../config/db.js';

/** Values used until an admin saves their own. The admin panel shows the same ones. */
export const DEFAULT_SETTINGS = {
  general: {
    appName: 'HealthSakhi',
    tagline: 'One Family. One Search. One App.',
    defaultLanguage: 'English',
    timezone: 'Asia/Kolkata',
  },
  security: { enforceStrongPassword: false, sessionTimeoutMins: 60, passwordExpirationDays: 0 },
  notifications: { documentProcessingAlerts: true, aiLatencySpikes: true, newUserRegistrations: true },
  systemLimits: { maxFileSizeMB: 50, chunkSizeTokens: 375, chunkOverlapTokens: 50, maintenanceMode: false },
};

export const LANGUAGE_CODES = { English: 'EN', Hindi: 'HI', Marathi: 'MR', Gujarati: 'GU', Bengali: 'BN', Arabic: 'AR' };

const CACHE_MS = 5000;
const CHARS_PER_TOKEN = 4;
const MIN_KEYWORD_CHARS = 3;
let cache = null;

/** Exactly what is saved in the database, or {} when nothing is saved yet. */
export async function readSavedSettings() {
  try {
    const [rows] = await pool.query('SELECT settings_json FROM admin_settings WHERE id = 1 LIMIT 1');
    return rows?.[0]?.settings_json ? JSON.parse(rows[0].settings_json) : {};
  } catch (err) {
    if (err?.code === 'ER_NO_SUCH_TABLE') return {};
    throw err;
  }
}

/** Saved settings over the defaults. Kept for a few seconds because public requests use it too. */
export async function getSettings() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.settings;
  const saved = await readSavedSettings();
  const settings = { ...saved };
  for (const [section, defaults] of Object.entries(DEFAULT_SETTINGS)) {
    settings[section] = { ...defaults, ...saved[section] };
  }
  cache = { at: Date.now(), settings };
  return settings;
}

export function clearSettingsCache() {
  cache = null;
}

const NUMBER_LIMITS = [
  ['security', 'sessionTimeoutMins', 5, 720, 'Session timeout must be between 5 and 720 minutes.'],
  ['security', 'passwordExpirationDays', 0, 365, 'Password expiration must be between 0 and 365 days (0 = never).'],
  ['systemLimits', 'maxFileSizeMB', 1, 50, 'Max file size must be between 1 and 50 MB.'],
  ['systemLimits', 'chunkSizeTokens', 100, 2000, 'Chunk size must be between 100 and 2000 tokens.'],
  ['systemLimits', 'chunkOverlapTokens', 0, 500, 'Chunk overlap must be between 0 and 500 tokens.'],
];

/** Returns the reason the settings cannot be saved, or null when they are fine. */
export function settingsProblem(settings) {
  for (const [section, field, min, max, message] of NUMBER_LIMITS) {
    const value = settings[section]?.[field];
    if (value !== undefined && !(Number.isInteger(value) && value >= min && value <= max)) return message;
  }
  const limits = { ...DEFAULT_SETTINGS.systemLimits, ...settings.systemLimits };
  if (limits.chunkOverlapTokens * 2 > limits.chunkSizeTokens) return 'Chunk overlap must be at most half of the chunk size.';

  const general = settings.general || {};
  if (general.appName !== undefined && !/^.{2,40}$/.test(String(general.appName).trim())) return 'Application name must be 2 to 40 characters.';
  if (general.tagline !== undefined && String(general.tagline).length > 120) return 'Tagline must be at most 120 characters.';
  if (general.defaultLanguage !== undefined && !LANGUAGE_CODES[general.defaultLanguage]) return 'Choose one of the six supported languages.';

  for (const [id, rule] of Object.entries(settings.emergencyRulesState || {})) {
    const words = [...(rule?.draftKeywords || []), ...(rule?.publishedKeywords || [])];
    if (words.some((w) => typeof w !== 'string' || normalise(w).length < MIN_KEYWORD_CHARS || w.length > 100)) {
      return `Emergency keywords must be ${MIN_KEYWORD_CHARS} to 100 characters (${id}).`;
    }
  }
  return null;
}

// Same rule as frontend/src/utils/redflag.js, so the browser and the server agree
function normalise(text) {
  return String(text || '').toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Keywords an admin has published, by rule id. A draft is not used until it is published. */
export function publishedEmergencyKeywords(settings) {
  const published = {};
  for (const [id, rule] of Object.entries(settings?.emergencyRulesState || {})) {
    if (Array.isArray(rule?.publishedKeywords) && rule.publishedKeywords.length > 0) published[id] = rule.publishedKeywords;
  }
  return published;
}

export function matchesPublishedEmergency(text, settings) {
  const message = normalise(text);
  return Object.values(publishedEmergencyKeywords(settings)).flat().some((word) => message.includes(normalise(word)));
}

/** Returns why a new password is not acceptable, or null when it is. */
export function passwordProblem(password, settings) {
  const value = String(password || '');
  if (!settings.security.enforceStrongPassword) {
    return value.length < 6 ? 'Password must be at least 6 characters.' : null;
  }
  const isStrong = value.length >= 12 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && /[^A-Za-z0-9]/.test(value);
  return isStrong ? null : 'Password must have 12 or more characters with a capital letter, a small letter, a number and a symbol.';
}

/** Chunk sizes in characters, or {} to keep the server default when an admin has not chosen any. */
export function chunkingOptions(saved) {
  const limits = saved?.systemLimits;
  if (!limits?.chunkSizeTokens) return {};
  return {
    chunkSize: limits.chunkSizeTokens * CHARS_PER_TOKEN,
    overlap: (limits.chunkOverlapTokens ?? DEFAULT_SETTINGS.systemLimits.chunkOverlapTokens) * CHARS_PER_TOKEN,
  };
}

/** The part of the settings every visitor's browser needs. Nothing private may be added here. */
export function publicSiteConfig(settings) {
  const { appName, tagline, defaultLanguage } = settings.general;
  return {
    appName: appName.trim(),
    tagline: tagline.trim(),
    defaultLanguage: LANGUAGE_CODES[defaultLanguage] || 'EN',
    maintenanceMode: settings.systemLimits.maintenanceMode === true,
    emergencyKeywords: publishedEmergencyKeywords(settings),
  };
}
