import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';

process.env.REAL_AUTH_JWT_SECRET ||= '0123456789abcdef0123456789abcdef0123456789abcdef';

const { pool } = await import('../config/db.js');
const { settingsRouter, siteConfigRouter, activitiesRouter, maintenanceGate, ensurePlatformTables } = await import('../routes/platformRoutes.js');
const { authRouter, usersRouter } = await import('../routes/authUsersRoutes.js');
const { requireAdminAccess } = await import('../middleware/realAuthMiddleware.js');
const { default: documentRoutes } = await import('../routes/documentRoutes.js');
const { default: chatRoutes } = await import('../routes/chatRoutes.js');
const { default: realAuthRoutes } = await import('../routes/realAuthRoutes.js');
const { healthCardsRouter } = await import('../routes/healthCardsRoutes.js');
const { matchTotp, totpCode } = await import('../services/adminSecurityService.js');
const { clearSettingsCache } = await import('../services/settingsService.js');
const { verifyJwt } = await import('../utils/realAuthUtils.js');

/** These tests change settings and accounts, so they only run against a database on this computer. */
const host = pool.pool.config.connectionConfig.host;
if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
  console.error('test_admin_controls.js changes admin settings and refuses to run on a remote database.');
  process.exit(1);
}

const stamp = Date.now();
const email = `controls-${stamp}@example.test`;
const PASSWORD = 'First-pass-1';
let base;
let server;
let token;
let savedSettings;
const docIds = [];

