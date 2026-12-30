import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

import { initializeDatabase, pool } from './config/db.js';
import { loadDocumentsToMemory } from './services/documentStore.js';
import { getAiCredentials } from './services/openaiService.js';
import { requireAdminAccess } from './middleware/realAuthMiddleware.js';
import { getValidatedJwtSecret } from './utils/realAuthUtils.js';
import realAuthRoutes from './routes/realAuthRoutes.js';
import { authRouter, usersRouter, ensureAppUsersTable } from './routes/authUsersRoutes.js';
import { feedbackRouter, settingsRouter, activitiesRouter, ensurePlatformTables, maintenanceGate, siteConfigRouter } from './routes/platformRoutes.js';
import { portalRouter, ensurePortalTables } from './routes/portalRoutes.js';
import { categoriesRouter, ensureClinicalCategoriesTable } from './routes/categoriesRoutes.js';
import { healthCardsRouter } from './routes/healthCardsRoutes.js';
import { loadCardDocuments } from './services/healthCardsService.js';
import chatRoutes from './routes/chatRoutes.js';
import documentRoutes from './routes/documentRoutes.js';
import configRoutes from './routes/configRoutes.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5000;

app.set('trust proxy', 1);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://health-sakhi-global.netlify.app,https://globalhealthai.netlify.app,http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

// Middleware
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-portal-user'],
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static uploads directory
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// API Routes
app.use('/api', maintenanceGate);
app.use('/api/site-config', siteConfigRouter);
app.use('/api/real-auth', realAuthRoutes);
app.use('/api/auth', authRouter);
app.use('/api/users', requireAdminAccess, usersRouter);
app.use('/api/feedback', feedbackRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/activities', activitiesRouter);
app.use('/api/portal', portalRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/health-cards', healthCardsRouter);
app.use('/api', chatRoutes);
app.use('/api/documents', requireAdminAccess, documentRoutes);
app.use('/api/config', requireAdminAccess, configRoutes);

// Lightweight liveness endpoint (no DB or AI provider call)
app.get('/health', (_req, res) => {
  return res.status(200).json({ ok: true, ts: Date.now() });
});

// Health check endpoint (with real DB ping)
app.get('/api/health', async (req, res) => {
  const creds = getAiCredentials();
  let dbConnected = false;
  try {
    await pool.query('SELECT 1');
    dbConnected = true;
  } catch {
    dbConnected = false;
  }
  return res.status(dbConnected ? 200 : 503).json({
    status: dbConnected ? 'healthy' : 'degraded',
    dbConnected,
    timestamp: new Date().toISOString(),
    service: 'HealthSakhi Backend',
    database: process.env.DB_NAME || 'global_db',
    provider: creds?.provider || 'Kimi AI (Moonshot)',
    model: creds?.defaultModel || 'moonshot-v1-8k',
  });
});

// Start server
async function startServer() {
  console.log('[Server] Connecting to database global_db...');
  await initializeDatabase();
  await Promise.all([
    ensureAppUsersTable(),
    ensurePlatformTables(),
    ensurePortalTables(),
    ensureClinicalCategoriesTable(),
  ]);
  await loadDocumentsToMemory();

  const creds = getAiCredentials();
  const hasJwtSecret = Boolean(getValidatedJwtSecret());
  if (process.env.NODE_ENV === 'production' && !hasJwtSecret && !(process.env.ADMIN_API_KEY || '').trim()) {
    console.warn('[Security] WARNING: REAL_AUTH_JWT_SECRET (32+ chars) and ADMIN_API_KEY are missing in production; protected admin/auth routes will fail closed (503).');
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 HealthSakhi Backend running on http://localhost:${PORT}`);
    console.log(`📚 Database: ${process.env.DB_NAME || 'global_db'}`);
    console.log(`🤖 AI Provider: ${creds?.provider || 'Kimi AI'} (${creds?.defaultModel || 'moonshot-v1-8k'})`);
    console.log(`🔐 JWT Auth Configured: ${hasJwtSecret ? 'yes' : 'no (local dev mode)'}`);
    console.log(`=======================================================`);
    // The first visitor should not wait for the documents to load
    loadCardDocuments().catch((err) => console.warn('[Health Cards] Early load failed:', err.message));
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled Promise Rejection:', reason?.message || reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught Exception:', err?.message || err);
});

startServer().catch(err => {
  console.error('[Server] Startup failed:', err);
});
