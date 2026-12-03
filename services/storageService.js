import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Persistent Object Storage Abstraction (S3 / Cloudflare R2 compatible via AWS SigV4).
 * Falls back to local ephemeral disk when cloud credentials are not configured,
 * and explicitly reports isPersistentStorageConfigured() = false.
 */

export function getStorageConfig() {
  const bucket = (process.env.STORAGE_BUCKET || '').trim();
  const accessKeyId = (process.env.STORAGE_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.STORAGE_SECRET_ACCESS_KEY || '').trim();
  const endpoint = (process.env.STORAGE_ENDPOINT || '').trim().replace(/\/+$/, '');
  const region = (process.env.STORAGE_REGION || 'auto').trim();

  const configured = Boolean(bucket && accessKeyId && secretAccessKey && endpoint);
  return {
    configured,
    provider: configured ? (process.env.STORAGE_PROVIDER || 's3-compatible') : 'local-ephemeral',
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint,
    region,
  };
}

export function isPersistentStorageConfigured() {
  return getStorageConfig().configured;
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function signS3Request({ method, urlObj, headers, payloadHash, cfg }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const service = 's3';

  const signedHeadersMap = {
    ...headers,
    host: urlObj.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };

  const sortedKeys = Object.keys(signedHeadersMap)
    .map((k) => k.toLowerCase())
    .sort();
  const canonicalHeaders = sortedKeys
    .map((k) => `${k}:${String(signedHeadersMap[k]).trim()}\n`)
    .join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    urlObj.pathname,
    urlObj.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${cfg.region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, cfg.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return {
    ...signedHeadersMap,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export async function storeOriginalFile({ documentId, originalFileName, localFilePath, mimeType = 'application/octet-stream' }) {
  const cfg = getStorageConfig();
  const safeName = path.basename(originalFileName || 'document.bin').replace(/[^a-zA-Z0-9._-]/g, '_');

  if (!cfg.configured) {
    return {
      provider: 'local-ephemeral',
      storageKey: localFilePath,
      persistent: false,
    };
  }

  const buffer = fs.readFileSync(localFilePath);
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const objectKey = `documents/${documentId}/${sha.slice(0, 12)}_${safeName}`;
  const targetUrl = new URL(`${cfg.endpoint}/${cfg.bucket}/${objectKey}`);
  const headers = signS3Request({
    method: 'PUT',
    urlObj: targetUrl,
    headers: { 'content-type': mimeType },
    payloadHash: sha,
    cfg,
  });

  const res = await fetch(targetUrl.toString(), {
    method: 'PUT',
    headers,
    body: buffer,
  });

  if (!res.ok) {
    throw new Error(`Object storage upload failed (${res.status}).`);
  }

  return {
    provider: cfg.provider,
    storageKey: objectKey,
    persistent: true,
  };
}

export async function readStoredFile({ storageProvider, storageKey }) {
  if (!storageKey) return null;

  if (!storageProvider || storageProvider === 'local-ephemeral') {
    if (fs.existsSync(storageKey)) {
      return { buffer: fs.readFileSync(storageKey), source: 'local-ephemeral' };
    }
    return null;
  }

  const cfg = getStorageConfig();
  if (!cfg.configured) {
    return null;
  }

  const targetUrl = new URL(`${cfg.endpoint}/${cfg.bucket}/${storageKey}`);
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const headers = signS3Request({
    method: 'GET',
    urlObj: targetUrl,
    headers: {},
    payloadHash: emptyHash,
    cfg,
  });

  const res = await fetch(targetUrl.toString(), { method: 'GET', headers });
  if (!res.ok) return null;
  const arr = await res.arrayBuffer();
  return { buffer: Buffer.from(arr), source: cfg.provider };
}
