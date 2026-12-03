# Health Orbit Pro™ — Railway Backend Deployment Guide

## 1. Railway Service Setup
- Root Directory: / (this ZIP's root)
- Build Command: npm ci
- Start Command: npm start (runs node server.js)
- Health Check Path: /api/health (verifies MySQL SELECT 1)

## 2. Required Environment Variables
- NODE_ENV=production
- ALLOWED_ORIGINS=https://globalhealthai.netlify.app
- MYSQL_URL (or MYSQLHOST, MYSQLUSER, MYSQLPASSWORD, MYSQLDATABASE, MYSQLPORT)
- REAL_AUTH_JWT_SECRET (minimum 32 characters; 64-char random hex recommended)
- KIMI_API_KEY, KIMI_BASE_URL, KIMI_MODEL (or MOONSHOT_API_KEY / OPENAI_API_KEY)

Optional:
- GOOGLE_CLIENT_ID, ADMIN_API_KEY, REAL_AUTH_JWT_EXPIRES_SECONDS
- EMBEDDING_API_KEY, EMBEDDING_PROVIDER, EMBEDDING_BASE_URL, EMBEDDING_MODEL
- OCR_API_URL, OCR_API_KEY
- STORAGE_PROVIDER, STORAGE_BUCKET, STORAGE_ACCESS_KEY_ID, STORAGE_SECRET_ACCESS_KEY, STORAGE_ENDPOINT, STORAGE_REGION

## 3. Database Migrations (Existing Railway MySQL)
Always back up Railway MySQL before running migrations.
1. Dry-run (read-only): node scripts/migrate_real_auth.js && node scripts/migrate_rag_knowledge_base.js
2. Apply if missing (idempotent): node scripts/migrate_real_auth.js --apply && node scripts/migrate_rag_knowledge_base.js --apply
3. Optional embeddings backfill: node scripts/backfill_embeddings.js
