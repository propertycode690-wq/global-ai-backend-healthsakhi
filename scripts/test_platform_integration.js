import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../config/db.js';
import { feedbackRouter, settingsRouter, activitiesRouter } from '../routes/platformRoutes.js';
import { portalRouter } from '../routes/portalRoutes.js';
import documentRoutes from '../routes/documentRoutes.js';
import { authRouter, usersRouter } from '../routes/authUsersRoutes.js';
import { requireAdminAccess } from '../middleware/realAuthMiddleware.js';
import { saveDocument } from '../services/documentStore.js';
import { signJwt } from '../utils/realAuthUtils.js';

after(async () => {
  await pool.end();
});

async function startApp() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/users', requireAdminAccess, usersRouter);
  app.use('/api/feedback', feedbackRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/activities', activitiesRouter);
  app.use('/api/portal', portalRouter);
  app.use('/api/documents', documentRoutes);
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('Real MariaDB: feedback, settings, activities, and document PATCH/DELETE persist and enforce RBAC', async () => {
  const { server, base } = await startApp();
  const disposableDocId = `doc-plat-${Date.now()}`;
  let fbId = null;
  let actId = null;
  const origSettings = await pool.query('SELECT settings_json, updated_by FROM admin_settings WHERE id = 1').catch(() => [[]]);

  const adminToken = signJwt(
    { id: 1, email: 'admin@gmail.com', role: 'admin', name: 'Test Admin' },
    process.env.REAL_AUTH_JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef',
    300
  );
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` };

  try {
    // 1. Feedback POST (public) + GET/PATCH (admin)
    const badFb = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating: 5, message: '' }),
    });
    assert.equal(badFb.status, 400);

    const okFb = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating: 5, category: 'clinical', message: 'Integration test feedback', email: 'test@example.com' }),
    });
    assert.equal(okFb.status, 201);
    const fbJson = await okFb.json();
    fbId = fbJson.id;

    const unauthFb = await fetch(`${base}/api/feedback`);
    assert.equal(unauthFb.status, 401);

    const listFb = await fetch(`${base}/api/feedback`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(listFb.status, 200);
    const listFbJson = await listFb.json();
    assert.ok(listFbJson.feedback.some((f) => f.id === fbId));

    const patchFb = await fetch(`${base}/api/feedback/${fbId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'reviewed', admin_notes: 'Checked' }),
    });
    assert.equal(patchFb.status, 200);

    // 2. Settings PUT / GET
    const putSet = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ settings: { appearance: { theme: 'dark' } } }),
    });
    assert.equal(putSet.status, 200);
    const getSet = await fetch(`${base}/api/settings`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const getSetJson = await getSet.json();
    assert.equal(getSetJson.settings.appearance.theme, 'dark');

    // 3. Activities POST / GET
    const postAct = await fetch(`${base}/api/activities`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'Test Action', target: 'Integration', category: 'System' }),
    });
    assert.equal(postAct.status, 201);
    actId = (await postAct.json()).id;

    // 4. Document PATCH metadata & DELETE
    await saveDocument({
      id: disposableDocId,
      title: 'Original Title',
      category: 'General',
      sourceType: 'TXT',
      fileName: 'orig.txt',
      filePath: null,
      fileSize: '0.01 MB',
      extractedText: 'Sample clinical content for delete test.',
      chunksCount: 1,
      ingestionStatus: 'extracted',
    });

    const patchDoc = await fetch(`${base}/api/documents/${disposableDocId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ title: 'Updated Title', category: 'Cardiology' }),
    });
    assert.equal(patchDoc.status, 200);
    const patchDocJson = await patchDoc.json();
    assert.equal(patchDocJson.document.title, 'Updated Title');

    const delDoc = await fetch(`${base}/api/documents/${disposableDocId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delDoc.status, 200);

    // 5. RBAC enforcement when REAL_AUTH_JWT_SECRET is active
    const origSecret = process.env.REAL_AUTH_JWT_SECRET;
    process.env.REAL_AUTH_JWT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const unauth = await fetch(`${base}/api/settings`);
      assert.equal(unauth.status, 401);

      const userTok = signJwt({ sub: 'u@t.com', email: 'u@t.com', role: 'user', userId: 1 }, process.env.REAL_AUTH_JWT_SECRET, 60);
      const userForbidden = await fetch(`${base}/api/users`, {
        headers: { Authorization: `Bearer ${userTok}` },
      });
      // Returns 503 fail-closed if real_revoked_tokens table is not migrated, or 403 when active
      assert.ok([403, 503].includes(userForbidden.status), `Expected 403 or 503, got ${userForbidden.status}`);
    } finally {
      if (origSecret !== undefined) process.env.REAL_AUTH_JWT_SECRET = origSecret;
      else delete process.env.REAL_AUTH_JWT_SECRET;
    }
  } finally {
    if (fbId) await pool.query('DELETE FROM patient_feedback WHERE id = ?', [fbId]).catch(() => {});
    if (actId) await pool.query('DELETE FROM admin_activities WHERE id = ?', [actId]).catch(() => {});
    await pool.query('DELETE FROM clinical_cards WHERE document_id = ?', [disposableDocId]).catch(() => {});
    await pool.query('DELETE FROM document_chunks WHERE document_id = ?', [disposableDocId]).catch(() => {});
    await pool.query('DELETE FROM document_pages WHERE document_id = ?', [disposableDocId]).catch(() => {});
    await pool.query('DELETE FROM documents WHERE id = ?', [disposableDocId]).catch(() => {});
    if (origSettings[0]?.length > 0) {
      await pool.query('UPDATE admin_settings SET settings_json = ?, updated_by = ? WHERE id = 1', [
        origSettings[0][0].settings_json,
        origSettings[0][0].updated_by,
      ]).catch(() => {});
    } else {
      await pool.query('DELETE FROM admin_settings WHERE id = 1').catch(() => {});
    }
    server.close();
  }
});