const call = async (method, path, body, auth = token) => {
  const isForm = body instanceof FormData;
  const res = await fetch(base + path, {
    method,
    headers: { ...(body && !isForm && { 'Content-Type': 'application/json' }), ...(auth && { Authorization: `Bearer ${auth}` }) },
    body: isForm ? body : body && JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
};
const login = (extra = {}) => call('POST', '/api/auth/login', { email, password: PASSWORD, role: 'admin', ...extra }, null);
const saveSettings = (settings) => call('PUT', '/api/settings', { settings });
const sql = async (query, params) => (await pool.query(query, params))[0];
const lifetime = (jwt) => {
  const payload = verifyJwt(jwt, process.env.REAL_AUTH_JWT_SECRET);
  return payload.exp - payload.iat;
};
const upload = async (path, text, category = 'Senior Health') => {
  const form = new FormData();
  form.append('file', new Blob([text]), 'controls.txt');
  form.append('title', `controls ${stamp}`);
  form.append('category', category);
  return call('POST', path, form);
};
const cardText = (title, answer) => [
  `977 | ${title}`, 'Who: Older adult 60+ | P3', '1. Patient question', `${title}?`, '2. Quick answer', answer,
  '6. Warning signs — emergency', 'Emergency sign.',
].join('\n');

before(async () => {
  await ensurePlatformTables();
  savedSettings = await sql('SELECT settings_json, updated_by FROM admin_settings WHERE id = 1');
  await sql('DELETE FROM admin_settings WHERE id = 1');
  clearSettingsCache();

  const app = express();
  app.use(express.json());
  app.use('/api', maintenanceGate);
  app.use('/api/site-config', siteConfigRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/real-auth', realAuthRoutes);
  app.use('/api/users', requireAdminAccess, usersRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/activities', activitiesRouter);
  app.use('/api/health-cards', healthCardsRouter);
  app.use('/api', chatRoutes);
  app.use('/api/documents', documentRoutes);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const registered = await call('POST', '/api/auth/register', { name: 'Controls Admin', email, password: PASSWORD, role: 'admin' }, null);
  assert.equal(registered.user.role, 'user');
  await sql("UPDATE app_users SET role = 'Admin' WHERE email = ?", [email]);
  token = (await login()).token;
  assert.ok(token);
});

after(async () => {
  for (const id of docIds) await call('DELETE', `/api/documents/${id}`);
  await sql('DELETE FROM admin_security WHERE user_id IN (SELECT id FROM app_users WHERE email LIKE ?)', [`%${stamp}@example.test`]);
  await sql('DELETE FROM app_users WHERE email LIKE ?', [`%${stamp}@example.test`]);
  await sql('DELETE FROM admin_activities WHERE target LIKE ?', [`%${stamp}%`]);
  await sql('DELETE FROM admin_settings WHERE id = 1');
  if (savedSettings.length > 0) {
    await sql('INSERT INTO admin_settings (id, settings_json, updated_by) VALUES (1, ?, ?)', [savedSettings[0].settings_json, savedSettings[0].updated_by]);
  }
  server.closeAllConnections();
  server.close();
  await pool.end();
});

test('Saving one section keeps the others, and impossible values are refused', async () => {
  assert.equal((await saveSettings({ general: { appName: 'Sakhi QA', tagline: 'T', defaultLanguage: 'Hindi', timezone: 'Asia/Kolkata' } })).status, 200);
  await saveSettings({ emergencyRulesState: {} });
  const { settings } = await call('GET', '/api/settings');
  assert.equal(settings.general.appName, 'Sakhi QA');

  for (const bad of [
    { security: { sessionTimeoutMins: 0 } },
    { security: { sessionTimeoutMins: null } },
    { systemLimits: { maxFileSizeMB: 500 } },
    { systemLimits: { chunkSizeTokens: 200, chunkOverlapTokens: 150 } },
    { general: { defaultLanguage: 'Spanish' } },
    { emergencyRulesState: { stroke: { draftKeywords: ['a'] } } },
  ]) assert.equal((await saveSettings(bad)).status, 400, JSON.stringify(bad));

  const { config } = await call('GET', '/api/site-config', undefined, null);
  assert.deepEqual(config, { appName: 'Sakhi QA', tagline: 'T', defaultLanguage: 'HI', maintenanceMode: false, emergencyKeywords: {} });
});

test('Only published emergency keywords reach visitors and the chat', async () => {
  const say = (message) => call('POST', '/api/chat', { message, language: 'EN' }, null);
  await saveSettings({ emergencyRulesState: { stroke: { approvalStatus: 'approved', draftKeywords: ['zorblax quixing'] } } });
  // Without a matching document an ordinary message gets the "no information" answer
  assert.equal((await say('I have ZORBLAX   quixing')).urgency, 'GREEN');

  await saveSettings({ emergencyRulesState: { stroke: { approvalStatus: 'published', draftKeywords: ['zorblax quixing'], publishedKeywords: ['zorblax quixing'] } } });
  assert.deepEqual((await call('GET', '/api/site-config', undefined, null)).config.emergencyKeywords, { stroke: ['zorblax quixing'] });
  // An emergency goes on to the AI: red urgency, or a visible provider error, never the green answer
  const alarmed = await say('I have ZORBLAX   quixing');
  assert.ok(alarmed.success ? alarmed.urgency === 'RED' : alarmed.status >= 500, JSON.stringify(alarmed));
});

test('Maintenance mode pauses chat and registration for visitors, not reading or admins', async () => {
  await saveSettings({ systemLimits: { maintenanceMode: true } });
  const visitor = await call('POST', '/api/chat', { message: 'hello there' }, null);
  assert.deepEqual([visitor.status, visitor.code], [503, 'maintenance']);
  assert.equal((await call('POST', '/api/auth/register', {}, null)).code, 'maintenance');
  assert.equal((await call('GET', '/api/health-cards?category=parenting', undefined, null)).status, 200);
  assert.notEqual((await call('POST', '/api/chat', { message: 'hello there' })).code, 'maintenance');
  assert.equal((await login()).status, 200);
  await saveSettings({ systemLimits: { maintenanceMode: false } });
});

test('Admin sessions use the chosen idle time and can be continued while working', async () => {
  await saveSettings({ security: { sessionTimeoutMins: 20 } });
  assert.equal(lifetime((await login()).token), 20 * 60);
  const refreshed = await call('POST', '/api/auth/refresh');
  assert.equal(refreshed.status, 200);
  assert.equal(lifetime(refreshed.token), 20 * 60);

  await sql("UPDATE app_users SET status = 'Inactive' WHERE email = ?", [email]);
  assert.equal((await call('POST', '/api/auth/refresh')).status, 403);
  await sql("UPDATE app_users SET status = 'Active' WHERE email = ?", [email]);
});

test('The strong password rule covers new accounts, resets and changes', async () => {
  await saveSettings({ security: { enforceStrongPassword: true } });
  const create = (password) => call('POST', '/api/users', { name: 'New', email: `new-${stamp}@example.test`, role: 'User', password });
  assert.equal((await create('weak123')).status, 400);
  const created = await create('');
  assert.equal(created.status, 201);
  assert.equal((await call('PATCH', `/api/users/${created.user.id}`, { password: 'abc' })).status, 400);
  assert.equal((await call('POST', `/api/users/${created.user.id}/reset-password`, { newPassword: 'weak123' })).status, 400);
  assert.equal((await call('POST', `/api/users/${created.user.id}/reset-password`, {})).status, 200);
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'weak123' })).status, 400);
  await saveSettings({ security: { enforceStrongPassword: false } });
});

