/**
 * Provider-independent embedding interface.
 * Never assumes KIMI_API_KEY supports /embeddings and never invents API keys.
 */

export function isEmbeddingConfigured() {
  const key = (process.env.EMBEDDING_API_KEY || '').trim();
  return Boolean(key);
}

export function getEmbeddingConfig() {
  return {
    configured: isEmbeddingConfigured(),
    provider: process.env.EMBEDDING_PROVIDER || 'openai-compatible',
    baseUrl: (process.env.EMBEDDING_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: process.env.EMBEDDING_MODEL || 'text-embedding-3-small',
  };
}

export async function generateEmbedding(text) {
  const apiKey = (process.env.EMBEDDING_API_KEY || '').trim();
  if (!apiKey || !text || typeof text !== 'string') {
    return null;
  }

  const cfg = getEmbeddingConfig();
  try {
    const res = await fetch(`${cfg.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        input: text.slice(0, 8000),
      }),
    });
    const data = await res.json().catch(() => ({}));
    const vec = data?.data?.[0]?.embedding;
    return Array.isArray(vec) ? vec : null;
  } catch (err) {
    console.warn('[Embedding Service] Embedding generation failed:', err.message);
    return null;
  }
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