test('Real MariaDB: unified auth token + user portal profile, conversations, and reports CRUD', async () => {
  const { server, base } = await startApp();
  const testEmail = `portal-${Date.now()}@example.com`;
  const origSecret = process.env.REAL_AUTH_JWT_SECRET;
  process.env.REAL_AUTH_JWT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

  try {
    // 1. Demo admin receives signed JWT when REAL_AUTH_JWT_SECRET is active
    const demoRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@gmail.com', password: '12345678', role: 'admin' }),
    });
    assert.equal(demoRes.status, 200);
    const demoJson = await demoRes.json();
    assert.ok(demoJson.token, 'Demo admin should receive signed JWT');

    // 2. Portal requires Bearer token when REAL_AUTH_JWT_SECRET is active
    const unauthPortal = await fetch(`${base}/api/portal/conversations`);
    assert.equal(unauthPortal.status, 401);

    // 3. Register new portal user -> receives signed JWT -> CRUD conversations, reports, profile
    const regRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Portal Patient', email: testEmail, password: 'password123' }),
    });
    assert.equal(regRes.status, 201);
    const regJson = await regRes.json();
    assert.ok(regJson.token);

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${regJson.token}`,
    };

    const putProf = await fetch(`${base}/api/portal/profile`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ profile: { fullName: 'Portal Patient' }, settings: { language: 'English' } }),
    });
    assert.equal(putProf.status, 200);

    const postConv = await fetch(`${base}/api/portal/conversations`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ conversation: { id: `conv-${Date.now()}`, title: 'Fever Check', messages: [] } }),
    });
    assert.equal(postConv.status, 201);
    const convId = (await postConv.json()).id;

    const getConvs = await fetch(`${base}/api/portal/conversations`, { headers: authHeaders });
    assert.equal((await getConvs.json()).conversations.length, 1);

    const delConv = await fetch(`${base}/api/portal/conversations/${convId}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delConv.status, 200);

    const postRep = await fetch(`${base}/api/portal/reports`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ report: { id: `rep-${Date.now()}`, title: 'Summary Report' } }),
    });
    assert.equal(postRep.status, 201);
  } finally {
    if (origSecret !== undefined) process.env.REAL_AUTH_JWT_SECRET = origSecret;
    else delete process.env.REAL_AUTH_JWT_SECRET;
    await pool.query('DELETE FROM patient_reports WHERE user_email = ?', [testEmail]).catch(() => {});
    await pool.query('DELETE FROM patient_conversations WHERE user_email = ?', [testEmail]).catch(() => {});
    await pool.query('DELETE FROM patient_profiles WHERE user_email = ?', [testEmail]).catch(() => {});
    await pool.query('DELETE FROM app_users WHERE email = ?', [testEmail]).catch(() => {});
    server.close();
  }
});
