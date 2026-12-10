import dotenv from 'dotenv';
import { initializeDatabase } from '../config/db.js';
import { loadDocumentsToMemory, getContextForQuery } from '../services/documentStore.js';
import { callOpenAI, getAiCredentials } from '../services/openaiService.js';

dotenv.config();

async function runTest() {
  console.log('====================================================');
  console.log('🧪 Starting End-to-End PDF & Document AI Test');
  console.log('====================================================');

  // Step 1: Initialize Database
  console.log('\n[1/3] Testing database initialization (global_db)...');
  const dbOk = await initializeDatabase();
  if (!dbOk) {
    console.warn('⚠️ MySQL not reachable or password required. Set DB_PASSWORD in backend/.env');
  }

  // Step 2: Load documents
  console.log('\n[2/3] Loading documents from global_db into memory...');
  await loadDocumentsToMemory();

  // Test question from the WHO document
  const testQuestion = 'What is the blood pressure threshold for hypertension pharmacological treatment according to WHO?';
  console.log(`\nUser Question: "${testQuestion}"`);

  const context = await getContextForQuery(testQuestion);
  console.log(`Retrieved Context Length: ${context.length} characters`);

  const creds = getAiCredentials();
  if (!creds || !creds.apiKey) {
    console.log('\n⚠️ Notice: No Kimi API key found in backend/.env.');
    console.log('👉 Please add your Kimi key in backend/.env:');
    console.log('   KIMI_API_KEY=sk-your-kimi-key-here');
    console.log('\nOnce you enter your key, run: npm run test:e2e');
    process.exit(0);
  }

  // Step 3: Test AI call using Kimi AI
  console.log(`\n[3/3] Calling ${creds.provider} (${creds.defaultModel}) with strict document grounding...`);
  const response = await callOpenAI({
    messages: [
      {
        role: 'system',
        content: `You are GlobalHealth AI. Answer strictly from the provided context below.
Context:
${context}`,
      },
      { role: 'user', content: testQuestion },
    ],
    module: 'chat',
  });

  if (response.success) {
    console.log('\n====================================================');
    console.log(`✅ ${creds.provider} Response Successfully Generated:`);
    console.log('====================================================');
    console.log(response.reply);
    console.log('====================================================');
    console.log(`Model: ${response.model}`);
    console.log(`Tokens Used: ${response.usage?.total_tokens || 0}`);
  } else {
    console.error(`❌ ${creds.provider} Error:`, response.error);
  }

  process.exit(0);
}

runTest();