test('An expired password must be replaced before entering', async () => {
  await saveSettings({ security: { passwordExpirationDays: 30 } });
  assert.equal((await login()).status, 200);
  await sql('UPDATE admin_security SET password_changed_at = NOW() - INTERVAL 31 DAY WHERE user_id = (SELECT id FROM app_users WHERE email = ?)', [email]);
  assert.equal((await login()).code, 'password_expired');
  assert.equal((await login({ newPassword: PASSWORD })).code, 'password_expired');
  assert.equal((await login({ newPassword: 'Second-pass-2' })).status, 200);
  assert.equal((await login()).status, 401);
  assert.equal((await login({ password: 'Second-pass-2' })).status, 200);
  assert.equal((await call('POST', '/api/auth/change-password', { currentPassword: 'Second-pass-2', newPassword: PASSWORD })).status, 200);
  await saveSettings({ security: { passwordExpirationDays: 0 } });
});

test('Authenticator codes match the published standard and work once', () => {
  // RFC 6238 appendix B, secret "12345678901234567890", last six digits
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpCode(secret, Math.floor(59 / 30)), '287082');
  assert.equal(totpCode(secret, Math.floor(1111111109 / 30)), '081804');
  assert.equal(matchTotp(secret, '287082', 0, 59_000), 1);
  assert.equal(matchTotp(secret, '287082', 1, 59_000), null);
  assert.equal(matchTotp(secret, '287082', 0, 300_000), null);
});

