import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

import { initializeDatabase } from './config/db.js';
import { loadDocumentsToMemory } from './services/documentStore.js';
import { getAiCredentials } from './services/openaiService.js';
import chatRoutes from './routes/chatRoutes.js';
import documentRoutes from './routes/documentRoutes.js';
import configRoutes from './routes/configRoutes.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static uploads directory
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// API Routes
app.use('/api', chatRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/config', configRoutes);

// Health check endpoint
app.get('/api/health', (req, res) => {
  const creds = getAiCredentials();
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    service: 'Global Health AI Backend',
    database: process.env.DB_NAME || 'global_db',
    provider: creds?.provider || 'Kimi AI (Moonshot)',
    model: creds?.defaultModel || 'moonshot-v1-8k',
  });
});

// Start server
async function startServer() {
  console.log('[Server] Connecting to database global_db...');
  await initializeDatabase();
  await loadDocumentsToMemory();

  const creds = getAiCredentials();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 Global Health AI Backend running on http://localhost:${PORT}`);
    console.log(`📚 Database: ${process.env.DB_NAME || 'global_db'}`);
    console.log(`🤖 AI Provider: ${creds?.provider || 'Kimi AI'} (${creds?.defaultModel || 'moonshot-v1-8k'})`);
    console.log(`=======================================================`);
  });
}

startServer().catch(err => {
  console.error('[Server] Startup failed:', err);
});