test('2FA: off until confirmed, then required, with one-time recovery codes', async () => {
  const setup = await call('POST', '/api/auth/2fa/setup');
  assert.match(setup.uri, /^otpauth:\/\/totp\//);
  assert.equal((await login()).status, 200);
  assert.equal((await call('POST', '/api/auth/2fa/enable', { code: '000000' })).status, 400);

  const step = Math.floor(Date.now() / 30_000);
  const { recoveryCodes } = await call('POST', '/api/auth/2fa/enable', { code: totpCode(setup.secret, step) });
  assert.equal(recoveryCodes.length, 8);
  assert.equal((await login()).code, 'two_factor_required');
  assert.equal((await login({ code: totpCode(setup.secret, step) })).code, 'two_factor_required', 'a used code is refused');
  assert.equal((await login({ code: totpCode(setup.secret, step + 1) })).status, 200);
  assert.equal((await login({ code: recoveryCodes[0] })).status, 200);
  assert.equal((await login({ code: recoveryCodes[0] })).code, 'two_factor_required');
  assert.equal((await call('POST', '/api/auth/2fa/setup')).status, 409, 'a stolen session cannot replace the secret');
  assert.equal((await call('POST', '/api/auth/2fa/disable', { code: '123456' })).status, 400);
  assert.equal((await call('POST', '/api/auth/2fa/disable', { code: recoveryCodes[1] })).status, 200);
  assert.equal((await login()).status, 200);
});

test('An admin can change their own name', async () => {
  const res = await call('PATCH', '/api/auth/profile', { name: 'Renamed Admin' });
  assert.equal(res.user.name, 'Renamed Admin');
  assert.equal((await call('GET', '/api/auth/me', undefined, res.token)).user.name, 'Renamed Admin');
});

test('Replacing a file keeps the old version, which can be brought back', async () => {
  const { document } = await upload('/api/documents/upload', cardText('Controls old card', 'Old answer.'));
  docIds.push(document.id);
  const approve = () => call('PATCH', `/api/documents/${document.id}/approval`, { approval_status: 'approved' });
  const answer = async () => (await call('GET', '/api/health-cards?category=senior-health', undefined, null)).cards.find((c) => c.id.startsWith('CARD-977'))?.quickAnswer;
  assert.equal((await approve()).status, 200);
  assert.equal(await answer(), 'Old answer.');
  await sql('UPDATE documents SET hi_approved = 1 WHERE id = ?', [document.id]);

  assert.equal((await upload(`/api/documents/${document.id}/replace-file`, cardText('Controls old card', 'New answer.'))).document.versionNumber, '2.0');
  assert.equal(await answer(), undefined, 'a new version waits for approval');
  await approve();
  assert.equal(await answer(), 'New answer.');
  assert.equal((await sql('SELECT hi_approved FROM documents WHERE id = ?', [document.id]))[0].hi_approved, 0);

  const { versions } = await call('GET', `/api/documents/${document.id}/versions`);
  assert.deepEqual(versions.map((v) => v.version_number), ['2.0', '1.0']);
  assert.match((await call('GET', `/api/documents/${document.id}/versions/${versions[1].id}`)).text, /Old answer/);

  const back = await call('POST', `/api/documents/${document.id}/rollback`, { targetVersionId: versions[1].id, confirm: true });
  assert.equal(back.versionNumber, '3.0');
  assert.equal(await answer(), undefined);
  await approve();
  assert.equal(await answer(), 'Old answer.');
  const chunks = await sql('SELECT content FROM document_chunks WHERE document_id = ?', [document.id]);
  assert.ok(chunks.every((c) => !c.content.includes('New answer')), 'the chat must not keep the newer text');
});

test('Approving Hindi shows it on the website, rejecting hides it again', async () => {
  const [batch] = fs.readdirSync(new URL('../data/faqs/', import.meta.url)).filter((f) => /Cards_001_020.*FAQ\.md$/.test(f));
  const { document } = await upload('/api/documents/upload', fs.readFileSync(new URL(`../data/faqs/${batch}`, import.meta.url), 'utf8'), 'Baby & Child');
  docIds.push(document.id);
  await call('PATCH', `/api/documents/${document.id}/approval`, { approval_status: 'approved' });
  const hindi = async () => (await call('GET', '/api/health-cards?category=parenting', undefined, null)).cards.filter((c) => c.hi).length;
  const decide = (language, action) => call('PATCH', `/api/documents/${document.id}/language-approval`, { language, action, reason: 'Needs a better word' });

  const status = (await call('GET', '/api/documents/translations')).translations[document.id];
  const { cards } = await call('GET', `/api/documents/${document.id}/translations/hi`);
  assert.ok(status.hindi > 0 && cards.length === status.hindi && cards[0].hi.quickAnswer);
  const before = await hindi();
  assert.equal((await decide('hi', 'approve')).status, 200);
  assert.ok((await hindi()) > before);
  assert.equal((await decide('mr', 'approve')).status, 409, 'there is no Marathi text to approve');
  assert.equal((await decide('hi', 'reject')).status, 200);
  assert.equal(await hindi(), before);
  assert.equal((await call('GET', '/api/documents/translations')).translations[document.id].rejectionReason, 'Needs a better word');
});

test('Upload size and chunk size follow the settings', async () => {
  await saveSettings({ systemLimits: { maxFileSizeMB: 1, chunkSizeTokens: 100, chunkOverlapTokens: 0 } });
  assert.equal((await upload('/api/documents/upload', 'x'.repeat(1024 * 1024 + 1))).status, 413);
  const { document } = await upload('/api/documents/upload', 'Plain health sentence here. '.repeat(60));
  docIds.push(document.id);
  const chunks = await sql('SELECT CHAR_LENGTH(content) AS size FROM document_chunks WHERE document_id = ?', [document.id]);
  assert.ok(chunks.length >= 4 && chunks.every((c) => c.size <= 400), JSON.stringify(chunks));
});
