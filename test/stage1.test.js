// test/stage1.test.js - Comprehensive Automated Test Suite for Stage 1
// Runs completely on an isolated test database (Requirement 11)

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Set environment for test mode with isolated test database
const TEST_DB_FILE = path.join(__dirname, '../data/test_stage1.db');
process.env.NODE_ENV = 'test';
process.env.DB_FILE = TEST_DB_FILE;
// Set TEST_DATABASE_URL (an empty PostgreSQL database) to run the suite on PostgreSQL instead.
const TEST_DRIVER = process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite';
process.env.DB_DRIVER = TEST_DRIVER;
if (TEST_DRIVER === 'postgres') process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
// Most tests were written with Telegram on; the «Telegram выключен» test switches config.telegramEnabled off itself
process.env.TELEGRAM_ENABLED = '1';
// Fake token: tests only need a value to sign initData with. Never put a real bot token here.
process.env.TELEGRAM_BOT_TOKEN = '1234567890:TEST_ONLY_fake_bot_token_not_real';
process.env.JWT_SECRET = 'sf_test_jwt_secret_key_stage1_testing_12345';
// Messages to clients go only 9:00–21:00 by their time: for clients without a time zone the tests
// pick one where it is midday now, so the suite does not depend on the hour it runs
process.env.DEFAULT_TZ_OFFSET_MINUTES = String(((12 - new Date().getUTCHours() + 36) % 24 - 12) * 60);

// Remove old test db if present
if (fs.existsSync(TEST_DB_FILE)) {
  fs.unlinkSync(TEST_DB_FILE);
}

const db = require('../server/db');
const migrator = require('../server/db/migrator');
const authService = require('../server/services/auth-service');
const projectService = require('../server/services/project-service');
const subscriptionService = require('../server/services/subscription-service');

/**
 * Helper to generate cryptographically authentic Telegram initData strings
 */
function createTelegramInitData(botToken, user, authDateOffsetSeconds = 0, startParam = null) {
  const authDate = Math.floor(Date.now() / 1000) + authDateOffsetSeconds;
  const params = {
    auth_date: String(authDate),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify(user)
  };
  if (startParam) params.start_param = startParam;

  const dataCheckString = Object.keys(params)
    .sort()
    .map(key => `${key}=${params[key]}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const searchParams = new URLSearchParams(params);
  searchParams.set('hash', hash);
  return searchParams.toString();
}

async function runAllTests() {
  console.log('\n======================================================');
  console.log('  SMARTFLOW STAGE 1 VERIFICATION & SECURITY TEST SUITE');
  console.log('======================================================\n');

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ [FAIL] ${name}`);
      console.error(`     Error: ${err.message}`);
      failed++;
    }
  }

  // 1. Database Migrations on Isolated DB
  await test('01. Isolated Database Initialization & Versioned Migrations', async () => {
    db.initDatabase({ dbFile: TEST_DB_FILE, driver: TEST_DRIVER });
    const applied = await migrator.runMigrations({ silent: true });
    assert(applied.length >= 2, 'Should apply at least 2 migrations');

    const versions = await migrator.getAppliedMigrations();
    const expected = require('fs').readdirSync(require('path').join(__dirname, '../server/db/migrations'))
      .filter(f => /^\d+_.+\.sql$/.test(f)).map(f => parseInt(f, 10)).sort((a, b) => a - b);
    assert.deepStrictEqual(versions, expected, 'Every migration file must be recorded in order');
  });

  // 2. Telegram Auth HMAC Validation
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const expertA_Tg = { id: 100001, first_name: 'Эксперт', last_name: 'Алексей', username: 'expert_alexey' };
  const expertB_Tg = { id: 200002, first_name: 'Эксперт', last_name: 'Борис', username: 'expert_boris' };

  await test('02. Настоящий вход через Telegram (Authentic HMAC Verification)', async () => {
    const validInitData = createTelegramInitData(botToken, expertA_Tg);
    const verification = authService.verifyTelegramInitData(validInitData);
    assert.strictEqual(verification.valid, true, 'Valid initData must pass HMAC verification');
    assert.strictEqual(verification.user.id, expertA_Tg.id);
    assert.strictEqual(verification.user.username, expertA_Tg.username);

    // Register through auth service
    const userA = await authService.findOrCreateTelegramUser(verification.user, 'expert');
    assert(userA.id.startsWith('usr_'), 'User must have a persistent internal SmartFlow ID');
    assert.strictEqual(userA.display_name, 'Эксперт Алексей');

    const tokenA = authService.generateSessionToken(userA);
    const decodedA = authService.verifySessionToken(tokenA);
    assert.strictEqual(decodedA.userId, userA.id);
  });

  await test('03. Поддельная авторизация отклоняется (Tampered HMAC rejected)', async () => {
    const validInitData = createTelegramInitData(botToken, expertA_Tg);
    // Tamper with username in query string without updating hash
    const tamperedInitData = validInitData.replace('expert_alexey', 'hacker_attacker');
    const verification = authService.verifyTelegramInitData(tamperedInitData);
    assert.strictEqual(verification.valid, false, 'Tampered initData must be rejected');
    assert.strictEqual(verification.error, 'invalid_signature');
  });

  await test('04. Просроченная авторизация отклоняется (Expired initData rejected)', async () => {
    // Generate initData from 48 hours ago
    const expiredInitData = createTelegramInitData(botToken, expertA_Tg, - (48 * 3600));
    const verification = authService.verifyTelegramInitData(expiredInitData);
    assert.strictEqual(verification.valid, false, 'Expired initData must be rejected');
    assert.strictEqual(verification.error, 'expired_auth_data');
  });

  // 3. User Identity & Re-login Consistency
  let expertA_InternalId = null;
  let expertB_InternalId = null;

  await test('05. Повторный вход сохраняет тот же SmartFlow user_id (Single Source of Truth)', async () => {
    const initData1 = createTelegramInitData(botToken, expertA_Tg);
    const userA1 = await authService.findOrCreateTelegramUser(expertA_Tg, 'expert');
    expertA_InternalId = userA1.id;

    // Simulate re-login
    const initData2 = createTelegramInitData(botToken, expertA_Tg);
    const userA2 = await authService.findOrCreateTelegramUser(expertA_Tg, 'expert');

    assert.strictEqual(userA1.id, userA2.id, 'Internal SmartFlow user_id MUST remain identical on re-login');
  });

  await test('06. Сохранение данных после повторного входа', async () => {
    // Retrieve project created for Expert A
    const projectsBefore = await projectService.getUserProjects(expertA_InternalId);
    // Sign-in creates no SI-seller (an empty one confused experts and broke some first sign-ins):
    // the expert creates it in the Office
    assert.strictEqual(projectsBefore.owned.length, 0, 'Sign-in alone creates no SI-seller');
    const projectA = await projectService.createProject(expertA_InternalId, { name: 'Voronka Alekseya' });

    // Expert A customizes project
    await projectService.updateProject(projectA.id, {
      name: 'Бизнес-Воронка Алексея 2.0 (Обновлено)',
      niche: 'B2B Консалтинг'
    });

    // Re-authenticate and verify updated data is retained
    const userAfter = await authService.findOrCreateTelegramUser(expertA_Tg, 'expert');
    const projectsAfter = await projectService.getUserProjects(userAfter.id);
    const updatedProj = projectsAfter.owned.find(p => p.id === projectA.id);

    assert.strictEqual(updatedProj.name, 'Бизнес-Воронка Алексея 2.0 (Обновлено)');
    assert.strictEqual(updatedProj.niche, 'B2B Консалтинг');
  });

  // 4. Data Isolation: Expert A vs Expert B
  await test('07. Эксперт А не может получить доступ к данным Эксперта Б (Strict Isolation)', async () => {
    // Create Expert B
    const userB = await authService.findOrCreateTelegramUser(expertB_Tg, 'expert');
    expertB_InternalId = userB.id;
    assert.notStrictEqual(expertA_InternalId, expertB_InternalId, 'Expert A and B must have different internal IDs');

    const projectB = await projectService.createProject(expertB_InternalId, { name: 'Voronka B' });

    // Expert A tries to access Expert B's project settings
    const checkRead = await projectService.checkProjectAccess(expertA_InternalId, projectB.id, 'funnel:read');
    assert.strictEqual(checkRead.allowed, false, 'Expert A must NOT have funnel:read on Expert B project');
    assert.strictEqual(checkRead.reason, 'access_denied_not_a_member');

    // Expert A tries to edit Expert B's project
    const checkWrite = await projectService.checkProjectAccess(expertA_InternalId, projectB.id, 'funnel:write');
    assert.strictEqual(checkWrite.allowed, false, 'Expert A must NOT have funnel:write on Expert B project');

    // Expert A tries to view Expert B's analytics
    const checkAnalytics = await projectService.checkProjectAccess(expertA_InternalId, projectB.id, 'analytics:read');
    assert.strictEqual(checkAnalytics.allowed, false, 'Expert A must NOT have analytics:read on Expert B project');

    // Expert A tries to read Expert B's CRM conversations
    const checkConvs = await projectService.checkProjectAccess(expertA_InternalId, projectB.id, 'conversations:read');
    assert.strictEqual(checkConvs.allowed, false, 'Expert A must NOT have conversations:read on Expert B project');
  });

  await test('08. Изменение роли или owner_id в запросе не дает чужой доступ', async () => {
    // Expert A creates a project trying to spoof owner_id = Expert B
    // Server ignores requested owner_id and forces user_id from token
    const newProj = await projectService.createProject(expertA_InternalId, {
      name: 'Скрытый проект',
      owner_id: expertB_InternalId // Spoof attempt
    });

    assert.strictEqual(newProj.owner_id, expertA_InternalId, 'Server must enforce owner_id = authenticated user ID');
  });

  // 5. Future Collaborator / Marketer Invitation Architecture
  await test('09. Архитектура приглашения маркетолога с гранулярными правами (Granular Member Permissions)', async () => {
    const projectsA = await projectService.getUserProjects(expertA_InternalId);
    const projectA = projectsA.owned[0];

    // By default, Marketer has NO access to Expert A's project
    const marketerUser = await db.get('SELECT * FROM users WHERE id = ?', ['user_demo_marketer_gromov']);
    const checkBeforeInvite = await projectService.checkProjectAccess(marketerUser.id, projectA.id, 'analytics:read');
    assert.strictEqual(checkBeforeInvite.allowed, false, 'Marketer has no access before explicit invitation');

    // Simulate expert inviting marketer with ONLY analytics:read permission (read-only analyst)
    const memberId = `pm_${Date.now()}`;
    await db.run(
      `INSERT INTO project_members (id, project_id, user_id, role, permissions, invited_by, status)
       VALUES (?, ?, ?, 'collaborator', ?, ?, 'active')`,
      [memberId, projectA.id, marketerUser.id, JSON.stringify(['analytics:read']), expertA_InternalId]
    );

    // Now marketer CAN read analytics
    const checkAnalytics = await projectService.checkProjectAccess(marketerUser.id, projectA.id, 'analytics:read');
    assert.strictEqual(checkAnalytics.allowed, true, 'Marketer can read analytics with permission');

    // But marketer CANNOT edit funnel or read private conversations
    const checkEdit = await projectService.checkProjectAccess(marketerUser.id, projectA.id, 'funnel:write');
    assert.strictEqual(checkEdit.allowed, false, 'Marketer CANNOT edit funnel without funnel:write');

    const checkChat = await projectService.checkProjectAccess(marketerUser.id, projectA.id, 'conversations:read');
    assert.strictEqual(checkChat.allowed, false, 'Marketer CANNOT view private conversations without permission');

    // Expert revokes access
    await db.run('UPDATE project_members SET status = ? WHERE id = ?', ['revoked', memberId]);
    const checkRevoked = await projectService.checkProjectAccess(marketerUser.id, projectA.id, 'analytics:read');
    assert.strictEqual(checkRevoked.allowed, false, 'Revoked member loses all access immediately');
  });

  // 6. Subscriptions: SmartFlow Platform vs Marketer Funnel Template
  await test('10. Разделение подписки SmartFlow и подписки на шаблон маркетолога', async () => {
    // 1. Platform subscription
    const platSub = await subscriptionService.getPlatformSubscription(expertA_InternalId);
    assert.strictEqual(platSub.plan_code, 'founder_free_100');
    assert.strictEqual(platSub.hasActiveAccess, true);

    // 2. Subscribe Expert A to Marketer's template
    const template = await db.get('SELECT * FROM funnel_templates WHERE is_demo = 1 LIMIT 1');
    const subResult = await subscriptionService.subscribeToTemplate(expertA_InternalId, template.id);

    assert(subResult.subscriptionId.startsWith('sub_fnl_'));
    assert(subResult.project, 'Subscribing to template must create an isolated expert project instance');
    assert.strictEqual(subResult.project.owner_id, expertA_InternalId);

    // Verify template creator still does NOT own or have access to expert's new instance
    const checkCreatorAccess = await projectService.checkProjectAccess(template.creator_id, subResult.project.id, 'conversations:read');
    assert.strictEqual(checkCreatorAccess.allowed, false, 'Template creator does NOT get access to expert instance');
  });

  await test('11. Отмена подписки НЕ удаляет данные эксперта (Data Retention Rule)', async () => {
    const template = await db.get('SELECT * FROM funnel_templates WHERE is_demo = 1 LIMIT 1');
    const subs = await subscriptionService.getExpertFunnelSubscriptions(expertA_InternalId);
    assert(subs.length > 0);

    const subToCancel = subs[0];
    const cancelRes = await subscriptionService.cancelFunnelSubscription(subToCancel.id, expertA_InternalId, 'Тест отмены');
    assert.strictEqual(cancelRes.success, true);

    // Verify records and instance in projects table are completely preserved
    const projectsStillHere = await projectService.getUserProjects(expertA_InternalId);
    assert(projectsStillHere.owned.length > 0, 'Projects must NOT be deleted upon subscription cancellation');

    const subInDb = await db.get('SELECT * FROM funnel_subscriptions WHERE id = ?', [subToCancel.id]);
    assert.strictEqual(subInDb.status, 'cancelled');
    assert.strictEqual(subInDb.auto_renew, 0);
  });

  // 7. Public Client Endpoint & Protection of Private Data
  await test('12. Клиентская ссылка на опубликованного AI-продавца и изоляция настроек', async () => {
    const projectsA = await projectService.getUserProjects(expertA_InternalId);
    const projectA = projectsA.owned[0];

    const publicView = await projectService.getPublicProjectBySlug(projectA.slug);
    assert(publicView, 'Public view must be accessible by slug');
    assert.strictEqual(publicView.name, projectA.name);
    assert(publicView.expert.name, 'Expert name is public');

    // Strict security check: Private prompts, CRM data, and owner_id are omitted!
    assert.strictEqual(publicView.owner_id, undefined, 'owner_id must NOT be exposed to clients');
    assert.strictEqual(publicView.stats, undefined, 'Internal financial stats must NOT be exposed to clients');
    assert.strictEqual(publicView.crm, undefined, 'CRM records must NOT be exposed to clients');
  });

  // 8. Server Restart Simulation & Data Durability
  await test('13. Перезапуск сервера не приводит к потере данных (Database Persistence)', async () => {
    // Close database connection
    db.closeDatabase();

    // Re-initialize from the same disk file
    db.initDatabase({ dbFile: TEST_DB_FILE, driver: TEST_DRIVER });

    // Verify Expert A and all data exist intact
    const restoredUser = await db.get('SELECT * FROM users WHERE id = ?', [expertA_InternalId]);
    assert(restoredUser, 'User must exist after restart');
    assert.strictEqual(restoredUser.display_name, 'Эксперт Алексей');

    const restoredProjects = await projectService.getUserProjects(expertA_InternalId);
    assert(restoredProjects.owned.length >= 2, 'Projects must exist intact after restart');
  });

  // 9. Production Security Verification
  await test('14. Production строго не допускает тестовый обход авторизации (Dev-login blocked in prod)', async () => {
    const express = require('express');
    const authRoutes = require('../server/routes/auth');
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);

    // Temporarily simulate production
    const config = require('../server/config');
    const originalProd = config.isProd;
    config.isProd = true;

    // Simulate request to /api/auth/dev-login
    const req = { body: { role: 'expert' } };
    let responseStatus = null;
    let responseBody = null;
    const res = {
      status(s) { responseStatus = s; return this; },
      json(b) { responseBody = b; return this; }
    };

    // Find the dev-login handler
    const devLoginRoute = authRoutes.stack.find(layer => layer.route && layer.route.path === '/dev-login');
    assert(devLoginRoute, 'dev-login route exists in auth router');
    await devLoginRoute.route.stack[0].handle(req, res, () => {});

    // Restore original isProd
    config.isProd = originalProd;

    assert.strictEqual(responseStatus, 403, 'dev-login must return 403 Forbidden in production');
    assert.strictEqual(responseBody.error, 'forbidden');
  });

  // 11. Photos and profile over real HTTP (the same Express app the server runs)
  const { app } = require('../server/index');
  const httpServer = await new Promise(resolve => {
    const srv = app.listen(0, () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  const tokenFor = async (tgUser) => authService.generateSessionToken(await authService.findOrCreateTelegramUser(tgUser, 'expert'));
  const tokenA = await tokenFor(expertA_Tg);
  const tokenB = await tokenFor(expertB_Tg);
  // Smallest valid JPEG header + filler: enough for the server's file-type check
  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
  const upload = (url, token, body, type = 'image/jpeg') => fetch(baseUrl + url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': type },
    body
  });

  await test('16. Загрузка своего фото: сохраняется и отдаётся по ссылке', async () => {
    const res = await upload('/api/me/photo', tokenA, fakeJpeg);
    assert.strictEqual(res.status, 201);
    const { photoUrl } = await res.json();
    assert(/^\/api\/media\/med_[a-f0-9]{32}$/.test(photoUrl), 'photo URL points to /api/media');

    const img = await fetch(baseUrl + photoUrl);
    assert.strictEqual(img.status, 200);
    assert.strictEqual(img.headers.get('content-type'), 'image/jpeg');
    assert.strictEqual(img.headers.get('x-content-type-options'), 'nosniff');
    assert(Buffer.from(await img.arrayBuffer()).equals(fakeJpeg), 'Served bytes equal uploaded bytes');

    // A new Telegram login (with a Telegram photo) must not replace the uploaded photo
    await authService.findOrCreateTelegramUser({ ...expertA_Tg, photo_url: 'https://t.me/i/userpic/320/a.jpg' }, 'expert');
    const me = await fetch(baseUrl + '/api/me/profile', { headers: { Authorization: `Bearer ${tokenA}` } }).then(r => r.json());
    assert.strictEqual(me.user.photoUrl, photoUrl, 'Uploaded photo wins over the Telegram photo');

    // Replacing the photo removes the old file
    const second = await upload('/api/me/photo', tokenA, fakeJpeg).then(r => r.json());
    assert.notStrictEqual(second.photoUrl, photoUrl);
    assert.strictEqual((await fetch(baseUrl + photoUrl)).status, 404, 'Old photo is deleted');
  });

  await test('17. Не-картинки и чужие консультанты отклоняются', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.strictEqual((await upload('/api/me/photo', tokenA, svg, 'image/svg+xml')).status, 400, 'SVG is rejected');
    assert.strictEqual((await upload('/api/me/photo', tokenA, Buffer.from('hello world, not an image'))).status, 400);
    assert.strictEqual((await upload('/api/me/photo', 'bad-token', fakeJpeg)).status, 401, 'Login required');
    const big = Buffer.concat([fakeJpeg, Buffer.alloc(2 * 1024 * 1024)]);
    assert.strictEqual((await upload('/api/me/photo', tokenA, big)).status, 413, 'More than 2 MB is rejected');

    const projectB = (await projectService.getUserProjects(expertB_InternalId)).owned[0];
    const foreign = await upload(`/api/projects/${projectB.id}/photo`, tokenA, fakeJpeg);
    assert.strictEqual(foreign.status, 403, 'Expert A cannot change the photo of Expert B consultant');

    const own = await upload(`/api/projects/${projectB.id}/photo`, tokenB, fakeJpeg);
    assert.strictEqual(own.status, 201);
    const { photoUrl } = await own.json();
    const after = (await projectService.getUserProjects(expertB_InternalId)).owned.find(p => p.id === projectB.id);
    assert.strictEqual(after.photo_url, photoUrl, 'Consultant photo is returned with the project');
    const publicView = await projectService.getPublicProjectBySlug(after.slug);
    assert.strictEqual(publicView.aiSeller.photoUrl, photoUrl, 'Clients see the consultant photo');
  });

  await test('18. Профиль: сохраняется, опасные ссылки отбрасываются, роль начинается с SI', async () => {
    const res = await fetch(baseUrl + '/api/me/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Алексей Эксперт',
        bio: 'Помогаю экспертам продавать',
        links: [
          { label: 'Instagram', url: 'https://instagram.com/alexey' },
          { label: 'Плохая', url: 'javascript:alert(1)' }
        ],
        isAdmin: true
      })
    });
    assert.strictEqual(res.status, 200);
    const { user } = await res.json();
    assert.strictEqual(user.displayName, 'Алексей Эксперт');
    assert.strictEqual(user.profile.bio, 'Помогаю экспертам продавать');
    assert.deepStrictEqual(user.profile.links, [{ label: 'Instagram', url: 'https://instagram.com/alexey' }]);
    assert.strictEqual(user.profile.isAdmin, undefined, 'Unknown fields are dropped');
    assert.strictEqual(user.profile.personalMode, false, 'Business profile view by default');
    const personal = await fetch(baseUrl + '/api/me/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...user.profile, personalMode: true })
    }).then(r => r.json());
    assert.strictEqual(personal.user.profile.personalMode, true, 'Switched to the personal profile');
    assert.strictEqual(personal.user.profile.bio, 'Помогаю экспертам продавать', 'Switching keeps the profile');
    const back = await fetch(baseUrl + '/api/me/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...personal.user.profile, personalMode: 'yes' })
    }).then(r => r.json());
    assert.strictEqual(back.user.profile.personalMode, false, 'Only true turns the personal view on');

    // A Telegram re-login keeps the name chosen in the app
    await authService.findOrCreateTelegramUser(expertA_Tg, 'expert');
    const me = await fetch(baseUrl + '/api/me/profile', { headers: { Authorization: `Bearer ${tokenA}` } }).then(r => r.json());
    assert.strictEqual(me.user.displayName, 'Алексей Эксперт');

    assert.strictEqual(projectService.normalizeRoleTitle('помощник'), 'SI-помощник');
    assert.strictEqual(projectService.normalizeRoleTitle('si-менеджер'), 'SI-менеджер');
    assert.strictEqual(projectService.normalizeRoleTitle('SI-консультант'), 'SI-консультант');
  });

  await test('19. Миграции: блоки только для PostgreSQL (RLS) не выполняются в SQLite', async () => {
    const sql = 'CREATE TABLE a (id TEXT);\n-- postgres-only:begin\nALTER TABLE a ENABLE ROW LEVEL SECURITY;\n-- postgres-only:end\n';
    assert(!migrator.sqlForDriver(sql, 'sqlite').includes('ROW LEVEL SECURITY'));
    assert(migrator.sqlForDriver(sql, 'postgres').includes('ROW LEVEL SECURITY'));
  });

  // 12. Chats with SI-consultants, "Связаться с человеком", bot notifications, Marketplace
  const config = require('../server/config');
  const telegramBot = require('../server/services/telegram-bot');
  const chatService = require('../server/services/chat-service');
  const clientTg = { id: 300003, first_name: 'Клиент', last_name: 'Сергей', username: 'client_sergey' };
  const tokenClient = await tokenFor(clientTg);
  const clientUser = await authService.findOrCreateTelegramUser(clientTg, 'expert');
  const api = (method, url, token, body) => fetch(baseUrl + url, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  const projectA = (await projectService.getUserProjects(expertA_InternalId)).owned[0];

  await test('15. Чат с SI-консультантом: только после входа, каждый видит только свою переписку', async () => {
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/messages`, null, { text: 'Привет' })).status, 401);

    // Opening the consultant's link: the SI writes first, only once
    const start = await api('POST', `/api/chat/${projectA.slug}/start`, tokenClient);
    assert.strictEqual(start.status, 201);
    assert.strictEqual(start.body.opener.sender, 'ai', 'The SI starts the conversation');
    const again = await api('POST', `/api/chat/${projectA.slug}/start`, tokenClient);
    assert.strictEqual(again.body.opener, null, 'No second greeting');

    const sent = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Сколько стоит?' });
    assert.strictEqual(sent.status, 201);
    assert.strictEqual(sent.body.message.sender, 'client');
    assert.strictEqual(sent.body.reply.sender, 'ai', 'SI answers');
    assert.strictEqual(sent.body.source, 'fallback', 'Without an OpenAI key the reply is the honest fallback');

    const mine = await api('GET', `/api/chat/${projectA.slug}/messages`, tokenClient);
    assert.deepStrictEqual(mine.body.messages.map(m => m.sender), ['ai', 'client', 'ai'], 'Messages in the right order');
    const other = await api('GET', `/api/chat/${projectA.slug}/messages`, tokenB);
    assert.strictEqual(other.body.messages.length, 0, 'Another person sees none of my messages');

    const list = await api('GET', '/api/chat', tokenClient);
    assert(list.body.chats.some(c => c.slug === projectA.slug), 'The chat appears in my chat list');
  });

  await test('20. OpenAI: SI получает оффер, правила и историю переписки', async () => {
    await projectService.updateProject(projectA.id, {
      offer: 'Разбор бизнеса за 60 минут',
      // Old auto-filled tariffs (never typed by the expert) must not reach the SI
      pricing_options: [{ id: 'p1', name: 'VIP Менторство', price: 200000 }]
    });
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    let sentToOpenAI = null;
    config.openaiApiKey = 'sk-test-not-real';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        // The funnel analysis of the same turn goes in a separate request (JSON answer)
        if (!body.response_format) sentToOpenAI = { url, headers: options.headers, body };
        return new Response(JSON.stringify({ choices: [{ message: { content: 'Разбор стоит 15 000 ₽.' } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      const sent = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Что вы предлагаете?' });
      assert.strictEqual(sent.body.source, 'openai');
      assert.strictEqual(sent.body.reply.text, 'Разбор стоит 15 000 ₽.');
      const system = sentToOpenAI.body.messages[0].content;
      assert(system.includes('Разбор бизнеса за 60 минут'), 'The offer is given to the SI');
      assert(system.includes('Не выдумывай'), 'The SI is told not to invent facts');
      assert(!system.includes('VIP Менторство'), 'Auto-filled tariffs are not used');
      assert.strictEqual(sentToOpenAI.body.messages.at(-1).content, 'Что вы предлагаете?');
      assert(sentToOpenAI.body.messages.some(m => m.role === 'assistant'), 'Earlier replies are sent as context');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
  });

  await test('21. «Связаться с человеком»: эксперту пишет бот, SI молчит, ответ эксперта приходит клиенту', async () => {
    telegramBot.testOutbox.length = 0;
    const req = await api('POST', `/api/chat/${projectA.slug}/human`, tokenClient, { reason: 'Хочу обсудить договор' });
    assert.strictEqual(req.status, 201);
    assert.strictEqual(req.body.notified, true);
    const toExpert = telegramBot.testOutbox.find(m => m.userId === expertA_InternalId);
    assert(toExpert && toExpert.text.includes('Хочу обсудить договор'), 'The expert gets a Telegram message');
    assert.strictEqual(toExpert.chat_id, String(expertA_Tg.id));
    assert.strictEqual(toExpert.reply_markup.inline_keyboard[0][0].url, `https://t.me/smartflow_ai_support_bot/app?startapp=I_${projectA.id}`);

    const paused = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Вы тут?' });
    assert.strictEqual(paused.body.reply, null, 'SI is paused while the expert answers');

    const inquiries = await api('GET', `/api/projects/${projectA.id}/clients/inquiries/list`, tokenA);
    const inquiry = inquiries.body.find(i => i.id === req.body.inquiryId);
    assert.strictEqual(inquiry.status, 'waiting');
    const foreign = await api('GET', `/api/projects/${projectA.id}/clients/inquiries/list`, tokenB);
    assert.strictEqual(foreign.status, 403, 'Another expert cannot see these requests');

    const reply = await api('POST', `/api/projects/${projectA.id}/conversations/${inquiry.client_id}/messages`, tokenA, { text: 'Здравствуйте! Давайте созвонимся.' });
    assert.strictEqual(reply.status, 201);
    const toClient = telegramBot.testOutbox.find(m => m.userId === clientUser.id);
    assert(toClient, 'The client gets a Telegram message about the reply');
    assert.strictEqual(toClient.reply_markup.inline_keyboard[0][0].url, `https://t.me/smartflow_ai_support_bot/app?startapp=${projectA.slug}`);
    const after = await api('GET', `/api/projects/${projectA.id}/clients/inquiries/list`, tokenA);
    assert.strictEqual(after.body.find(i => i.id === inquiry.id).status, 'answered');
    const history = await api('GET', `/api/chat/${projectA.slug}/messages`, tokenClient);
    assert.strictEqual(history.body.messages.at(-1).sender, 'expert_human', 'The client sees the expert reply');

    await api('POST', `/api/projects/${projectA.id}/clients/${inquiry.client_id}/si`, tokenA, { enabled: true });
    const resumed = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Спасибо!' });
    assert(resumed.body.reply, 'SI answers again after the expert turns it on');
  });

  await test('22. Лимит сообщений SI на клиента', async () => {
    const settings = projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings);
    await projectService.updateProject(projectA.id, { custom_ai_settings: { ...settings, clientLimit: 1 } });
    const first = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenB, { text: 'Вопрос 1' });
    assert(first.body.reply && first.body.reply.text !== chatService.LIMIT_TEXT);
    const second = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenB, { text: 'Вопрос 2' });
    assert.strictEqual(second.body.reply.text, chatService.LIMIT_TEXT, 'Limit message once');
    const third = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenB, { text: 'Вопрос 3' });
    assert.strictEqual(third.body.reply, null, 'Then the SI stays silent');
    await projectService.updateProject(projectA.id, { custom_ai_settings: settings });
  });

  await test('23. Маркетплейс: только включённые владельцем, у каждого своя ссылка на оплату', async () => {
    const before = await api('GET', '/api/marketplace');
    assert(!before.body.consultants.some(c => c.id === projectA.id), 'Not listed until the owner turns it on');
    assert(!before.body.consultants.some(c => c.slug === 'elena-mentor'), 'Demo rows never appear');

    const badLink = await api('PUT', `/api/projects/${projectA.id}`, tokenA, { payment_url: 'javascript:alert(1)' });
    assert.strictEqual(badLink.status, 400);
    const noOffer = await api('PUT', `/api/projects/${projectA.id}`, tokenA, { offer: '', is_listed: true });
    assert.strictEqual(noOffer.status, 400, 'An offer is required to be listed');
    const foreign = await api('PUT', `/api/projects/${projectA.id}`, tokenB, { is_listed: false });
    assert.strictEqual(foreign.status, 403);

    const ok = await api('PUT', `/api/projects/${projectA.id}`, tokenA, {
      offer: 'Разбор бизнеса за 60 минут', price_label: '15 000 ₽', payment_url: 'https://pay.example.com/alexey', is_listed: true
    });
    assert.strictEqual(ok.status, 200);
    const projectB = (await projectService.getUserProjects(expertB_InternalId)).owned[0];
    await api('PUT', `/api/projects/${projectB.id}`, tokenB, { offer: 'Другой оффер', payment_url: 'https://pay.example.com/boris', is_listed: true });

    const list = await api('GET', '/api/marketplace');
    const cardA = list.body.consultants.find(c => c.id === projectA.id);
    const cardB = list.body.consultants.find(c => c.id === projectB.id);
    assert.strictEqual(cardA.paymentUrl, 'https://pay.example.com/alexey');
    assert.strictEqual(cardB.paymentUrl, 'https://pay.example.com/boris', 'Each consultant has its own payment link');
    assert(cardA.stats.dialogs >= 2, 'Real number of dialogs');
    assert.strictEqual(cardA.custom_ai_settings, undefined, 'Instructions never leave the server');

    const profile = await api('GET', `/api/marketplace/profiles/${expertA_InternalId}`);
    assert.strictEqual(profile.status, 200);
    assert(profile.body.profile.consultants.some(c => c.id === projectA.id));
    assert(typeof profile.body.profile.trust === 'number');
  });

  await test('24. Жалобы и предложения SI-ассистенту сохраняются', async () => {
    const res = await api('POST', '/api/feedback', tokenClient, { text: 'Добавьте казахский язык' });
    assert.strictEqual(res.status, 201);
    const row = await db.get('SELECT * FROM feedback WHERE id = ?', [res.body.id]);
    assert.strictEqual(row.user_id, clientUser.id);
  });

  // 13. SI-brain: materials (text only), access per consultant, search for the SI
  const brainService = require('../server/services/brain-service');
  const uploadMaterial = (token, body, query) => fetch(`${baseUrl}/api/brain/materials?${new URLSearchParams(query)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  const priceText = 'Программа курса «Выход из операционки». Длительность — 8 недель, созвоны с куратором раз в неделю. ' +
    'Возврат денег возможен в течение 14 дней после старта.';
  let materialA = null;

  await test('25. SI-мозг: текст сохраняется, файл — нет; чужие консультанты и материалы недоступны', async () => {
    const projectB = (await projectService.getUserProjects(expertB_InternalId)).owned[0];
    const foreign = await uploadMaterial(tokenA, priceText, { name: 'курс.txt', consultants: projectB.id });
    assert.strictEqual(foreign.status, 403, 'Cannot give a material to another expert\'s consultant');

    const res = await uploadMaterial(tokenA, priceText, { name: 'курс.txt', consultants: projectA.id });
    assert.strictEqual(res.status, 201);
    materialA = res.body.material;
    assert.strictEqual(materialA.title, 'курс');
    assert.strictEqual(materialA.sourceType, 'txt');
    assert.deepStrictEqual(materialA.consultantIds, [projectA.id]);
    const columns = Object.keys(await db.get('SELECT * FROM brain_materials WHERE id = ?', [materialA.id]));
    assert(!columns.some(c => /data|file|blob/.test(c)), 'The file itself is not stored');

    assert.strictEqual((await uploadMaterial(tokenA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 1, 2, 3]), { name: 'x.png' })).status, 400, 'Images are rejected');
    assert.strictEqual((await uploadMaterial(tokenA, '%PDF-1.4 broken', { name: 'x.pdf' })).status, 400, 'A broken PDF gets a clear error');
    assert.strictEqual((await uploadMaterial('bad-token', priceText, { name: 'a.txt' })).status, 401);

    const listB = await api('GET', '/api/brain/materials', tokenB);
    assert.strictEqual(listB.body.materials.length, 0, 'Expert B does not see Expert A materials');
    assert.strictEqual((await api('DELETE', `/api/brain/materials/${materialA.id}`, tokenB)).status, 404);
    assert.strictEqual((await api('PUT', `/api/brain/materials/${materialA.id}/consultants`, tokenB, { consultantIds: [] })).status, 404);
    const listA = await api('GET', '/api/brain/materials', tokenA);
    assert.strictEqual(listA.body.materials[0].id, materialA.id);
    assert(listA.body.materials[0].preview.startsWith('Программа курса'), 'A preview of the text is shown');
  });

  await test('26. SI-мозг: чтение PDF и Word, разбивка на части', async () => {
    const pdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n' +
      '4 0 obj<</Length 60>>stream\nBT /F1 12 Tf 10 50 Td (Course lasts eight weeks, refund in 14 days) Tj ET\nendstream endobj\n' +
      '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
    const fromPdf = await brainService.extractText(pdf, 'course.pdf');
    assert.strictEqual(fromPdf.sourceType, 'pdf');
    assert(fromPdf.text.includes('Course lasts eight weeks'), 'PDF text is read');

    const JSZip = require('jszip');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>Стоимость курса — 25 000 рублей, оплата частями.</w:t></w:r></w:p></w:body></w:document>');
    const fromWord = await brainService.extractText(await zip.generateAsync({ type: 'nodebuffer' }), 'прайс.docx');
    assert.strictEqual(fromWord.sourceType, 'docx');
    assert(fromWord.text.includes('25 000 рублей'), 'Word text is read');

    await assert.rejects(brainService.extractText(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]), 'old.doc'), /\.docx/);
    const pieces = brainService.chunkText('Предложение номер один. '.repeat(200));
    assert(pieces.length > 3 && pieces.every(p => p.length <= 1200), 'Long text is cut into pieces');
  });

  await test('27. SI-мозг: SI получает подходящие отрывки только своих материалов', async () => {
    // A big material so search (not "everything") is used; one piece mentions the refund
    const filler = Array.from({ length: 12 }, (_, i) => `Раздел ${i + 1}. Упражнения для команды и делегирование задач, планёрки и отчёты. `.repeat(8)).join('\n\n');
    const big = await uploadMaterial(tokenA, `${filler}\n\nВозврат: деньги вернём полностью в течение 14 дней, если курс не подошёл.`, { name: 'книга.txt', consultants: projectA.id });
    assert.strictEqual(big.status, 201);

    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    let systemPrompt = null;
    config.openaiApiKey = 'sk-test-not-real';
    global.fetch = async (url, options) => {
      if (String(url) === 'https://api.openai.com/v1/embeddings') return new Response('{"error":{"message":"no balance"}}', { status: 429 });
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        if (!body.response_format) systemPrompt = body.messages[0].content; // not the funnel analysis
        return new Response(JSON.stringify({ choices: [{ message: { content: 'Да, вернём в течение 14 дней.' } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      const sent = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'А если не подойдёт, вернёте деньги?' });
      assert.strictEqual(sent.body.source, 'openai');
      assert(systemPrompt.includes('деньги вернём полностью'), 'The matching piece reaches the SI (word search without OpenAI embeddings)');
      assert(systemPrompt.includes('не выдавай материалы целиком'), 'The SI is told not to give away the materials');

      // Taken away from this consultant → the SI no longer gets it
      await api('PUT', `/api/brain/materials/${big.body.material.id}/consultants`, tokenA, { consultantIds: [] });
      await api('PUT', `/api/brain/materials/${materialA.id}/consultants`, tokenA, { consultantIds: [] });
      await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Так вернёте деньги?' });
      assert(!systemPrompt.includes('деньги вернём полностью') && !systemPrompt.includes('Материалы эксперта'), 'Materials not given to this SI are not used');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }

    // Deleting removes the text completely
    assert.strictEqual((await api('DELETE', `/api/brain/materials/${big.body.material.id}`, tokenA)).status, 200);
    const left = await db.get('SELECT COUNT(*) AS count FROM brain_chunks WHERE material_id = ?', [big.body.material.id]);
    assert.strictEqual(left.count, 0, 'The pieces of a deleted material are gone');
  });

  // 14. Support: user numbers, error codes, complaints with details, the support panel and fixes
  const supportService = require('../server/services/support-service');
  const errorHandler = require('../server/middleware/error-handler');
  const ownerTg = { id: 400004, first_name: 'Владелица', username: 'owner_sf' };
  const studentTg = { id: 500005, first_name: 'Студент', username: 'student_sf' };
  const tokenOwner = await tokenFor(ownerTg);
  const tokenStudent = await tokenFor(studentTg);
  const ownerUser = await authService.findOrCreateTelegramUser(ownerTg, 'expert');
  const studentUser = await authService.findOrCreateTelegramUser(studentTg, 'expert');

  await test('28. Короткий номер пользователя: выдаётся при входе, у всех разный, ищется однозначно', async () => {
    const me = await api('GET', '/api/auth/me', tokenClient);
    assert.match(me.body.user.supportCode, /^SF-\d{5}$/);
    const again = await api('GET', '/api/auth/me', tokenClient);
    assert.strictEqual(again.body.user.supportCode, me.body.user.supportCode, 'The number does not change');
    await db.run('UPDATE users SET support_code = NULL WHERE id = ?', [expertB_InternalId]);
    assert(await supportService.backfillSupportCodes() >= 1, 'People without a number get one');
    const codes = (await db.all('SELECT support_code FROM users WHERE support_code IS NOT NULL')).map(r => r.support_code);
    assert.strictEqual(new Set(codes).size, codes.length, 'Numbers are unique');
    assert.strictEqual(supportService.normalizeSupportCode('sf 48213'), 'SF-48213');
    const pub = await api('GET', `/api/marketplace/profiles/${clientUser.id}`);
    assert(!JSON.stringify(pub.body || {}).includes('SF-'), 'The number is not shown in public profiles');
  });

  await test('29. Код ошибки: на экране, в логе и в базе с номером человека, без личных данных', async () => {
    let body = null;
    let status = null;
    const res = { headersSent: false, status(s) { status = s; return this; }, json(b) { body = b; return this; } };
    await errorHandler(new Error('db is down'), { method: 'POST', originalUrl: '/api/chat/x/messages?secret=1', user: { userId: clientUser.id } }, res, () => {});
    assert.strictEqual(status, 500);
    assert.match(body.errorCode, /^[A-Z2-9]{4}$/);
    const row = await db.get('SELECT * FROM error_log WHERE code = ?', [body.errorCode]);
    assert.strictEqual(row.user_id, clientUser.id);
    assert.strictEqual(row.path, '/api/chat/x/messages', 'Query string (may hold secrets) is not logged');

    const client = await api('POST', '/api/support/errors', tokenClient, { code: 'k7p2', message: 'render chats/list: TypeError', route: 'chats / list' });
    assert.strictEqual(client.status, 201);
    assert.strictEqual(client.body.code, 'K7P2');
    const saved = await db.get(`SELECT * FROM error_log WHERE code = 'K7P2' AND source = 'client'`);
    assert.strictEqual(saved.user_id, clientUser.id);
  });

  let feedbackId = null;
  await test('30. Жалоба: прикладываются телефон, экран и коды ошибок; команде пишет бот с кнопкой «Открыть»', async () => {
    const before = telegramBot.testOutbox.length;
    config.adminUsers = [ownerTg.id.toString()];
    const res = await api('POST', '/api/feedback', tokenClient, {
      text: 'SI не отвечает',
      context: { platform: 'ios', tgVersion: '8.0', route: 'chats / chat / x', botCanWrite: true, secretField: 'dropped',
        recentErrors: [{ code: 'K7P2', status: 500, path: '/api/chat/x/messages', message: 'Ошибка' }] }
    });
    assert.strictEqual(res.status, 201);
    feedbackId = res.body.id;
    const row = await db.get('SELECT * FROM feedback WHERE id = ?', [feedbackId]);
    const ctx = JSON.parse(row.context);
    assert.strictEqual(ctx.platform, 'ios');
    assert.strictEqual(ctx.recentErrors[0].code, 'K7P2');
    assert.strictEqual(ctx.secretField, undefined, 'Unknown fields are dropped');
    const toOwner = telegramBot.testOutbox.slice(before).find(m => m.userId === ownerUser.id);
    assert(toOwner, 'The owner gets a bot message about the complaint');
    assert(toOwner.text.includes('SI не отвечает') && toOwner.text.includes('K7P2'));
    assert(toOwner.reply_markup.inline_keyboard[0][0].url.endsWith(`startapp=A_${feedbackId}`), 'Button opens the complaint');
  });

  await test('31. Панель поддержки: только команда; владелица добавляет студента по номеру', async () => {
    assert.strictEqual((await api('GET', '/api/admin/overview', tokenClient)).status, 403, 'Clients have no access');
    assert.strictEqual((await api('GET', '/api/admin/overview', tokenStudent)).status, 403, 'Not in the team yet');
    const overview = await api('GET', '/api/admin/overview', tokenOwner);
    assert.strictEqual(overview.status, 200);
    assert.strictEqual(overview.body.me.role, 'owner');
    assert(overview.body.feedback.new >= 1);
    assert.strictEqual((await api('GET', '/api/auth/me', tokenOwner)).body.user.staffRole, 'owner');

    const studentCode = (await api('GET', '/api/auth/me', tokenStudent)).body.user.supportCode;
    assert.strictEqual((await api('POST', '/api/admin/staff', tokenOwner, { supportCode: 'SF-00000' })).status, 404);
    assert.strictEqual((await api('POST', '/api/admin/staff', tokenOwner, { supportCode: studentCode.toLowerCase() })).status, 201);
    assert.strictEqual((await api('GET', '/api/admin/overview', tokenStudent)).body.me.role, 'support');
    assert.strictEqual((await api('GET', '/api/admin/staff', tokenStudent)).status, 403, 'Only the owner manages the team');

    const clientCode = (await api('GET', '/api/auth/me', tokenClient)).body.user.supportCode;
    const found = await api('GET', `/api/admin/users?q=${encodeURIComponent(clientCode)}`, tokenStudent);
    assert.strictEqual(found.body.users.length, 1);
    assert.strictEqual(found.body.users[0].id, clientUser.id);
    assert.strictEqual((await api('GET', '/api/admin/users?q=%40client_serg', tokenStudent)).body.users[0].id, clientUser.id, 'Search by @username');

    const card = await api('GET', `/api/admin/users/${clientUser.id}`, tokenStudent);
    assert.strictEqual(card.status, 200);
    assert(card.body.feedback.some(f => f.id === feedbackId));
    assert(card.body.errors.some(e => e.code === 'K7P2'));
    assert(card.body.chatsAsClient.length >= 1, 'The person\'s chats are listed');

    const byCode = await api('GET', '/api/admin/errors?code=k7p2', tokenStudent);
    assert(byCode.body.errors.length >= 1 && byCode.body.errors[0].user.id === clientUser.id, 'An error code leads to the person');

    const reply = await api('POST', `/api/admin/feedback/${feedbackId}/reply`, tokenStudent, { text: 'Починили, откройте чат заново', close: true });
    assert.strictEqual(reply.body.feedback.status, 'done');
    const mine = await api('GET', '/api/feedback/mine', tokenClient);
    assert.strictEqual(mine.body.feedback.find(f => f.id === feedbackId).reply, 'Починили, откройте чат заново', 'The answer is in the person\'s support chat');
    assert(telegramBot.testOutbox.some(m => m.userId === clientUser.id && m.text.includes('Починили')), 'The bot sends the answer');
  });

  await test('32. Исправления: «было → станет», только у этого человека, стоп при другом числе записей', async () => {
    await api('POST', `/api/chat/${projectA.slug}/human`, tokenClient, { reason: 'Позовите человека' });
    const chat = (await api('GET', `/api/admin/users/${clientUser.id}`, tokenStudent)).body.chatsAsClient.find(c => c.slug === projectA.slug);
    assert.strictEqual(chat.siPaused, true);

    // Another person's chat cannot be changed from this person's card
    const foreign = await api('POST', `/api/admin/users/${expertB_InternalId}/fixes/resume_si/preview`, tokenStudent, { params: { clientId: chat.clientId } });
    assert.strictEqual(foreign.status, 404);

    const url = `/api/admin/users/${clientUser.id}/fixes/resume_si`;
    const preview = await api('POST', `${url}/preview`, tokenStudent, { params: { clientId: chat.clientId } });
    assert.strictEqual(preview.body.preview.count, 1);
    assert.strictEqual(preview.body.preview.changes[0].after, 'отвечает');
    const wrong = await api('POST', `${url}/apply`, tokenStudent, { params: { clientId: chat.clientId }, expectedCount: 300 });
    assert.strictEqual(wrong.status, 409, 'Different number of records → stop');
    assert.strictEqual((await db.get('SELECT responsible_type FROM clients WHERE id = ?', [chat.clientId])).responsible_type, 'human', 'Nothing changed');
    const applied = await api('POST', `${url}/apply`, tokenStudent, { params: { clientId: chat.clientId }, expectedCount: 1 });
    assert.strictEqual(applied.status, 200);
    assert.strictEqual((await db.get('SELECT responsible_type FROM clients WHERE id = ?', [chat.clientId])).responsible_type, 'si');
    assert.strictEqual((await api('POST', `${url}/apply`, tokenStudent, { params: { clientId: chat.clientId }, expectedCount: 1 })).status, 409, 'Nothing to change twice');

    const reset = await api('POST', `/api/admin/users/${clientUser.id}/fixes/reset_device/apply`, tokenStudent, { expectedCount: 1 });
    assert.strictEqual(reset.status, 200);
    assert((await api('GET', '/api/auth/me', tokenClient)).body.user.clientResetAt, 'The app learns it must clear its cache');

    const log = await api('GET', '/api/admin/actions', tokenOwner);
    const entry = log.body.actions.find(a => a.action === 'fix:resume_si');
    assert(entry && entry.targetUserId === clientUser.id && entry.details.changes[0].before.includes('молчит'), 'Every fix is in the team log');

    const viewed = await api('GET', `/api/admin/users/${clientUser.id}/chats/${chat.clientId}`, tokenStudent);
    assert(viewed.body.messages.length > 0);
    assert((await db.get(`SELECT COUNT(*) AS count FROM admin_actions WHERE action = 'view_chat'`)).count >= 1, 'Reading a chat is logged');
  });

  await test('33. Блокировка: только владелица; заблокированный не может пользоваться приложением', async () => {
    const url = `/api/admin/users/${clientUser.id}/fixes/block_user`;
    assert.strictEqual((await api('POST', `${url}/preview`, tokenStudent, { params: { blocked: true } })).status, 403, 'Support cannot block');
    assert.strictEqual((await api('POST', `/api/admin/users/${studentUser.id}/fixes/block_user/apply`, tokenOwner, { params: { blocked: true }, expectedCount: 1 })).status, 409, 'A team member cannot be blocked');
    assert.strictEqual((await api('POST', `${url}/apply`, tokenOwner, { params: { blocked: true }, expectedCount: 1 })).status, 200);
    const blocked = await api('GET', '/api/chat', tokenClient);
    assert.strictEqual(blocked.status, 403);
    assert.strictEqual(blocked.body.code, 'USER_BLOCKED');
    const login = await fetch(`${baseUrl}/api/auth/telegram`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, clientTg) })
    });
    assert.strictEqual(login.status, 403, 'A blocked person cannot sign in');
    assert.strictEqual((await api('POST', `${url}/apply`, tokenOwner, { params: { blocked: false }, expectedCount: 1 })).status, 200);
    assert.strictEqual((await api('GET', '/api/chat', tokenClient)).status, 200, 'Unblocked again');
    config.adminUsers = [];
  });

  // 13. Business and one assistant
  const businessService = require('../server/services/business-service');
  const funnelService = require('../server/services/funnel-service');
  const assistantTg = { id: 400004, first_name: 'Анна', last_name: 'Помощник', username: 'anna_helper' };
  const tokenAssistant = await tokenFor(assistantTg);
  const assistantUser = await authService.findOrCreateTelegramUser(assistantTg, 'expert');
  const otherTg = { id: 500005, first_name: 'Олег', last_name: 'Второй', username: 'oleg_second' };
  const tokenOther = await tokenFor(otherTg);

  await test('35. Бизнес: появляется с включённым SI-продавцом, туда переносятся SI-продавцы, клиенты и переписки', async () => {
    const business = await db.get('SELECT * FROM businesses WHERE owner_id = ?', [expertA_InternalId]);
    assert(business, 'Expert A has a business: their SI-seller talks to clients');
    assert.strictEqual((await db.get('SELECT business_id FROM projects WHERE id = ?', [projectA.id])).business_id, business.id);
    const orphans = await db.get(
      `SELECT (SELECT COUNT(*) FROM clients WHERE project_id = ? AND (business_id IS NULL OR business_id <> ?)) +
              (SELECT COUNT(*) FROM conversations WHERE project_id = ? AND (business_id IS NULL OR business_id <> ?)) AS count`,
      [projectA.id, business.id, projectA.id, business.id]
    );
    assert.strictEqual(orphans.count, 0, 'All clients and messages of the SI-seller are in the business');
    const owner = await db.get('SELECT role FROM business_members WHERE business_id = ? AND user_id = ?', [business.id, expertA_InternalId]);
    assert.strictEqual(owner.role, 'owner');

    // Signing in does not create a business; creating an SI-seller in the Office does
    assert.strictEqual(await db.get('SELECT id FROM businesses WHERE owner_id = ?', [assistantUser.id]), null);
    const ownView = await api('GET', '/api/business', tokenAssistant);
    assert.strictEqual(ownView.body.business, null);
    const created = await api('POST', '/api/projects', tokenOther, { name: 'Oleg SI' });
    assert.strictEqual(created.status, 201);
    assert(created.body.business_id, 'The new SI-seller belongs to its owner\'s business');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS count FROM businesses WHERE owner_id = ?', [created.body.owner_id])).count), 1);
    await api('POST', '/api/projects', tokenOther, { name: 'Oleg SI 2' });
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS count FROM businesses WHERE owner_id = ?', [created.body.owner_id])).count), 1, 'One business per expert');
  });

  await test('36. Помощник: владелец приглашает по номеру SF-…, не больше одного', async () => {
    const assistantCode = (await api('GET', '/api/auth/me', tokenAssistant)).body.user.supportCode;
    const otherCode = (await api('GET', '/api/auth/me', tokenOther)).body.user.supportCode;
    assert.strictEqual((await api('POST', '/api/business/assistants', tokenAssistant, { supportCode: otherCode })).status, 400, 'No business — nobody to invite into');
    assert.strictEqual((await api('POST', '/api/business/assistants', tokenA, { supportCode: 'SF-00000' })).status, 404);
    const ownCode = (await api('GET', '/api/auth/me', tokenA)).body.user.supportCode;
    assert.strictEqual((await api('POST', '/api/business/assistants', tokenA, { supportCode: ownCode })).status, 400, 'Not yourself');

    telegramBot.testOutbox.length = 0;
    const added = await api('POST', '/api/business/assistants', tokenA, { supportCode: assistantCode.toLowerCase() });
    assert.strictEqual(added.status, 201);
    assert(added.body.members.some(m => m.userId === assistantUser.id && m.role === 'assistant'));
    assert(telegramBot.testOutbox.some(m => m.userId === assistantUser.id), 'The assistant gets a bot message');

    const second = await api('POST', '/api/business/assistants', tokenA, { supportCode: otherCode });
    assert.strictEqual(second.status, 409);
    assert.strictEqual(second.body.code, 'ASSISTANT_LIMIT', 'Only one assistant');
    assert.strictEqual(businessService.MAX_ASSISTANTS, 1);
    assert.strictEqual((await api('POST', '/api/business/assistants', tokenA, { supportCode: assistantCode })).status, 409, 'Already the assistant');

    const view = await api('GET', '/api/business', tokenAssistant);
    assert.strictEqual(view.body.assisting.length, 1);
    assert.strictEqual(view.body.assisting[0].ownerName, (await api('GET', '/api/auth/me', tokenA)).body.user.displayName);
  });

  await test('37. Права помощника проверяет сервер: клиенты и пауза SI — да, деньги, SI-мозг и настройки — нет', async () => {
    const list = await api('GET', '/api/projects', tokenAssistant);
    const assisted = list.body.assisting.find(p => p.id === projectA.id);
    assert(assisted, 'The assistant sees the business\'s SI-sellers');
    for (const hidden of ['payment_url', 'price_label', 'offer', 'custom_ai_settings', 'pricing_options', 'stats']) {
      assert(!(hidden in assisted), `No ${hidden} for the assistant`);
    }
    assert(!list.body.owned.some(p => p.id === projectA.id));

    const clients = await api('GET', `/api/projects/${projectA.id}/clients`, tokenAssistant);
    assert.strictEqual(clients.status, 200, 'Client cards are visible');
    assert(clients.body.length > 0 && clients.body.every(c => !('deal_value' in c)), 'No money in client cards');
    const card = await api('GET', `/api/projects/${projectA.id}/clients/${clients.body[0].id}`, tokenAssistant);
    assert.strictEqual(card.status, 200);
    assert(Array.isArray(card.body.events), 'The card shows the event journal');
    assert.strictEqual((await api('GET', `/api/projects/${projectA.id}/clients/inquiries/list`, tokenAssistant)).status, 200, '"Мне написали" is open');

    assert.strictEqual((await api('GET', `/api/projects/${projectA.id}`, tokenAssistant)).status, 403, 'No SI-seller settings and payment link');
    assert.strictEqual((await api('PUT', `/api/projects/${projectA.id}`, tokenAssistant, { payment_url: 'https://evil.example' })).status, 403, 'Cannot edit the SI-seller');
    assert.strictEqual((await api('GET', `/api/projects/${projectA.id}/analytics`, tokenAssistant)).status, 403);
    assert.strictEqual((await upload(`/api/projects/${projectA.id}/photo`, tokenAssistant, fakeJpeg)).status, 403);
    assert.strictEqual((await api('POST', '/api/business/assistants', tokenAssistant, { supportCode: 'SF-12345' })).status, 400, 'Cannot invite into someone else\'s business');
    const materialsA = (await api('GET', '/api/brain/materials', tokenA)).body.materials;
    const materialsAssistant = (await api('GET', '/api/brain/materials', tokenAssistant)).body.materials;
    assert(materialsA.length > 0 && materialsAssistant.length === 0, 'The owner\'s SI-brain is not visible');
    if (materialsA.length) {
      const del = await api('DELETE', `/api/brain/materials/${materialsA[0].id}`, tokenAssistant);
      assert.strictEqual(del.status, 404, 'Cannot change the owner\'s SI-brain');
    }
    assert.strictEqual((await api('GET', `/api/projects/${projectA.id}/clients`, tokenOther)).status, 403, 'Strangers still have no access');
  });

  await test('38. Автор сообщения, ответственный за диалог, пауза SI и журнал событий', async () => {
    telegramBot.testOutbox.length = 0;
    const human = await api('POST', `/api/chat/${projectA.slug}/human`, tokenClient, { reason: 'Нужен человек' });
    assert.strictEqual(human.status, 201);
    assert(telegramBot.testOutbox.some(m => m.userId === assistantUser.id && m.text.includes('Нужен человек')), 'The assistant is notified too');
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, clientUser.id]);
    assert.strictEqual(lead.responsible_type, 'human');
    assert.strictEqual(lead.responsible_user_id, expertA_InternalId, 'The owner is responsible by default');
    assert.strictEqual(lead.funnel_status, 'waiting_human');

    const reply = await api('POST', `/api/projects/${projectA.id}/conversations/${lead.id}/messages`, tokenAssistant, { text: 'Здравствуйте, я помощник.' });
    assert.strictEqual(reply.status, 201);
    assert.strictEqual(reply.body.authorType, 'assistant');
    assert.strictEqual(reply.body.authorUserId, assistantUser.id);
    const after = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
    assert.strictEqual(after.responsible_user_id, assistantUser.id, 'The assistant who answered is responsible now');
    assert.notStrictEqual(after.funnel_status, 'waiting_human');
    assert(telegramBot.testOutbox.some(m => m.userId === clientUser.id && m.text.includes('Помощник')), 'The client learns it was the assistant');

    const silent = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'А когда созвон?' });
    assert.strictEqual(silent.body.reply, null, 'SI is quiet while a person is responsible');
    assert.strictEqual((await api('GET', `/api/chat/${projectA.slug}/messages`, tokenClient)).body.siPaused, true);

    const resumed = await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/si`, tokenAssistant, { enabled: true });
    assert.strictEqual(resumed.status, 200, 'The assistant can resume the SI');
    assert.strictEqual((await db.get('SELECT responsible_type FROM clients WHERE id = ?', [lead.id])).responsible_type, 'si');
    const answered = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Хорошо' });
    assert(answered.body.reply && answered.body.reply.authorType === 'si', 'SI answers again');
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/si`, tokenAssistant, { enabled: false })).status, 200, 'And pause it');
    assert.strictEqual((await db.get('SELECT responsible_user_id FROM clients WHERE id = ?', [lead.id])).responsible_user_id, assistantUser.id);

    const authors = await db.all('SELECT DISTINCT author_type FROM conversations WHERE client_id = ?', [lead.id]);
    assert.deepStrictEqual(authors.map(a => a.author_type).sort(), ['assistant', 'client', 'owner', 'si'], 'Every message has its author type');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS count FROM conversations WHERE author_type IS NULL')).count), 0);

    const events = (await db.all('SELECT type FROM client_events WHERE client_id = ?', [lead.id])).map(e => e.type);
    for (const type of ['client_message', 'handed_to_human', 'human_replied', 'si_resumed', 'si_paused']) {
      assert(events.includes(type), `Journal has ${type}`);
    }
    const funnel = await api('GET', `/api/business/funnel?businessId=${lead.business_id}`, tokenAssistant);
    assert.strictEqual(funnel.status, 200);
    assert.deepStrictEqual(Object.keys(funnel.body.counts), ['not_finished', 'objections', 'waiting_human', 'bought', 'refused']);
    assert.strictEqual((await api('GET', `/api/business/funnel?businessId=${lead.business_id}`, tokenOther)).status, 404, 'Strangers see no funnel');
    const page = await api('GET', '/api/business/funnel?status=not_finished', tokenA);
    assert(page.body.clients.length <= funnelService.PAGE_SIZE);
  });

  await test('39. Воронка: цель-оффер — не дошли до конца / есть возражения, исходы купили и отказ', async () => {
    const next = funnelService.nextStatus;
    assert.strictEqual(next({ funnel_status: 'not_finished' }, 'client_message'), 'not_finished', 'No answer to the offer — the path goes on');
    assert.strictEqual(next({ funnel_status: 'not_finished' }, 'offer_answered'), 'objections', 'Answered the offer but has not bought');
    assert.strictEqual(next({ funnel_status: 'not_finished' }, 'objection'), 'objections', 'An objection');
    assert.strictEqual(next({ funnel_status: 'objections', offer_answered_at: 'x' }, 'client_message'), 'objections');
    assert.strictEqual(next({ funnel_status: 'objections', offer_answered_at: 'x' }, 'paid'), 'bought');
    assert.strictEqual(next({ funnel_status: 'objections', offer_answered_at: 'x' }, 'refused'), 'refused');
    assert.strictEqual(next({ funnel_status: 'bought' }, 'client_message'), 'bought', 'Outcome stays');
    assert.strictEqual(next({ funnel_status: 'refused', objection_at: 'x' }, 'reopened'), 'objections', 'Back into the funnel');
    assert.strictEqual(next({ funnel_status: 'bought' }, 'reopened'), 'not_finished');
    assert.strictEqual(next({ funnel_status: 'not_finished' }, 'handed_to_human'), 'waiting_human');
    assert.strictEqual(next({ funnel_status: 'waiting_human' }, 'client_message'), 'waiting_human');
    assert.strictEqual(next({ funnel_status: 'waiting_human', offer_answered_at: 'x' }, 'human_replied'), 'objections');
    assert.strictEqual(funnelService.STATUSES.not_finished, 'Не дошли до конца воронки');
    assert.strictEqual(funnelService.STATUSES.objections, 'Есть возражения');

    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, clientUser.id]);
    await db.run(`UPDATE clients SET funnel_status = 'not_finished', offer_answered_at = NULL WHERE id = ?`, [lead.id]);
    const fresh = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
    assert.strictEqual(await funnelService.recordEvent(fresh, 'offer_answered', { type: 'client' }), 'objections');
    const saved = await db.get('SELECT funnel_status, offer_answered_at FROM clients WHERE id = ?', [lead.id]);
    assert.strictEqual(saved.funnel_status, 'objections');
    assert(saved.offer_answered_at, 'The moment of the answer is kept');
  });

  await test('42. Сценарии «если…, то…» в методологии; SI отмечает оффер, возражения и отказ; итог отмечают люди', async () => {
    // Scenarios are saved inside the methodology; unknown conditions and actions are dropped
    const put = await api('PUT', `/api/projects/${projectA.id}`, tokenA, {
      custom_ai_settings: {
        ...projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings),
        scenarios: [
          { when: 'objection', words: 'дорого, нет денег', then: 'si_says', text: 'Мягко расскажи про рассрочку на 3 месяца' },
          { when: 'objection', words: 'дорого', then: 'notify', text: 'Можно дать скидку' },
          { when: 'refused', then: 'handover', text: '' },
          { when: 'hack', then: 'delete_everything' },
          { when: 'objection', then: 'si_says', text: '' }
        ],
        methodology: 'Сначала узнай цель клиента, потом расскажи про разбор. ' + 'x'.repeat(4000)
      }
    });
    assert.strictEqual(put.status, 200);
    const scenarios = put.body.custom_ai_settings.scenarios;
    assert.strictEqual(scenarios.length, 3, 'Only valid scenarios are kept');
    assert(scenarios.every(sc => /^scn_/.test(sc.id)));
    assert.strictEqual((await api('PUT', `/api/projects/${projectA.id}`, tokenAssistant, { custom_ai_settings: { scenarios: [] } })).status, 403, 'The assistant cannot change the methodology');

    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, clientUser.id]);
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/si`, tokenA, { enabled: true });
    await db.run(`UPDATE clients SET funnel_status = 'not_finished', offer_answered_at = NULL, objection_at = NULL, last_objection = NULL WHERE id = ?`, [lead.id]);
    await db.run(`DELETE FROM client_events WHERE client_id = ? AND type IN ('offer_sent', 'objection', 'scenario')`, [lead.id]);

    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let analysis = { offer_made: true, offer_answered: true, objection: 'дорого', refused: false };
    let system = '';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        if (body.response_format) {
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(analysis) } }] }), { status: 200 });
        }
        system = body.messages[0].content;
        return new Response(JSON.stringify({ choices: [{ message: { content: 'Понимаю вас. Есть рассрочка.' } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      telegramBot.testOutbox.length = 0;
      const sent = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Звучит интересно, но для меня это дорого' });
      assert.strictEqual(sent.status, 201);
      assert(system.includes('Мягко расскажи про рассрочку на 3 месяца'), 'The SI follows the "SI отвечает так" scenario');
      assert(system.includes('Методология эксперта') && system.includes('Сначала узнай цель клиента'), 'The general description goes to the SI');
      assert.strictEqual(put.body.custom_ai_settings.methodology.length, 3000, 'The description is limited to 3000 characters');
      assert(system.includes('«дорого»'), 'With the objection words');
      let row = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
      assert.strictEqual(row.funnel_status, 'objections');
      assert.strictEqual(row.last_objection, 'дорого');
      let types = (await db.all('SELECT type FROM client_events WHERE client_id = ?', [lead.id])).map(e => e.type);
      for (const type of ['offer_sent', 'offer_answered', 'objection', 'scenario']) assert(types.includes(type), `Journal has ${type}`);
      assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('Клиент возразил') && m.text.includes('Можно дать скидку')), 'The owner is told by the bot');

      telegramBot.testOutbox.length = 0;
      await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Всё же дорого' });
      assert(!telegramBot.testOutbox.some(m => m.text.includes('Клиент возразил')), 'A scenario fires once per client');
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS count FROM client_events WHERE client_id = ? AND type = 'offer_sent'`, [lead.id])).count), 1, 'The offer is noted once');

      analysis = { offer_made: false, offer_answered: false, objection: '', refused: true };
      await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Нет, спасибо, не буду' });
      row = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
      assert.strictEqual(row.funnel_status, 'refused');
      assert.strictEqual(row.responsible_type, 'human', '"Передать человеку" pauses the SI');
      assert(await db.get(`SELECT id FROM direct_inquiries WHERE client_id = ? AND status = 'waiting' AND reason LIKE 'Сценарий:%'`, [lead.id]), 'A request appears in "Мне написали"');

      // A broken analysis answer never breaks the chat
      analysis = 'not json';
      await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/si`, tokenA, { enabled: true });
      const ok = await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'Ещё вопрос' });
      assert.strictEqual(ok.status, 201);
      assert(ok.body.reply);
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }

    // "Купить" in the chat goes to the journal
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/events`, tokenClient, { type: 'buy_clicked' })).body.recorded, true);
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/events`, tokenClient, { type: 'paid' })).status, 400, 'The client cannot mark a payment');

    // People of the business mark the outcome
    const back = await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenAssistant, { outcome: 'reopened' });
    assert.strictEqual(back.status, 200);
    assert.strictEqual(back.body.funnelStatus, 'objections');
    const paid = await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'paid' });
    assert.strictEqual(paid.body.funnelStatus, 'bought');
    assert.strictEqual(paid.body.funnelLabel, 'Купили');
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'magic' })).status, 400);
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenOther, { outcome: 'refused' })).status, 403);

    const card = await api('GET', `/api/projects/${projectA.id}/clients/${lead.id}`, tokenA);
    const objection = card.body.events.find(e => e.type === 'objection');
    assert(objection && objection.detail === 'дорого', 'The journal shows the objection');
    assert(card.body.events.some(e => e.type === 'buy_clicked'));

    // Funnel screen: counts for 7 / 30 days and the list of one status with the SI-seller name
    const week = await api('GET', `/api/business/funnel?businessId=${lead.business_id}&days=7`, tokenAssistant);
    assert(week.body.counts.bought >= 1);
    const list = await api('GET', `/api/business/funnel?businessId=${lead.business_id}&days=30&status=bought`, tokenA);
    const item = list.body.clients.find(c => c.id === lead.id);
    assert(item && item.project_name === projectA.name);
    await db.run(`UPDATE clients SET last_activity = '2020-01-01 00:00:00' WHERE id = ?`, [lead.id]);
    const old = await api('GET', `/api/business/funnel?businessId=${lead.business_id}&days=7&status=bought`, tokenA);
    assert(!old.body.clients.some(c => c.id === lead.id), 'Old clients are outside the 7-day filter');
    await db.run(`UPDATE clients SET last_activity = CURRENT_TIMESTAMP WHERE id = ?`, [lead.id]);
  });

  await test('43. Чек об оплате: видят только люди бизнеса; подтверждение → «Купили» и ссылка на доступ; контакт из Telegram', async () => {
    await projectService.updateProject(projectA.id, { payment_url: 'https://pay.example.com/a', access_url: 'https://course.example.com/secret' });
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, clientUser.id]);
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'reopened' });

    // The access link is never shown publicly, to the assistant or to the SI
    const card = await api('GET', `/api/chat/${projectA.slug}`, tokenClient);
    assert(!JSON.stringify(card.body).includes('course.example.com'), 'The public card has no access link');
    const assisted = await projectService.getUserProjects(assistantUser.id);
    assert(!JSON.stringify(assisted).includes('course.example.com'), 'The assistant does not see the access link');
    const prompt = chatService && require('../server/services/si-engine').buildSystemPrompt(await db.get('SELECT * FROM projects WHERE id = ?', [projectA.id]), 'Эксперт');
    assert(!prompt.includes('course.example.com'), 'The SI does not know the access link');
    assert(prompt.includes('Отправить чек'), 'The SI asks for a receipt instead of confirming payments itself');

    const upload = (token, buf, type) => fetch(`${baseUrl}/api/chat/${projectA.slug}/receipts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': type },
      body: buf
    }).then(async r => ({ status: r.status, body: await r.json() }));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
    const pdf = Buffer.from('%PDF-1.4\n% receipt test file\n%%EOF\n');
    assert.strictEqual((await upload(tokenClient, Buffer.from('<svg onload=alert(1)></svg>  '), 'image/svg+xml')).status, 400, 'Only photos and PDF');

    telegramBot.testOutbox.length = 0;
    const sent = await upload(tokenClient, png, 'image/png');
    assert.strictEqual(sent.status, 201);
    const receiptId = sent.body.receipt.id;
    let row = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
    assert.strictEqual(row.funnel_status, 'waiting_human', 'A receipt waits for a person');
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('чек')), 'The owner is told');
    assert(telegramBot.testOutbox.some(m => m.userId === assistantUser.id && m.text.includes('чек')), 'The assistant is told');
    assert(await db.get(`SELECT id FROM direct_inquiries WHERE client_id = ? AND status = 'waiting' AND reason LIKE 'Прислал(а) чек%'`, [lead.id]), 'It is in "Мне написали"');

    const fileUrl = `${baseUrl}/api/projects/${projectA.id}/clients/${lead.id}/receipts/${receiptId}/file`;
    const asAssistant = await fetch(fileUrl, { headers: { Authorization: `Bearer ${tokenAssistant}` } });
    assert.strictEqual(asAssistant.status, 200);
    assert.strictEqual(asAssistant.headers.get('content-type'), 'image/png');
    assert(Buffer.from(await asAssistant.arrayBuffer()).equals(png), 'The same file comes back');
    assert.strictEqual((await fetch(fileUrl, { headers: { Authorization: `Bearer ${tokenOther}` } })).status, 403, 'Strangers cannot see receipts');
    assert.strictEqual((await fetch(fileUrl)).status, 401);
    assert.strictEqual((await api('GET', `/api/media/${receiptId}`)).status, 404, 'Never through the public photos');
    const client = await api('GET', `/api/projects/${projectA.id}/clients/${lead.id}`, tokenA);
    assert.strictEqual(client.body.receipts[0].status, 'new');
    assert(!JSON.stringify(client.body.receipts).includes('data_base64'));

    // The assistant confirms: "Купили", the client gets the access link in the chat and a bot message
    telegramBot.testOutbox.length = 0;
    const ok = await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/receipts/${receiptId}`, tokenAssistant, { action: 'confirm' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.funnelStatus, 'bought');
    assert(ok.body.message.text.includes('https://course.example.com/secret'));
    assert.strictEqual(ok.body.message.authorType, 'assistant');
    assert(telegramBot.testOutbox.some(m => m.userId === clientUser.id && m.text.includes('Оплата подтверждена')));
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/receipts/${receiptId}`, tokenA, { action: 'confirm' })).status, 409, 'Checked once');
    assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS count FROM direct_inquiries WHERE client_id = ? AND status = 'waiting' AND reason LIKE 'Прислал(а) чек%'`, [lead.id])).count), 0);

    // A second receipt (PDF) is not confirmed: the client is told kindly, the status leaves "waiting"
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'reopened' });
    const second = await upload(tokenClient, pdf, 'application/pdf');
    assert.strictEqual(second.status, 201);
    assert.strictEqual(second.body.receipt.mimeType, 'application/pdf');
    const no = await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/receipts/${second.body.receipt.id}`, tokenA, { action: 'reject' });
    assert.strictEqual(no.status, 200);
    assert.notStrictEqual(no.body.funnelStatus, 'waiting_human');
    assert(!no.body.message.text.includes('course.example.com'), 'No access link without a confirmed payment');
    const mine = await api('GET', `/api/chat/${projectA.slug}/receipts`, tokenClient);
    assert.deepStrictEqual(mine.body.receipts.map(r => r.status).sort(), ['confirmed', 'rejected']);

    // Contact: only Telegram's signed answer with the person's own contact
    const sign = (params) => {
      const check = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('\n');
      const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_BOT_TOKEN).digest();
      const q = new URLSearchParams(params);
      q.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
      return q.toString();
    };
    const now = String(Math.floor(Date.now() / 1000));
    const own = sign({ contact: JSON.stringify({ user_id: clientTg.id, phone_number: '77011234567', first_name: 'Клиент' }), auth_date: now });
    const foreign = sign({ contact: JSON.stringify({ user_id: 999999, phone_number: '77000000000' }), auth_date: now });
    const forged = own.replace('77011234567', '77019999999');
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/contact`, tokenClient, { response: forged })).status, 400, 'Changed data is rejected');
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/contact`, tokenClient, { response: foreign })).status, 400, 'Someone else\'s contact is rejected');
    const shared = await api('POST', `/api/chat/${projectA.slug}/contact`, tokenClient, { response: own });
    assert.strictEqual(shared.status, 200);
    assert.strictEqual(shared.body.phone, '+77011234567');
    assert.strictEqual((await api('GET', `/api/chat/${projectA.slug}/messages`, tokenClient)).body.contactShared, true);
    const withPhone = await api('GET', `/api/projects/${projectA.id}/clients/${lead.id}`, tokenAssistant);
    assert.strictEqual(withPhone.body.contact_phone, '+77011234567');
    assert(withPhone.body.contact_consent_at, 'The moment of consent is kept');
    assert(withPhone.body.events.some(e => e.type === 'contact_shared'));
  });

  await test('44. Своё условие в сценарии: SI замечает его в переписке и выполняет действие', async () => {
    const put = await api('PUT', `/api/projects/${projectA.id}`, tokenA, {
      custom_ai_settings: {
        ...projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings),
        scenarios: [
          { when: 'custom', condition: 'клиент спрашивает про рассрочку', then: 'notify', text: 'Предложить рассрочку' },
          { when: 'custom', condition: 'клиент из другой страны', then: 'si_says', text: 'Уточнить часовой пояс' },
          { when: 'custom', condition: '', then: 'notify' }
        ]
      }
    });
    assert.strictEqual(put.body.custom_ai_settings.scenarios.length, 2, 'An empty condition is dropped');
    assert.strictEqual(funnelService.normalizeScenarios(Array.from({ length: 30 }, () => ({ when: 'refused', then: 'notify' }))).length, 20, 'Up to 20 scenarios');
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, clientUser.id]);
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/si`, tokenA, { enabled: true });

    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let analysisPrompt = '';
    let system = '';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        if (body.response_format) {
          analysisPrompt = body.messages[0].content;
          return new Response(JSON.stringify({ choices: [{ message: { content: '{"offer_made":false,"offer_answered":false,"objection":"","refused":false,"conditions":[1, 7]}' } }] }), { status: 200 });
        }
        system = body.messages[0].content;
        return new Response(JSON.stringify({ choices: [{ message: { content: 'Да, можно частями.' } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      telegramBot.testOutbox.length = 0;
      await api('POST', `/api/chat/${projectA.slug}/messages`, tokenClient, { text: 'А можно платить частями?' });
      assert(analysisPrompt.includes('1. клиент спрашивает про рассрочку'), 'The SI looks for the expert\'s conditions');
      assert(system.includes('Если клиент из другой страны: Уточнить часовой пояс'), 'Custom "SI отвечает так" goes to the SI');
      assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('клиент спрашивает про рассрочку') && m.text.includes('Предложить рассрочку')));
      const condition = await db.get(`SELECT data FROM client_events WHERE client_id = ? AND type = 'condition' ORDER BY created_at DESC LIMIT 1`, [lead.id]);
      assert(condition && condition.data.includes('рассрочку'), 'A number that is not in the list is ignored');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
  });

  await test('45. Кнопки «Отправить чек» и «Поделиться контактом» — только когда разговор к этому подошёл', async () => {
    await projectService.updateProject(projectA.id, { payment_url: 'https://pay.example.com/a' });
    const fresh = { id: 600006, first_name: 'Новый', username: 'new_client' };
    const token = await tokenFor(fresh);
    await api('POST', `/api/chat/${projectA.slug}/start`, token);
    let thread = await api('GET', `/api/chat/${projectA.slug}/messages`, token);
    assert.deepStrictEqual(thread.body.tools, { contact: false, receipt: false, booking: false }, 'No buttons by default');

    // «Купить» pressed → "Отправить чек" appears
    await api('POST', `/api/chat/${projectA.slug}/events`, token, { type: 'buy_clicked' });
    thread = await api('GET', `/api/chat/${projectA.slug}/messages`, token);
    assert.strictEqual(thread.body.tools.receipt, true);
    assert.strictEqual(thread.body.tools.contact, false);

    // A person asks for the phone → "Поделиться контактом" appears
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(fresh, 'expert')).id]);
    await api('POST', `/api/projects/${projectA.id}/conversations/${lead.id}/messages`, tokenA, { text: 'Оставьте, пожалуйста, ваш номер — я перезвоню.' });
    thread = await api('GET', `/api/chat/${projectA.slug}/messages`, token);
    assert.strictEqual(thread.body.tools.contact, true);

    // Bought → no receipt button; contact shared → no contact button
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'paid' });
    await db.run('UPDATE clients SET contact_consent_at = CURRENT_TIMESTAMP WHERE id = ?', [lead.id]);
    thread = await api('GET', `/api/chat/${projectA.slug}/messages`, token);
    assert.deepStrictEqual(thread.body.tools, { contact: false, receipt: false, booking: false });

    // Without a payment link there is never a receipt button
    const t = await chatService.chatTools({ payment_url: null }, { id: lead.id, funnel_status: 'not_finished' }, [{ sender: 'ai', text: 'Пришлите чек' }]);
    assert.strictEqual(t.receipt, false);
    const si = await chatService.chatTools({ payment_url: 'https://x' }, { id: 'cli_none', funnel_status: 'not_finished' }, [{ sender: 'ai', text: 'Спасибо! Отправьте, пожалуйста, чек кнопкой «Отправить чек»' }]);
    assert.strictEqual(si.receipt, true, 'The SI asked for a receipt');
  });

  await test('46. «Будильник» и сценарий «Клиент замолчал»: ветка воронки, минуты, один раз за молчание', async () => {
    const scheduler = require('../server/services/scheduler-service');
    const followup = require('../server/services/followup-service');
    scheduler.register('silent-clients', followup.runSilentScenarios);
    const settings = projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings);
    const ago = (m) => new Date(Date.now() - m * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const save = (scenarios) => api('PUT', `/api/projects/${projectA.id}`, tokenA, { custom_ai_settings: { ...settings, scenarios } });

    const put = await save([
      { when: 'silent', minutes: 60, after: 'any', then: 'si_says', text: '' },
      { when: 'silent', minutes: 1440, after: 'objection', then: 'notify', text: 'Позвонить' },
      { when: 'silent', minutes: 1, after: 'nowhere', then: 'notify' }
    ]);
    const saved = put.body.custom_ai_settings.scenarios;
    assert.deepStrictEqual(saved.map(x => [x.minutes, x.after]), [[60, 'any'], [1440, 'objection'], [5, 'any']], 'Minutes 5..43200, unknown branch → any');
    assert(!require('../server/services/si-engine').buildSystemPrompt({ ...(await db.get('SELECT * FROM projects WHERE id = ?', [projectA.id])) }, 'Э').includes('Если клиент замолчал'), 'Silence is not a rule for the conversation');

    // A client who wrote, got an SI answer and has been silent for 90 minutes
    const silentTg = { id: 700007, first_name: 'Молчун' };
    const token = await tokenFor(silentTg);
    await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Сколько стоит?' });
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(silentTg, 'expert')).id]);
    const silence = async (minutes) => {
      await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(minutes), lead.id]);
      await db.run('UPDATE conversations SET created_at = ? WHERE client_id = ?', [ago(minutes), lead.id]);
      await db.run(`UPDATE client_events SET created_at = ? WHERE client_id = ?`, [ago(minutes), lead.id]);
    };
    await silence(90);
    // Someone who only opened the chat and never wrote is left alone
    const quietTg = { id: 700008, first_name: 'Просто открыл' };
    await api('POST', `/api/chat/${projectA.slug}/start`, await tokenFor(quietTg));
    const quiet = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(quietTg, 'expert')).id]);
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(90), quiet.id]);
    await db.run('UPDATE conversations SET created_at = ? WHERE client_id = ?', [ago(90), quiet.id]);
    const count = async (id) => (await chatService.history(projectA.id, id)).length;
    const before = await count(lead.id);

    telegramBot.testOutbox.length = 0;
    const run = (await scheduler.tick()).find(r => r.name === 'silent-clients');
    assert(!run.error, run.error);
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('молчит 5 мин')), 'First the 5-minute scenario tells the owner (one action per minute)');
    assert.strictEqual(await count(lead.id), before, 'The owner was told, the client got nothing yet');
    telegramBot.testOutbox.length = 0;
    await scheduler.tick();
    const after = await chatService.history(projectA.id, lead.id);
    assert.strictEqual(after.length, before + 1, 'The SI wrote one follow-up after 60 minutes');
    assert.strictEqual(after.at(-1).authorType, 'si');
    assert(telegramBot.testOutbox.some(m => m.userId === lead.external_client_id && m.text.includes('написал')), 'The client gets a bot message');
    assert.strictEqual((await chatService.history(projectA.id, quiet.id)).filter(m => m.authorType === 'si').length, 1, 'Only the opener for someone who never wrote');
    telegramBot.testOutbox.length = 0;
    await scheduler.tick();
    assert.strictEqual(await count(lead.id), before + 1, 'Once per silence');
    assert.strictEqual(telegramBot.testOutbox.length, 0, 'Each scenario once per silence');

    // Branch "после возражения": fires only when the client went silent after an objection
    await db.run(`UPDATE client_events SET created_at = ? WHERE client_id = ?`, [ago(1500), lead.id]);
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(1500), lead.id]);
    telegramBot.testOutbox.length = 0;
    await scheduler.tick();
    assert(!telegramBot.testOutbox.some(m => m.text.includes('Позвонить')), 'No objection — not this branch');
    const fresh = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
    await funnelService.recordEvent(fresh, 'objection', { type: 'client' }, { objection: 'дорого' });
    await db.run(`UPDATE client_events SET created_at = ? WHERE client_id = ? AND type = 'objection'`, [ago(1490), lead.id]);
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(1500), lead.id]);
    await scheduler.tick();
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('после возражения') && m.text.includes('Позвонить')), 'The objection branch tells the owner');

    // Branch "после оффера": the SI's last message is checked once (without OpenAI — by words)
    await save([{ when: 'silent', minutes: 60, after: 'offer', then: 'notify', text: 'Оффер без ответа' }]);
    await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'А что дальше?' });
    await db.run('UPDATE projects SET price_label = ? WHERE id = ?', ['25 000 ₽', projectA.id]);
    await chatService.saveMessage(await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]), { type: 'si' }, 'Участие стоит 25 000 ₽, можно нажать «Купить».');
    await silence(90);
    telegramBot.testOutbox.length = 0;
    await scheduler.tick();
    assert(telegramBot.testOutbox.some(m => m.text.includes('после оффера') && m.text.includes('Оффер без ответа')), 'The offer branch fires');
    assert((await db.all(`SELECT data FROM client_events WHERE client_id = ? AND type = 'offer_sent'`, [lead.id])).length >= 1, 'The offer goes to the journal');

    // Bought clients are left alone
    await save([{ when: 'silent', minutes: 60, after: 'any', then: 'si_says' }]);
    await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Я подумаю' });
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'paid' });
    await silence(90);
    const k = await count(lead.id);
    await scheduler.tick();
    assert.strictEqual(await count(lead.id), k, 'No follow-ups after buying');

    // Lease: a second copy of the server does not run the job at the same time
    await db.run(`UPDATE scheduler_jobs SET locked_until = ?, locked_by = 'srv_other' WHERE name = 'silent-clients'`, [new Date(Date.now() + 60000).toISOString().slice(0, 19).replace('T', ' ')]);
    assert.strictEqual((await scheduler.tick()).find(r => r.name === 'silent-clients').skipped, true);
    await db.run(`UPDATE scheduler_jobs SET locked_until = NULL WHERE name = 'silent-clients'`);
    assert((await scheduler.status()).jobs.find(j => j.name === 'silent-clients').runs >= 5);

    await projectService.updateProject(projectA.id, { custom_ai_settings: settings });
  });

  await test('47. Ветки воронки: «ответил так — отправь материал A, ответил вот так — B», ветка после ветки', async () => {
    const scheduler = require('../server/services/scheduler-service');
    const followup = require('../server/services/followup-service');
    scheduler.register('silent-clients', followup.runSilentScenarios);
    const settings = projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings);
    const put = await api('PUT', `/api/projects/${projectA.id}`, tokenA, {
      custom_ai_settings: { ...settings, scenarios: [
        { id: 'scn_newbiz', title: 'Новичок', when: 'custom', condition: 'клиент только начинает бизнес', then: 'send_text', text: 'Материал A: https://example.com/start' },
        { id: 'scn_pro', title: 'Опытный', when: 'custom', condition: 'у клиента уже есть бизнес', then: 'send_text', text: 'Материал B: https://example.com/pro' },
        { id: 'scn_after', title: 'Посмотрел?', when: 'silent', minutes: 30, after: 'scn_newbiz', then: 'send_text', text: 'Удалось посмотреть материал?' },
        { when: 'silent', minutes: 30, after: 'scn_missing', then: 'notify' },
        { when: 'custom', condition: 'что-то', then: 'send_text', text: '' }
      ] }
    });
    const saved = put.body.custom_ai_settings.scenarios;
    assert.deepStrictEqual(saved.map(x => x.title), ['Новичок', 'Опытный', 'Посмотрел?'], 'A branch after a missing branch and an empty material are dropped');

    const tg = { id: 700009, first_name: 'Ветка' };
    const token = await tokenFor(tg);
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let matched = [1];
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        const content = body.response_format
          ? JSON.stringify({ offer_made: false, offer_answered: false, objection: '', refused: false, conditions: matched })
          : 'Понимаю вас!';
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      const sent = await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Я только думаю открыть своё дело' });
      assert.strictEqual(sent.status, 201);
      let history = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body.messages;
      assert.strictEqual(history.at(-1).text, 'Материал A: https://example.com/start', 'Branch A sends material A after the SI reply');
      assert(!history.some(m => m.text.includes('Материал B')));

      matched = [2];
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Хотя у меня уже есть салон' });
      history = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body.messages;
      assert.strictEqual(history.at(-1).text, 'Материал B: https://example.com/pro', 'Branch B sends material B');

      matched = [1];
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Я новичок' });
      history = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body.messages;
      assert.strictEqual(history.filter(m => m.text.includes('Материал A')).length, 1, 'A material is sent once per client');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }

    // "Посмотрел?" goes after branch A — only for a silence that started after branch A fired
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(tg, 'expert')).id]);
    const ago = (m) => new Date(Date.now() - m * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(40), lead.id]);
    await db.run('UPDATE conversations SET created_at = ? WHERE client_id = ?', [ago(40), lead.id]);
    await db.run('UPDATE client_events SET created_at = ? WHERE client_id = ?', [ago(40), lead.id]);
    await db.run(`UPDATE client_events SET created_at = ? WHERE client_id = ? AND type = 'scenario'`, [ago(60), lead.id]);
    // Branch A fired before the client's last message ("Я новичок" did not fire it again): not after branch A
    await scheduler.tick();
    let history = await chatService.history(projectA.id, lead.id);
    assert(!history.some(m => m.text === 'Удалось посмотреть материал?'), 'Not after branch A this time');
    // Branch A fired after the client's last message → the follow-up branch fires
    await db.run(`UPDATE client_events SET created_at = ? WHERE client_id = ? AND type = 'scenario'`, [ago(35), lead.id]);
    await scheduler.tick();
    history = await chatService.history(projectA.id, lead.id);
    assert.strictEqual(history.at(-1).text, 'Удалось посмотреть материал?', 'The branch after branch A sends its text');

    await projectService.updateProject(projectA.id, { custom_ai_settings: settings });
  });

  await test('48. Условия только словами: кнопки («нажал «Купить»»), «после того, как…», слова в кавычках без OpenAI', async () => {
    const scheduler = require('../server/services/scheduler-service');
    const followup = require('../server/services/followup-service');
    scheduler.register('silent-clients', followup.runSilentScenarios);
    const settings = projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings);
    await projectService.updateProject(projectA.id, { payment_url: 'https://pay.example.com/a' });
    const put = await api('PUT', `/api/projects/${projectA.id}`, tokenA, {
      custom_ai_settings: { ...settings, scenarios: [
        { title: 'Рассрочка', when: 'custom', condition: 'клиент спросил про «рассрочку»', then: 'send_text', text: 'Рассрочка: https://example.com/split' },
        { title: 'Нажал купить', when: 'custom', condition: 'клиент нажал «Купить»', then: 'notify', text: 'Проверить оплату' },
        { title: 'После цены', when: 'silent', minutes: 30, after: 'text', afterText: 'SI назвал «цену»', then: 'send_text', text: 'Остались вопросы по цене?' },
        { when: 'silent', minutes: 30, after: 'text', afterText: '', then: 'notify' }
      ] }
    });
    const saved = put.body.custom_ai_settings.scenarios;
    assert.strictEqual(saved[2].afterText, 'SI назвал «цену»');
    assert.strictEqual(saved[3].after, 'any', 'Empty "после того, как" → any moment');

    // Without OpenAI: words in quotes match the client's message
    const tg = { id: 700010, first_name: 'Слова' };
    const token = await tokenFor(tg);
    await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'А есть рассрочку на 3 месяца?' });
    let history = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body.messages;
    assert.strictEqual(history.at(-1).text, 'Рассрочка: https://example.com/split', 'The quoted word works without OpenAI');

    // A button press is checked like a message
    telegramBot.testOutbox.length = 0;
    await api('POST', `/api/chat/${projectA.slug}/events`, token, { type: 'buy_clicked' });
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('Нажал купить') && m.text.includes('Проверить оплату')), '"Клиент нажал «Купить»" written in words fires on the button');

    // "Молчит после того, как SI назвал «цену»": checked on the last messages
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(tg, 'expert')).id]);
    await chatService.saveMessage(lead, { type: 'si' }, 'Хорошо! А по стоимости: цену эксперт назовёт на созвоне.');
    const ago = (m) => new Date(Date.now() - m * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(40), lead.id]);
    await db.run('UPDATE conversations SET created_at = ? WHERE client_id = ?', [ago(40), lead.id]);
    await db.run('UPDATE client_events SET created_at = ? WHERE client_id = ?', [ago(40), lead.id]);
    await scheduler.tick();
    await scheduler.tick();
    history = await chatService.history(projectA.id, lead.id);
    assert(history.some(m => m.text === 'Остались вопросы по цене?'), 'The silence after the described moment fires');

    await projectService.updateProject(projectA.id, { custom_ai_settings: settings });
  });

  await test('49. Уведомления сначала у Бадди в приложении, потом в Telegram; каждый видит только свои', async () => {
    telegramBot.testOutbox.length = 0;
    const sent = await telegramBot.notifyUser(expertA_InternalId, '⏰ Тест: клиент молчит 1 ч', { buttonText: 'Открыть', startParam: `I_${projectA.id}` });
    assert.strictEqual(sent, true, 'Telegram too');
    const mine = await api('GET', '/api/me/notifications', tokenA);
    assert.strictEqual(mine.status, 200);
    const note = mine.body.notifications.find(n => n.text === '⏰ Тест: клиент молчит 1 ч');
    assert(note, 'The notification is in Buddy');
    assert.strictEqual(note.startParam, `I_${projectA.id}`, 'It leads to the same place as the bot button');
    assert.strictEqual(note.read, false);
    assert(mine.body.unread >= 1);
    const other = await api('GET', '/api/me/notifications', tokenB);
    assert(!other.body.notifications.some(n => n.id === note.id), 'Nobody else sees it');
    assert.strictEqual((await api('POST', '/api/me/notifications/read', tokenB, { id: note.id })).status, 200);
    assert.strictEqual((await api('GET', '/api/me/notifications', tokenA)).body.notifications.find(n => n.id === note.id).read, false, 'Another person cannot mark it read');
    await api('POST', '/api/me/notifications/read', tokenA, { id: note.id });
    assert.strictEqual((await api('GET', '/api/me/notifications', tokenA)).body.notifications.find(n => n.id === note.id).read, true);
    await api('POST', '/api/me/notifications/read', tokenA, {});
    assert.strictEqual((await api('GET', '/api/me/notifications', tokenA)).body.unread, 0, '"Прочитать все"');
    // An unknown person: nothing breaks
    assert.strictEqual(await telegramBot.notifyUser('usr_does_not_exist', 'x'), false);
  });

  await test('50. Бадди — переписка: личный помощник, напоминания по часовому поясу, лимит 30 в день', async () => {
    const buddyService = require('../server/services/buddy-service');
    const scheduler = require('../server/services/scheduler-service');
    scheduler.register('buddy-reminders', buddyService.runReminders);
    const tg = { id: 700020, first_name: 'Айгерим' };
    const token = await tokenFor(tg);
    const user = await authService.findOrCreateTelegramUser(tg, 'expert');

    // Without OpenAI: an honest answer, the message is kept
    let res = await api('POST', '/api/buddy/messages', token, { text: 'Привет!', tzOffset: 300 });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.messages[0].sender, 'user');
    assert(res.body.messages[1].text.includes('пока не могу отвечать'));
    assert.strictEqual((await db.get('SELECT tz_offset_minutes FROM users WHERE id = ?', [user.id])).tz_offset_minutes, 300, 'The time zone of the phone is kept');

    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let answer = {};
    let prompt = '';
    let model = '';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        prompt = body.messages[0].content;
        model = body.model;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      // "Напомни завтра в 9:00" in Almaty time (UTC+5) → 04:00 UTC
      const local = new Date(Date.now() + 300 * 60000);
      local.setUTCDate(local.getUTCDate() + 1);
      const day = local.toISOString().slice(0, 10);
      answer = { reply: `Запомнил: завтра в 9:00 — позвонить маме.`, reminders: [{ text: 'позвонить маме', at: `${day} 09:00` }, { text: 'в прошлом', at: '2020-01-01 09:00' }], cancel: [], open: 'none' };
      res = await api('POST', '/api/buddy/messages', token, { text: 'Напомни завтра в 9 позвонить маме', tzOffset: 300 });
      assert.strictEqual(res.body.messages[1].text, 'Запомнил: завтра в 9:00 — позвонить маме.');
      assert(prompt.includes('Бадди') && prompt.includes('Айгерим'), 'Buddy knows who it talks to');
      assert.strictEqual(model, config.buddyModel, 'Buddy uses its own model setting');
      const reminders = await buddyService.activeReminders(user.id);
      assert.strictEqual(reminders.length, 1, 'Only a future reminder is kept');
      assert.strictEqual(String(reminders[0].remind_at instanceof Date ? reminders[0].remind_at.toISOString().slice(0, 19).replace('T', ' ') : reminders[0].remind_at), `${day} 04:00:00`, '09:00 in UTC+5 is 04:00 UTC');

      // A button to a section of the app
      answer = { reply: 'Экспертов можно найти в Маркетплейсе.', reminders: [], cancel: [], open: 'marketplace' };
      res = await api('POST', '/api/buddy/messages', token, { text: 'Где найти эксперта?', tzOffset: 300 });
      assert.strictEqual(res.body.messages[1].startParam, 'GO_marketplace');

      // "Что у меня запланировано?" — Buddy sees the list; cancel by number
      answer = { reply: 'Отменил.', reminders: [], cancel: [1], open: 'none' };
      await api('POST', '/api/buddy/messages', token, { text: 'Отмени напоминание про маму', tzOffset: 300 });
      assert(prompt.includes('позвонить маме'), 'Buddy is told the reminders');
      assert.strictEqual((await buddyService.activeReminders(user.id)).length, 0, 'Cancelled');

      // A reminder whose time has come: Buddy's message (+ Telegram), once
      await db.run('INSERT INTO buddy_reminders (id, user_id, text, remind_at) VALUES (?, ?, ?, ?)', ['rem_test1', user.id, 'выпить воды', '2020-01-01 00:00:00']);
      telegramBot.testOutbox.length = 0;
      await scheduler.tick();
      await scheduler.tick();
      const list = (await api('GET', '/api/buddy/messages', token)).body;
      assert.strictEqual(list.messages.filter(m => m.text === '⏰ Напоминаю: выпить воды').length, 1, 'The reminder came once');
      assert(list.unread >= 1, 'It is unread (red dot)');
      assert.strictEqual(telegramBot.testOutbox.filter(m => m.text.includes('выпить воды')).length, 1, 'And to Telegram');
      await api('POST', '/api/buddy/read', token);
      assert.strictEqual((await api('GET', '/api/buddy/messages', token)).body.unread, 0);

      // Nobody else sees this conversation
      assert(!(await api('GET', '/api/buddy/messages', tokenB)).body.messages.some(m => m.text.includes('маме')));

      // The daily limit: 30 messages; then one gentle message and no OpenAI calls
      for (let i = 0; i < 30; i++) {
        await db.run(`INSERT INTO notifications (id, user_id, text, sender, kind) VALUES (?, ?, 'x', 'user', 'chat')`, [`ntf_lim${i}`, user.id]);
      }
      prompt = '';
      res = await api('POST', '/api/buddy/messages', token, { text: 'Ещё вопрос', tzOffset: 300 });
      assert.strictEqual(res.body.limitReached, true);
      assert.strictEqual(res.body.messages[1].text, buddyService.LIMIT_TEXT);
      assert.strictEqual(prompt, '', 'No OpenAI after the limit');
      res = await api('POST', '/api/buddy/messages', token, { text: 'И ещё', tzOffset: 300 });
      assert.strictEqual(res.body.messages.length, 1, 'The limit message is said once a day');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
  });

  await test('51. Голосовые: до 1,5 минуты, расшифровка OpenAI, SI отвечает на текст, слушать могут только свои', async () => {
    const tg = { id: 700030, first_name: 'Голос' };
    const token = await tokenFor(tg);
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]);
    const upload = (body, seconds = 18, t = token) => fetch(`${baseUrl}/api/chat/${projectA.slug}/voice?seconds=${seconds}`, {
      method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'audio/webm' }, body
    }).then(async r => ({ status: r.status, body: await r.json() }));

    assert.strictEqual((await upload(Buffer.from('not audio at all, really'))).status, 400, 'Only real audio');

    // Without OpenAI: the voice is kept, the SI honestly asks to write instead
    let res = await upload(webm);
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.body.message.isVoice, true);
    assert.strictEqual(res.body.message.voiceSeconds, 18);
    assert(res.body.reply.text.includes('расслышать'));

    // With OpenAI: the transcript is the message, the SI answers it
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let transcribeModel = '';
    global.fetch = async (url, options) => {
      if (String(url) === 'https://api.openai.com/v1/audio/transcriptions') {
        transcribeModel = options.body.get('model');
        return new Response(JSON.stringify({ text: 'Сколько стоит ваш курс и есть ли рассрочка?' }), { status: 200 });
      }
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        const content = body.response_format ? '{"offer_made":false,"offer_answered":false,"objection":"","refused":false,"conditions":[]}' : 'Курс стоит 25 000 ₽, рассрочка есть.';
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      res = await upload(webm, 500);
      assert.strictEqual(res.status, 201);
      assert.strictEqual(transcribeModel, config.transcribeModel);
      assert.strictEqual(res.body.message.text, 'Сколько стоит ваш курс и есть ли рассрочка?', 'The transcript is the message');
      assert.strictEqual(res.body.message.voiceSeconds, 90, 'Up to 1.5 minutes');
      assert.strictEqual(res.body.reply.text, 'Курс стоит 25 000 ₽, рассрочка есть.', 'The SI answers the transcript');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }

    // Playing: the client, the owner and the assistant — yes; others — no
    const voiceId = res.body.message.voiceId;
    const mine = await fetch(`${baseUrl}/api/chat/${projectA.slug}/voice/${voiceId}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.strictEqual(mine.status, 200);
    assert.strictEqual(mine.headers.get('content-type'), 'audio/webm');
    assert.strictEqual((await fetch(`${baseUrl}/api/chat/${projectA.slug}/voice/${voiceId}`, { headers: { Authorization: `Bearer ${tokenB}` } })).status, 404, 'Another client cannot');
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(tg, 'expert')).id]);
    const ownerUrl = `${baseUrl}/api/projects/${projectA.id}/conversations/${lead.id}/voice/${voiceId}`;
    assert.strictEqual((await fetch(ownerUrl, { headers: { Authorization: `Bearer ${tokenA}` } })).status, 200, 'The owner can');
    assert.strictEqual((await fetch(ownerUrl, { headers: { Authorization: `Bearer ${tokenOther}` } })).status, 403, 'A stranger cannot');
    const history = (await api('GET', `/api/projects/${projectA.id}/conversations/${lead.id}/messages`, tokenA)).body;
    assert(history.some(m => m.voiceId === voiceId && m.isVoice), 'The expert sees the voice message with its transcript');

    // At most 20 voice messages a day per client
    for (let i = 0; i < 18; i++) {
      await db.run(`INSERT INTO voice_messages (id, project_id, client_id, mime_type, size_bytes, data_base64) VALUES (?, ?, ?, 'audio/webm', 1, 'AA==')`, [`voi_lim${i}`, projectA.id, lead.id]);
    }
    assert.strictEqual((await upload(webm)).status, 429);
  });

  await test('52. Календарь: окна владельца и помощника, запись в чате, без двойной брони, правила эксперта, напоминание', async () => {
    const calendarService = require('../server/services/calendar-service');
    const business = await db.get('SELECT id FROM businesses WHERE owner_id = ?', [expertA_InternalId]);
    let cal = await api('GET', '/api/business/calendar', tokenA);
    assert.strictEqual(cal.status, 200);
    assert.strictEqual(cal.body.role, 'owner');
    assert.strictEqual(cal.body.enabled, false, 'Closed until somebody has windows');
    assert.strictEqual((await api('GET', `/api/chat/${projectA.slug}/calendar`, tokenClient)).status, 404, 'No windows — no booking');

    // Only the owner sets rules and windows; the assistant sees the calendar
    const asAssistant = await api('GET', `/api/business/calendar?businessId=${business.id}`, tokenAssistant);
    assert.strictEqual(asAssistant.status, 200);
    assert.strictEqual(asAssistant.body.role, 'assistant');
    assert.strictEqual((await api('PUT', '/api/business/calendar/settings', tokenAssistant, { businessId: business.id, durationMinutes: 60 })).status, 403);
    assert.strictEqual((await api('GET', `/api/business/calendar?businessId=${business.id}`, tokenOther)).status, 404, 'A stranger does not see it');
    assert.deepStrictEqual((await api('GET', '/api/business/calendar', tokenClient)).body, { businessId: null }, 'No business — nothing is created');

    await api('PUT', '/api/business/calendar/settings', tokenA, { tzOffset: 300, durationMinutes: 60, clientCanCancel: true, clientCanReschedule: false, hoursBefore: 3 });
    const everyDay = (from, to) => [0, 1, 2, 3, 4, 5, 6].map(day => ({ day, from, to }));
    assert.strictEqual((await api('PUT', `/api/business/calendar/hosts/${expertA_InternalId}`, tokenA, { zoomUrl: 'http://zoom.us/j/1', windows: everyDay('10:00', '12:00') })).status, 400, 'Only https links');
    assert.strictEqual((await api('PUT', `/api/business/calendar/hosts/${clientUser.id}`, tokenA, { windows: everyDay('10:00', '12:00') })).status, 404, 'Only people of the business');
    assert.strictEqual((await api('PUT', `/api/business/calendar/hosts/${assistantUser.id}`, tokenAssistant, { businessId: business.id, windows: everyDay('10:00', '12:00') })).status, 403);
    await api('PUT', `/api/business/calendar/hosts/${expertA_InternalId}`, tokenA, { zoomUrl: 'https://zoom.us/j/111', windows: everyDay('10:00', '12:00') });
    cal = await api('PUT', `/api/business/calendar/hosts/${assistantUser.id}`, tokenA, { zoomUrl: 'https://zoom.us/j/222', windows: everyDay('10:00', '11:00') });
    assert.strictEqual(cal.status, 200);
    assert.strictEqual(cal.body.enabled, true);
    assert.deepStrictEqual(cal.body.hosts.find(h => h.userId === assistantUser.id).windows[0], { day: 0, from: '10:00', to: '11:00' });

    // Windows are in the business time (UTC+5): 10:00 there = 05:00 UTC; both people free at 10:00, only the owner at 11:00
    const slots = await calendarService.freeSlots(business.id, new Date('2026-10-13T00:00:00Z'));
    assert.strictEqual(slots.length, 28, '14 days × 2 hours');
    assert.strictEqual(slots[0].at, '2026-10-13T05:00:00.000Z');
    assert.deepStrictEqual(slots[0].hosts.sort(), [expertA_InternalId, assistantUser.id].sort());
    assert.deepStrictEqual(slots[1].hosts, [expertA_InternalId]);
    assert.strictEqual((await calendarService.freeSlots(business.id, new Date('2026-10-13T04:30:00Z')))[0].at, '2026-10-13T06:00:00.000Z', 'Not sooner than an hour from now');

    // The client books in the chat; the button appears when the conversation is about a meeting
    const view = await api('GET', `/api/chat/${projectA.slug}/calendar`, tokenClient);
    assert.strictEqual(view.status, 200);
    assert.strictEqual(view.body.meeting, null);
    const now = Date.now();
    const both = (await calendarService.freeSlots(business.id)).find(s => s.hosts.length === 2 && new Date(s.at) - now > 5 * 3600000);
    telegramBot.testOutbox.length = 0;
    const booked = await api('POST', `/api/chat/${projectA.slug}/calendar/book`, tokenClient, { at: both.at, tzOffset: 180 });
    assert.strictEqual(booked.status, 201);
    assert(['https://zoom.us/j/111', 'https://zoom.us/j/222'].includes(booked.body.meeting.zoomUrl), 'The Zoom link of the person who takes it');
    assert.strictEqual(booked.body.calendar.meeting.canCancel, true);
    assert.strictEqual(booked.body.calendar.meeting.canReschedule, false, 'The expert did not allow moving');
    const thread = await api('GET', `/api/chat/${projectA.slug}/messages`, tokenClient);
    assert(thread.body.messages.some(m => m.sender === 'ai' && m.text.includes('Вы записаны') && m.text.includes('zoom.us')));
    assert.strictEqual(thread.body.tools.booking, 'meeting');
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, clientUser.id]);
    assert(await funnelService.hasEvent(lead.id, 'booked'), '«Записался» in the journal');
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('Новая запись') && m.reply_markup.inline_keyboard[0][0].url.includes('CAL')));
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/calendar/book`, tokenClient, { at: both.at })).status, 409, 'One upcoming meeting per client');

    // No double booking: the second person takes the other host, the third gets "занято"
    const second = await api('POST', `/api/chat/${projectA.slug}/calendar/book`, tokenB, { at: both.at });
    assert.strictEqual(second.status, 201);
    assert.notStrictEqual(second.body.meeting.zoomUrl, booked.body.meeting.zoomUrl);
    const third = await api('POST', `/api/chat/${projectA.slug}/calendar/book`, tokenOther, { at: both.at });
    assert.strictEqual(third.status, 409);
    assert.strictEqual(third.body.code, 'TAKEN');
    await assert.rejects(db.run(
      `INSERT INTO meetings (id, business_id, client_id, host_user_id, starts_at, ends_at, status) VALUES ('mtg_dup', ?, ?, ?, ?, ?, 'booked')`,
      [business.id, lead.id, expertA_InternalId, (await db.get('SELECT starts_at FROM meetings WHERE id = ?', [booked.body.meeting.id])).starts_at, '2030-01-01 00:00:00']
    ), 'The database itself refuses a second booked meeting at the same time');

    // The expert's rules: moving is off; cancelling is on (more than 3 hours before)
    const meetingId = booked.body.meeting.id;
    const later = (await calendarService.freeSlots(business.id)).find(s => new Date(s.at) - now > 5 * 3600000);
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/calendar/${meetingId}/reschedule`, tokenClient, { at: later.at })).status, 403);
    await api('PUT', '/api/business/calendar/settings', tokenA, { clientCanReschedule: true });
    const moved = await api('POST', `/api/chat/${projectA.slug}/calendar/${meetingId}/reschedule`, tokenClient, { at: later.at });
    assert.strictEqual(moved.status, 200);
    assert.strictEqual((await db.get('SELECT status FROM meetings WHERE id = ?', [meetingId])).status, 'rescheduled');
    assert(await funnelService.hasEvent(lead.id, 'meeting_moved'));
    assert.strictEqual(calendarService.clientMay('cancel', { startsAt: new Date(now + 2 * 3600000).toISOString() }, { clientCanCancel: true, hoursBefore: 3 }), false, 'Too late to cancel by the rules');
    const cancelled = await api('POST', `/api/chat/${projectA.slug}/calendar/${moved.body.meeting.id}/cancel`, tokenClient);
    assert.strictEqual(cancelled.status, 200);
    assert.strictEqual(cancelled.body.calendar.meeting, null);
    assert(await funnelService.hasEvent(lead.id, 'meeting_cancelled'));

    // The assistant sees the meetings and may cancel; the outcome only after the start
    const bMeeting = second.body.meeting.id;
    assert.strictEqual((await api('POST', `/api/business/calendar/meetings/${bMeeting}`, tokenAssistant, { businessId: business.id, action: 'done' })).status, 400);
    const reminders = await calendarService.runMeetingReminders(new Date(new Date(second.body.meeting.startsAt).getTime() - 30 * 60000));
    assert.strictEqual(reminders.sent, 1, 'A reminder an hour before');
    assert(telegramBot.testOutbox.some(m => m.userId === expertB_InternalId && m.text.includes('Через час')), 'The client gets it');
    assert.strictEqual((await calendarService.runMeetingReminders(new Date(new Date(second.body.meeting.startsAt).getTime() - 20 * 60000))).sent, 0, 'Only once');
    const byAssistant = await api('POST', `/api/business/calendar/meetings/${bMeeting}`, tokenAssistant, { businessId: business.id, action: 'cancel' });
    assert.strictEqual(byAssistant.status, 200);
    assert.strictEqual(byAssistant.body.meetings.find(m => m.id === bMeeting).status, 'cancelled');
    assert.strictEqual((await api('POST', `/api/business/calendar/meetings/${bMeeting}`, tokenOther, { businessId: business.id, action: 'cancel' })).status, 404);

    // Close the calendar again for the next tests
    await db.run('DELETE FROM calendar_hosts WHERE business_id = ?', [business.id]);
  });

  const profileService = require('../server/services/profile-service');
  await test('53. Люди: поиск, переписка «Принять / Заблокировать», лимиты от спама, жалоба команде', async () => {
    const otherUserId = () => otherIdForSpam;
    const otherIdForSpam = (await authService.findOrCreateTelegramUser(otherTg, 'expert')).id;
    const meA = await db.get('SELECT * FROM users WHERE id = ?', [expertA_InternalId]);
    const nameA = profileService.toPublicUser(meA).displayName;
    // Search by name (any case), @username; not myself; hidden people are not found
    const q = nameA.slice(0, 4).toLowerCase();
    let found = await api('GET', `/api/people/search?q=${encodeURIComponent(q)}`, tokenClient);
    assert.strictEqual(found.status, 200);
    assert(found.body.people.some(p => p.id === expertA_InternalId), 'Found by the start of the name, lower case');
    assert(!JSON.stringify(found.body).includes('SF-'), 'No support numbers in search');
    assert.strictEqual((await api('GET', `/api/people/search?q=${encodeURIComponent(q)}`, tokenA)).body.people.some(p => p.id === expertA_InternalId), false, 'Not myself');
    assert((await api('GET', '/api/people/search?q=@client_ser', tokenA)).body.people.some(p => p.id === clientUser.id), 'Found by @username');
    assert.strictEqual((await api('GET', '/api/people/search?q=a', tokenA)).body.people.length, 0, 'At least 2 letters');
    assert.strictEqual((await api('GET', '/api/people/search?q=client', null)).status, 401, 'Only after signing in');
    // Keywords from the line under the name and «О себе», several words at once
    await profileService.updateProfile(clientUser.id, { headline: 'Коуч по продажам', bio: 'Помогаю экспертам запускать марафоны' });
    assert((await api('GET', '/api/people/search?q=' + encodeURIComponent('марафон коуч'), tokenA)).body.people.some(p => p.id === clientUser.id), 'Found by keywords');
    assert.strictEqual((await api('GET', '/api/people/search?q=' + encodeURIComponent('марафон дизайн'), tokenA)).body.people.some(p => p.id === clientUser.id), false, 'Every word must match');
    await api('PUT', '/api/people/visibility', tokenClient, { hidden: true });
    assert.strictEqual((await api('GET', '/api/people/search?q=@client_ser', tokenA)).body.people.length, 0, 'Hidden from search');
    assert.strictEqual((await api('GET', '/api/auth/me', tokenClient)).body.user.hiddenFromSearch, true);
    await api('PUT', '/api/people/visibility', tokenClient, { hidden: false });

    // The first message arrives with «Принять / Заблокировать»; Buddy + Telegram once per unread run
    telegramBot.testOutbox.length = 0;
    const url = `/api/people/${expertA_InternalId}`;
    assert.strictEqual((await api('POST', `/api/people/${clientUser.id}/messages`, tokenClient, { text: 'себе' })).status, 400, 'Not to myself');
    assert.strictEqual((await api('POST', `${url}/messages`, tokenClient, { text: 'Здравствуйте! Хочу познакомиться' })).status, 201);
    await api('POST', `${url}/messages`, tokenClient, { text: 'Я тоже из продаж' });
    assert.strictEqual(telegramBot.testOutbox.filter(m => m.userId === expertA_InternalId).length, 1, 'One notification while unread');
    assert(telegramBot.testOutbox[0].text.includes('хочет с вами пообщаться'));
    assert(telegramBot.testOutbox[0].reply_markup.inline_keyboard[0][0].url.includes(`U_${clientUser.id}`));
    await api('POST', `${url}/messages`, tokenClient, { text: 'Третье' });
    const fourth = await api('POST', `${url}/messages`, tokenClient, { text: 'Четвёртое' });
    assert.strictEqual(fourth.status, 429, 'Until accepted — at most 3 messages');

    let chatsA = (await api('GET', '/api/people/chats', tokenA)).body.chats;
    const forA = chatsA.find(c => c.person.id === clientUser.id);
    assert.strictEqual(forA.needsMyAnswer, true);
    assert.strictEqual(forA.unread, true);
    const convA = await api('GET', `/api/people/${clientUser.id}/messages`, tokenA);
    assert.deepStrictEqual(convA.body.messages.map(m => m.text), ['Здравствуйте! Хочу познакомиться', 'Я тоже из продаж', 'Третье'], 'In order');
    assert.strictEqual((await api('GET', '/api/people/chats', tokenA)).body.chats.find(c => c.person.id === clientUser.id).unread, false, 'Opened = read');
    assert.strictEqual((await api('GET', `/api/people/${clientUser.id}/messages`, tokenOther)).body.messages.length, 0, 'Others do not see it');

    // Answering accepts; then both write freely
    assert.strictEqual((await api('POST', `/api/people/${clientUser.id}/messages`, tokenA, { text: 'Привет! Рада знакомству' })).status, 201);
    assert.strictEqual((await api('GET', `${url}/messages`, tokenClient)).body.thread.status, 'accepted');
    assert.strictEqual((await api('POST', `${url}/messages`, tokenClient, { text: 'Отлично!' })).status, 201);

    // Voice (1.5 min), photo and a round video (30 s); files go only to the two people
    const sendFile = (kind, body, seconds = '') => fetch(`${baseUrl}${url}/files?kind=${kind}&seconds=${seconds}`, {
      method: 'POST', headers: { Authorization: `Bearer ${tokenClient}`, 'Content-Type': 'application/octet-stream' }, body
    }).then(async r => ({ status: r.status, body: await r.json() }));
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 1)]);
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(800, 2)]);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(800, 3)]);
    assert.strictEqual((await sendFile('photo', Buffer.from('<svg onload=alert(1)>  not a photo'))).status, 400, 'Only real photos');
    assert.strictEqual((await sendFile('gif', jpeg)).status, 400);
    const photo = await sendFile('photo', jpeg);
    assert.strictEqual(photo.status, 201);
    assert.strictEqual(photo.body.message.kind, 'photo');
    const voice = await sendFile('voice', webm, 500);
    assert.strictEqual(voice.body.message.seconds, 90, 'Voice up to 1.5 minutes');
    const circle = await sendFile('video', mp4, 45);
    assert.strictEqual(circle.body.message.kind, 'video');
    assert.strictEqual(circle.body.message.seconds, 30, 'A round video up to 30 seconds');
    const fileUrl = `/api/people/${clientUser.id}/files/${circle.body.message.fileId}`;
    const got = await fetch(baseUrl + fileUrl, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.strictEqual(got.status, 200, 'The other person gets the file');
    assert.strictEqual(got.headers.get('content-type'), 'video/mp4');
    assert.strictEqual((await fetch(`${baseUrl}/api/people/${clientUser.id}/files/${circle.body.message.fileId}`, { headers: { Authorization: `Bearer ${tokenOther}` } })).status, 404, 'Others do not');
    const listA = (await api('GET', '/api/people/chats', tokenA)).body.chats.find(c => c.person.id === clientUser.id);
    assert.strictEqual(listA.lastMessage, '🎥 Видео');

    // Block: the other side cannot write and does not find the blocker; unblock works
    const blocked = await api('POST', `/api/people/${clientUser.id}/answer`, tokenA, { action: 'block' });
    assert.strictEqual(blocked.body.thread.blockedByMe, true);
    const refused = await api('POST', `${url}/messages`, tokenClient, { text: 'Ещё' });
    assert.strictEqual(refused.status, 403);
    assert(!refused.body.message.includes('заблок'), 'The blocked person is not told about the block');
    assert.strictEqual((await api('GET', `/api/people/search?q=${encodeURIComponent(q)}`, tokenClient)).body.people.some(p => p.id === expertA_InternalId), false);
    await api('POST', `/api/people/${clientUser.id}/answer`, tokenA, { action: 'unblock' });
    assert.strictEqual((await api('POST', `${url}/messages`, tokenClient, { text: 'Снова на связи' })).status, 201);

    // The complaint goes to the team with the last messages; the person is blocked
    telegramBot.testOutbox.length = 0;
    const report = await api('POST', `/api/people/${expertA_InternalId}/report`, tokenOther, { reason: 'спам' });
    assert.strictEqual(report.status, 404, 'Only about a real conversation');
    assert.strictEqual((await api('POST', `${url}/report`, tokenClient, { reason: 'грубит' })).status, 200);
    // By its text: two complaints within one second have no fixed order
    const fb = await db.get(`SELECT * FROM feedback WHERE user_id = ? AND text LIKE ? ORDER BY created_at DESC LIMIT 1`, [clientUser.id, '%грубит%']);
    assert(fb && fb.text.includes('грубит') && fb.text.includes('Снова на связи'), 'The team sees the reason and the last messages');
    assert.strictEqual((await api('POST', `/api/people/${clientUser.id}/messages`, tokenA, { text: 'Почему?' })).status, 403, 'After a complaint the person is blocked');

    // At most 20 new conversations a day
    const peopleService = require('../server/services/people-service');
    for (let i = 0; i < peopleService.NEW_PER_DAY; i++) {
      await db.run(`INSERT INTO users (id, display_name) VALUES (?, ?)`, [`usr_spam_${i}`, `Цель ${i}`]);
      if (i < peopleService.NEW_PER_DAY - 1) await peopleService.send(otherUserId(), `usr_spam_${i}`, 'Реклама');
    }
    assert.strictEqual((await api('POST', `/api/people/usr_spam_${peopleService.NEW_PER_DAY - 1}/messages`, tokenOther, { text: 'Реклама' })).status, 201);
    await db.run(`INSERT INTO users (id, display_name) VALUES ('usr_spam_x', 'Ещё')`);
    assert.strictEqual((await api('POST', '/api/people/usr_spam_x/messages', tokenOther, { text: 'Реклама' })).status, 429);
  });

  await test('54. Шаги воронки: SI видит шаг клиента и ведёт дальше, материал шага, сценарии шага, «По шагам»', async () => {
    const settings = projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings);
    const put = await api('PUT', `/api/projects/${projectA.id}`, tokenA, {
      custom_ai_settings: {
        ...settings,
        steps: [
          { id: 'stp_hello', title: 'Знакомство', goal: 'узнать ситуацию клиента', doneWhen: 'клиент рассказал о себе или написал «готов»' },
          { id: 'stp_lesson', title: 'Материал', goal: 'дать бесплатный урок', doneWhen: 'клиент посмотрел урок', material: 'Вот бесплатный урок: https://example.com/lesson' },
          { title: '' },
          { id: 'stp_offer', title: 'Оффер', goal: 'предложить разбор' },
          ...Array.from({ length: 10 }, (_, i) => ({ title: `Лишний ${i}` }))
        ],
        scenarios: [
          { id: 'scn_onlesson', when: 'step_reached', step: 'stp_lesson', then: 'notify', text: 'Клиент получил урок' },
          { id: 'scn_lessonq', when: 'custom', step: 'stp_lesson', condition: 'клиент спрашивает про сертификат', then: 'notify' },
          { when: 'step_reached', step: 'stp_missing', then: 'notify' },
          { when: 'step_reached', then: 'notify' }
        ]
      }
    });
    assert.strictEqual(put.status, 200);
    const saved = put.body.custom_ai_settings;
    assert.strictEqual(saved.steps.length, 8, 'Up to 8 steps, a step without a title is dropped');
    assert.deepStrictEqual(saved.steps.slice(0, 3).map(s => s.id), ['stp_hello', 'stp_lesson', 'stp_offer']);
    assert.deepStrictEqual(saved.scenarios.map(s => s.id), ['scn_onlesson', 'scn_lessonq'], 'Scenarios of a missing step are dropped');
    await api('PUT', `/api/projects/${projectA.id}`, tokenA, { custom_ai_settings: { ...saved, steps: saved.steps.slice(0, 3) } });

    const tg = { id: 700054, first_name: 'Шаги' };
    const token = await tokenFor(tg);
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let stepsDone = 1;
    let conditions = [];
    let system = '';
    let analysisPrompt = '';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        if (body.response_format) {
          analysisPrompt = body.messages[0].content;
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ offer_made: false, offer_answered: false, objection: '', refused: false, conditions, steps_done: stepsDone }) } }] }), { status: 200 });
        }
        system = body.messages[0].content;
        return new Response(JSON.stringify({ choices: [{ message: { content: 'Понимаю!' } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    let lead;
    try {
      telegramBot.testOutbox.length = 0;
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Я веду блог, хочу продавать' });
      assert(system.includes('Сейчас клиент на шаге 1 «Знакомство»'), 'The SI sees the client\'s step');
      assert(system.includes('мягко переходи к шагу 2 «Материал»'));
      assert(!system.includes('https://example.com/lesson'), 'The material of a later step is not in the prompt');
      assert(analysisPrompt.includes('Клиент сейчас на шаге 1') && analysisPrompt.includes('пройден, когда клиент посмотрел урок'));
      assert(!analysisPrompt.includes('сертификат'), 'A condition of another step is not looked for');
      lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(tg, 'expert')).id]);
      assert.strictEqual(lead.step_id, 'stp_lesson', 'The client moved to the next step');
      let history = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body.messages;
      assert.deepStrictEqual(history.slice(-2).map(m => m.text), ['Понимаю!', 'Вот бесплатный урок: https://example.com/lesson'], 'The material comes after the SI reply');
      assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('Перешёл на шаг «Материал»') && m.text.includes('Клиент получил урок')));

      // On step 2: its condition is looked for; "steps_done" below the client's step never moves back
      stepsDone = 1;
      conditions = [1];
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'А сертификат будет?' });
      assert(system.includes('Сейчас клиент на шаге 2 «Материал»') && system.includes('уже получил отдельным сообщением'));
      assert(analysisPrompt.includes('1. клиент спрашивает про сертификат'));
      lead = await db.get('SELECT * FROM clients WHERE id = ?', [lead.id]);
      assert.strictEqual(lead.step_id, 'stp_lesson', 'The SI never moves a client back');
      assert(telegramBot.testOutbox.some(m => m.text.includes('клиент спрашивает про сертификат')));
      history = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body.messages;
      assert.strictEqual(history.filter(m => m.text.includes('бесплатный урок')).length, 1);
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }

    // Without OpenAI: a word in quotes from "пройден, когда"
    const tg2 = { id: 700055, first_name: 'Готов' };
    const token2 = await tokenFor(tg2);
    await api('POST', `/api/chat/${projectA.slug}/messages`, token2, { text: 'Я готов!' });
    const lead2 = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(tg2, 'expert')).id]);
    assert.strictEqual(lead2.step_id, 'stp_lesson', 'Quoted words move the client without OpenAI');

    // A person moves a client by hand (the assistant too); no material is sent
    const card = await api('GET', `/api/projects/${projectA.id}/clients/${lead.id}`, tokenAssistant);
    assert.deepStrictEqual(card.body.steps.map(s => s.title), ['Знакомство', 'Материал', 'Оффер']);
    assert.strictEqual(card.body.current_step_id, 'stp_lesson');
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/step`, tokenA, { stepId: 'stp_nope' })).status, 400);
    const moved = await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/step`, tokenAssistant, { stepId: 'stp_offer' });
    assert.strictEqual(moved.status, 200);
    assert(moved.body.events.some(e => e.type === 'step_reached' && e.detail === '«Оффер»' && e.actorType === 'assistant'));
    assert.strictEqual((await db.get('SELECT step_id FROM clients WHERE id = ?', [lead.id])).step_id, 'stp_offer');
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/step`, tokenOther, { stepId: 'stp_hello' })).status, 403, 'Strangers cannot move clients');

    // "По шагам": reached / here now / where they stop; the list of one step
    const report = await api('GET', `/api/business/funnel/steps?projectId=${projectA.id}`, tokenAssistant);
    assert.strictEqual(report.status, 200);
    const [s1, s2, s3] = report.body.steps;
    assert.strictEqual(s3.reached, 1);
    assert.strictEqual(s2.reached, 2);
    assert(s1.reached >= s2.reached + 1, 'Everyone reached the first step');
    assert.strictEqual(s2.here, 1);
    assert.strictEqual(report.body.stopStepId, s1.here > 1 ? 'stp_hello' : report.body.stopStepId);
    const onStep = await api('GET', `/api/business/funnel/steps?projectId=${projectA.id}&step=stp_lesson`, tokenA);
    assert.deepStrictEqual(onStep.body.clients.map(c => c.id), [lead2.id]);
    const first = await api('GET', `/api/business/funnel/steps?projectId=${projectA.id}&step=stp_hello`, tokenA);
    assert.strictEqual(first.body.clients.length, s1.here, 'The first step lists clients without a step too');
    assert.strictEqual((await api('GET', `/api/business/funnel/steps?projectId=${projectA.id}`, tokenOther)).status, 404);

    // A step is deleted: its scenarios go with it
    const fresh = projectService.safeJsonParse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [projectA.id])).custom_ai_settings);
    const cut = await api('PUT', `/api/projects/${projectA.id}`, tokenA, { custom_ai_settings: { ...fresh, steps: fresh.steps.filter(s => s.id !== 'stp_lesson') } });
    assert.deepStrictEqual(cut.body.custom_ai_settings.scenarios, []);

    await projectService.updateProject(projectA.id, { custom_ai_settings: settings });
  });

  await test('55. Календарь Бадди: планы словами, напоминание только по просьбе, встречи с экспертами, голосовые', async () => {
    const buddyService = require('../server/services/buddy-service');
    const tg = { id: 700056, first_name: 'Календарь' };
    const token = await tokenFor(tg);
    const user = await authService.findOrCreateTelegramUser(tg, 'expert');
    const local = new Date(Date.now() + 300 * 60000);
    local.setUTCDate(local.getUTCDate() + 1);
    const day = local.toISOString().slice(0, 10);

    // A meeting with an expert: the person is the client of projectA
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [projectA.id]);
    const lead = await chatService.leadForUser(project, user.id);
    await db.run(
      `INSERT INTO meetings (id, business_id, project_id, client_id, host_user_id, starts_at, ends_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'booked')`,
      ['mtg_buddycal', lead.business_id, project.id, lead.id, expertA_InternalId, `${day} 04:00:00`, `${day} 04:30:00`]
    );

    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let answer = {};
    let prompt = '';
    global.fetch = async (url, options) => {
      if (String(url) === 'https://api.openai.com/v1/audio/transcriptions') {
        return new Response(JSON.stringify({ text: 'Завтра в 18:00 ужин с Айнур' }), { status: 200 });
      }
      if (String(url).startsWith('https://api.openai.com/')) {
        prompt = JSON.parse(options.body).messages[0].content;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      answer = { reply: 'Добавил!', plans: [
        { text: 'Созвон с коучем по нутрициологии', at: `${day} 13:00`, remind_before: null },
        { text: 'Позвонить маме', at: `${day} 20:00`, remind_before: 30 }
      ], cancel: [], open: 'none' };
      const res = await api('POST', '/api/buddy/messages', token, { text: 'Завтра в 13 созвон с коучем, и напомни за полчаса позвонить маме в 20', tzOffset: 300 });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.calendarChanged, true);
      assert(prompt.includes('Встречи с экспертами') && prompt.includes(`Встреча: «${project.name}»`), 'Buddy knows the meetings');

      // «Напомни через 2 минуты» — the answer forgot remind_before: it is still a reminder
      answer = { reply: 'Напомню!', plans: [{ text: 'Проверить уведомления', at: `${day} 21:30`, remind_before: null }], cancel: [], open: 'none' };
      await api('POST', '/api/buddy/messages', token, { text: 'напомни проверить уведомления', tzOffset: 300 });
      const forgot = await db.get(`SELECT notify FROM buddy_reminders WHERE user_id = ? AND text = 'Проверить уведомления'`, [user.id]);
      assert.strictEqual(Number(forgot.notify), 1, '«напомни» always means a reminder');
      await db.run(`DELETE FROM buddy_reminders WHERE user_id = ? AND text = 'Проверить уведомления'`, [user.id]);

      // «Напомни через 2 минуты» just after midnight: the AI put yesterday's date — the server counts the time itself
      answer = { reply: 'Добавлено.', plans: [{ text: 'Проверить уведомления', at: '2020-01-01 00:17', remind_before: 0 }], cancel: [], open: 'none' };
      const t0 = Date.now();
      await api('POST', '/api/buddy/messages', token, { text: 'напомни через 2 минуты проверить уведомления', tzOffset: 300 });
      const soon = await db.get(`SELECT * FROM buddy_reminders WHERE user_id = ? AND text = 'Проверить уведомления'`, [user.id]);
      const at = soon.remind_at instanceof Date ? soon.remind_at : new Date(String(soon.remind_at).replace(' ', 'T') + 'Z');
      assert(at - t0 > 60000 && at - t0 < 4 * 60000, 'In about 2 minutes');
      assert.strictEqual(Number(soon.notify), 1);
      await db.run(`DELETE FROM buddy_reminders WHERE user_id = ? AND text = 'Проверить уведомления'`, [user.id]);
      // …and the AI gave no plan at all: still added, the words after the time become the text
      answer = { reply: 'Добавлено.', plans: [], cancel: [], open: 'none' };
      await api('POST', '/api/buddy/messages', token, { text: 'Напомни через полчаса выпить воды', tzOffset: 300 });
      assert(await db.get(`SELECT id FROM buddy_reminders WHERE user_id = ? AND text = 'Выпить воды' AND notify = 1`, [user.id]));
      await db.run(`DELETE FROM buddy_reminders WHERE user_id = ? AND text = 'Выпить воды'`, [user.id]);
      assert.strictEqual(buddyService.inMinutes('напомни через 5 минут'), 5);
      assert.strictEqual(buddyService.inMinutes('напомни через 2 часа позвонить'), 120);
      assert.strictEqual(buddyService.inMinutes('напомни через час'), 60);
      assert.strictEqual(buddyService.inMinutes('remind me in 10 minutes'), 10);
      assert.strictEqual(buddyService.inMinutes('через 5 минут созвон'), null, 'Only when asked to remind');

      // Voice: transcribed and answered like text; the recording is not kept
      answer = { reply: 'Записал ужин.', plans: [{ text: 'Ужин с Айнур', at: `${day} 18:00`, remind_before: null }], cancel: [], open: 'none' };
      const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 7)]);
      const voice = await fetch(`${baseUrl}/api/buddy/voice?seconds=4&tzOffset=300`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/webm' }, body: webm
      }).then(async r => ({ status: r.status, body: await r.json() }));
      assert.strictEqual(voice.status, 201);
      assert.strictEqual(voice.body.messages[0].kind, 'voice');
      assert.strictEqual(voice.body.messages[0].text, 'Завтра в 18:00 ужин с Айнур');
      const bad = await fetch(`${baseUrl}/api/buddy/voice`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: Buffer.from('not audio, just text') });
      assert.strictEqual(bad.status, 400);
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }

    // The calendar of tomorrow (Almaty day): meeting 09:00, call 13:00, dinner 18:00, mama 20:00
    const from = new Date(Date.parse(`${day}T00:00:00Z`) - 300 * 60000).toISOString();
    const to = new Date(Date.parse(`${day}T00:00:00Z`) - 300 * 60000 + 86400000).toISOString();
    const cal = await api('GET', `/api/buddy/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, token);
    assert.strictEqual(cal.status, 200);
    assert.deepStrictEqual(cal.body.items.map(i => i.title), [`Встреча: «${project.name}»`, 'Созвон с коучем по нутрициологии', 'Ужин с Айнур', 'Позвонить маме']);
    const [meeting, coach, , mama] = cal.body.items;
    assert.strictEqual(meeting.kind, 'meeting');
    assert.strictEqual(coach.remindAt, null, 'No reminder unless asked');
    assert.strictEqual(new Date(mama.startsAt) - new Date(mama.remindAt), 30 * 60000, 'Reminded 30 minutes before');
    assert.strictEqual((await api('GET', `/api/buddy/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, tokenB)).body.items.length, 0, 'Nobody else sees it');

    // The alarm clock sends only what was asked, with the time of the plan
    telegramBot.testOutbox.length = 0;
    await buddyService.runReminders(new Date(Date.parse(mama.remindAt) + 1000));
    assert(telegramBot.testOutbox.some(m => m.text === '⏰ Скоро, в 20:00: Позвонить маме'));
    assert(!telegramBot.testOutbox.some(m => m.text.includes('коучем') || m.text.includes('Айнур')), 'Plans without a reminder stay quiet');

    // Remove a plan: only my own
    assert.strictEqual((await api('DELETE', `/api/buddy/plans/${coach.id}`, tokenB)).status, 404);
    assert.strictEqual((await api('DELETE', `/api/buddy/plans/${coach.id}`, token)).status, 200);
    const after = await api('GET', `/api/buddy/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, token);
    assert(!after.body.items.some(i => i.id === coach.id));
    await db.run('DELETE FROM meetings WHERE id = ?', ['mtg_buddycal']);
  });

  await test('56. Отзывы: только после «Купили», один на SI-продавца, короткое имя, ответ эксперта, жалоба и скрытие', async () => {
    const tg = { id: 700057, first_name: 'Анна', last_name: 'Каримова' };
    const token = await tokenFor(tg);
    const user = await authService.findOrCreateTelegramUser(tg, 'expert');
    await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Здравствуйте, интересует курс' });
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, user.id]);
    await db.run('UPDATE projects SET is_listed = 1, status = ? WHERE id = ?', ['active', projectA.id]);

    let mine = await api('GET', `/api/chat/${projectA.slug}/review`, token);
    assert.strictEqual(mine.body.canReview, false);
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/review`, token, { rating: 5, text: 'Супер' })).status, 403, 'Only after a purchase');

    // The expert marks "Купил" → the client may write one review
    await api('POST', `/api/projects/${projectA.id}/clients/${lead.id}/funnel`, tokenA, { outcome: 'paid' });
    assert.strictEqual((await api('GET', `/api/chat/${projectA.slug}/review`, token)).body.canReview, true);
    assert.strictEqual((await api('POST', `/api/chat/${projectA.slug}/review`, token, { rating: 7 })).status, 400, 'Rating 1–5');
    telegramBot.testOutbox.length = 0;
    const created = await api('POST', `/api/chat/${projectA.slug}/review`, token, { rating: 4, text: 'Очень помогло разобраться в продажах' });
    assert.strictEqual(created.status, 201);
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('4 из 5') && m.text.includes('Анна К.')), 'The expert learns about a new review');
    const changed = await api('POST', `/api/chat/${projectA.slug}/review`, token, { rating: 5, text: 'Очень помогло разобраться в продажах!' });
    assert.strictEqual(changed.status, 200, 'The same review is changed, not a second one');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM reviews WHERE project_id = ?', [projectA.id])).n), 1);

    // Public: the short name only, the average
    let pub = await api('GET', `/api/marketplace/consultants/${projectA.id}/reviews`);
    assert.strictEqual(pub.status, 200);
    assert.deepStrictEqual([pub.body.count, pub.body.average], [1, 5]);
    assert.strictEqual(pub.body.reviews[0].name, 'Анна К.');
    assert(!JSON.stringify(pub.body).includes('Каримова') && !JSON.stringify(pub.body).includes(user.id), 'No full name or id');
    const card = (await api('GET', `/api/marketplace/consultants/${projectA.id}`)).body.consultant;
    assert.deepStrictEqual(card.reviews, { count: 1, average: 5 });

    // The expert answers, cannot delete; the assistant and strangers cannot answer
    const reviewId = pub.body.reviews[0].id;
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/reviews/${reviewId}/reply`, tokenB, { text: 'x' })).status, 403);
    const replied = await api('POST', `/api/projects/${projectA.id}/reviews/${reviewId}/reply`, tokenA, { text: 'Спасибо, Анна!' });
    assert.strictEqual(replied.status, 200);
    assert.strictEqual((await api('GET', `/api/marketplace/consultants/${projectA.id}/reviews`)).body.reviews[0].reply, 'Спасибо, Анна!');
    assert.strictEqual((await api('DELETE', `/api/projects/${projectA.id}/reviews/${reviewId}`, tokenA)).status, 404, 'There is no way to delete');

    // A complaint goes to the team; the team hides the review on the author's card
    assert.strictEqual((await api('POST', `/api/marketplace/reviews/${reviewId}/report`, tokenB, { reason: 'неправда' })).status, 200);
    const fb = await db.get(`SELECT text FROM feedback WHERE user_id = ? AND text LIKE ? LIMIT 1`, [expertB_InternalId, '%Жалоба на отзыв%']);
    assert(fb && fb.text.includes('неправда'));
    const fixes = require('../server/services/support-fixes');
    await fixes.applyFix('review_visibility', user.id, { reviewId, visible: false }, 1, { userId: expertA_InternalId, role: 'owner' });
    pub = await api('GET', `/api/marketplace/consultants/${projectA.id}/reviews`);
    assert.deepStrictEqual([pub.body.count, pub.body.reviews.length], [0, 0], 'A hidden review is not shown nor counted');
    assert.strictEqual((await api('GET', `/api/chat/${projectA.slug}/review`, token)).body.review.hidden, true, 'The author still sees it');
    await db.run('DELETE FROM reviews WHERE id = ?', [reviewId]);
  });

  await test('57. PostHog: события только с сервера, без личных данных; без ключа ничего не отправляется', async () => {
    const analytics = require('../server/services/analytics-service');
    const sent = [];
    analytics._setClientForTests({ capture: (e) => sent.push(e) });
    try {
      const tg = { id: 700058, first_name: 'Айгуль', last_name: 'Секретова', username: 'aigul_secret' };
      const login = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tg), role: 'expert' });
      assert.strictEqual(login.status, 200);
      const token = login.body.token;
      const user = await authService.findOrCreateTelegramUser(tg, 'expert');
      await api('POST', `/api/chat/${projectA.slug}/start`, token);
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Мой телефон +77011234567, хочу купить' });
      await api('POST', `/api/chat/${projectA.slug}/events`, token, { type: 'buy_clicked' });
      await api('POST', '/api/buddy/messages', token, { text: 'Привет', tzOffset: 300 });

      const names = sent.map(e => e.event);
      for (const e of ['app_opened', 'si_chat_started', 'funnel_client_message', 'funnel_buy_clicked', 'buddy_message']) {
        assert(names.includes(e), `${e} is sent`);
      }
      const all = JSON.stringify(sent);
      for (const secret of ['Айгуль', 'Секретова', 'aigul_secret', '700058', '+77011234567', 'хочу купить', user.id]) {
        assert(!all.includes(secret), `No personal data: ${secret}`);
      }
      const mine = sent.filter(e => e.event === 'funnel_buy_clicked')[0];
      assert.strictEqual(mine.distinctId, analytics.personId(user.id), 'The same pseudonymous id for the person');
      assert.strictEqual(mine.properties.project_id, projectA.id);
    } finally {
      analytics._setClientForTests(null);
    }
    // Without POSTHOG_API_KEY (and in tests) nothing is sent and nothing breaks
    assert.strictEqual(analytics.isConfigured(), false);
    analytics.capture('anything', 'usr_x', { name: 'x' });
    assert.strictEqual((await api('GET', '/api/health')).body.posthog.configured, false);
  });

  await test('65. Амплитуда: те же события, что в PostHog, без личных данных; сбой Амплитуды ничего не ломает', async () => {
    const analytics = require('../server/services/analytics-service');
    const batches = [];
    let failNext = 0;
    analytics._setAmplitudeSenderForTests(async (events) => {
      if (failNext > 0) {
        failNext--;
        const err = new Error('Amplitude 503');
        err.retry = true;
        throw err;
      }
      batches.push(events);
    });
    const posthog = [];
    analytics._setClientForTests({ capture: (e) => posthog.push(e) });
    try {
      const tg = { id: 700065, first_name: 'Клиент', last_name: 'Тестовый', username: 'test_client_secret' };
      const login = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tg) });
      assert.strictEqual(login.status, 200);
      const token = login.body.token;
      const user = await authService.findOrCreateTelegramUser(tg, 'expert');
      await api('POST', `/api/chat/${projectA.slug}/start`, token);
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Мой номер +77019876543' });
      await api('POST', `/api/chat/${projectA.slug}/events`, token, { type: 'buy_clicked' });

      // Amplitude is down for a moment: nothing breaks, the events wait and go out later
      failNext = 1;
      await analytics.flush();
      await analytics.flush();
      const sent = batches.flat();
      const names = sent.map(e => e.event_type);
      for (const e of ['app_opened', 'si_chat_started', 'funnel_client_message', 'funnel_buy_clicked']) {
        assert(names.includes(e), `${e} is sent to Amplitude`);
      }
      // The same events go to PostHog too
      assert.deepStrictEqual(names.slice().sort(), posthog.map(e => e.event).sort(), 'Both get the same events');
      assert.strictEqual(new Set(sent.map(e => e.insert_id)).size, sent.length, 'Every event has its own insert_id');

      const all = JSON.stringify(sent);
      for (const secret of ['Клиент', 'Тестовый', 'test_client_secret', '700065', '+77019876543', user.id, '$process_person_profile']) {
        assert(!all.includes(secret), `No personal data / PostHog-only fields: ${secret}`);
      }
      const buy = sent.find(e => e.event_type === 'funnel_buy_clicked');
      assert.strictEqual(buy.user_id, analytics.personId(user.id), 'The same pseudonymous id as in PostHog');
      assert.strictEqual(buy.event_properties.project_id, projectA.id);
      assert.strictEqual(buy.event_properties.app_env, 'production');
      assert(batches.every(b => b.length <= 20), 'Batches of at most 20');

      // A broken key or region (4xx): the batch is dropped, nothing is retried forever, nothing throws
      analytics._setAmplitudeSenderForTests(async () => { throw new Error('Amplitude 400'); });
      analytics.capture('anything', user.id, { kind: 'x' });
      await analytics.flush();
    } finally {
      analytics._setAmplitudeSenderForTests(null);
      analytics._setClientForTests(null);
    }
    // Without AMPLITUDE_API_KEY (and in tests) nothing is sent
    assert.strictEqual(analytics.isAmplitudeConfigured(), false);
    analytics.capture('anything', 'usr_x', { name: 'x' });
    await analytics.flush();
    const health = (await api('GET', '/api/health')).body;
    assert.deepStrictEqual(health.amplitude, { configured: false, region: 'eu' });
  });

  await test('58. Рассылки: помощник готовит, владелец одобряет; не получают отказавшиеся и отписавшиеся; лимиты и ночь', async () => {
    const broadcastService = require('../server/services/broadcast-service');
    const mk = async (id, name) => {
      const tg = { id, first_name: name };
      const token = await tokenFor(tg);
      const user = await authService.findOrCreateTelegramUser(tg, 'expert');
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Здравствуйте!' });
      const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, user.id]);
      return { token, user, lead };
    };
    const night = await mk(700081, 'Сова');
    const refused = await mk(700082, 'Нет');
    const off = await mk(700083, 'Тишина');
    await api('POST', `/api/projects/${projectA.id}/clients/${refused.lead.id}/funnel`, tokenA, { outcome: 'refused' });
    const optOut = await api('POST', `/api/chat/${projectA.slug}/broadcasts`, off.token, { off: true });
    assert.strictEqual(optOut.body.broadcastsOff, true);
    assert.strictEqual((await api('GET', `/api/chat/${projectA.slug}/messages`, off.token)).body.broadcastsOff, true);
    // Noon for everybody else and 3 a.m. for this client right now (otherwise the test fails
    // at night by the default Almaty time, when nobody may get a broadcast)
    await db.run('UPDATE users SET tz_offset_minutes = ?', [((12 - new Date().getUTCHours() + 36) % 24 - 12) * 60]);
    await db.run('UPDATE users SET tz_offset_minutes = ? WHERE id = ?', [((3 - new Date().getUTCHours() + 36) % 24 - 12) * 60, night.user.id]);

    // Without OpenAI the form is filled by hand
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/broadcasts/plan`, tokenA, { request: 'всем анонс эфира' })).body.plan, null);
    const pre = await api('POST', `/api/projects/${projectA.id}/broadcasts/preview`, tokenA, { audience: { statuses: ['refused', 'bogus'] } });
    assert.deepStrictEqual(pre.body.audience.statuses, [], 'Refused can never be chosen');
    const expected = pre.body.count;
    assert(expected >= 2);
    const ids = (await db.all(`SELECT id FROM clients WHERE project_id = ?`, [projectA.id])).map(r => r.id);
    assert(ids.includes(night.lead.id));

    // The assistant prepares → the owner is asked; the assistant cannot send
    telegramBot.testOutbox.length = 0;
    const draft = await api('POST', `/api/projects/${projectA.id}/broadcasts`, tokenAssistant, { request: 'анонс', audience: {}, text: 'Друзья, в субботу в 19:00 бесплатный эфир!', send: true });
    assert.strictEqual(draft.status, 201);
    assert.strictEqual(draft.body.broadcast.status, 'pending_approval', 'The assistant cannot send by themselves');
    assert(telegramBot.testOutbox.some(m => m.userId === expertA_InternalId && m.text.includes('Помощник подготовил рассылку')));
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/broadcasts/${draft.body.broadcast.id}/approve`, tokenAssistant)).status, 403);
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/broadcasts/${draft.body.broadcast.id}/approve`, tokenB)).status, 403, 'Strangers cannot');

    const approved = await api('POST', `/api/projects/${projectA.id}/broadcasts/${draft.body.broadcast.id}/approve`, tokenA);
    assert.strictEqual(approved.status, 200);
    assert.strictEqual(approved.body.broadcast.status, 'sending');
    assert.strictEqual(approved.body.broadcast.total, expected);
    const recipients = (await db.all('SELECT client_id FROM broadcast_recipients WHERE broadcast_id = ?', [draft.body.broadcast.id])).map(r => r.client_id);
    assert(!recipients.includes(refused.lead.id) && !recipients.includes(off.lead.id), 'No refused or opted-out');

    // A second one today is refused (1 a day)
    const second = await api('POST', `/api/projects/${projectA.id}/broadcasts`, tokenA, { audience: {}, text: 'Ещё новость', send: true });
    assert.strictEqual(second.status, 429);

    // The alarm clock: everybody but the "night" client now; the night one in the morning
    telegramBot.testOutbox.length = 0;
    await broadcastService.runBroadcasts(new Date());
    let row = await db.get('SELECT * FROM broadcasts WHERE id = ?', [draft.body.broadcast.id]);
    assert.strictEqual(row.status, 'sending', 'Waits for the night client');
    assert.strictEqual(Number(row.sent), expected - 1);
    const pending = await db.get(`SELECT status FROM broadcast_recipients WHERE broadcast_id = ? AND client_id = ?`, [row.id, night.lead.id]);
    assert.strictEqual(pending.status, 'pending');
    await broadcastService.runBroadcasts(new Date(Date.now() + 8 * 3600000));
    row = await db.get('SELECT * FROM broadcasts WHERE id = ?', [row.id]);
    assert.deepStrictEqual([row.status, Number(row.sent)], ['sent', expected]);
    assert(telegramBot.testOutbox.some(m => m.text.startsWith('📣 Рассылка') && m.text.includes(`получили ${expected} из ${expected}`)), 'The owner is told it is done');

    // In the client's chat: a message from the expert marked as a broadcast; the SI keeps answering
    const chat = (await api('GET', `/api/chat/${projectA.slug}/messages`, night.token)).body;
    const last = chat.messages.at(-1);
    assert.strictEqual(last.isBroadcast, true);
    assert.strictEqual(last.text, 'Друзья, в субботу в 19:00 бесплатный эфир!');
    assert.strictEqual(chat.siPaused, false, 'A broadcast does not pause the SI');
    assert(!(await api('GET', `/api/chat/${projectA.slug}/messages`, refused.token)).body.messages.some(m => m.isBroadcast));
    const events = (await api('GET', `/api/projects/${projectA.id}/clients/${night.lead.id}`, tokenA)).body.events;
    assert(events.some(e => e.type === 'broadcast'));

    // Follow-ups also wait for the client's morning
    assert.strictEqual(broadcastService.isDaytime(3), false);
    assert.strictEqual(broadcastService.isDaytime(12), true);
    await db.run(`UPDATE broadcasts SET started_at = '2020-01-01 00:00:00' WHERE project_id = ?`, [projectA.id]);
  });

  await test('59. Языки RU/EN для клиентов: язык из Telegram или выбранный, уведомления и Бадди на языке человека', async () => {
    const tg = { id: 700059, first_name: 'John', language_code: 'en' };
    const login = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tg), role: 'expert' });
    assert.strictEqual(login.body.user.lang, 'en', 'English from Telegram');
    assert.strictEqual(login.body.user.langChosen, false);
    const token = login.body.token;
    const user = await authService.findOrCreateTelegramUser(tg, 'expert');

    // The SI greets in English (without OpenAI — the English template)
    const start = await api('POST', `/api/chat/${projectA.slug}/start`, token);
    assert(/^Hello! So glad you stopped by/.test(start.body.opener.text), 'The opener is in English');
    // Buddy's fixed texts are in English
    const buddy = await api('POST', '/api/buddy/messages', token, { text: 'Hi', tzOffset: 0 });
    assert(buddy.body.messages[1].text.startsWith('I cannot answer messages yet'));

    // Notifications to this client: English; the expert's stay Russian
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, user.id]);
    telegramBot.testOutbox.length = 0;
    const chatService = require('../server/services/chat-service');
    await chatService.humanReply(await db.get('SELECT * FROM projects WHERE id = ?', [projectA.id]), lead, 'Hello, John!', { userId: expertA_InternalId, role: 'owner' });
    const toJohn = telegramBot.testOutbox.find(m => m.userId === user.id);
    assert(toJohn && /replied to you personally/.test(toJohn.text), 'The client gets English');
    assert.strictEqual(toJohn.reply_markup.inline_keyboard[0][0].text, 'Open chat');

    // Chosen in Profile: Russian wins over Telegram; "auto" returns to Telegram's
    assert.strictEqual((await api('PUT', '/api/me/lang', token, { lang: 'ru' })).body.lang, 'ru');
    telegramBot.testOutbox.length = 0;
    await telegramBot.notifyUser(user.id, { ru: 'Привет', en: 'Hi' });
    assert.strictEqual(telegramBot.testOutbox[0].text, 'Привет');
    const relog = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tg), role: 'expert' });
    assert.deepStrictEqual([relog.body.user.lang, relog.body.user.langChosen], ['ru', true], 'The choice is kept after a new sign-in');
    assert.strictEqual((await api('PUT', '/api/me/lang', token, { lang: 'auto' })).body.lang, 'en');

    // Russian-speaking Telegram languages stay Russian
    const i18n = require('../server/services/i18n');
    assert.strictEqual(i18n.langOf({ tg_lang: 'kk' }), 'ru');
    assert.strictEqual(i18n.langOf({ tg_lang: 'uk' }), 'ru');
    assert.strictEqual(i18n.langOf({ tg_lang: 'de' }), 'en');
    assert.strictEqual(i18n.langOf({}), 'ru');
  });

  await test('60. Альтернативный оффер: при возражении — до 3 SI-продавцов других экспертов, выше проработанные', async () => {
    const altService = require('../server/services/alt-offer-service');
    const chatService = require('../server/services/chat-service');
    const mkProject = async (ownerId, name, fields, settings = {}) => {
      const p = await projectService.createProject(ownerId, { name });
      const id = (p.project || p).id;
      await db.run(
        `UPDATE projects SET status = 'active', is_listed = ?, offer = ?, description = ?, price_label = ?, payment_url = ?, custom_ai_settings = ? WHERE id = ?`,
        [fields.listed === false ? 0 : 1, fields.offer, fields.description || '', fields.price || '', fields.pay || null, JSON.stringify(settings), id]
      );
      return id;
    };
    const otherOwner = await authService.findOrCreateTelegramUser({ id: 700060, first_name: 'Другой' }, 'expert');
    const strong = await mkProject(expertB_InternalId, 'Продажи в рассрочку', {
      offer: 'Курс продаж с оплатой частями', description: 'Подробно: модули, формат, поддержка, рассрочка без переплаты на 6 месяцев. '.repeat(5), price: '6 × 5 000 ₸', pay: 'https://pay.example.com/a'
    }, { methodology: 'Сначала узнаём бюджет, потом предлагаем рассрочку. '.repeat(20), scenarios: [
      { when: 'objection', words: 'дорого', then: 'si_says', text: 'Рассказать про оплату частями' },
      { when: 'custom', condition: 'клиент говорит, что нет денег', then: 'si_says', text: 'Предложить мини-курс' }
    ], steps: [{ title: 'Знакомство' }, { title: 'Оффер' }] });
    const weak = await mkProject(otherOwner.id, 'Мини-курс продаж', { offer: 'Мини-курс продаж за 3 дня', price: '9 000 ₸' });
    const own = await mkProject(expertA_InternalId, 'Ещё мой', { offer: 'Мой второй продукт про продажи' });
    const hidden = await mkProject(otherOwner.id, 'Скрытый', { offer: 'Скрытый курс продаж', listed: false });
    const rows = await db.all(`SELECT p.*, 0 AS review_count, 0 AS review_average, 0 AS materials FROM projects p WHERE p.id IN (?, ?)`, [strong, weak]);
    const score = (id) => altService.qualityScore(rows.find(r => r.id === id));
    assert(score(strong) > score(weak), 'A worked-out methodology scores higher');

    const tg = { id: 700061, first_name: 'Сомнение' };
    const token = await tokenFor(tg);
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    config.openaiApiKey = 'sk-test-not-real';
    let pickPrompt = '';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        const system = body.messages[0].content;
        if (system.includes('Клиент засомневался')) {
          pickPrompt = system;
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ids: [weak, 'proj_bogus', strong, own] }) } }] }), { status: 200 });
        }
        const content = body.response_format
          ? JSON.stringify({ offer_made: false, offer_answered: true, objection: 'дорого', refused: false, conditions: [] })
          : 'Понимаю вас.';
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      await api('POST', `/api/chat/${projectA.slug}/messages`, token, { text: 'Слишком дорого для меня сейчас' });
      await chatService.altOffersSettled();
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
    assert(pickPrompt.indexOf(strong) < pickPrompt.indexOf(weak), 'Better worked-out ones come first in the list');
    assert(!pickPrompt.includes(own) && !pickPrompt.includes(hidden), 'Not the same expert, not unlisted');
    let chat = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body;
    assert.deepStrictEqual(chat.altOffers.map(o => o.id), [weak, strong], 'SI’s choice, unknown ids dropped');
    assert.strictEqual(chat.altOffers[0].offer, 'Мини-курс продаж за 3 дня');
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, (await authService.findOrCreateTelegramUser(tg, 'expert')).id]);
    const events = (await api('GET', `/api/projects/${projectA.id}/clients/${lead.id}`, tokenA)).body.events;
    assert(!events.some(e => /alt|альтернатив/i.test(e.type + e.label)), 'Nothing about it in the first expert’s journal');

    // Without OpenAI: common words decide, then the quality
    const ids = await altService.refresh(await db.get('SELECT * FROM projects WHERE id = ?', [projectA.id]), lead, 'нет денег, нужна рассрочка', 'можно частями?');
    assert.strictEqual(ids[0], strong);
    // Bought here → no alternatives
    await db.run(`UPDATE clients SET funnel_status = 'bought' WHERE id = ?`, [lead.id]);
    chat = (await api('GET', `/api/chat/${projectA.slug}/messages`, token)).body;
    assert.deepStrictEqual(chat.altOffers, []);
    await db.run(`UPDATE projects SET is_listed = 0 WHERE id IN (?, ?, ?, ?)`, [strong, weak, own, hidden]);
  });

  await test('61. Ссылки с меткой источника, приглашения и партнёры: всё засчитывается своему SI-продавцу и человеку', async () => {
    const partnerService = require('../server/services/partner-service');
    const login = (tg, startParam) => api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tg, 0, startParam), role: 'expert' });

    // Up to 3 links per SI-seller, the owner only
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/links`, tokenA, { label: '' })).status, 400);
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/links`, tokenAssistant, { label: 'Instagram' })).status, 403);
    const insta = (await api('POST', `/api/projects/${projectA.id}/links`, tokenA, { label: 'Instagram' })).body.link;
    const channel = (await api('POST', `/api/projects/${projectA.id}/links`, tokenA, { label: 'Канал' })).body.link;
    await api('POST', `/api/projects/${projectA.id}/links`, tokenA, { label: 'Блогер Айгерим' });
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/links`, tokenA, { label: 'Четвёртая' })).status, 400, 'Not more than 3');
    assert.strictEqual(insta.url, `https://t.me/smartflow_ai_support_bot/app?startapp=${projectA.slug}__${insta.code}`);

    // A new person comes by the Instagram link and writes to the SI-seller
    const newbieTg = { id: 700071, first_name: 'Новичок' };
    const first = await login(newbieTg, `${projectA.slug}__${insta.code}`);
    assert.strictEqual(first.status, 200);
    await api('POST', `/api/chat/${projectA.slug}/messages`, first.body.token, { text: 'Привет из Instagram' });
    const newbie = await authService.findOrCreateTelegramUser(newbieTg, 'expert');
    assert.strictEqual((await db.get('SELECT referred_by_link FROM users WHERE id = ?', [newbie.id])).referred_by_link, insta.id);
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, newbie.id]);
    assert.strictEqual(lead.source_link_id, insta.id, 'The client belongs to the Instagram link');

    // A code glued to another SI-seller's name is not counted anywhere
    const fake = await login({ id: 700072, first_name: 'Хитрый' }, `another-seller__${insta.code}`);
    assert.strictEqual(fake.status, 200);
    // A known person: the visit counts, not as a new person; the first link of this SI-seller wins
    const knownTg = { id: 700073, first_name: 'Знакомый' };
    await login(knownTg, null);
    await login(knownTg, `${projectA.slug}__${channel.code}`);
    await login(knownTg, `${projectA.slug}__${insta.code}`);
    const known = await login(knownTg, `${projectA.slug}__${insta.code}`); // again within 12 hours: one visit
    await api('POST', `/api/chat/${projectA.slug}/messages`, known.body.token, { text: 'Здравствуйте' });
    const knownUser = await authService.findOrCreateTelegramUser(knownTg, 'expert');
    assert.strictEqual((await db.get('SELECT source_link_id FROM clients WHERE project_id = ? AND external_client_id = ?', [projectA.id, knownUser.id])).source_link_id, channel.id);
    assert.strictEqual((await db.get('SELECT referred_by_link FROM users WHERE id = ?', [knownUser.id])).referred_by_link, null, 'Not a new person');

    const links = (await api('GET', `/api/projects/${projectA.id}/links`, tokenA)).body;
    const instaStats = links.links.find(l => l.id === insta.id).stats;
    assert.deepStrictEqual([instaStats.opens, instaStats.people, instaStats.newPeople, instaStats.clients, instaStats.wrote], [2, 2, 1, 1, 1]);
    assert.strictEqual(links.links.find(l => l.id === channel.id).stats.clients, 1);

    // Hiding a link keeps it working and counted
    await api('DELETE', `/api/projects/${projectA.id}/links/${channel.id}`, tokenA);
    assert.strictEqual((await api('GET', `/api/projects/${projectA.id}/links`, tokenA)).body.links.length, 2);
    assert.strictEqual((await api('POST', `/api/projects/${projectA.id}/links`, tokenA, { label: 'TikTok' })).status, 201, 'A free place again');

    // Invitation link: people who come by it belong to the inviter; 10 people → SMARTFLOW PARTNER
    const ref = (await api('GET', '/api/me/referral', tokenB)).body;
    assert(/startapp=R_[a-z0-9]{6}$/.test(ref.url));
    assert.strictEqual(ref.partner, false);
    const code = ref.url.split('R_')[1];
    for (let i = 0; i < partnerService.PARTNER_MIN; i++) await login({ id: 700100 + i, first_name: `Друг${i}` }, `R_${code}`);
    const friend = await authService.findOrCreateTelegramUser({ id: 700100, first_name: 'Друг0' }, 'expert');
    const welcome = await db.get(`SELECT text FROM notifications WHERE user_id = ? AND sender = 'buddy'`, [friend.id]);
    assert(welcome && welcome.text.includes('Вас пригласил(а) Эксперт Борис'), 'The invited person is greeted by Buddy with the inviter\u2019s name');
    const again = (await api('GET', '/api/me/referral', tokenB)).body;
    assert.deepStrictEqual([again.brought, again.partner], [partnerService.PARTNER_MIN, true]);
    const pub = (await api('GET', `/api/marketplace/profiles/${expertB_InternalId}`)).body.profile;
    assert.deepStrictEqual(pub.partner, { count: partnerService.PARTNER_MIN });
    assert.strictEqual((await api('GET', `/api/marketplace/profiles/${expertA_InternalId}`)).body.profile.partner, null, 'Expert A brought 1 person: no medal yet');

    // The badge is shown next to the person everywhere: the phone gets the list of partners
    const partners = (await api('GET', '/api/marketplace/partners')).body.partners;
    assert.deepStrictEqual(partners, [{ id: expertB_InternalId, count: partnerService.PARTNER_MIN }]);
    // The partner writes their own invitation text; an empty one brings the standard text back
    assert.strictEqual(again.inviteText, null);
    const saved = await api('PUT', '/api/me/invite-text', tokenB, { text: '  Мой текст для друзей 🙂  ' });
    assert.strictEqual(saved.body.inviteText, 'Мой текст для друзей 🙂');
    assert.strictEqual((await api('GET', '/api/me/referral', tokenB)).body.inviteText, 'Мой текст для друзей 🙂');
    await api('PUT', '/api/me/profile', tokenB, { displayName: 'Эксперт Борис' });
    assert.strictEqual((await api('GET', '/api/me/referral', tokenB)).body.inviteText, 'Мой текст для друзей 🙂', 'Saving the profile keeps it');
    assert.strictEqual((await api('PUT', '/api/me/invite-text', tokenB, { text: ' ' })).body.inviteText, null);

    // Benefits: +10 Buddy messages a day for everyone brought; partners' SI-sellers go first in the Marketplace
    const buddyService = require('../server/services/buddy-service');
    assert.strictEqual((await buddyService.usage(expertB_InternalId, 0)).max, 30 + 10 * partnerService.PARTNER_MIN);
    assert.strictEqual((await buddyService.usage(expertA_InternalId, 0)).max, 40, 'Expert A brought 1 person');
    assert.strictEqual((await buddyService.usage(friend.id, 0)).max, 30);
    const bListed = await db.get(`SELECT id FROM projects WHERE owner_id = ? AND is_listed = 1 AND status = 'active' AND COALESCE(offer, '') <> ''`, [expertB_InternalId]);
    if (!bListed) {
      await db.run(`UPDATE projects SET is_listed = 1, status = 'active', offer = 'Разбор продаж' WHERE id = (SELECT id FROM projects WHERE owner_id = ? ORDER BY created_at LIMIT 1)`, [expertB_InternalId]);
    }
    const cards = (await api('GET', '/api/marketplace')).body.consultants;
    assert(cards.length > 1 && cards.some(c => c.author.id !== expertB_InternalId), 'There are other SI-sellers too');
    assert.strictEqual(cards[0].author.id, expertB_InternalId, 'The partner\u2019s SI-seller is in the top row');

    // The team sees who brings people and by which links
    assert.strictEqual((await api('GET', '/api/admin/partners', tokenB)).status, 403);
    config.adminUsers = [ownerTg.id.toString()];
    try {
      const board = (await api('GET', '/api/admin/partners', tokenOwner)).body;
      assert.strictEqual(board.people[0].userId, expertB_InternalId, 'Who brought most is first');
      const a = board.people.find(p => p.userId === expertA_InternalId);
      assert.deepStrictEqual([a.brought, a.clients], [1, 2]);
      assert(a.linkList.some(l => l.label === 'Instagram' && l.consultantName === projectA.name && l.clients === 1));
    } finally {
      config.adminUsers = [];
    }
  });

  await test('62. Пульс: новое сообщение от человека видно на любом экране; уведомления идут по каналам', async () => {
    const login = (tg) => api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tg), role: 'expert' });
    const anna = (await login({ id: 700091, first_name: 'Пульс-Анна' })).body;
    const boris = (await login({ id: 700092, first_name: 'Пульс-Борис' })).body;
    assert.strictEqual((await api('GET', '/api/me/pulse', null)).status, 401, 'Only for the signed-in person');

    const before = (await api('GET', '/api/me/pulse', boris.token)).body;
    assert.strictEqual(before.people, null);
    await new Promise(r => setTimeout(r, 1100)); // times in the database are kept to the second
    assert.strictEqual((await api('POST', `/api/people/${boris.user.id}/messages`, anna.token, { text: 'Привет!' })).status, 201);
    const after = (await api('GET', '/api/me/pulse', boris.token)).body;
    assert.notStrictEqual(after.people, before.people, 'Boris sees that something new came from people');
    assert(after.unread > before.unread, 'and the Buddy notification about it');
    assert.notStrictEqual(after.notes, before.notes);

    // Notifications: always saved in SmartFlow first, then every delivery channel is tried;
    // a broken channel never breaks the others or the main action
    const notifyService = require('../server/services/notify-service');
    const got = [];
    const builtIn = notifyService.CHANNELS.length;
    notifyService.CHANNELS.push({ name: 'broken', send: async () => { throw new Error('down'); } });
    notifyService.CHANNELS.push({ name: 'test', send: async (userId, msg) => { got.push({ userId, ...msg }); return true; } });
    try {
      assert.strictEqual(await notifyService.notifyUser(boris.user.id, { ru: 'Проверка', en: 'Check' }, { startParam: 'S_support' }), true);
      assert.deepStrictEqual(got, [{ userId: boris.user.id, text: 'Проверка', buttonText: 'Открыть в SmartFlow', startParam: 'S_support' }]);
      const saved = await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND text = ?`, [boris.user.id, 'Проверка']);
      assert.strictEqual(Number(saved.n), 1, 'Saved in SmartFlow (Buddy) too');
    } finally {
      notifyService.CHANNELS.splice(builtIn);
    }
  });

  await test('40. Владелец убирает помощника: доступ закрывается, его диалоги возвращаются владельцу', async () => {
    assert.strictEqual((await api('DELETE', `/api/business/assistants/${assistantUser.id}`, tokenAssistant)).status, 404, 'Only the owner removes');
    const removed = await api('DELETE', `/api/business/assistants/${assistantUser.id}`, tokenA);
    assert.strictEqual(removed.status, 200);
    assert(!removed.body.members.some(m => m.userId === assistantUser.id));
    assert.strictEqual((await api('GET', `/api/projects/${projectA.id}/clients`, tokenAssistant)).status, 403, 'No access after removal');
    assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS count FROM clients WHERE responsible_user_id = ?`, [assistantUser.id])).count), 0);
    const otherCode = (await api('GET', '/api/auth/me', tokenOther)).body.user.supportCode;
    assert.strictEqual((await api('POST', '/api/business/assistants', tokenA, { supportCode: otherCode })).status, 201, 'A new assistant can be invited');
  });

  await test('41. Миграция 007: старые данные переходят в бизнесы (SQLite-файл с данными до миграции)', async () => {
    const Database = require('better-sqlite3');
    const file = path.join(__dirname, '../data/test_migration_007.db');
    // On PostgreSQL runs nothing else creates data/ (a fresh checkout, e.g. GitHub Actions)
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) fs.unlinkSync(file);
    const mdb = new Database(file);
    const dir = path.join(__dirname, '../server/db/migrations');
    const files = fs.readdirSync(dir).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
    mdb.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
    for (const f of files.filter(f => parseInt(f, 10) < 7)) mdb.exec(migrator.sqlForDriver(fs.readFileSync(path.join(dir, f), 'utf8'), 'sqlite'));
    // Before: an expert who opened the Office with a paused chat, one who only signed in
    mdb.exec(`
      INSERT INTO users (id, display_name, profile) VALUES ('usr_on', 'On', '{"businessAgreedAt":"2026-10-01T00:00:00.000Z"}'), ('usr_off', 'Off', '{"businessAgreedAt":null}'), ('usr_cl', 'Client', NULL);
      INSERT INTO projects (id, owner_id, name, slug) VALUES ('proj_on', 'usr_on', 'On SI', 'on-si'), ('proj_off', 'usr_off', 'Off SI', 'off-si');
      INSERT INTO clients (id, project_id, external_client_id, name, status) VALUES ('cli_1', 'proj_on', 'usr_cl', 'Client', 'human_needed');
      INSERT INTO conversations (id, project_id, client_id, sender, text) VALUES ('m1', 'proj_on', 'cli_1', 'ai', 'Привет'), ('m2', 'proj_on', 'cli_1', 'client', 'Позовите'), ('m3', 'proj_on', 'cli_1', 'expert_human', 'Я тут');
      INSERT INTO direct_inquiries (id, project_id, client_id, lead_name, reason, status) VALUES ('inq_1', 'proj_on', 'cli_1', 'Client', 'Позовите', 'waiting');
    `);
    mdb.exec(migrator.sqlForDriver(fs.readFileSync(path.join(dir, files.find(f => parseInt(f, 10) === 7)), 'utf8'), 'sqlite'));
    const one = (sql) => mdb.prepare(sql).get();
    assert.strictEqual(one(`SELECT COUNT(*) AS n FROM businesses`).n, 1, 'Only the expert who turned the SI-seller on');
    assert.strictEqual(one(`SELECT business_id FROM projects WHERE id = 'proj_on'`).business_id, 'biz_usr_on');
    assert.strictEqual(one(`SELECT business_id FROM projects WHERE id = 'proj_off'`).business_id, null);
    assert.strictEqual(one(`SELECT role FROM business_members WHERE user_id = 'usr_on'`).role, 'owner');
    const client = one(`SELECT * FROM clients WHERE id = 'cli_1'`);
    assert.strictEqual(client.business_id, 'biz_usr_on');
    assert.strictEqual(client.responsible_type, 'human');
    assert.strictEqual(client.responsible_user_id, 'usr_on');
    assert.strictEqual(client.status, 'active');
    assert.strictEqual(client.funnel_status, 'waiting_human');
    assert.deepStrictEqual(mdb.prepare(`SELECT author_type, author_user_id, business_id FROM conversations ORDER BY id`).all(), [
      { author_type: 'si', author_user_id: null, business_id: 'biz_usr_on' },
      { author_type: 'client', author_user_id: null, business_id: 'biz_usr_on' },
      { author_type: 'owner', author_user_id: 'usr_on', business_id: 'biz_usr_on' }
    ]);
    assert.strictEqual(one(`SELECT business_id FROM direct_inquiries WHERE id = 'inq_1'`).business_id, 'biz_usr_on');
    mdb.close();
    fs.unlinkSync(file);
    for (const extra of ['-wal', '-shm']) if (fs.existsSync(file + extra)) fs.unlinkSync(file + extra);
  });

  await test('77. Бизнес-режим 2.0, шаг 2: помощник, быстрый старт и сведения — у выбранного бизнеса', async () => {
    const owner = await tokenFor({ id: 770001, first_name: 'Асель', last_name: 'Два бизнеса' });
    const helper = await tokenFor({ id: 770002, first_name: 'Помощник', last_name: 'Второго' });
    const prof = (await api('GET', '/api/me/profile', owner)).body.user.profile;
    await api('PUT', '/api/me/profile', owner, { ...prof, businessAgreedAt: new Date().toISOString() });
    const main = (await api('POST', '/api/business/businesses', owner, { name: 'Нутрициология' })).body.business;
    assert.strictEqual(main.isPrimary, true, 'The first business opened in Профиль is the main one');
    const second = (await api('POST', '/api/business/businesses', owner, { name: 'Йога' })).body.business;

    // Быстрый старт in the second business
    const quick = await api('POST', '/api/projects/quick-start', owner, { businessId: second.id, goal: 'consult', about: 'йога', offer: 'Пробное занятие' });
    assert.strictEqual(quick.status, 201);
    assert.strictEqual(quick.body.business_id, second.id);

    // The assistant of the second business only
    const helperCode = (await api('GET', '/api/auth/me', helper)).body.user.supportCode;
    assert.strictEqual((await api('POST', '/api/business/assistants', owner, { supportCode: helperCode, businessId: second.id })).status, 201);
    const secondView = (await api('GET', `/api/business?businessId=${second.id}`, owner)).body;
    assert.strictEqual(secondView.business.id, second.id);
    assert(secondView.business.members.some(m => m.role === 'assistant'), 'The helper is in the second business');
    const mainView = (await api('GET', '/api/business', owner)).body;
    assert.strictEqual(mainView.business.id, main.id, 'Without businessId — the main one');
    assert(!mainView.business.members.some(m => m.role === 'assistant'), 'Not in the main one');
    // The helper sees the SI-продавец of the second business, with its business
    const helperProjects = (await api('GET', '/api/projects', helper)).body;
    const assisted = (helperProjects.assisting || []).find(p => p.id === quick.body.id);
    assert(assisted && assisted.business_id === second.id);
    assert.strictEqual((await api('DELETE', `/api/business/assistants/${(await api('GET', '/api/me/profile', helper)).body.user.id}?businessId=${second.id}`, owner)).status, 200);
  });

  await test('78. Пазл: разрешения «о бизнесе / обо мне», что дополнить, дополнения эксперта работают и с воронкой', async () => {
    const inheritance = require('../server/services/inheritance');
    const siEngine = require('../server/services/si-engine');
    const owner = await tokenFor({ id: 780001, first_name: 'Дана', last_name: 'Пазл' });
    const other = await tokenFor({ id: 780002, first_name: 'Чужой', last_name: 'Пазл' });
    const prof = (await api('GET', '/api/me/profile', owner)).body.user.profile;
    await api('PUT', '/api/me/profile', owner, { ...prof, headline: 'Нутрициолог', bio: '10 лет помогаю мамам', regalia: 'Диплом нутрициолога', results: '300 клиентов', businessAgreedAt: new Date().toISOString() });
    const biz = (await api('POST', '/api/business/businesses', owner, { name: 'Питание', about: 'Питание для всей семьи без диет' })).body.business;
    const seller = (await api('POST', '/api/projects', owner, { name: 'puzzle', businessId: biz.id })).body;

    assert.strictEqual((await api('GET', `/api/projects/${seller.id}/puzzle`, other)).status, 404, 'Only the owner');
    let pz = (await api('GET', `/api/projects/${seller.id}/puzzle`, owner)).body;
    assert.deepStrictEqual(pz.access, { knowsBusiness: true, knowsProfile: false }, 'About the business — yes, about me — no by default');
    assert.deepStrictEqual(pz.missingRequired.sort(), ['offer', 'payment', 'price'].sort());
    assert.strictEqual(pz.items.find(i => i.id === 'business').done, true);

    // The product fills the gaps
    const product = (await api('POST', `/api/business/businesses/${biz.id}/products`, owner, { name: 'Консультация', priceLabel: '10 000 ₸', paymentUrl: 'https://pay.example.com/c' })).body.product;
    await api('PUT', `/api/business/sellers/${seller.id}/product`, owner, { productId: product.id });
    pz = (await api('GET', `/api/projects/${seller.id}/puzzle`, owner)).body;
    assert.deepStrictEqual(pz.missingRequired, [], 'Nothing required is missing');

    // Permissions decide what the SI knows
    let prompt = siEngine.buildSystemPrompt(await inheritance.withInherited(await db.get('SELECT * FROM projects WHERE id = ?', [seller.id])), 'Дана');
    assert(prompt.includes('Питание для всей семьи без диет'));
    assert(!prompt.includes('10 лет помогаю мамам'), 'Not about me without permission');
    await api('PUT', `/api/projects/${seller.id}/puzzle/access`, owner, { knowsBusiness: false, knowsProfile: true });
    prompt = siEngine.buildSystemPrompt(await inheritance.withInherited(await db.get('SELECT * FROM projects WHERE id = ?', [seller.id])), 'Дана');
    assert(!prompt.includes('Питание для всей семьи без диет'), 'Not about the business when switched off');
    for (const piece of ['10 лет помогаю мамам', 'Диплом нутрициолога', '300 клиентов']) assert(prompt.includes(piece), piece);

    // Additions: only the owner, with a topic and a text; they reach the SI even with a ready-made funnel connected
    assert.strictEqual((await api('POST', `/api/projects/${seller.id}/notes`, other, { topic: 'x', text: 'y' })).status, 404);
    assert.strictEqual((await api('POST', `/api/projects/${seller.id}/notes`, owner, { topic: '', text: 'y' })).status, 400);
    pz = (await api('POST', `/api/projects/${seller.id}/notes`, owner, { topic: 'Рассрочка', text: 'Только Kaspi Red на 3 месяца', source: 'inquiry' })).body;
    assert.strictEqual(pz.notes.length, 1);
    assert.strictEqual(pz.notes[0].source, 'inquiry');
    await db.run(`UPDATE projects SET funnel_settings = ?, funnel_until = NULL WHERE id = ?`, [JSON.stringify({ goal: 'Воронка маркетолога', methodology: 'Скелет', steps: [], scenarios: [] }), seller.id]);
    prompt = siEngine.buildSystemPrompt(await inheritance.withInherited(await db.get('SELECT * FROM projects WHERE id = ?', [seller.id])), 'Дана');
    assert(prompt.includes('Скелет'), 'The funnel is followed');
    assert(prompt.includes('Рассрочка: Только Kaspi Red на 3 месяца'), 'The expert’s addition is there too');
    const noteId = pz.notes[0].id;
    pz = (await api('PUT', `/api/projects/${seller.id}/notes/${noteId}`, owner, { topic: 'Рассрочка', text: 'Kaspi Red на 6 месяцев' })).body;
    assert.strictEqual(pz.notes[0].text, 'Kaspi Red на 6 месяцев');
    pz = (await api('DELETE', `/api/projects/${seller.id}/notes/${noteId}`, owner)).body;
    assert.strictEqual(pz.notes.length, 0);
  });

  await test('76. Миграция 030: бизнесы, SI-продавцы и SI-мозг остаются на месте, бизнес становится главным', async () => {
    const Database = require('better-sqlite3');
    const file = path.join(__dirname, '../data/test_migration_030.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) fs.unlinkSync(file);
    const mdb = new Database(file);
    mdb.pragma('foreign_keys = ON');
    const dir = path.join(__dirname, '../server/db/migrations');
    const files = fs.readdirSync(dir).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
    mdb.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
    for (const f of files.filter(f => parseInt(f, 10) < 30)) mdb.exec(migrator.sqlForDriver(fs.readFileSync(path.join(dir, f), 'utf8'), 'sqlite'));
    // Before: an expert with a business, an SI-seller, a client, SI-мозг; a person with SI-мозг but no business yet
    mdb.exec(`
      INSERT INTO users (id, display_name) VALUES ('usr_e', 'Expert'), ('usr_n', 'NoBiz');
      INSERT INTO businesses (id, owner_id, name) VALUES ('biz_e', 'usr_e', 'Старое имя');
      INSERT INTO business_members (id, business_id, user_id, role, status) VALUES ('bm_e', 'biz_e', 'usr_e', 'owner', 'active');
      INSERT INTO projects (id, owner_id, name, slug, business_id) VALUES ('proj_e', 'usr_e', 'SI', 'si-e', 'biz_e');
      INSERT INTO brain_materials (id, owner_id, title, source_type, char_count, chunk_count) VALUES ('mat_e', 'usr_e', 'FAQ', 'txt', 10, 1), ('mat_n', 'usr_n', 'Notes', 'txt', 10, 1);
    `);
    mdb.exec(migrator.sqlForDriver(fs.readFileSync(path.join(dir, files.find(f => parseInt(f, 10) === 30)), 'utf8'), 'sqlite'));
    const one = (sql) => mdb.prepare(sql).get();
    const b = one(`SELECT * FROM businesses WHERE id = 'biz_e'`);
    assert.strictEqual(b.owner_id, 'usr_e');
    assert.strictEqual(b.name, 'Старое имя');
    assert.strictEqual(b.is_primary, 1, 'The existing business is the main one');
    assert.strictEqual(one(`SELECT business_id FROM projects WHERE id = 'proj_e'`).business_id, 'biz_e', 'The SI-seller stays in it');
    assert.strictEqual(one(`SELECT business_id FROM brain_materials WHERE id = 'mat_e'`).business_id, 'biz_e', 'SI-мозг goes to the business');
    assert.strictEqual(one(`SELECT business_id FROM brain_materials WHERE id = 'mat_n'`).business_id, null, 'No business yet — waits for it');
    assert.strictEqual(mdb.pragma('foreign_key_check').length, 0, 'All links between tables are whole');
    // A second business of the same person is possible now; a second main one is not
    mdb.exec(`INSERT INTO businesses (id, owner_id, is_primary) VALUES ('biz_e2', 'usr_e', 0)`);
    assert.throws(() => mdb.exec(`INSERT INTO businesses (id, owner_id, is_primary) VALUES ('biz_e3', 'usr_e', 1)`), /UNIQUE/);
    mdb.close();
    fs.unlinkSync(file);
    for (const extra of ['-wal', '-shm']) if (fs.existsSync(file + extra)) fs.unlinkSync(file + extra);
  });

  await test('63. Тестовая копия и включение «сначала одному человеку»', async () => {
    const appInfo = require('../server/services/app-info');
    const saved = { appEnv: config.appEnv, isStaging: config.isStaging, features: config.features, betaUsers: config.betaUsers, bot: config.telegramBotUsername };
    try {
      // The working copy: no strip, the working bot, no flags
      let me = (await api('GET', '/api/auth/me', tokenOwner)).body;
      assert.strictEqual(me.app.env, 'production');
      assert.strictEqual(me.app.appLink, 'https://t.me/smartflow_ai_support_bot/app');
      assert.deepStrictEqual(me.app.features, []);
      assert.strictEqual((await api('GET', '/api/health')).body.appEnv, 'production');

      // The test copy: its own bot in every link, the server and the phone know it is the test one
      Object.assign(config, { appEnv: 'staging', isStaging: true, telegramBotUsername: 'smartflow_test_bot' });
      me = (await api('GET', '/api/auth/me', tokenOwner)).body;
      assert.strictEqual(me.app.env, 'staging');
      assert.strictEqual(me.app.appLink, 'https://t.me/smartflow_test_bot/app');
      assert.strictEqual((await api('GET', '/api/health')).body.appEnv, 'staging');

      // A risky change: only for the people from BETA_USERS (by SF-number or Telegram id), the rest do not get it
      assert.deepStrictEqual(appInfo.parseFeatures(['new-chat:beta', 'voice2', 'old:off', 'BAD NAME:all', 'x:weird']),
        { 'new-chat': 'beta', voice2: 'all', old: 'off', x: 'off' });
      config.features = ['new-chat:beta', 'voice2:all', 'old:off'];
      config.betaUsers = [me.user.supportCode.toLowerCase().replace('-', ' ')];
      assert.deepStrictEqual((await api('GET', '/api/auth/me', tokenOwner)).body.app.features, ['new-chat', 'voice2']);
      assert.deepStrictEqual((await api('GET', '/api/auth/me', tokenStudent)).body.app.features, ['voice2']);
      assert.strictEqual(await appInfo.isOn('new-chat', ownerUser.id), true);
      assert.strictEqual(await appInfo.isOn('new-chat', studentUser.id), false);
      assert.strictEqual(await appInfo.isOn('old', ownerUser.id), false);
      assert.strictEqual(await appInfo.isOn('unknown', ownerUser.id), false);
      config.betaUsers = [String(studentTg.id)];
      assert.strictEqual(await appInfo.isOn('new-chat', studentUser.id), true);
      assert.strictEqual(await appInfo.isOn('new-chat', ownerUser.id), false);
    } finally {
      Object.assign(config, { appEnv: saved.appEnv, isStaging: saved.isStaging, features: saved.features, betaUsers: saved.betaUsers, telegramBotUsername: saved.bot });
    }
  });

  await test('34. Неверный DB_DRIVER — понятная ошибка вместо тихого SQLite', async () => {
    assert.strictEqual(db.resolveDriver('postgres'), 'postgres');
    assert.strictEqual(db.resolveDriver('PostgreSQL'), 'postgres');
    assert.strictEqual(db.resolveDriver('sqlite'), 'sqlite');
    assert.throws(() => db.resolveDriver('postgress'), /DB_DRIVER/);
  });

  await test('64. Проверка безопасности: лимиты SI, решения команды, быстрый вход, номера SF', async () => {
    const config = require('../server/config');
    const chatService = require('../server/services/chat-service');
    const supportService = require('../server/services/support-service');
    const fixes = require('../server/services/support-fixes');
    const tg = { id: 990035001, first_name: 'Взломщик', username: 'pentest_35' };
    const token = await tokenFor(tg);
    const me = await db.get(`SELECT user_id AS id FROM auth_identities WHERE provider = 'telegram' AND provider_user_id = ?`, [String(tg.id)]);

    // Headers: no "Express" label, nosniff everywhere
    const health = await fetch(baseUrl + '/api/health');
    assert.strictEqual(health.headers.get('x-powered-by'), null, 'No X-Powered-By');
    assert.strictEqual(health.headers.get('x-content-type-options'), 'nosniff');

    // The reply limit is kept within 5–500 by the server, not only by the phone
    const created = await api('POST', '/api/projects', token, { name: 'pentest', customAiSettings: { clientLimit: 1000000 } });
    assert.strictEqual(created.status, 201);
    const pid = created.body.id;
    let row = await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [pid]);
    assert.strictEqual(JSON.parse(row.custom_ai_settings).clientLimit, 500, 'POST: clamped to 500');
    await api('PUT', `/api/projects/${pid}`, token, { custom_ai_settings: { clientLimit: 999999 } });
    row = await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [pid]);
    assert.strictEqual(JSON.parse(row.custom_ai_settings).clientLimit, 500, 'PUT: clamped to 500');
    await api('PUT', `/api/projects/${pid}`, token, { custom_ai_settings: { clientLimit: 1 } });
    row = await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [pid]);
    assert.strictEqual(JSON.parse(row.custom_ai_settings).clientLimit, 5, 'PUT: at least 5');

    // At most MAX_PROJECTS_PER_OWNER SI-sellers per person
    const { count } = await db.get('SELECT COUNT(*) AS count FROM projects WHERE owner_id = ?', [me.id]);
    for (let i = Number(count); i < projectService.MAX_PROJECTS_PER_OWNER; i++) {
      assert.strictEqual((await api('POST', '/api/projects', token, { name: `p${i}` })).status, 201);
    }
    const tooMany = await api('POST', '/api/projects', token, { name: 'one more' });
    assert.strictEqual(tooMany.status, 409, 'The next SI-seller is refused');
    assert.strictEqual(tooMany.body.code, 'TOO_MANY_SI_SELLERS');

    // The team turned the SI-seller off: the owner cannot turn it on again
    const staff = { userId: expertA_InternalId, role: 'owner' };
    await fixes.applyFix('consultant_status', me.id, { projectId: pid, active: false }, 1, staff);
    await api('PUT', `/api/projects/${pid}`, token, { status: 'active', name: 'renamed' });
    row = await db.get('SELECT status, name FROM projects WHERE id = ?', [pid]);
    assert.strictEqual(row.status, 'paused', 'status is not taken from the owner');
    assert.strictEqual(row.name, 'renamed', 'other fields still save');

    // The team hid it from the Marketplace: the owner cannot show it again; the team can
    await db.run(`UPDATE projects SET offer = 'offer', is_listed = 1 WHERE id = ?`, [pid]);
    await fixes.applyFix('consultant_listing', me.id, { projectId: pid, listed: false }, 1, staff);
    const relist = await api('PUT', `/api/projects/${pid}`, token, { is_listed: true });
    assert.strictEqual(relist.status, 403, 'Owner cannot show a hidden SI-seller');
    assert.strictEqual((await db.get('SELECT is_listed FROM projects WHERE id = ?', [pid])).is_listed, 0);
    assert.strictEqual((await api('PUT', `/api/projects/${pid}`, token, { is_listed: false, name: 'still editable' })).status, 200, 'Saving the form unlisted still works');
    await fixes.applyFix('consultant_listing', me.id, { projectId: pid, listed: true }, 1, staff);
    assert.strictEqual((await api('PUT', `/api/projects/${pid}`, token, { is_listed: false })).status, 200);
    assert.strictEqual((await api('PUT', `/api/projects/${pid}`, token, { is_listed: true })).status, 200, 'After the team shows it, the owner manages it again');

    // One person, all SI-sellers: at most DAILY_SI_REPLIES_PER_PERSON SI answers a day
    const clientTg = { id: 990035002, first_name: 'Болтун' };
    const clientToken = await tokenFor(clientTg);
    const clientUser = await db.get(`SELECT user_id AS id FROM auth_identities WHERE provider = 'telegram' AND provider_user_id = ?`, [String(clientTg.id)]);
    const lead = await chatService.leadForUser(projectA, clientUser.id);
    for (let i = 0; i < chatService.DAILY_SI_REPLIES_PER_PERSON; i++) {
      // An hour ago: inside the last 24 hours, and before the messages this test sends now
      await db.run(`INSERT INTO conversations (id, project_id, client_id, sender, author_type, text, created_at) VALUES (?, ?, ?, 'ai', 'si', 'ok', ?)`,
        [`msg_pentest_${i}`, projectA.id, lead.id, supportService.sqlTime(new Date(Date.now() - 3600 * 1000))]);
    }
    await db.run(`UPDATE projects SET custom_ai_settings = ? WHERE id = ?`, [JSON.stringify({ clientLimit: 500 }), projectA.id]);
    const capped = await api('POST', `/api/chat/${projectA.slug}/messages`, clientToken, { text: 'ещё вопрос' });
    assert.strictEqual(capped.status, 201);
    assert.strictEqual(capped.body.limitReached, true, 'Daily cap reached');
    assert.strictEqual(capped.body.reply.text, chatService.DAILY_LIMIT_TEXT);
    const again = await api('POST', `/api/chat/${projectA.slug}/messages`, clientToken, { text: 'и ещё' });
    assert.strictEqual(again.body.reply, null, 'The cap message is not repeated');

    // Dev login and the dev JWT secret: only on a developer's computer
    const saved = { devLoginAllowed: config.devLoginAllowed };
    try {
      config.devLoginAllowed = false; // as on Railway / in the test copy
      const refused = await api('POST', '/api/auth/dev-login', null, { userId: me.id });
      assert.strictEqual(refused.status, 403, 'dev-login refused outside a developer computer');
    } finally {
      config.devLoginAllowed = saved.devLoginAllowed;
    }

    // Signing up cannot ask for the old "marketer" role
    const initData = createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, { id: 990035003, first_name: 'Маркетолог' });
    const signup = await api('POST', '/api/auth/telegram', null, { initData, role: 'marketer' });
    assert.strictEqual(signup.status, 200);
    assert.deepStrictEqual(authService.verifySessionToken(signup.body.token).roles, ['expert']);

    // A number written in ADMIN_USERS is never given to a new person
    const savedAdmins = config.adminUsers;
    try {
      // Half of all numbers (10000–54999) plus one written loosely ("sf 99999") are reserved
      const reserved = [];
      for (let n = 10000; n < 55000; n++) reserved.push(`SF-${n}`);
      config.adminUsers = [...reserved, 'sf 99999'];
      for (let i = 0; i < 200; i++) {
        const code = supportService.randomSupportCode();
        const n = Number(code.slice(3));
        assert(n >= 55000 && n !== 99999, `${code} is reserved in ADMIN_USERS`);
      }
      config.adminUsers = ['SF-11111', '123456789', 'usr_nobody'];
      assert.deepStrictEqual(await supportService.unknownAdminEntries(), ['SF-11111', '123456789', 'usr_nobody']);
    } finally {
      config.adminUsers = savedAdmins;
    }
  });

  await test('67. Инструкция SI: не угадывает «подходит ли», только по теме, язык клиента, встречи без календаря', async () => {
    const siEngine = require('../server/services/si-engine');
    const project = { name: 'Тест', role_title: 'SI-помощник', custom_ai_settings: '{}', price_label: '45 000 ₸' };
    const prompt = siEngine.buildSystemPrompt(project, 'Алия');
    assert(/только если это прямо написано в сведениях/.test(prompt), 'No guessing about special cases');
    assert(/Просьбы не по теме/.test(prompt), 'Stays on topic');
    assert(/пишет по-английски — отвечай по-английски/.test(prompt), 'Answers in the client language');
    assert(/время созвона сам не предлагай/.test(prompt), 'Without a calendar the SI does not offer a time');
    const withCalendar = siEngine.buildSystemPrompt({ ...project, calendarEnabled: true }, 'Алия');
    assert(!/время созвона сам не предлагай/.test(withCalendar) && /кнопка «Записаться»/.test(withCalendar), 'With a calendar — the booking button');
  });

  await test('66. Вход: без лишнего SI-продавца; люди без @ника с одинаковыми 4 цифрами входят с первого раза', async () => {
    // Two people without a @username whose Telegram ids end with the same 4 digits
    for (const id of [31005678, 41005678]) {
      const login = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, { id, first_name: 'Без ника' }) });
      assert.strictEqual(login.status, 200, `First sign-in of ${id} works`);
      assert.strictEqual(login.body.projects.owned.length, 0, 'No SI-seller is created at sign-in');
    }

    // Migration 023: only untouched empty "Проект: Имя" SI-sellers of the old sign-in are removed
    const owner = await authService.findOrCreateTelegramUser({ id: 51005678, first_name: 'Старый вход' }, 'expert');
    const makeOld = async (id, slug) => db.run(
      `INSERT INTO projects (id, owner_id, template_id, name, slug, status, niche, custom_ai_settings, pricing_options, stats, is_demo)
       VALUES (?, ?, NULL, ?, ?, 'active', 'Экспертные услуги и консалтинг', '{}', '[]', '{}', 0)`,
      [id, owner.id, 'Проект: Старый вход', slug]);
    await makeOld('proj_old_empty', 'old-empty-sales');
    await makeOld('proj_old_client', 'old-client-sales');
    await makeOld('proj_old_edited', 'old-edited-sales');
    await db.run(`INSERT INTO clients (id, project_id, external_client_id, name, status) VALUES ('cl_old_023', 'proj_old_client', 'usr_someone', 'Клиент', 'new')`);
    await db.run(`UPDATE projects SET updated_at = '2030-01-01 00:00:00' WHERE id = 'proj_old_edited'`);

    const sql = fs.readFileSync(path.join(__dirname, '../server/db/migrations/023_remove_empty_auto_projects.sql'), 'utf8');
    await db.exec(sql);
    const left = (await db.all(`SELECT id FROM projects WHERE owner_id = ? ORDER BY id`, [owner.id])).map(r => r.id);
    assert.deepStrictEqual(left, ['proj_old_client', 'proj_old_edited'], 'Only the untouched empty one is removed');
    // Real SI-sellers of other tests are untouched
    assert((await db.get(`SELECT COUNT(*) AS n FROM projects WHERE name NOT LIKE 'Проект: %'`)).n > 0);
    await db.run(`DELETE FROM clients WHERE id = 'cl_old_023'`);
    await db.run(`DELETE FROM projects WHERE owner_id = ?`, [owner.id]);
  });

  await test('68. Карточка: режим цены, кнопка эксперта, вход клиента, покупка с карточки видна эксперту', async () => {
    const analytics = require('../server/services/analytics-service');
    const siEngine = require('../server/services/si-engine');
    const sent = [];
    analytics._setClientForTests({ capture: (e) => sent.push(e) });
    try {
      const expertTg = { id: 680001, first_name: 'Карточка' };
      const expertToken = await tokenFor(expertTg);
      const created = await api('POST', '/api/projects', expertToken, { name: 'card test' });
      const pid = created.body.id;
      // Not in the Marketplace, price on request, own button «Записаться на консультацию»
      const upd = await api('PUT', `/api/projects/${pid}`, expertToken, {
        offer: 'Разбор вашей ситуации', price_mode: 'on_request', cta_kind: 'book', cta_label: '', is_listed: false
      });
      assert.strictEqual(upd.status, 200);
      const bad = await api('PUT', `/api/projects/${pid}`, expertToken, { price_mode: 'whatever', cta_kind: 'hack' });
      assert.strictEqual(bad.status, 200);
      let card = (await api('GET', `/api/marketplace/consultants/${pid}`, expertToken)).body.consultant;
      assert.ok(card, 'An unlisted card opens by its link');
      assert.strictEqual(card.priceMode, 'fixed', 'Unknown price mode → fixed');
      assert.deepStrictEqual(card.cta, { kind: 'buy', label: 'Купить' }, 'Unknown button → «Купить»');
      await api('PUT', `/api/projects/${pid}`, expertToken, { price_mode: 'on_request', cta_kind: 'book' });
      card = (await api('GET', `/api/marketplace/consultants/${pid}`, expertToken)).body.consultant;
      assert.strictEqual(card.priceMode, 'on_request');
      assert.deepStrictEqual(card.cta, { kind: 'book', label: 'Записаться на консультацию' });
      const list = (await api('GET', '/api/marketplace', expertToken)).body.consultants;
      assert(!list.some(c => c.id === pid), 'Not in the Marketplace list');

      // The SI does not name a price «по запросу»; from the card it greets by the button
      const proj = await db.get('SELECT * FROM projects WHERE id = ?', [pid]);
      assert(/Сумму не называй/.test(siEngine.buildSystemPrompt(proj, 'Эксперт')));
      assert(/нажал кнопку «Записаться на консультацию»/.test(siEngine.openerTask({ clientEntry: 'card', cardCta: card.cta })));
      assert(/открыл чат по вашей ссылке/.test(siEngine.openerTask({ clientEntry: 'link' })));

      // A client opens the card twice and presses the button: counted, becomes a client from the card
      const clientTg = { id: 680002, first_name: 'Покупатель' };
      const clientToken = await tokenFor(clientTg);
      const slug = proj.slug;
      await api('POST', `/api/chat/${slug}/card`, clientToken, { action: 'open' });
      await api('POST', `/api/chat/${slug}/card`, clientToken, { action: 'open' });
      const cta = await api('POST', `/api/chat/${slug}/card`, clientToken, { action: 'cta' });
      assert.strictEqual(cta.body.recorded, true);
      const lead = await db.get('SELECT * FROM clients WHERE id = ?', [cta.body.clientId]);
      assert.strictEqual(lead.entry, 'card');
      const ev = await db.all('SELECT type, data FROM client_events WHERE client_id = ?', [lead.id]);
      assert(ev.some(e => e.type === 'card_cta' && JSON.parse(e.data).cta === 'book'), 'The button is in the journal');
      assert(!ev.some(e => e.type === 'buy_clicked'), '«Записаться» is not «Купить»');

      // «Купить» on the card: the expert sees who pressed it; the chat then offers «Отправить чек»
      await api('PUT', `/api/projects/${pid}`, expertToken, { cta_kind: 'buy', price_mode: 'fixed', price_label: '10 000 ₸', payment_url: 'https://pay.example.com/x' });
      const buyerToken = await tokenFor({ id: 680003, first_name: 'Купила' });
      const buy = await api('POST', `/api/chat/${slug}/card`, buyerToken, { action: 'cta' });
      const buyer = await db.get('SELECT * FROM clients WHERE id = ?', [buy.body.clientId]);
      assert.strictEqual(buyer.entry, 'card');
      const buyEv = await db.get(`SELECT data FROM client_events WHERE client_id = ? AND type = 'buy_clicked'`, [buyer.id]);
      assert.strictEqual(JSON.parse(buyEv.data).source, 'card');
      const thread = await api('GET', `/api/chat/${slug}/messages`, buyerToken);
      assert.strictEqual(thread.body.tools.receipt, true, 'The chat offers «Отправить чек»');

      // A client by the chat link: entry 'link'; the owner pressing their own button is not a client
      const linkToken = await tokenFor({ id: 680004, first_name: 'По ссылке' });
      await api('POST', `/api/chat/${slug}/start`, linkToken);
      assert.strictEqual((await db.get(`SELECT entry FROM clients WHERE project_id = ? AND name = 'По ссылке'`, [pid])).entry, 'link');
      assert.strictEqual((await api('POST', `/api/chat/${slug}/card`, expertToken, { action: 'cta' })).body.recorded, false);

      // The expert's numbers: by entry and card views (the owner's own views not counted)
      await api('POST', `/api/chat/${slug}/card`, expertToken, { action: 'open' });
      const a = (await api('GET', `/api/projects/${pid}/analytics`, expertToken)).body;
      assert.deepStrictEqual(a.entries.card, { clients: 2, bought: 0 });
      assert.deepStrictEqual(a.entries.link, { clients: 1, bought: 0 });
      assert.strictEqual(a.cardViews, 1, 'One person opened the card (twice)');

      // Our numbers: the same events, no personal data
      const names = sent.map(e => e.event);
      for (const e of ['card_opened', 'card_cta_clicked', 'funnel_buy_clicked', 'si_chat_started']) assert(names.includes(e), `${e} is sent`);
      assert.strictEqual(sent.find(e => e.event === 'funnel_buy_clicked' && e.properties.project_id === pid).properties.source, 'card');
      assert.strictEqual(sent.filter(e => e.event === 'si_chat_started').pop().properties.entry, 'link');
      assert(!JSON.stringify(sent).includes('Покупатель'), 'No names in the numbers');

      // Hidden by the team: the card does not open even by its link
      await db.run('UPDATE projects SET hidden_by_staff = 1 WHERE id = ?', [pid]);
      assert.strictEqual((await api('GET', `/api/marketplace/consultants/${pid}`, clientToken)).status, 404);
    } finally {
      analytics._setClientForTests(null);
    }
  });

  await test('69. Быстрый старт: SI-продавец по цели за минуту, проверка «как клиент» не путается с клиентами', async () => {
    const token = await tokenFor({ id: 690001, first_name: 'Эксперт', last_name: 'Тестовый' });
    const qs = (body) => api('POST', '/api/projects/quick-start', token, body);
    assert.strictEqual((await qs({ goal: 'nope', about: 'коуч', offer: 'x' })).status, 400, 'Unknown goal');
    assert.strictEqual((await qs({ goal: 'sell', about: '', offer: 'x' })).status, 400, 'About is required');
    assert.strictEqual((await qs({ goal: 'free', about: 'коуч', offer: 'Гайд' })).status, 400, 'The free material is required');
    assert.strictEqual((await qs({ goal: 'sell', about: 'коуч', offer: 'Курс', link: 'javascript:alert(1)' })).status, 400, 'Only https payment links');

    const expect = {
      consult: { cta: 'book', price: 'free' },
      sell: { cta: 'buy', price: 'fixed' },
      leads: { cta: 'ask', price: 'on_request' },
      free: { cta: 'free', price: 'free' }
    };
    const made = {};
    for (const goal of Object.keys(expect)) {
      const res = await qs({ goal, about: 'нутрициолог', offer: 'План питания на 4 недели', priceLabel: '45 000 ₸', link: goal === 'free' ? 'https://example.com/guide' : (goal === 'sell' ? 'https://pay.example.com/a' : '') });
      assert.strictEqual(res.status, 201, `${goal} is created`);
      const row = await db.get('SELECT * FROM projects WHERE id = ?', [res.body.id]);
      made[goal] = row;
      const settings = JSON.parse(row.custom_ai_settings);
      assert.strictEqual(row.name, 'Эксперт · нутрициолог');
      assert.strictEqual(row.offer, 'План питания на 4 недели');
      assert.strictEqual(row.cta_kind, expect[goal].cta);
      assert.strictEqual(row.price_mode, expect[goal].price);
      assert.strictEqual(settings.steps.length, 3, `${goal}: three steps`);
      assert.strictEqual(settings.scenarios.length, 1, `${goal}: one gentle reminder`);
      assert.strictEqual(settings.quickStart, goal);
    }
    assert.strictEqual(made.sell.price_label, '45 000 ₸');
    assert.strictEqual(made.sell.payment_url, 'https://pay.example.com/a');
    assert.strictEqual(made.consult.price_label, '', 'A free consultation has no sum');
    assert.strictEqual(made.leads.cta_label, 'Оставить заявку');
    const leadsSettings = JSON.parse(made.leads.custom_ai_settings);
    assert.strictEqual(leadsSettings.scenarios[0].step, leadsSettings.steps[2].id, 'Lead scenario points to the «Контакт» step');

    // «Поговорить как клиент»: the expert's own chat is «Вы (проверка)», the free material comes right away
    const start = await api('POST', `/api/chat/${made.free.slug}/start`, token);
    assert.strictEqual(start.status, 201);
    assert(start.body.messages.some(m => m.text === 'https://example.com/guide'), 'The material is sent after the hello');
    const self = await db.get('SELECT * FROM clients WHERE project_id = ?', [made.free.id]);
    assert.strictEqual(self.name, 'Вы (проверка)');
    assert.strictEqual(self.entry, 'self');
    const a = (await api('GET', `/api/projects/${made.free.id}/analytics`, token)).body;
    assert.deepStrictEqual(a.entries, {}, 'The test chat is not in the numbers by entry');
  });

  await test('70. Короткая ссылка SI-продавца: свой адрес, старая ссылка продолжает работать, чужой адрес не занять', async () => {
    const aToken = await tokenFor({ id: 700101, first_name: 'Эксперт', last_name: 'Первый' });
    const bToken = await tokenFor({ id: 700102, first_name: 'Эксперт', last_name: 'Второй' });
    const a = (await api('POST', '/api/projects', aToken, { name: 'short link a' })).body;
    const b = (await api('POST', '/api/projects', bToken, { name: 'short link b' })).body;
    const oldSlug = a.slug;
    await api('PUT', `/api/projects/${a.id}`, aToken, { offer: 'Оффер для ссылки' });

    for (const bad of ['ab', 'Тест', '1abc', 'with space', 'a__b', 'a--b', '-abc', 'x'.repeat(33)]) {
      assert.strictEqual((await api('PUT', `/api/projects/${a.id}`, aToken, { slug: bad })).status, 400, `«${bad}» is refused`);
    }
    const ok = await api('PUT', `/api/projects/${a.id}`, aToken, { slug: 'Expert-Nutri' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.slug, 'expert-nutri', 'Lowercase');
    assert.strictEqual((await db.get('SELECT slug FROM projects WHERE id = ?', [a.id])).slug, 'expert-nutri');

    // The old link still opens the same SI-seller: chat, card, public page
    const clientToken = await tokenFor({ id: 700103, first_name: 'Клиент', last_name: 'Тестовый' });
    const start = await api('POST', `/api/chat/${oldSlug}/start`, clientToken);
    assert.strictEqual(start.status, 201, 'Chat by the old address');
    assert.strictEqual((await db.get('SELECT project_id FROM clients WHERE external_client_id = (SELECT user_id FROM auth_identities WHERE provider_user_id = ?)', ['700103'])).project_id, a.id);
    assert.strictEqual((await api('GET', `/api/chat/${oldSlug}`, clientToken)).body.consultant.slug, 'expert-nutri', 'The card by the old address shows the new one');
    assert.strictEqual((await api('GET', `/api/public/funnels/${oldSlug}`)).status, 200);
    assert.strictEqual((await api('POST', `/api/chat/expert-nutri/start`, clientToken)).status, 200, 'The new address: the same chat');

    // Nobody takes another expert's address, current or old
    assert.strictEqual((await api('PUT', `/api/projects/${b.id}`, bToken, { slug: 'expert-nutri' })).status, 409);
    assert.strictEqual((await api('PUT', `/api/projects/${b.id}`, bToken, { slug: oldSlug })).status, 409);
    // Not someone else's SI-seller at all
    assert.strictEqual((await api('PUT', `/api/projects/${a.id}`, bToken, { slug: 'hijack' })).status, 403);

    // Back to its own old address: allowed, and the second address now leads there too
    assert.strictEqual((await api('PUT', `/api/projects/${a.id}`, aToken, { slug: oldSlug })).status, 200);
    assert.strictEqual((await api('POST', `/api/chat/expert-nutri/start`, clientToken)).status, 200, 'expert-nutri now an old address');
    assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM project_slug_aliases WHERE slug = ?', [oldSlug])).n, 0);
  });

  await test('71. Шаблоны: публикуются сразу без проверки, команда скрывает по жалобе, эксперт видит описание и шаги без текстов', async () => {
    const analytics = require('../server/services/analytics-service');
    const saved = { features: config.features, betaUsers: config.betaUsers, adminUsers: config.adminUsers };
    const sent = [];
    analytics._setClientForTests({ capture: (e) => sent.push(e), shutdown: async () => {} });
    try {
      const marketerTg = { id: 710001, first_name: 'Маркетолог', last_name: 'Тестовый' };
      const marketerToken = await tokenFor(marketerTg);
      const expertToken = await tokenFor({ id: 710002, first_name: 'Эксперт', last_name: 'Тестовый' });
      const teamTg = { id: 710003, first_name: 'Команда', last_name: 'Тестовая' };
      const teamToken = await tokenFor(teamTg);

      // Behind the flag: off → as if it does not exist
      config.features = [];
      assert.strictEqual((await api('GET', '/api/ready-funnels', expertToken)).status, 404);
      config.features = ['funnels:all'];
      config.adminUsers = [String(teamTg.id)];

      const own = (await api('POST', '/api/projects/quick-start', marketerToken, { goal: 'sell', about: 'маркетолог', offer: 'Курс', priceLabel: '45 000 ₸', link: 'https://pay.example.com/a' })).body;
      const empty = (await api('POST', '/api/projects', marketerToken, { name: 'empty funnel' })).body;
      const stranger = (await api('POST', '/api/projects', expertToken, { name: 'not mine' })).body;
      const good = {
        projectId: own.id, title: 'Продажа курса за 3 шага', niche: 'Нутрициология', description: 'Знакомство, решение, покупка',
        result: 'Клиент сам доходит до оплаты', priceType: 'once', priceLabel: '15 000 ₸', paymentUrl: 'https://pay.example.com/funnel'
      };
      const post = (body, token = marketerToken) => api('POST', '/api/ready-funnels', token, body);
      assert.strictEqual((await post({ ...good, result: '' })).status, 400, 'The result is required');
      assert.strictEqual((await post({ ...good, priceType: 'free' })).status, 400, 'Only once / monthly / percent');
      assert.strictEqual((await post({ ...good, paymentUrl: 'http://pay.example.com' })).status, 400, 'Only https payment links');
      assert.strictEqual((await post({ ...good, paymentUrl: '' })).status, 400, 'One-time payment needs the link');
      assert.strictEqual((await post({ ...good, projectId: empty.id })).status, 400, 'A funnel needs steps');
      assert.strictEqual((await post({ ...good, projectId: stranger.id })).status, 404, 'Not someone else’s SI-seller');

      const created = await post(good);
      assert.strictEqual(created.status, 201);
      const id = created.body.funnel.id;
      assert.strictEqual(created.body.funnel.status, 'published', 'Published at once: no review since step 4');
      const percent = await post({ ...good, title: 'Процент', priceType: 'percent', priceLabel: '10% с продаж', paymentUrl: '' });
      assert.strictEqual(percent.status, 201, 'A percentage can go without a link');
      assert.strictEqual((await api('GET', '/api/ready-funnels/mine', marketerToken)).body.funnels.length, 2);
      assert.strictEqual((await api('GET', '/api/ready-funnels', expertToken)).body.funnels.length, 2, 'In the catalogue at once');

      // A complaint goes to the team; the team (only staff, sees the full texts) hides with a reason
      assert.strictEqual((await api('POST', `/api/ready-funnels/${percent.body.funnel.id}/report`, expertToken, { reason: '' })).status, 400);
      assert.strictEqual((await api('POST', `/api/ready-funnels/${percent.body.funnel.id}/report`, expertToken, { reason: 'Обещает невозможное' })).status, 200);
      const complaint = await db.get(`SELECT text FROM feedback WHERE text LIKE 'Жалоба на шаблон%' ORDER BY created_at DESC LIMIT 1`);
      assert(complaint && complaint.text.includes('Обещает невозможное'));
      assert.strictEqual((await api('GET', '/api/admin/funnels', expertToken)).status, 403);
      const shownToTeam = (await api('GET', '/api/admin/funnels?status=published', teamToken)).body.funnels;
      assert.strictEqual(shownToTeam.length, 2);
      assert(shownToTeam[0].snapshot.instructions.length > 0, 'The team sees the instructions');
      const decide = (fid, decision, note) => api('POST', `/api/admin/funnels/${fid}/decision`, teamToken, { decision, note });
      assert.strictEqual((await decide(percent.body.funnel.id, 'hide', '')).status, 400, 'A reason to hide');
      assert.strictEqual((await decide(percent.body.funnel.id, 'hide', 'Опишите результат честнее')).status, 200);
      const mine = (await api('GET', '/api/ready-funnels/mine', marketerToken)).body.funnels;
      assert.strictEqual(mine.find(f => f.id === percent.body.funnel.id).reviewNote, 'Опишите результат честнее');
      // The author's change does not bring back a hidden one
      await api('PUT', `/api/ready-funnels/${percent.body.funnel.id}`, marketerToken, { ...good, title: 'Процент 2', priceType: 'percent', priceLabel: '10%', paymentUrl: '' });
      assert.strictEqual((await api('GET', '/api/ready-funnels/mine', marketerToken)).body.funnels.find(f => f.id === percent.body.funnel.id).status, 'hidden');
      assert.strictEqual((await decide(id, 'approve')).status, 409, 'Already published');

      // The expert: the catalogue shows the description, step names and the result — not the texts
      const cat = (await api('GET', '/api/ready-funnels', expertToken)).body;
      assert.strictEqual(cat.funnels.length, 1);
      assert.deepStrictEqual(cat.niches, ['Нутрициология']);
      const f = cat.funnels[0];
      assert.strictEqual(f.steps.length, 3);
      assert.strictEqual(f.steps[0].title, 'Знакомство');
      assert.strictEqual(f.result, good.result);
      assert.strictEqual(f.priceTypeLabel, 'Разовая оплата');
      const shown = JSON.stringify((await api('GET', `/api/ready-funnels/${id}`, expertToken)).body);
      const settings = JSON.parse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [own.id])).custom_ai_settings);
      assert(!shown.includes(settings.instructions), 'The instructions are not shown');
      assert(!shown.includes(settings.scenarios[0].text), 'Scenario texts are not shown');
      assert(!shown.includes('snapshot'), 'No snapshot');
      assert(shown.includes('https://pay.example.com/funnel'), 'The author\'s payment link is there to buy');
      assert.strictEqual((await api('GET', '/api/ready-funnels?q=курса', expertToken)).body.funnels.length, 1);
      assert.strictEqual((await api('GET', '/api/ready-funnels?q=йога', expertToken)).body.funnels.length, 0);

      // The author changes it → stays published at once
      assert.strictEqual((await api('PUT', `/api/ready-funnels/${id}`, expertToken, good)).status, 404, 'Only the author');
      const edited = await api('PUT', `/api/ready-funnels/${id}`, marketerToken, { ...good, priceType: 'monthly', priceLabel: '5 000 ₸ в месяц' });
      assert.strictEqual(edited.body.funnel.status, 'published');
      assert.strictEqual((await api('GET', '/api/ready-funnels', expertToken)).body.funnels.length, 1);
      assert.strictEqual((await decide(id, 'hide', 'Жалоба эксперта')).status, 200);
      assert.strictEqual((await decide(id, 'approve')).status, 200, 'The team may bring it back');
      assert.strictEqual((await decide(id, 'hide', 'Жалоба эксперта')).status, 200);
      assert.strictEqual((await api('GET', '/api/ready-funnels', expertToken)).body.funnels.length, 0);
      assert.strictEqual((await api('DELETE', `/api/ready-funnels/${id}`, marketerToken)).status, 200);
      assert.strictEqual((await api('GET', '/api/ready-funnels/mine', marketerToken)).body.funnels.length, 1);

      // Every decision is in the team's log; the numbers carry no names or texts
      const log = await db.all(`SELECT action FROM admin_actions WHERE action LIKE 'funnel_%'`);
      assert.deepStrictEqual(log.map(r => r.action).sort(), ['funnel_approve', 'funnel_hide', 'funnel_hide', 'funnel_hide']);
      const names = sent.map(e => e.event);
      for (const e of ['ready_funnel_submitted', 'ready_funnel_reviewed', 'ready_funnel_catalog_opened', 'ready_funnel_viewed', 'ready_funnel_withdrawn', 'ready_funnel_reported']) assert(names.includes(e), `${e} is sent`);
      assert(!JSON.stringify(sent).includes('Продажа курса'), 'No titles in the numbers');
    } finally {
      analytics._setClientForTests(null);
      Object.assign(config, saved);
    }
  });

  await test('72. Готовые воронки: покупка, подтверждение маркетологом, подключение, подписка по месяцам, процент', async () => {
    const analytics = require('../server/services/analytics-service');
    const siEngine = require('../server/services/si-engine');
    const { settingsOf } = require('../server/services/ai-settings');
    const saved = { features: config.features, adminUsers: config.adminUsers };
    const sent = [];
    analytics._setClientForTests({ capture: (e) => sent.push(e), shutdown: async () => {} });
    try {
      config.features = ['funnels:all'];
      const teamTg = { id: 720009, first_name: 'Команда', last_name: 'Тестовая' };
      config.adminUsers = [String(teamTg.id)];
      const teamToken = await tokenFor(teamTg);
      const mkToken = await tokenFor({ id: 720001, first_name: 'Маркетолог', last_name: 'Тестовый' });
      const exToken = await tokenFor({ id: 720002, first_name: 'Эксперт', last_name: 'Тестовый' });
      const otherToken = await tokenFor({ id: 720003, first_name: 'Другой', last_name: 'Тестовый' });

      // The marketer's SI-seller: the free-material template has a material on step 1
      const src = (await api('POST', '/api/projects/quick-start', mkToken, { goal: 'free', about: 'маркетолог', offer: 'Гайд', link: 'https://marketer.example.com/guide' })).body;
      const srcSettings = JSON.parse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [src.id])).custom_ai_settings);
      const publish = async (title, priceType, priceLabel, paymentUrl) => {
        const f = (await api('POST', '/api/ready-funnels', mkToken, { projectId: src.id, title, niche: 'Коучинг', description: 'Описание', result: 'Результат', priceType, priceLabel, paymentUrl })).body.funnel;
        await api('POST', `/api/admin/funnels/${f.id}/decision`, teamToken, { decision: 'approve' });
        return f;
      };
      const once = await publish('Разовая', 'once', '15 000 ₸', 'https://pay.example.com/once');
      const monthly = await publish('Подписка', 'monthly', '5 000 ₸ в месяц', 'https://pay.example.com/month');
      const percent = await publish('Процент', 'percent', '10% с продаж', '');

      // --- One-time payment ---
      const buy = (fid, note, token = exToken) => api('POST', `/api/ready-funnels/${fid}/buy`, token, { note });
      assert.strictEqual((await buy(once.id, '')).status, 400, 'Say how you paid');
      assert.strictEqual((await buy(once.id, 'Kaspi', mkToken)).status, 400, 'Not one’s own funnel');
      const bought = await buy(once.id, 'Kaspi 21.11, 15 000');
      assert.strictEqual(bought.status, 201);
      const pid = bought.body.purchase.id;
      assert.strictEqual(bought.body.purchase.status, 'pending');
      assert.strictEqual((await buy(once.id, 'ещё раз')).status, 409);

      const own = (await api('POST', '/api/projects', exToken, { name: 'expert si' })).body;
      await api('PUT', `/api/projects/${own.id}`, exToken, { custom_ai_settings: { goal: 'моя цель', instructions: 'Мои инструкции эксперта' } });
      const applyTo = (purchaseId, projectId, materials = {}, token = exToken) => api('POST', `/api/ready-funnels/purchases/${purchaseId}/apply`, token, { projectId, materials });
      assert.strictEqual((await applyTo(pid, own.id)).status, 400, 'Not before the marketer confirms');

      const decide = (purchaseId, decision, reason, token = mkToken) => api('POST', `/api/ready-funnels/purchases/${purchaseId}/decision`, token, { decision, reason });
      assert.strictEqual((await decide(pid, 'confirm', '', otherToken)).status, 404, 'Only the author confirms');
      assert.strictEqual((await decide(pid, 'decline', '')).status, 400, 'A reason to decline');
      const sales = (await api('GET', '/api/ready-funnels/purchases', mkToken)).body;
      assert.strictEqual(sales.waiting, 1);
      assert.strictEqual(sales.sales[0].note, 'Kaspi 21.11, 15 000');
      assert.strictEqual((await decide(pid, 'confirm')).status, 200);
      assert.strictEqual((await decide(pid, 'confirm')).status, 409);

      // Connect: only to one's own SI-seller; the expert's own material instead of the marketer's
      const stranger = (await api('POST', '/api/projects', otherToken, { name: 'not mine' })).body;
      assert.strictEqual((await applyTo(pid, stranger.id)).status, 404);
      const stepWithMaterial = srcSettings.steps.find(st => st.material).id;
      const applied = await applyTo(pid, own.id, { [stepWithMaterial]: 'https://expert.example.com/my-guide' });
      assert.strictEqual(applied.status, 200);
      assert.strictEqual(applied.body.purchase.connectedTo.projectId, own.id);
      let row = await db.get('SELECT * FROM projects WHERE id = ?', [own.id]);
      const prompt = siEngine.buildSystemPrompt(row, 'Эксперт');
      assert(prompt.includes(srcSettings.instructions), 'The SI follows the funnel');
      assert(!prompt.includes('Мои инструкции эксперта'), 'Not the own instructions while the funnel is on');
      assert(!row.funnel_settings.includes('marketer.example.com'), 'The marketer’s material is not sent to the expert’s clients');
      assert(row.funnel_settings.includes('https://expert.example.com/my-guide'));
      // The phone never gets the marketer's texts: only the name and the steps
      const list = JSON.stringify((await api('GET', '/api/projects', exToken)).body);
      assert(!list.includes(srcSettings.instructions), 'No funnel instructions in the Office');
      assert(!list.includes('funnel_settings'));
      const mine = (await api('GET', '/api/projects', exToken)).body.owned.find(p => p.id === own.id);
      assert.strictEqual(mine.ready_funnel.title, 'Разовая');
      assert.strictEqual(mine.ready_funnel.active, true);
      assert.strictEqual(mine.custom_ai_settings.instructions, 'Мои инструкции эксперта', 'The own methodology stays as it was');
      const page = JSON.stringify((await api('GET', `/api/ready-funnels/${once.id}`, exToken)).body);
      assert(!page.includes(srcSettings.instructions) && page.includes('"connectedTo"'));

      // Off → the own methodology again
      assert.strictEqual((await api('POST', `/api/ready-funnels/purchases/${pid}/detach`, exToken)).status, 200);
      row = await db.get('SELECT * FROM projects WHERE id = ?', [own.id]);
      assert.strictEqual(settingsOf(row).instructions, 'Мои инструкции эксперта');

      // --- Monthly: works until the end of the paid month, then the own methodology by itself ---
      const mp = (await buy(monthly.id, 'Перевод 21.11')).body.purchase.id;
      await decide(mp, 'confirm');
      await applyTo(mp, own.id);
      row = await db.get('SELECT * FROM projects WHERE id = ?', [own.id]);
      assert.strictEqual(settingsOf(row).instructions, srcSettings.instructions);
      const until = new Date(row.funnel_until instanceof Date ? row.funnel_until : `${String(row.funnel_until).replace(' ', 'T')}Z`);
      assert(until - Date.now() > 29 * 86400000 && until - Date.now() < 31 * 86400000, 'Paid for 30 days');
      await db.run(`UPDATE funnel_purchases SET paid_until = ? WHERE id = ?`, ['2020-01-01 00:00:00', mp]);
      await db.run(`UPDATE projects SET funnel_until = ? WHERE id = ?`, ['2020-01-01 00:00:00', own.id]);
      row = await db.get('SELECT * FROM projects WHERE id = ?', [own.id]);
      assert.strictEqual(settingsOf(row).instructions, 'Мои инструкции эксперта', 'Not renewed → the own methodology');
      assert.strictEqual((await api('GET', '/api/projects', exToken)).body.owned.find(p => p.id === own.id).ready_funnel.active, false);
      // The next month: the expert says they paid, the marketer confirms → on again
      const renew = await buy(monthly.id, 'Оплатила декабрь');
      assert.strictEqual(renew.body.purchase.renewalRequested, true);
      assert.strictEqual((await decide(mp, 'confirm')).status, 200);
      row = await db.get('SELECT * FROM projects WHERE id = ?', [own.id]);
      assert.strictEqual(settingsOf(row).instructions, srcSettings.instructions, 'Renewed → the funnel again');

      // --- Percent: connect on terms, the marketer sees the sales ---
      const pp = await buy(percent.id, '');
      assert.strictEqual(pp.status, 201, 'A percentage needs no payment note');
      await decide(pp.body.purchase.id, 'confirm');
      const second = (await api('POST', '/api/projects', exToken, { name: 'second si' })).body;
      await applyTo(pp.body.purchase.id, second.id);
      const clientToken = await tokenFor({ id: 720004, first_name: 'Клиент', last_name: 'Тестовый' });
      const secondRow = await db.get('SELECT * FROM projects WHERE id = ?', [second.id]);
      await api('POST', `/api/chat/${secondRow.slug}/start`, clientToken);
      const client = await db.get('SELECT * FROM clients WHERE project_id = ?', [second.id]);
      await db.run(
        `INSERT INTO client_events (id, business_id, project_id, client_id, type, actor_type) VALUES (?, ?, ?, ?, 'paid', 'owner')`,
        ['evt_test_72', client.business_id, second.id, client.id]
      );
      const report = (await api('GET', '/api/ready-funnels/purchases', mkToken)).body.sales.find(x => x.id === pp.body.purchase.id);
      assert.deepStrictEqual([report.numbers.clients, report.numbers.sales], [1, 1], 'The marketer sees the sales on the funnel');
      assert(!JSON.stringify(report).includes('Клиент Тестовый'), 'No client names for the marketer');
      assert.strictEqual((await api('POST', `/api/ready-funnels/purchases/${mp}/end`, mkToken, { reason: 'x' })).status, 400, 'Only a percentage is stopped');
      assert.strictEqual((await api('POST', `/api/ready-funnels/purchases/${pp.body.purchase.id}/end`, mkToken, { reason: 'Нет оплаты процента' })).status, 200);
      assert.strictEqual((await db.get('SELECT funnel_purchase_id FROM projects WHERE id = ?', [second.id])).funnel_purchase_id, null);

      // Catalogue: real numbers only — experts using it, no share below 30 clients
      const cat = (await api('GET', '/api/ready-funnels', otherToken)).body.funnels;
      const m = cat.find(f => f.id === monthly.id);
      assert.deepStrictEqual(m.results, { experts: 1, salesShare: null });
      // A bought funnel taken down stays visible to its buyer
      await api('POST', `/api/admin/funnels/${once.id}/decision`, teamToken, { decision: 'hide', note: 'Проверка' });
      assert.strictEqual((await api('GET', `/api/ready-funnels/${once.id}`, exToken)).status, 200);
      assert.strictEqual((await api('GET', `/api/ready-funnels/${once.id}`, otherToken)).status, 404);

      const names = sent.map(e => e.event);
      for (const e of ['ready_funnel_purchase_requested', 'ready_funnel_purchase_decided', 'ready_funnel_applied', 'ready_funnel_detached', 'ready_funnel_percent_ended']) assert(names.includes(e), `${e} is sent`);
      assert(!JSON.stringify(sent).includes('Kaspi'), 'No payment notes in the numbers');
    } finally {
      analytics._setClientForTests(null);
      Object.assign(config, saved);
    }
  });

  await test('73. Группы в Чатах: приглашение, ссылка, роли, ответ, закреп, реакции и отметки, упоминания, «Кратко» с места остановки', async () => {
    const analytics = require('../server/services/analytics-service');
    const sent = [];
    analytics._setClientForTests({ capture: (e) => sent.push(e), shutdown: async () => {} });
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    const notifyService = require('../server/services/notify-service');
    const phoneSent = [];
    const recorder = { name: 'test-phone', send: async (userId, { text, startParam }) => { phoneSent.push({ userId, text, start_param: startParam }); return true; } };
    notifyService.CHANNELS.push(recorder);
    try {
      const owner = await tokenFor({ id: 730001, first_name: 'Айгуль', last_name: 'Группа' });
      const bob = await tokenFor({ id: 730002, first_name: 'Бахыт', last_name: 'Группа' });
      const cat = await tokenFor({ id: 730003, first_name: 'Света', last_name: 'Группа' });
      const outsider = await tokenFor({ id: 730004, first_name: 'Чужой', last_name: 'Группа' });
      const idOf = async (token) => (await api('GET', '/api/me/profile', token)).body.user.id;
      const [ownerId, bobId, catId] = [await idOf(owner), await idOf(bob), await idOf(cat)];
      // Group notifications go to the phone only (a recording channel here), never to Buddy
      const notes = async (userId) => phoneSent.filter(n => n.userId === userId);

      assert.strictEqual((await api('POST', '/api/groups', owner, { name: '   ' })).status, 400, 'A name is needed');
      // Cat blocked the owner in a private conversation: the owner cannot invite her
      await api('POST', `/api/people/${catId}/messages`, owner, { text: 'Привет' });
      await api('POST', `/api/people/${ownerId}/answer`, cat, { action: 'block' });
      const created = await api('POST', '/api/groups', owner, { name: 'Йога по утрам', memberIds: [bobId, catId, 'usr_nobody'] });
      assert.strictEqual(created.status, 201);
      assert.strictEqual(created.body.invited, 1, 'Only Bob is invited');
      const gid = created.body.groupId;
      assert((await notes(bobId)).some(n => n.start_param === `G_${gid}` && n.text.includes('приглашает')), 'Bob is told on the phone');

      // Invited: sees the invitation only, cannot write
      const invited = await api('GET', `/api/groups/${gid}`, bob);
      assert.strictEqual(invited.body.group.invited, true);
      assert.strictEqual(invited.body.messages.length, 0);
      assert.strictEqual((await api('POST', `/api/groups/${gid}/messages`, bob, { text: 'я тут' })).status, 404);
      assert.strictEqual((await api('GET', `/api/groups/${gid}`, outsider)).status, 404, 'Strangers see nothing');
      assert.strictEqual((await api('POST', `/api/groups/${gid}/answer`, bob, { accept: true })).status, 200);

      // Messages, a reply, the unread notification only once per run
      const first = await api('POST', `/api/groups/${gid}/messages`, owner, { text: 'Завтра в 7:00 в парке' });
      assert.strictEqual(first.status, 201);
      await api('POST', `/api/groups/${gid}/messages`, owner, { text: 'Возьмите коврики' });
      assert.strictEqual((await notes(bobId)).filter(n => n.text.includes('новое сообщение')).length, 1, 'One notification for an unread run');
      const reply = await api('POST', `/api/groups/${gid}/messages`, bob, { text: 'Буду!', replyTo: first.body.messageId });
      const view = (await api('GET', `/api/groups/${gid}`, owner)).body;
      const answer = view.messages.find(m => m.id === reply.body.messageId);
      assert.strictEqual(answer.replyTo.text, 'Завтра в 7:00 в парке');
      assert.strictEqual(answer.sender.displayName.startsWith('Бахыт'), true);
      assert.strictEqual(view.members.length, 2);

      // Pin: only the owner/admin
      assert.strictEqual((await api('PUT', `/api/groups/${gid}/pin`, bob, { messageId: first.body.messageId })).status, 403);
      await api('PUT', `/api/groups/${gid}/pin`, owner, { messageId: first.body.messageId });
      assert.strictEqual((await api('GET', `/api/groups/${gid}`, bob)).body.pinned.id, first.body.messageId);

      // Reactions: no notification; the author sees a mark when opening the group (once)
      assert.strictEqual((await api('POST', `/api/groups/${gid}/messages/${first.body.messageId}/react`, bob, { emoji: '💩' })).status, 400);
      const ownerNotes = (await notes(ownerId)).length;
      await api('POST', `/api/groups/${gid}/messages/${first.body.messageId}/react`, bob, { emoji: '❤️' });
      assert.strictEqual((await notes(ownerId)).length, ownerNotes, 'No notification about a reaction');
      assert.strictEqual((await api('GET', '/api/groups', owner)).body.groups[0].reacted, true, 'A mark in the list');
      const opened = (await api('GET', `/api/groups/${gid}`, owner)).body;
      assert.deepStrictEqual(opened.marks.reactions, [first.body.messageId], 'A mark on the right leads to the message');
      assert.deepStrictEqual(opened.marks.mentions, [], 'The reply was already seen when the owner opened the group');
      assert.deepStrictEqual((await api('GET', `/api/groups/${gid}`, owner)).body.marks, { mentions: [], reactions: [] }, 'Seen once');
      let msg = (await api('GET', `/api/groups/${gid}`, owner)).body.messages.find(m => m.id === first.body.messageId);
      assert.deepStrictEqual(msg.reactions, [{ emoji: '❤️', count: 1, mine: false }]);
      await api('POST', `/api/groups/${gid}/messages/${first.body.messageId}/react`, bob, { emoji: '❤️' });
      msg = (await api('GET', `/api/groups/${gid}`, owner)).body.messages.find(m => m.id === first.body.messageId);
      assert.strictEqual(msg.reactions.length, 0, 'Taken back');

      // The link: preview, join; removed people cannot come back by it
      const code = view.group.inviteCode;
      assert(code, 'The owner sees the invitation link');
      assert.strictEqual((await api('GET', `/api/groups/${gid}`, bob)).body.group.inviteCode, null, 'A member does not');
      assert.strictEqual((await api('GET', `/api/groups/join/${code}`, outsider)).body.memberCount, 2);
      assert.strictEqual((await api('POST', `/api/groups/join/${code}`, outsider)).status, 200);
      const outsiderId = await idOf(outsider);
      assert.strictEqual((await api('DELETE', `/api/groups/${gid}/members/${outsiderId}`, bob)).status, 403, 'A member cannot remove');
      await api('DELETE', `/api/groups/${gid}/members/${outsiderId}`, owner);
      assert.strictEqual((await api('POST', `/api/groups/join/${code}`, outsider)).status, 403, 'Removed: not by the link');

      // Roles: an admin pins; deleting someone's message — only author/admin
      assert.strictEqual((await api('DELETE', `/api/groups/${gid}/messages/${first.body.messageId}`, bob)).status, 403);
      await api('PUT', `/api/groups/${gid}/members/${bobId}`, owner, { role: 'admin' });
      assert.strictEqual((await api('PUT', `/api/groups/${gid}/pin`, bob, { messageId: null })).status, 200);
      assert.strictEqual((await api('DELETE', `/api/groups/${gid}/messages/${first.body.messageId}`, bob)).status, 200);
      const gone = (await api('GET', `/api/groups/${gid}`, owner)).body.messages.find(m => m.id === first.body.messageId);
      assert.strictEqual(gone.deleted, true);
      assert.strictEqual(gone.text, '');

      // Mute: no more message notifications — but a mention still comes
      await api('GET', `/api/groups/${gid}`, bob);
      await api('PUT', `/api/groups/${gid}/mute`, bob, { muted: true });
      const before = (await notes(bobId)).length;
      await api('POST', `/api/groups/${gid}/messages`, owner, { text: 'Тишина?' });
      assert.strictEqual((await notes(bobId)).length, before, 'Muted');
      await api('POST', `/api/groups/${gid}/messages`, owner, { text: '@Бахыт, ты завтра будешь?', mentionIds: [bobId, 'usr_nobody', ownerId] });
      assert((await notes(bobId)).some(n => n.text.includes('упомянул(а) вас')), 'A mention comes even when muted');
      const bobView = (await api('GET', `/api/groups/${gid}`, bob)).body;
      assert.strictEqual(bobView.marks.mentions.length, 1, 'The mention mark');
      assert(bobView.newFrom, '«Новые сообщения» from where Bob stopped');
      assert.strictEqual(bobView.missed, 2);
      const bobReply = await api('POST', `/api/groups/${gid}/messages`, bob, { text: 'Буду', replyTo: (await api('GET', `/api/groups/${gid}`, bob)).body.messages.at(-1).id });
      assert.deepStrictEqual((await api('GET', `/api/groups/${gid}`, owner)).body.marks.mentions, [bobReply.body.messageId], 'A reply to my message counts as a mention');

      // «Кратко» by SI: needs a key and enough messages
      config.openaiApiKey = '';
      assert.strictEqual((await api('POST', `/api/groups/${gid}/summary`, bob, {})).status, 503);
      config.openaiApiKey = 'sk-test-not-real';
      let toOpenAI = null;
      global.fetch = async (url, options) => {
        if (String(url).startsWith('https://api.openai.com/')) {
          toOpenAI = JSON.parse(options.body);
          return new Response(JSON.stringify({ choices: [{ message: { content: '• Договорились о йоге в 7:00' } }] }), { status: 200 });
        }
        return realFetch(url, options);
      };
      assert.strictEqual((await api('POST', `/api/groups/${gid}/summary`, bob, {})).status, 409, 'Too few missed');
      for (const t of ['раз', 'два', 'три']) await api('POST', `/api/groups/${gid}/messages`, owner, { text: t });
      await api('GET', `/api/groups/${gid}`, bob);
      const summary = await api('POST', `/api/groups/${gid}/summary`, bob, {});
      assert.strictEqual(summary.status, 200);
      assert.strictEqual(summary.body.summary, '• Договорились о йоге в 7:00');
      assert(toOpenAI.messages[1].content.includes('три'), 'What Bob missed is summarised');
      assert(!toOpenAI.messages[1].content.includes('Возьмите коврики'), 'Not what Bob had already read');
      assert.strictEqual(toOpenAI.model, config.groupSummaryModel, 'Its own model, not Buddy’s');
      // Opening again with nothing new: «Кратко» still retells the same missed part
      await api('GET', `/api/groups/${gid}`, bob);
      assert.strictEqual((await api('POST', `/api/groups/${gid}/summary`, bob, {})).status, 200);

      // Leaving: the owner's role passes on
      await api('POST', `/api/groups/${gid}/leave`, owner);
      assert.strictEqual((await api('GET', `/api/groups/${gid}`, bob)).body.group.role, 'owner');
      assert.strictEqual((await api('GET', '/api/groups', owner)).body.groups.length, 0);

      const inBuddy = await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE SUBSTR(start_param, 1, 2) = 'G_'`);
      assert.strictEqual(Number(inBuddy.n), 0, 'Nothing from groups goes to Buddy');
      const names = sent.map(e => e.event);
      for (const e of ['group_created', 'group_joined', 'group_message', 'group_reaction', 'group_summary']) assert(names.includes(e), `Event ${e}`);
      assert(!JSON.stringify(sent).includes('Йога'), 'No group names or texts in the numbers');
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
      analytics._setClientForTests(null);
      notifyService.CHANNELS.splice(notifyService.CHANNELS.indexOf(recorder), 1);
    }
  });

  await test('74. Сообщества: только бизнес-профиль, вход бесплатно / по заявке / по оплате (месяц), лента, комментарии, лайки, роли, команда скрывает', async () => {
    const analytics = require('../server/services/analytics-service');
    const notifyService = require('../server/services/notify-service');
    const sent = [];
    analytics._setClientForTests({ capture: (e) => sent.push(e), shutdown: async () => {} });
    const phone = [];
    const recorder = { name: 'test-phone', send: async (userId, { text, startParam }) => { phone.push({ userId, text, startParam }); return true; } };
    notifyService.CHANNELS.push(recorder);
    const saved = { adminUsers: config.adminUsers };
    try {
      const teamTg = { id: 740009, first_name: 'Команда', last_name: 'Сообществ' };
      config.adminUsers = [String(teamTg.id)];
      const team = await tokenFor(teamTg);
      const expert = await tokenFor({ id: 740001, first_name: 'Эксперт', last_name: 'Сообществ' });
      const ann = await tokenFor({ id: 740002, first_name: 'Анна', last_name: 'Участница' });
      const bek = await tokenFor({ id: 740003, first_name: 'Бек', last_name: 'Участник' });
      const idOf = async (token) => (await api('GET', '/api/me/profile', token)).body.user.id;
      const [expertId, annId, bekId] = [await idOf(expert), await idOf(ann), await idOf(bek)];
      const told = (userId) => phone.filter(n => n.userId === userId);

      // Only a business profile creates
      assert.strictEqual((await api('POST', '/api/communities', expert, { name: 'Йога' })).status, 403);
      const prof = (await api('GET', '/api/me/profile', expert)).body.user.profile;
      await api('PUT', '/api/me/profile', expert, { ...prof, businessAgreedAt: new Date().toISOString() });
      assert.strictEqual((await api('POST', '/api/communities', expert, { name: 'Йога', joinMode: 'request', questions: [] })).status, 400, 'A request needs a question');
      assert.strictEqual((await api('POST', '/api/communities', expert, { name: 'Йога', joinMode: 'paid', priceLabel: '5000', paymentUrl: 'javascript:x' })).status, 400, 'A safe payment link');

      // Free: join at once; the feed, a post, a comment, a reply, likes
      const free = (await api('POST', '/api/communities', expert, { name: 'Йога по утрам', about: 'Каждый день', categories: ['Вопросы', 'Победы'] })).body.communityId;
      assert((await api('GET', '/api/communities', bek)).body.communities.some(c => c.id === free), 'In the catalog');
      assert.strictEqual((await api('GET', `/api/communities/${free}/feed`, ann)).status, 403, 'Not a member yet');
      assert.strictEqual((await api('POST', `/api/communities/${free}/join`, ann, {})).body.me.access, true);
      const postRes = await api('POST', `/api/communities/${free}/posts`, ann, { text: 'Как дышать правильно?', category: 'Вопросы' });
      assert.strictEqual(postRes.status, 201);
      const postId = postRes.body.postId;
      const feed = (await api('GET', `/api/communities/${free}/feed`, expert)).body;
      assert.strictEqual(feed.posts[0].category, 'Вопросы');
      const c1 = (await api('POST', `/api/communities/posts/${postId}/comments`, expert, { text: 'Животом 🙂' })).body;
      assert(told(annId).some(n => n.text.includes('прокомментировал(а) ваш пост') && n.startParam === `KP_${postId}`), 'The post author is told');
      await api('POST', `/api/communities/${free}/join`, bek, {});
      await api('POST', `/api/communities/posts/${postId}/comments`, bek, { text: 'Спасибо!', parentId: c1.comments[0].id });
      assert(told(expertId).some(n => n.text.includes('ответил(а) на ваш комментарий')), 'A reply is told');
      const before = told(annId).length;
      assert.strictEqual((await api('POST', `/api/communities/like/${postId}`, bek)).body.liked, true);
      assert.strictEqual(told(annId).length, before, 'No notification about likes');
      const opened = (await api('GET', `/api/communities/posts/${postId}`, ann)).body;
      assert.strictEqual(opened.post.likes, 1);
      assert.strictEqual(opened.comments[1].parentId, opened.comments[0].id, 'The reply is under its comment');
      assert.strictEqual((await api('POST', `/api/communities/like/${postId}`, bek)).body.liked, false, 'Again takes it back');

      // Staff: pin, posting by staff only, moderator, delete
      assert.strictEqual((await api('PUT', `/api/communities/posts/${postId}/pin`, bek, { pinned: true })).status, 403);
      await api('PUT', `/api/communities/posts/${postId}/pin`, expert, { pinned: true });
      await api('PUT', `/api/communities/${free}`, expert, { posting: 'staff' });
      assert.strictEqual((await api('POST', `/api/communities/${free}/posts`, bek, { text: 'Мой пост' })).status, 403, 'Staff only');
      await api('PUT', `/api/communities/${free}/members/${bekId}`, expert, { role: 'moderator' });
      assert.strictEqual((await api('POST', `/api/communities/${free}/posts`, bek, { text: 'Анонс от модератора', announcement: true })).status, 201);
      assert(told(annId).some(n => n.text.includes('новый анонс')), 'An announcement reaches everyone');
      assert.strictEqual((await api('DELETE', `/api/communities/posts/${postId}`, bek)).status, 200, 'A moderator deletes');
      assert.strictEqual((await api('GET', `/api/communities/posts/${postId}`, ann)).status, 404);
      await api('DELETE', `/api/communities/${free}/members/${annId}?ban=1`, expert);
      assert.strictEqual((await api('POST', `/api/communities/${free}/join`, ann, {})).status, 403, 'Banned cannot come back');

      // By request: answers → the owner accepts
      const req1 = (await api('POST', '/api/communities', expert, { name: 'Клуб', joinMode: 'request', questions: ['Зачем вам клуб?'], visibility: 'hidden' })).body.communityId;
      assert(!(await api('GET', '/api/communities', bek)).body.communities.some(c => c.id === req1), 'Hidden: not in the catalog');
      assert.strictEqual((await api('GET', `/api/communities/${req1}`, ann)).status, 200, 'But opens by its link');
      assert.strictEqual((await api('POST', `/api/communities/${req1}/join`, ann, { answers: [] })).status, 400);
      assert.strictEqual((await api('POST', `/api/communities/${req1}/join`, ann, { answers: ['Хочу расти'] })).body.me.status, 'requested');
      assert(told(expertId).some(n => n.text.includes('Заявка')), 'The owner is told');
      const w = (await api('GET', `/api/communities/${req1}/waiting`, expert)).body.items;
      assert.deepStrictEqual(w[0].answers, [{ q: 'Зачем вам клуб?', a: 'Хочу расти' }]);
      await api('POST', `/api/communities/${req1}/waiting/${annId}`, expert, { accept: true });
      assert.strictEqual((await api('GET', `/api/communities/${req1}`, ann)).body.me.access, true);

      // Paid monthly: «Я оплатил(а)» → only the owner confirms → 30 days → the month ends → renewal
      const paid = (await api('POST', '/api/communities', expert, { name: 'Марафон', joinMode: 'paid', priceType: 'monthly', priceLabel: '5 000 ₸ в месяц', paymentUrl: 'https://pay.example.com/m' })).body.communityId;
      const page = (await api('GET', `/api/communities/${paid}`, bek)).body;
      assert.strictEqual(page.paymentUrl, 'https://pay.example.com/m');
      assert.strictEqual((await api('POST', `/api/communities/${paid}/join`, bek, { note: '' })).status, 400, 'Say how you paid');
      await api('POST', `/api/communities/${paid}/join`, bek, { note: 'Kaspi 21.11' });
      assert.strictEqual((await api('GET', `/api/communities/${paid}/feed`, bek)).status, 403, 'Not until confirmed');
      await api('POST', `/api/communities/${paid}/waiting/${bekId}`, expert, { accept: true });
      const paidView = (await api('GET', `/api/communities/${paid}`, bek)).body.me;
      assert.strictEqual(paidView.access, true);
      assert(new Date(paidView.paidUntil) > new Date(Date.now() + 29 * 24 * 3600000), '30 days');
      await db.run('UPDATE community_members SET paid_until = ? WHERE community_id = ? AND user_id = ?', ['2020-01-01 00:00:00.000', paid, bekId]);
      assert.strictEqual((await api('GET', `/api/communities/${paid}/feed`, bek)).status, 403, 'The month ended');
      await api('POST', `/api/communities/${paid}/join`, bek, { note: 'Kaspi за декабрь' });
      assert.strictEqual((await api('GET', `/api/communities/${paid}/waiting`, expert)).body.items[0].kind, 'renewal');
      await api('POST', `/api/communities/${paid}/waiting/${bekId}`, expert, { accept: true });
      assert.strictEqual((await api('GET', `/api/communities/${paid}`, bek)).body.me.access, true, 'Renewed');

      // The owner's numbers and «Мои»
      const stats = (await api('GET', `/api/communities/${paid}`, expert)).body.stats;
      assert.strictEqual(stats.members, 2);
      assert((await api('GET', '/api/communities/mine', bek)).body.communities.some(c => c.id === paid));

      // The team hides: out of the catalog, no new members
      assert.strictEqual((await api('GET', '/api/admin/communities', bek)).status, 403);
      await api('POST', `/api/admin/communities/${paid}/hide`, team, { hidden: true });
      assert(!(await api('GET', '/api/communities', ann)).body.communities.some(c => c.id === paid));
      assert.strictEqual((await api('POST', `/api/communities/${paid}/join`, ann, { note: 'x' })).status, 403);

      const inBuddy = await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE SUBSTR(start_param, 1, 2) IN ('K_', 'KP')`);
      assert.strictEqual(Number(inBuddy.n), 0, 'Nothing from communities goes to Buddy');
      const names = sent.map(e => e.event);
      for (const e of ['community_created', 'community_joined', 'community_requested', 'community_post', 'community_comment', 'community_like', 'community_payment_claimed', 'community_payment_confirmed']) assert(names.includes(e), `Event ${e}`);
      assert(!JSON.stringify(sent).includes('Йога'), 'No names or texts in the numbers');
    } finally {
      analytics._setClientForTests(null);
      notifyService.CHANNELS.splice(notifyService.CHANNELS.indexOf(recorder), 1);
      Object.assign(config, saved);
    }
  });

  await test('75. Бизнес-режим 2.0, шаг 1: до 3 бизнесов, главный бизнес не меняется, продукты, SI-мозг по бизнесам, данные идут вниз', async () => {
    const businessService = require('../server/services/business-service');
    const inheritance = require('../server/services/inheritance');
    const siEngine = require('../server/services/si-engine');
    const owner = await tokenFor({ id: 750001, first_name: 'Мадина', last_name: 'Бизнес' });
    const other = await tokenFor({ id: 750002, first_name: 'Чужой', last_name: 'Бизнес' });
    const ownerId = (await api('GET', '/api/me/profile', owner)).body.user.id;

    // Only with the business profile on
    assert.strictEqual((await api('POST', '/api/business/businesses', owner, { name: 'Нутрициология' })).status, 403);
    const prof = (await api('GET', '/api/me/profile', owner)).body.user.profile;
    await api('PUT', '/api/me/profile', owner, { ...prof, businessAgreedAt: new Date().toISOString() });

    // An SI-seller made the old way: the main business appears as before
    const first = (await api('POST', '/api/projects', owner, { name: 'nutri' })).body;
    const main = await businessService.businessOfOwner(ownerId);
    assert.strictEqual(first.business_id, main.id);
    assert.strictEqual(Number(main.is_primary), 1);

    // Up to 3 businesses; the first one stays the main one
    assert.strictEqual((await api('POST', '/api/business/businesses', owner, { name: '' })).status, 400);
    const yoga = (await api('POST', '/api/business/businesses', owner, { name: 'Йога-студия', about: 'Утренняя йога онлайн для занятых мам', niche: 'Йога' })).body.business;
    assert.strictEqual(yoga.isPrimary, false);
    const third = (await api('POST', '/api/business/businesses', owner, { name: 'Третий' })).body.business;
    assert.strictEqual((await api('POST', '/api/business/businesses', owner, { name: 'Четвёртый' })).status, 409, 'Not more than 3');
    const list = (await api('GET', '/api/business/businesses', owner)).body;
    assert.strictEqual(list.businesses.length, 3);
    assert.strictEqual(list.businesses[0].id, main.id, 'The main one first');
    assert.strictEqual((await businessService.businessOfOwner(ownerId)).id, main.id, 'The main business is still the main one');
    assert.strictEqual((await api('PUT', `/api/business/businesses/${third.id}`, owner, { name: 'Курсы' })).body.business.name, 'Курсы');
    assert.strictEqual((await api('PUT', `/api/business/businesses/${third.id}`, other, { name: 'Взлом' })).status, 404, 'Not mine');
    assert.strictEqual((await api('GET', '/api/business', owner)).body.businesses.length, 3);

    // Products: only in my business, safe links, archive
    assert.strictEqual((await api('POST', `/api/business/businesses/${yoga.id}/products`, other, { name: 'x' })).status, 404);
    assert.strictEqual((await api('POST', `/api/business/businesses/${yoga.id}/products`, owner, { name: 'Курс', paymentUrl: 'javascript:alert(1)' })).status, 400);
    const product = (await api('POST', `/api/business/businesses/${yoga.id}/products`, owner, {
      name: 'Курс «Йога за 15 минут»', description: '21 день коротких практик', result: 'Спина без боли за 3 недели',
      format: 'Видео + чат', duration: '21 день', priceLabel: '15 000 ₸', installment: 'Kaspi Red на 3 месяца',
      paymentUrl: 'https://pay.example.com/yoga', accessUrl: 'https://course.example.com/yoga'
    })).body.product;
    assert.strictEqual(product.priceLabel, '15 000 ₸');

    // An AI-продавец in the second business, tied to the product; another person's product cannot be tied
    assert.strictEqual((await api('POST', '/api/projects', other, { name: 'x', businessId: yoga.id })).status, 404, 'Not my business');
    assert.strictEqual((await api('POST', '/api/projects', owner, { name: 'y', businessId: main.id, productId: product.id })).status, 404, 'A product of another business');
    const seller = (await api('POST', '/api/projects', owner, { name: 'yoga', businessId: yoga.id, productId: product.id })).body;
    assert.strictEqual(seller.business_id, yoga.id);
    assert.strictEqual(seller.product_id, product.id);
    assert.strictEqual((await api('PUT', `/api/business/sellers/${first.id}/product`, owner, { productId: product.id })).status, 409, 'Another business');

    // Data goes down: the seller has nothing — it takes from the product and the business; its own wins
    let effective = await inheritance.withInherited(await db.get('SELECT * FROM projects WHERE id = ?', [seller.id]));
    assert.strictEqual(effective.offer, 'Курс «Йога за 15 минут»');
    assert.strictEqual(effective.price_label, '15 000 ₸');
    assert.strictEqual(effective.access_url, 'https://course.example.com/yoga');
    const prompt = siEngine.buildSystemPrompt(effective, 'Мадина');
    for (const piece of ['Утренняя йога онлайн для занятых мам', 'Спина без боли за 3 недели', 'Kaspi Red на 3 месяца', 'Цена: 15 000 ₸']) {
      assert(prompt.includes(piece), `The SI knows: ${piece}`);
    }
    await api('PUT', `/api/projects/${seller.id}`, owner, { price_label: '12 000 ₸ до пятницы', price_mode: 'fixed' });
    effective = await inheritance.withInherited(await db.get('SELECT * FROM projects WHERE id = ?', [seller.id]));
    assert.strictEqual(effective.price_label, '12 000 ₸ до пятницы', 'The seller’s own price wins');
    // The chat with clients sees the same
    const viaChat = await require('../server/services/chat-service').activeProjectBySlug(seller.slug);
    assert.strictEqual(viaChat.offer, 'Курс «Йога за 15 минут»');
    // An archived product is not used any more
    await api('DELETE', `/api/business/products/${product.id}`, owner);
    effective = await inheritance.withInherited(await db.get('SELECT * FROM projects WHERE id = ?', [seller.id]));
    assert.strictEqual(effective.offer || null, null);
    assert.strictEqual((await api('GET', `/api/business/businesses/${yoga.id}/products`, owner)).body.products.length, 0);

    // SI-мозг: a material goes to the named business (or the main one) and is listed per business
    const up = (token, body, query) => fetch(`${baseUrl}/api/brain/materials?${new URLSearchParams(query)}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body
    }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
    const text = 'Частые вопросы о йоге: занятия по 15 минут, подходят новичкам, коврик нужен любой. Повторить можно в любое время. '.repeat(3);
    assert.strictEqual((await up(owner, text, { name: 'faq.txt', businessId: 'biz_nope' })).status, 404);
    const inYoga = (await up(owner, text, { name: 'faq.txt', businessId: yoga.id })).body.material;
    const inMain = (await up(owner, text, { name: 'main.txt' })).body.material;
    assert.strictEqual(inYoga.businessId, yoga.id);
    assert.strictEqual(inMain.businessId, main.id, 'Without a business — the main one');
    const yogaList = (await api('GET', `/api/brain/materials?businessId=${yoga.id}`, owner)).body.materials;
    assert.deepStrictEqual(yogaList.map(m => m.id), [inYoga.id]);
    assert.strictEqual((await api('GET', '/api/brain/materials', owner)).body.materials.length, 2, 'Without a filter — all mine, as before');
  });

  await test('79. Пазл от автора воронки: кусочки и вопросы автора, ответы из Мозга, «Сохранить», выпуск по условию автора', async () => {
    const inheritance = require('../server/services/inheritance');
    const siEngine = require('../server/services/si-engine');
    const { settingsOf } = require('../server/services/ai-settings');
    const saved = { features: config.features, adminUsers: config.adminUsers };
    try {
      config.features = ['funnels:all'];
      const teamTg = { id: 790009, first_name: 'Команда', last_name: 'Пазл' };
      config.adminUsers = [String(teamTg.id)];
      const teamToken = await tokenFor(teamTg);
      const mk = await tokenFor({ id: 790001, first_name: 'Маркетолог', last_name: 'Пазл' });
      const ex = await tokenFor({ id: 790002, first_name: 'Эксперт', last_name: 'Пазл' });

      // The author: a funnel with its own pieces and questions, and the condition to start selling
      const src = (await api('POST', '/api/projects/quick-start', mk, { goal: 'consult', about: 'маркетолог', offer: 'Разбор' })).body;
      const cur = JSON.parse((await db.get('SELECT custom_ai_settings FROM projects WHERE id = ?', [src.id])).custom_ai_settings);
      const puzzle = {
        pieces: [
          { id: 'who', title: 'Кому помогаете', questions: [
            { id: 'who1', text: 'Чем занимается ваш бизнес?', source: 'business.about' },
            { id: 'who2', text: 'Кто ваш идеальный клиент?', hint: 'Возраст, ситуация, боль' }
          ] },
          { id: 'res', title: 'Результат', questions: [{ id: 'res1', text: 'Какой результат получит клиент?', source: 'product.result' }] },
          { id: 'bonus', title: 'Бонусы', required: false, questions: [{ id: 'b1', text: 'Есть ли бонус при покупке сегодня?' }] },
          { title: '', questions: [{ text: 'без названия — не сохранится' }] },
          { title: 'Без вопросов', questions: [] }
        ],
        release: { mode: 'required' }
      };
      const put = await api('PUT', `/api/projects/${src.id}`, mk, { custom_ai_settings: { ...cur, puzzle } });
      assert.strictEqual(put.status, 200);
      const stored = put.body.custom_ai_settings.puzzle;
      assert.deepStrictEqual(stored.pieces.map(p => p.id), ['who', 'res', 'bonus'], 'Only pieces with a title and questions');
      assert.strictEqual(stored.pieces[2].required, false);

      const f = (await api('POST', '/api/ready-funnels', mk, { projectId: src.id, title: 'Воронка с пазлом', niche: 'Коучинг', description: 'О', result: 'Р', priceType: 'once', priceLabel: '1 ₸', paymentUrl: 'https://pay.example.com/p' })).body.funnel;
      await api('POST', `/api/admin/funnels/${f.id}/decision`, teamToken, { decision: 'approve' });
      // The author changes the puzzle after publishing — buyers get the frozen one
      await api('PUT', `/api/projects/${src.id}`, mk, { custom_ai_settings: { ...cur, puzzle: { pieces: [{ title: 'Другое', questions: [{ text: '?' }] }] } } });

      // The expert: a Brain with «о бизнесе» and a product with a result
      const prof = (await api('GET', '/api/me/profile', ex)).body.user.profile;
      await api('PUT', '/api/me/profile', ex, { ...prof, businessAgreedAt: new Date().toISOString() });
      const biz = (await api('POST', '/api/business/businesses', ex, { name: 'Коучинг', about: 'Коучинг для руководителей' })).body.business;
      const seller = (await api('POST', '/api/projects', ex, { name: 'Мой SI', businessId: biz.id })).body;
      await api('PUT', `/api/projects/${seller.id}`, ex, { custom_ai_settings: { methodology: 'Моя методология' } });
      const product = (await api('POST', `/api/business/businesses/${biz.id}/products`, ex, { name: 'Коуч-сессия' })).body.product;
      await api('PUT', `/api/business/sellers/${seller.id}/product`, ex, { productId: product.id });

      const pid = (await api('POST', `/api/ready-funnels/${f.id}/buy`, ex, { note: 'Kaspi' })).body.purchase.id;
      await api('POST', `/api/ready-funnels/purchases/${pid}/decision`, mk, { decision: 'confirm' });
      // As soon as the funnel is bought it asks for the Brain: yes
      const applied = await api('POST', `/api/ready-funnels/purchases/${pid}/apply`, ex, { projectId: seller.id, brainAccess: true });
      assert.strictEqual(applied.status, 200);
      assert.strictEqual(applied.body.puzzle, true);
      assert.strictEqual(applied.body.released, false, 'Not released before the puzzle');
      let row = await db.get('SELECT * FROM projects WHERE id = ?', [seller.id]);
      assert.strictEqual(settingsOf(row).methodology, 'Моя методология', 'Until then — the expert’s own methodology');

      let pz = (await api('GET', `/api/projects/${seller.id}/puzzle`, ex)).body;
      assert.strictEqual(pz.mode, 'funnel');
      assert.deepStrictEqual(pz.items.map(i => i.id), ['who', 'res', 'bonus'], 'The author’s pieces, frozen');
      assert.strictEqual(pz.items[0].questions[0].prefill, 'Коучинг для руководителей', 'From the Brain by itself');
      assert.strictEqual(pz.items[1].questions[0].prefill, '', 'The product has no result yet');
      assert.deepStrictEqual(pz.missingRequired, ['who', 'res']);
      assert.strictEqual(pz.release.released, false);

      // «Сохранить» a piece: the expert edited the pre-filled answer
      const save = (piece, answers) => api('PUT', `/api/projects/${seller.id}/puzzle/pieces/${piece}`, ex, { answers });
      assert.strictEqual((await save('nope', {})).status, 404);
      let res = (await save('who', { who1: 'Коучинг для руководителей IT', who2: '' })).body;
      assert.strictEqual(res.saved.done, false, 'Not every question answered');
      res = (await save('who', { who2: 'Руководители 30–45 лет, выгорание' })).body;
      assert.deepStrictEqual([res.saved.done, res.saved.newlyDone, res.saved.released], [true, true, false]);
      assert.strictEqual((await db.get('SELECT about FROM businesses WHERE id = ?', [biz.id])).about, 'Коучинг для руководителей', 'What the Brain has is not overwritten');
      res = (await save('res', { res1: 'Спокойная работа без выгорания за 6 недель' })).body;
      assert.deepStrictEqual([res.saved.newlyDone, res.saved.released], [true, true], 'All required pieces — the funnel starts');
      assert.strictEqual((await db.get('SELECT result FROM products WHERE id = ?', [product.id])).result, 'Спокойная работа без выгорания за 6 недель', 'An empty Brain field gets the answer');
      row = await db.get('SELECT * FROM projects WHERE id = ?', [seller.id]);
      assert.notStrictEqual(settingsOf(row).methodology, 'Моя методология', 'Now the funnel works');
      const material = await db.get('SELECT title FROM brain_materials WHERE id = ?', [row.puzzle_material_id]);
      assert(material && material.title.includes('Воронка с пазлом'), 'The other answers are a Brain material');

      // The SI knows the answers
      const prompt = siEngine.buildSystemPrompt(await inheritance.withInherited(row), 'Эксперт');
      assert(prompt.includes('Руководители 30–45 лет, выгорание'));

      // Emptying a required answer stops the funnel again
      res = (await save('who', { who2: '' })).body;
      row = await db.get('SELECT * FROM projects WHERE id = ?', [seller.id]);
      assert.strictEqual(Number(row.funnel_released), 0);
      assert.strictEqual(settingsOf(row).methodology, 'Моя методология');

      // Without the access to the Brain nothing is pre-filled
      pz = (await api('PUT', `/api/projects/${seller.id}/puzzle/brain`, ex, { on: false })).body;
      assert.strictEqual(pz.access.brain, false);
      assert.strictEqual(pz.items[0].questions[0].prefill, '');
      // Detaching: the default puzzle comes back, the seller is the expert's again
      await api('POST', `/api/ready-funnels/purchases/${pid}/detach`, ex);
      pz = (await api('GET', `/api/projects/${seller.id}/puzzle`, ex)).body;
      assert.strictEqual(pz.mode, 'own');
      await api('POST', `/api/admin/funnels/${f.id}/decision`, teamToken, { decision: 'hide' }); // the catalogue stays empty for other tests
    } finally {
      Object.assign(config, saved);
    }
  });

  await test('80. Шаблон как продукт: продавец шаблона и видео, шаблон в Мозге автора, покупка → новый AI-продавец', async () => {
    const saved = { features: config.features };
    try {
      config.features = ['funnels:all'];
      const mk = await tokenFor({ id: 800001, first_name: 'Автор', last_name: 'Шаблона' });
      const ex = await tokenFor({ id: 800002, first_name: 'Покупатель', last_name: 'Шаблона' });
      const mkProf = (await api('GET', '/api/me/profile', mk)).body.user.profile;
      await api('PUT', '/api/me/profile', mk, { ...mkProf, businessAgreedAt: new Date().toISOString() });
      const src = (await api('POST', '/api/projects/quick-start', mk, { goal: 'consult', about: 'маркетолог', offer: 'Разбор' })).body;
      const other = (await api('POST', '/api/projects', ex, { name: 'чужой' })).body;
      const base = { projectId: src.id, title: 'Запись на разбор', niche: 'Коучинг', description: 'Ведёт к записи', result: 'Записи на разбор', priceType: 'once', priceLabel: '9 000 ₸', paymentUrl: 'https://pay.example.com/t' };
      assert.strictEqual((await api('POST', '/api/ready-funnels', mk, { ...base, sellerProjectId: other.id })).status, 404, 'Only one’s own seller sells it');
      assert.strictEqual((await api('POST', '/api/ready-funnels', mk, { ...base, videoUrl: 'http://video.example.com' })).status, 400);
      const f = (await api('POST', '/api/ready-funnels', mk, { ...base, videoUrl: 'https://video.example.com/v' })).body.funnel;
      assert.strictEqual(f.status, 'published');
      // Who sells it: by default the same seller; experts write to it before buying
      const card = (await api('GET', `/api/ready-funnels/${f.id}`, ex)).body.funnel;
      assert.strictEqual(card.seller.slug, src.slug);
      assert.strictEqual(card.videoUrl, 'https://video.example.com/v');
      // The template is in the author's Brain as a product
      const product = await db.get('SELECT * FROM products WHERE id = ?', [f.productId]);
      assert(product && product.name === 'Шаблон «Запись на разбор»' && product.price_label === '9 000 ₸');
      await api('PUT', `/api/ready-funnels/${f.id}`, mk, { ...base, title: 'Запись на разбор 2', sellerProjectId: '' });
      assert.strictEqual((await db.get('SELECT name FROM products WHERE id = ?', [f.productId])).name, 'Шаблон «Запись на разбор 2»', 'The product follows the template');
      assert.strictEqual((await api('GET', `/api/ready-funnels/${f.id}`, ex)).body.funnel.seller, null, 'Nobody sells it');

      // Buying → a NEW AI-продавец in the chosen business; the old ones stay as they were
      const exProf = (await api('GET', '/api/me/profile', ex)).body.user.profile;
      await api('PUT', '/api/me/profile', ex, { ...exProf, businessAgreedAt: new Date().toISOString() });
      const biz = (await api('POST', '/api/business/businesses', ex, { name: 'Второй бизнес' })).body.business;
      const pid = (await api('POST', `/api/ready-funnels/${f.id}/buy`, ex, { note: 'Kaspi' })).body.purchase.id;
      const launch = (body) => api('POST', `/api/ready-funnels/purchases/${pid}/launch`, ex, body);
      assert.strictEqual((await launch({ businessId: biz.id, name: 'Рано' })).status, 400, 'Not before the author confirms');
      await api('POST', `/api/ready-funnels/purchases/${pid}/decision`, mk, { decision: 'confirm' });
      const before = (await db.get('SELECT COUNT(*) AS n FROM projects WHERE owner_id = (SELECT owner_id FROM projects WHERE id = ?)', [other.id])).n;
      assert.strictEqual((await launch({ businessId: 'biz_nope', name: 'x' })).status, 404, 'Only my business');
      assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM projects WHERE owner_id = (SELECT owner_id FROM projects WHERE id = ?)', [other.id])).n, before, 'Nothing half-made');
      const launched = await launch({ businessId: biz.id, name: 'Продавец разборов', brainAccess: true });
      assert.strictEqual(launched.status, 201);
      const seller = await db.get('SELECT * FROM projects WHERE id = ?', [launched.body.projectId]);
      assert.strictEqual(seller.business_id, biz.id);
      assert.strictEqual(seller.name, 'Продавец разборов');
      assert(seller.funnel_settings && seller.funnel_purchase_id === pid, 'The template works in it');
      assert.strictEqual(launched.body.purchase.connectedTo.projectId, seller.id);
      assert.strictEqual((await db.get('SELECT funnel_settings FROM projects WHERE id = ?', [other.id])).funnel_settings, null, 'The old seller is untouched');
      await api('POST', `/api/admin/funnels/${f.id}/decision`, mk, { decision: 'hide', note: 'x' }); // not staff: ignored
      await db.run(`UPDATE ready_funnels SET status = 'withdrawn' WHERE id = ?`, [f.id]); // the catalogue stays empty for other tests
    } finally {
      Object.assign(config, saved);
    }
  });

  await test('81. Ниши и «Вопросы и ответы»: ниша находится или создаётся сама, фильтры, FAQ у SI, неизвестный вопрос — эксперту', async () => {
    const saved = { features: config.features, adminUsers: config.adminUsers };
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    try {
      config.features = ['funnels:all'];
      const ex = await tokenFor({ id: 810001, first_name: 'Нишевый', last_name: 'Эксперт' });
      const client = await tokenFor({ id: 810002, first_name: 'Клиент', last_name: 'Ниши' });
      const team = { id: 810009, first_name: 'Команда', last_name: 'Ниши' };
      config.adminUsers = [String(team.id)];
      const teamToken = await tokenFor(team);
      // The list: sections and niches from the start
      let cat = (await api('GET', '/api/niches')).body;
      assert(cat.sections.length >= 10 && cat.sections.some(x => x.id === 'other'));
      assert(cat.niches.some(n => n.name === 'Нутрициология' && n.section === 'health'));

      const seller = (await api('POST', '/api/projects', ex, { name: 'нишевый' })).body;
      // The same niche whatever the letters — no duplicate
      let put = await api('PUT', `/api/projects/${seller.id}`, ex, { offer: 'Питание без диет', is_listed: true, niche_name: '  нутрициология ', niche_section: 'sport' });
      assert.strictEqual(put.status, 200);
      const nutri = cat.niches.find(n => n.name === 'Нутрициология');
      assert.strictEqual(put.body.niche_id, nutri.id, 'An existing niche is found');
      // A new one is created at once in the chosen section and seen by everyone
      put = await api('PUT', `/api/projects/${seller.id}`, ex, { niche_name: 'кето-питание', niche_section: 'health',
        faq: [{ q: 'Есть рассрочка?', a: 'Да, Kaspi Red на 3 месяца' }, { q: 'Без ответа', a: '' }] });
      cat = (await api('GET', '/api/niches')).body;
      const keto = cat.niches.find(n => n.name === 'Кето-питание');
      assert(keto && keto.section === 'health' && keto.experts === 1);
      assert.deepStrictEqual(put.body.faq, [{ q: 'Есть рассрочка?', a: 'Да, Kaspi Red на 3 месяца' }], 'Only pairs with an answer');
      const card = (await api('GET', `/api/marketplace/consultants/${seller.id}`)).body.consultant;
      assert.strictEqual(card.niche.name, 'Кето-питание');
      assert.strictEqual(card.faq.length, 1);
      // The team merges similar niches: the sellers move
      assert.strictEqual((await api('POST', `/api/admin/niches/${keto.id}/merge`, ex, { intoId: nutri.id })).status, 403);
      assert.strictEqual((await api('POST', `/api/admin/niches/${keto.id}/merge`, teamToken, { intoId: nutri.id })).body.sellers, 1);
      assert.strictEqual((await db.get('SELECT niche_id FROM projects WHERE id = ?', [seller.id])).niche_id, nutri.id);
      put = await api('PUT', `/api/projects/${seller.id}`, ex, { niche_name: 'Кето-питание' });
      assert.strictEqual(put.body.niche_id, nutri.id, 'The merged name leads to the main niche');

      // The SI gets the FAQ; a question it cannot answer goes to the expert and the SI waits
      let system = '';
      config.openaiApiKey = 'sk-test-not-real';
      global.fetch = async (url, options) => {
        if (String(url).startsWith('https://api.openai.com/')) {
          const body = JSON.parse(options.body);
          if (body.response_format) return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
          system = body.messages[0].content;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'Хороший вопрос! Передаю его эксперту — он ответит здесь, в этом чате.\n[[ЭКСПЕРТУ: можно ли беременным]]' } }] }), { status: 200 });
        }
        return realFetch(url, options);
      };
      const slug = (await db.get('SELECT slug FROM projects WHERE id = ?', [seller.id])).slug;
      const sent = await api('POST', `/api/chat/${slug}/messages`, client, { text: 'А беременным можно?' });
      assert(system.includes('Есть рассрочка? — Да, Kaspi Red на 3 месяца'), 'The FAQ is in the SI instructions');
      assert.strictEqual(sent.body.reply.text, 'Хороший вопрос! Передаю его эксперту — он ответит здесь, в этом чате.', 'The client does not see the line');
      assert.strictEqual(sent.body.askedExpert, true);
      const inquiry = await db.get(`SELECT * FROM direct_inquiries WHERE project_id = ? AND status = 'waiting'`, [seller.id]);
      assert(inquiry && inquiry.reason.includes('можно ли беременным'), 'The expert gets the question');
      const lead = await db.get('SELECT * FROM clients WHERE project_id = ?', [seller.id]);
      assert.strictEqual(lead.responsible_type, 'si', 'The SI keeps talking (owner’s decision 24 Nov.)');
      assert.strictEqual(lead.funnel_status, 'waiting_human', '«Ждут человека» — the question waits for the expert');
      // The next unknown question joins the waiting one: no new request, no second notification
      const notes = await db.get('SELECT COUNT(*) AS n FROM notifications');
      const again = await api('POST', `/api/chat/${slug}/messages`, client, { text: 'А кормящим?' });
      assert(again.body.reply, 'The SI answers again');
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM direct_inquiries WHERE project_id = ? AND status = 'waiting'`, [seller.id])).n), 1);
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM notifications')).n), Number(notes.n), 'No second notification');
      assert((await db.get(`SELECT reason FROM direct_inquiries WHERE project_id = ? AND status = 'waiting'`, [seller.id])).reason.split('\n').length, 2);
      assert(system.includes('ТОЛЬКО когда сам не смог ответить'), 'The SI hands over only what it could not answer');

      // Templates: the niche from the list, the FAQ on the page
      const prof = (await api('GET', '/api/me/profile', ex)).body.user.profile;
      await api('PUT', '/api/me/profile', ex, { ...prof, businessAgreedAt: new Date().toISOString() });
      const src = (await api('POST', '/api/projects/quick-start', ex, { goal: 'consult', about: 'нутрициолог', offer: 'Разбор' })).body;
      const f = (await api('POST', '/api/ready-funnels', ex, { projectId: src.id, title: 'Шаблон нутрициолога', niche: 'нутрициология', nicheSection: 'health', description: 'О', result: 'Р', priceType: 'once', priceLabel: '1 ₸', paymentUrl: 'https://pay.example.com/n', faq: [{ q: 'Для новичков?', a: 'Да' }] })).body.funnel;
      assert.strictEqual(f.nicheId, nutri.id);
      assert.strictEqual(f.niche, 'Нутрициология');
      assert.deepStrictEqual(f.faq, [{ q: 'Для новичков?', a: 'Да' }]);
      cat = (await api('GET', '/api/niches')).body;
      assert.strictEqual(cat.niches.find(n => n.id === nutri.id).templates, 1);
      await db.run(`UPDATE ready_funnels SET status = 'withdrawn' WHERE id = ?`, [f.id]); // the catalogue stays empty for other tests
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
      Object.assign(config, saved);
    }
  });

  await test('82. Конструктор шаблона: бриф → черновик (ИИ или ответы автора) → новый SI-продавец-шаблон, тест на демо-бизнесе', async () => {
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    try {
      const author = await tokenFor({ id: 820001, first_name: 'Автор', last_name: 'Конструктора' });
      const other = await tokenFor({ id: 820002, first_name: 'Чужой', last_name: 'Конструктор' });
      const prof = (await api('GET', '/api/me/profile', author)).body.user.profile;
      await api('PUT', '/api/me/profile', author, { ...prof, businessAgreedAt: new Date().toISOString() });
      const brief = {
        nicheName: 'Нутрициология', nicheSection: 'health', productType: 'course', product: 'Программа питания на 4 недели',
        check: '45 000 ₸', audience: 'warm', sources: 'Instagram', goal: 'sale', fitsFor: 'Нутрициологам с личным брендом',
        notFor: 'Товарному бизнесу', tone: 'soft', objections: 'дорого\nнет времени',
        path: [{ title: 'Знакомство', content: 'узнать, что сейчас с питанием' }, { title: 'Польза', content: 'показать, как программа решает его задачу' }, { title: 'Оффер', content: 'предложить программу и рассрочку' }]
      };
      assert.strictEqual((await api('POST', '/api/projects/template-builder', author, { ...brief, path: [{ title: 'Один' }] })).status, 400, 'At least 2 steps');
      assert.strictEqual((await api('POST', '/api/projects/template-builder', author, { ...brief, product: '' })).status, 400);

      // Without OpenAI: the author's own words become the draft
      let res = await api('POST', '/api/projects/template-builder', author, brief);
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.source, 'brief');
      let s = res.body.project.custom_ai_settings;
      assert.deepStrictEqual(s.steps.map(x => x.title), ['Знакомство', 'Польза', 'Оффер']);
      assert.strictEqual(s.steps[0].goal, 'узнать, что сейчас с питанием');
      assert.strictEqual(s.scenarios.filter(x => x.when === 'objection').length, 2, 'One per objection');
      assert(s.puzzle.pieces.length >= 2, 'A puzzle for buyers');
      assert.strictEqual(s.brief.fitsFor, 'Нутрициологам с личным брендом', 'The brief is kept');
      assert(res.body.project.name.startsWith('Шаблон:'));
      assert(res.body.project.niche_id, 'The niche from the list');

      // With OpenAI: its own model, the draft follows the author's path
      let sent = null;
      config.openaiApiKey = 'sk-test-not-real';
      const savedModel = config.templateModel;
      config.templateModel = 'strong-model-test';
      global.fetch = async (url, options) => {
        if (String(url).startsWith('https://api.openai.com/')) {
          sent = JSON.parse(options.body);
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
            goal: 'продать программу', instructions: 'Мягко.', methodology: 'Знакомство → польза → оффер.',
            steps: [{ title: 'Знакомство', goal: 'узнать ситуацию', doneWhen: 'рассказал' }, { title: 'Польза', goal: 'показать', doneWhen: 'интересно' }, { title: 'Оффер', goal: 'предложить', doneWhen: '' }],
            scenarios: [{ title: 'Дорого', when: 'objection', words: 'дорого', then: 'si_says', text: 'Рассказать про рассрочку из сведений эксперта' }, { title: 'Молчит', when: 'silent', minutes: 120, after: 'offer', then: 'si_says', text: 'Мягко напомнить' }, { when: 'bad', then: 'x' }],
            puzzle: { pieces: [{ title: 'Продукт', required: true, questions: [{ text: 'Что в программе?', source: 'product.description' }] }, { title: 'Кейсы', required: false, questions: [{ text: 'Лучший кейс?', source: 'nope' }] }], release: { mode: 'required' } }
          }) } }] }), { status: 200 });
        }
        return realFetch(url, options);
      };
      res = await api('POST', '/api/projects/template-builder', author, brief);
      config.templateModel = savedModel;
      assert.strictEqual(res.body.source, 'openai');
      assert.strictEqual(sent.model, 'strong-model-test', 'TEMPLATE_MODEL');
      assert(sent.messages[1].content.includes('Нутрициологам с личным брендом'), 'The brief goes to the AI');
      s = res.body.project.custom_ai_settings;
      assert.strictEqual(s.scenarios.length, 2, 'Unknown scenarios are dropped');
      assert.strictEqual(s.puzzle.pieces[1].questions[0].source, '', 'Unknown sources are dropped');
      const tpl = res.body.project;

      // A test on a SmartFlow demo business: only the owner; the SI answers as if the demo bought it
      assert.strictEqual((await api('GET', '/api/projects/template-demos', author)).body.demos.length, 6);
      assert.strictEqual((await api('POST', `/api/projects/${tpl.id}/demo`, other, { demoId: 'nutri' })).status, 404);
      assert.strictEqual((await api('POST', `/api/projects/${tpl.id}/demo`, author, { demoId: 'nope' })).status, 400);
      const demo = await api('POST', `/api/projects/${tpl.id}/demo`, author, { demoId: 'nutri' });
      assert.strictEqual(demo.body.demo.title, 'Нутрициолог');
      let system = '';
      global.fetch = async (url, options) => {
        if (String(url).startsWith('https://api.openai.com/')) {
          const body = JSON.parse(options.body);
          if (body.response_format) return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
          system = body.messages[0].content;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'Не знаю, уточню.\n[[ЭКСПЕРТУ: про скидки]]' } }] }), { status: 200 });
        }
        return realFetch(url, options);
      };
      const reply = await api('POST', `/api/chat/${tpl.slug}/messages`, author, { text: 'Сколько стоит?' });
      assert(system.includes('Программа «Питание без диет»') && system.includes('45 000 ₸'), 'The demo product');
      assert(system.includes('Подходит вегетарианцам?'), 'The demo FAQ');
      assert.strictEqual(reply.body.askedExpert, false, 'A test never hands over to a person');
      const msgs = (await api('GET', `/api/chat/${tpl.slug}/messages`, author)).body;
      assert.strictEqual(msgs.demo.title, 'Нутрициолог');
      // Back to my own data: the test chat starts over
      await api('POST', `/api/projects/${tpl.id}/demo`, author, { demoId: '' });
      const again = (await api('GET', `/api/chat/${tpl.slug}/messages`, author)).body;
      assert.strictEqual(again.demo, null);
      assert.strictEqual(again.messages.length, 0);
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
  });

  await test('83. Вход через браузер: почта + код из письма, новый аккаунт, защита от перебора, длинная сессия', async () => {
    const send = (body) => api('POST', '/api/auth/email/start', null, body);
    const verify = (body) => api('POST', '/api/auth/email/verify', null, body);
    assert.strictEqual((await send({ email: 'не почта' })).status, 400);
    const first = await send({ email: '  Aigerim.Test@Example.com ' });
    assert.strictEqual(first.status, 200);
    assert(/^\d{6}$/.test(first.body.devCode), 'On a developer computer the code comes back (no Resend)');
    assert.strictEqual((await send({ email: 'aigerim.test@example.com' })).status, 429, 'Not more often than once a minute');
    const row = await db.get(`SELECT * FROM email_codes WHERE email = 'aigerim.test@example.com'`);
    assert(row && !String(row.code_hash).includes(first.body.devCode), 'Only a fingerprint of the code is kept');
    // Wrong codes: up to 5 tries
    for (let i = 0; i < 5; i++) assert.strictEqual((await verify({ email: 'aigerim.test@example.com', code: first.body.devCode === '000000' ? '111111' : '000000' })).status, 400);
    assert.strictEqual((await verify({ email: 'aigerim.test@example.com', code: first.body.devCode })).status, 429, 'After 5 wrong tries — a new code');
    // A new code (a minute later)
    await db.run(`UPDATE email_codes SET created_at = ? WHERE email = 'aigerim.test@example.com'`, ['2020-01-01 00:00:00']);
    const second = await send({ email: 'aigerim.test@example.com' });
    const ok = await verify({ email: 'AIGERIM.test@example.com', code: second.body.devCode });
    assert.strictEqual(ok.status, 200);
    assert(ok.body.token && ok.body.user && ok.body.user.id);
    assert.strictEqual((await verify({ email: 'aigerim.test@example.com', code: second.body.devCode })).status, 400, 'A code works once');
    const user = await db.get('SELECT * FROM users WHERE id = ?', [ok.body.user.id]);
    assert.strictEqual(user.email, 'aigerim.test@example.com');
    assert.strictEqual(user.display_name, 'aigerim.test');
    // The session works and lasts long (the installed app does not sign in again every week)
    const me = await api('GET', '/api/auth/me', ok.body.token);
    assert.strictEqual(me.body.user.id, ok.body.user.id);
    const payload = JSON.parse(Buffer.from(ok.body.token.split('.')[1], 'base64url').toString());
    assert(payload.exp - payload.iat >= 80 * 86400, 'About 90 days');
    // The same e-mail again — the same account
    await db.run(`UPDATE email_codes SET created_at = ? WHERE email = 'aigerim.test@example.com'`, ['2020-01-01 00:00:00']);
    const third = await send({ email: 'aigerim.test@example.com' });
    assert.strictEqual((await verify({ email: 'aigerim.test@example.com', code: third.body.devCode })).body.user.id, ok.body.user.id);
    // Without Resend on a server, the sign-in honestly says it is not ready
    const saved = config.devLoginAllowed;
    config.devLoginAllowed = false;
    await db.run(`UPDATE email_codes SET created_at = ? WHERE email = 'aigerim.test@example.com'`, ['2020-01-01 00:00:00']);
    const notReady = await send({ email: 'aigerim.test@example.com' });
    config.devLoginAllowed = saved;
    assert.strictEqual(notReady.status, 503);
    assert.strictEqual(notReady.body.code, 'MAIL_NOT_CONFIGURED');
  });

  await test('84. Уведомления в браузере (Web Push) и важное на почту, если уведомления не дошли', async () => {
    const pushService = require('../server/services/push-service');
    const notifyService = require('../server/services/notify-service');
    const login = async (email) => {
      const a = await api('POST', '/api/auth/email/start', null, { email });
      return (await api('POST', '/api/auth/email/verify', null, { email, code: a.body.devCode })).body;
    };
    const me = await login('push.test@example.com');
    const other = await login('push.other@example.com');
    const sub = { endpoint: 'https://push.example.com/send/abc123', keys: { p256dh: 'BPpublickey', auth: 'authsecret' } };

    // Without keys in Railway: honestly «скоро», nothing saved
    const saved = { pub: config.vapidPublicKey, priv: config.vapidPrivateKey };
    config.vapidPublicKey = ''; config.vapidPrivateKey = '';
    const st0 = await api('GET', '/api/push/status', me.token);
    assert.strictEqual(st0.body.configured, false);
    assert.strictEqual(st0.body.email, 'push.test@example.com');
    assert.strictEqual(st0.body.emailNotify, true);
    assert.strictEqual((await api('POST', '/api/push/subscribe', me.token, { subscription: sub })).status, 503);

    const keys = pushService.newKeys();
    config.vapidPublicKey = keys.publicKey; config.vapidPrivateKey = keys.privateKey;
    try {
      assert.strictEqual((await api('GET', '/api/push/status', me.token)).body.publicKey, keys.publicKey);
      assert.strictEqual((await api('POST', '/api/push/subscribe', me.token, { subscription: { endpoint: 'http://bad' } })).status, 400);
      const ok = await api('POST', '/api/push/subscribe', me.token, { subscription: sub });
      assert.strictEqual(ok.status, 200);
      await api('POST', '/api/push/subscribe', me.token, { subscription: sub }); // the same device again — one row
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', [me.user.id])).n), 1, 'one device row');

      // A notification goes to the device; delivered — no letter
      pushService.testOutbox.length = 0; notifyService.emailOutbox.length = 0;
      assert.strictEqual(await notifyService.notifyUser(me.user.id, '📅 Новая запись: Анна — завтра 10:00.', { buttonText: 'Открыть календарь', startParam: 'CAL', important: true }), true);
      assert.strictEqual(pushService.testOutbox.length, 1, 'push outbox');
      assert.strictEqual(pushService.testOutbox[0].payload.url, '/?startapp=CAL');
      assert(pushService.testOutbox[0].payload.body.includes('Новая запись'));
      // The red number on the app icon: how much is unread now (this notification is unread at Buddy)
      assert(Number.isInteger(pushService.testOutbox[0].payload.badge) && pushService.testOutbox[0].payload.badge >= 1, 'Badge sent');
      const unreadAtBuddy = Number((await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND sender = 'buddy' AND read_at IS NULL`, [me.user.id])).n);
      assert.strictEqual(await require('../server/services/badge-service').count(me.user.id), unreadAtBuddy, 'Badge = unread at Buddy (no chats yet)');
      await db.run(`UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE user_id = ?`, [me.user.id]);
      assert.strictEqual(await require('../server/services/badge-service').count(me.user.id), 0, 'Read — no number');
      assert.strictEqual(notifyService.emailOutbox.length, 0, 'Push delivered — no e-mail');
      // Still saved for Buddy first
      assert(await db.get(`SELECT id FROM notifications WHERE user_id = ? AND start_param = 'CAL'`, [me.user.id]));

      // «Проверить уведомление»: to my own devices
      pushService.testOutbox.length = 0;
      const t = await api('POST', '/api/push/test', me.token);
      assert.deepStrictEqual(t.body, { delivered: true, devices: 1 });
      assert.deepStrictEqual((await api('POST', '/api/push/test', other.token)).body, { delivered: false, devices: 0 });

      // Someone else cannot remove my device
      assert.strictEqual((await api('POST', '/api/push/unsubscribe', other.token, { endpoint: sub.endpoint })).body.removed, 0);
      // This device off (or «Выйти») → important goes by e-mail, ordinary does not
      assert.strictEqual((await api('POST', '/api/push/unsubscribe', me.token, { endpoint: sub.endpoint })).body.removed, 1, 'removed mine');
      pushService.testOutbox.length = 0;
      assert.strictEqual(await notifyService.notifyUser(me.user.id, '💬 Новое сообщение', { startParam: 'S_support' }), false);
      assert.strictEqual(notifyService.emailOutbox.length, 0, 'Not important — no letter');
      assert.strictEqual(await notifyService.notifyUser(me.user.id, '✅ Оплата подтверждена: «Тест».', { buttonText: 'Открыть чат', startParam: 'demo-slug', important: true }), true);
      assert.strictEqual(notifyService.emailOutbox.length, 1, 'one letter');
      const letter = notifyService.emailOutbox[0];
      assert.strictEqual(letter.to, 'push.test@example.com');
      assert(letter.subject.includes('Оплата подтверждена'));
      assert(letter.html.includes('?startapp=demo-slug'));

      // «Важное на почту» off — no letters
      assert.strictEqual((await api('PUT', '/api/push/email', me.token, { on: false })).body.emailNotify, false);
      assert.strictEqual(await notifyService.notifyUser(me.user.id, '📅 Встреча отменена.', { important: true }), false);
      assert.strictEqual(notifyService.emailOutbox.length, 1);
      await api('PUT', '/api/push/email', me.token, { on: true });

      // Not more than 20 letters a day
      for (let i = 0; i < 25; i++) await notifyService.notifyUser(me.user.id, `⏰ Напоминание ${i}`, { important: true, buddy: false });
      assert.strictEqual(notifyService.emailOutbox.length, notifyService.EMAILS_PER_DAY);

      // The key pair for Railway: only the owner of the platform
      assert.strictEqual((await api('POST', '/api/admin/push-keys', me.token)).status, 403);
      const health = await api('GET', '/api/health');
      assert.strictEqual(health.body.push.configured, true);
    } finally {
      config.vapidPublicKey = saved.pub; config.vapidPrivateKey = saved.priv;
      await db.run('DELETE FROM push_subscriptions WHERE user_id IN (?, ?)', [me.user.id, other.user.id]);
    }
  });

  await test('85. Вход через Google: проверка подписи, адресата и одноразового числа, тот же аккаунт по почте', async () => {
    const crypto = require('crypto');
    const jwt = require('jsonwebtoken');
    const googleLogin = require('../server/services/google-login');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };
    const saved = config.googleClientId;
    const CLIENT = 'test-client.apps.googleusercontent.com';
    const idToken = (claims, opts = {}) => jwt.sign(
      { iss: 'https://accounts.google.com', aud: CLIENT, email_verified: true, ...claims },
      opts.key || privateKey, { algorithm: 'RS256', keyid: 'test-kid', expiresIn: opts.expiresIn || '10m' }
    );
    const login = (token, nonce) => api('POST', '/api/auth/google', null, { idToken: token, nonce });
    try {
      config.googleClientId = '';
      assert.strictEqual((await api('GET', '/api/auth/google/config')).body.clientId, null, 'No button without GOOGLE_CLIENT_ID');
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'a@example.com', nonce: 'n1' }), 'n1')).status, 503);

      config.googleClientId = CLIENT;
      googleLogin.setTestKeys([jwk]);
      assert.strictEqual((await api('GET', '/api/auth/google/config')).body.clientId, CLIENT);
      // Forged and wrong passes are refused
      const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'g.user@example.com', nonce: 'n1' }, { key: otherKey }), 'n1')).status, 400, 'Not signed by Google');
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'g.user@example.com', nonce: 'n1', aud: 'someone-else' }), 'n1')).status, 400, 'For another app');
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'g.user@example.com', nonce: 'n1' }), 'n2')).body.code, 'BAD_NONCE');
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'g.user@example.com', nonce: 'n1' }, { expiresIn: -3600 }), 'n1')).status, 400, 'Expired');
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'g.user@example.com', nonce: 'n1', email_verified: false }), 'n1')).body.code, 'EMAIL_NOT_VERIFIED');

      // A new person — a new account with the name from Google
      const first = await login(idToken({ sub: 'g1', email: 'G.User@example.com', name: 'Айгуль Г.', nonce: 'n1' }), 'n1');
      assert.strictEqual(first.status, 200);
      assert(first.body.token);
      const user = await db.get('SELECT * FROM users WHERE id = ?', [first.body.user.id]);
      assert.strictEqual(user.email, 'g.user@example.com');
      assert.strictEqual(user.display_name, 'Айгуль Г.');
      assert.strictEqual((await api('GET', '/api/auth/me', first.body.token)).body.user.id, user.id);
      // Again — the same account; by e-mail with the same address — the same account too
      assert.strictEqual((await login(idToken({ sub: 'g1', email: 'g.user@example.com', nonce: 'n3' }), 'n3')).body.user.id, user.id);
      const code = await api('POST', '/api/auth/email/start', null, { email: 'g.user@example.com' });
      assert.strictEqual((await api('POST', '/api/auth/email/verify', null, { email: 'g.user@example.com', code: code.body.devCode })).body.user.id, user.id);

      // Signed in by e-mail before → Google with that address joins the same account
      const a = await api('POST', '/api/auth/email/start', null, { email: 'mail.first@example.com' });
      const byMail = (await api('POST', '/api/auth/email/verify', null, { email: 'mail.first@example.com', code: a.body.devCode })).body.user.id;
      assert.strictEqual((await login(idToken({ sub: 'g2', email: 'mail.first@example.com', nonce: 'n4' }), 'n4')).body.user.id, byMail);
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM auth_identities WHERE user_id = ? AND provider = 'google'`, [byMail])).n), 1);
    } finally {
      config.googleClientId = saved;
      googleLogin.setTestKeys(null);
    }
  });

  await test('86. Новичок без ссылки: Маркетплейс, а Бадди пишет через минуту — один раз и только новичку', async () => {
    const welcome = require('../server/services/welcome-service');
    const scheduler = require('../server/services/scheduler-service');
    const signIn = async (email) => {
      const code = await api('POST', '/api/auth/email/start', null, { email });
      return (await api('POST', '/api/auth/email/verify', null, { email, code: code.body.devCode })).body;
    };
    const fresh = await signIn('welcome.new@example.com');
    assert.strictEqual(fresh.signedUp, true, 'The first sign-in is a sign-up');
    await db.run(`UPDATE email_codes SET created_at = ? WHERE email = 'welcome.new@example.com'`, ['2020-01-01 00:00:00']);
    assert.strictEqual((await signIn('welcome.new@example.com')).signedUp, false, 'The next sign-in is not');

    const ask = () => api('POST', '/api/buddy/welcome', fresh.token);
    assert.strictEqual((await ask()).body.scheduled, true);
    assert.strictEqual((await ask()).body.scheduled, false, 'Only once');
    const count = async () => Number((await db.get(
      'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND text = ?', [fresh.user.id, welcome.TEXT.ru])).n);
    // Not before the minute
    assert.strictEqual((await welcome.runWelcomes(new Date(Date.now() + 20 * 1000))).sent, 0);
    assert.strictEqual(await count(), 0);
    // After the minute — through the server's alarm clock, to Buddy
    const run = (await scheduler.tick(new Date(Date.now() + 2 * 60 * 1000))).find(r => r.name === 'buddy-welcome');
    assert(run && run.result && run.result.sent === 1, 'The alarm clock sends it');
    assert.strictEqual(await count(), 1);
    assert.strictEqual((await welcome.runWelcomes(new Date(Date.now() + 5 * 60 * 1000))).sent, 0, 'Never again');
    assert.strictEqual(await count(), 1);
    assert.strictEqual((await ask()).body.scheduled, false);

    // An old account gets nothing, even if the phone asks
    const old = await signIn('welcome.old@example.com');
    await db.run('UPDATE users SET created_at = ? WHERE id = ?', ['2020-01-01 00:00:00', old.user.id]);
    assert.strictEqual((await api('POST', '/api/buddy/welcome', old.token)).body.scheduled, false);
    assert.strictEqual((await api('POST', '/api/buddy/welcome', null)).status, 401);
  });

  await test('87. Язык с главной страницы: письмо с кодом и язык нового аккаунта', async () => {
    const emailLogin = require('../server/services/email-login');
    const en = emailLogin.letter('123456', 'en');
    assert(/your SmartFlow sign-in code/.test(en.subject) && /valid for/.test(en.text) && !/[А-Яа-я]/.test(en.text));
    assert(/код для входа/.test(emailLogin.letter('123456').subject), 'Russian by default');
    // The page asks for an English letter; anything else — Russian
    const start = await api('POST', '/api/auth/email/start', null, { email: 'lang.en@example.com', lang: 'en' });
    assert.strictEqual(start.status, 200);
    const odd = await api('POST', '/api/auth/email/start', null, { email: 'lang.odd@example.com', lang: '<script>' });
    assert.strictEqual(odd.status, 200);
    // A new browser account keeps its language: Buddy's welcome comes in English
    const res = (await api('POST', '/api/auth/email/verify', null, { email: 'lang.en@example.com', code: start.body.devCode })).body;
    assert.strictEqual(res.signedUp, true);
    assert.strictEqual(res.user.langChosen, false);
    assert.strictEqual((await api('PUT', '/api/me/lang', res.token, { lang: 'en' })).body.lang, 'en');
    const welcome = require('../server/services/welcome-service');
    await api('POST', '/api/buddy/welcome', res.token);
    await welcome.runWelcomes(new Date(Date.now() + 2 * 60 * 1000));
    const sent = await db.get('SELECT text FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', [res.user.id]);
    assert.strictEqual(sent.text, welcome.TEXT.en);
  });

  await test('88. Пауза SI: значок в «Мне написали», эксперт отвечает, «Продолжить с SI» — SI видит его ответ', async () => {
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    try {
      const ex = await tokenFor({ id: 880001, first_name: 'Эксперт', last_name: 'Пауза' });
      const cl = await tokenFor({ id: 880002, first_name: 'Клиент', last_name: 'Пауза' });
      const seller = (await api('POST', '/api/projects', ex, { name: 'Продавец паузы' })).body;
      const slug = seller.slug;
      // The client asks for a person: the SI pauses, «Мне написали» shows it
      assert.strictEqual((await api('POST', `/api/chat/${slug}/human`, cl, {})).status < 300, true);
      let list = (await api('GET', `/api/projects/${seller.id}/clients/inquiries/list`, ex)).body;
      assert.strictEqual(list.length, 1);
      assert.strictEqual(Number(list[0].si_paused), 1, 'The pause mark');
      const clientId = list[0].client_id;
      // The expert answers personally, then presses «Продолжить с SI»
      await api('POST', `/api/projects/${seller.id}/conversations/${clientId}/messages`, ex, { text: 'Здравствуйте! Есть рассрочка на 3 месяца.' });
      assert.strictEqual(Number((await api('GET', `/api/projects/${seller.id}/clients/inquiries/list`, ex)).body[0].si_paused), 1, 'Still paused until the expert decides');
      await api('POST', `/api/projects/${seller.id}/clients/${clientId}/si`, ex, { enabled: true });
      list = (await api('GET', `/api/projects/${seller.id}/clients/inquiries/list`, ex)).body;
      assert.strictEqual(Number(list[0].si_paused), 0);
      // The SI answers again and sees the expert's words
      let sent = null;
      config.openaiApiKey = 'sk-test-not-real';
      global.fetch = async (url, options) => {
        if (String(url).startsWith('https://api.openai.com/')) {
          const body = JSON.parse(options.body);
          if (body.response_format) return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
          sent = body.messages;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'Да, рассрочка на 3 месяца — оформить?' } }] }), { status: 200 });
        }
        return realFetch(url, options);
      };
      const reply = await api('POST', `/api/chat/${slug}/messages`, cl, { text: 'А как оформить рассрочку?' });
      assert.strictEqual(reply.body.reply.text, 'Да, рассрочка на 3 месяца — оформить?');
      assert(sent.some(m => m.role === 'system' && m.content === 'Эксперт лично написал(а) клиенту в этом чате: «Здравствуйте! Есть рассрочка на 3 месяца.»'), 'The expert’s answer is in the SI’s context, not as the SI’s own words');
      assert(sent[0].content.includes('Ты не эксперт и не пишешь от его имени'));
      assert(sent[0].content.includes('не здоровайся заново'));
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
  });

  await test('89. Оплаты: настройки Whop — без явного WHOP_ENV оплаты выключены, тестовая копия не берёт боевой режим', async () => {
    const { resolvePaymentSettings, percentToBps } = require('../server/services/payments/settings');
    let s = resolvePaymentSettings({});
    assert.strictEqual(s.whop.env, null);
    assert.strictEqual(s.whop.apiBase, null);
    assert.strictEqual(s.whop.envProblem, null, 'Nothing set — nothing to complain about');
    s = resolvePaymentSettings({ WHOP_API_KEY: 'k_not_real' });
    assert.strictEqual(s.whop.env, null, 'A key without WHOP_ENV does not start payments');
    assert(/WHOP_ENV/.test(s.whop.envProblem));
    s = resolvePaymentSettings({ WHOP_ENV: ' Sandbox ' });
    assert.strictEqual(s.whop.env, 'sandbox');
    assert.strictEqual(s.whop.apiBase, 'https://sandbox-api.whop.com/api/v1');
    s = resolvePaymentSettings({ WHOP_ENV: 'production' });
    assert.strictEqual(s.whop.apiBase, 'https://api.whop.com/api/v1');
    s = resolvePaymentSettings({ WHOP_ENV: 'production' }, { appEnv: 'staging' });
    assert.strictEqual(s.whop.env, null, 'The test copy never runs real payments');
    s = resolvePaymentSettings({ WHOP_ENV: 'prod' });
    assert.strictEqual(s.whop.env, null, 'Only the exact words');
    assert(s.whop.envProblem.includes('prod'));
    // Percentages are settings, not numbers in the code: not set = null
    assert.strictEqual(s.platformFeeBps, null);
    assert.strictEqual(s.marketerFeeBps, null);
    assert.strictEqual(percentToBps('10'), 1000);
    assert.strictEqual(percentToBps('7,5'), 750);
    assert.strictEqual(percentToBps('abc'), null);
    assert.strictEqual(percentToBps('150'), null);
    assert.strictEqual(s.reserveBps, 1000);
    assert.strictEqual(s.reserveDays, 90);
    // The real config is built the same way; in the tests WHOP_ENV is not set
    assert.strictEqual(require('../server/config').payments.whop.env, null);
    for (const table of ['payment_accounts', 'payment_orders', 'payment_charges', 'payment_shares', 'payment_payouts', 'payment_reserves', 'payment_events']) {
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n), 0, table);
    }
  });

  await test('90. Оплаты: вебхук Whop — без подписи и с неверной подписью 401, верный принят один раз', async () => {
    const config = require('../server/config');
    const payments = require('../server/services/payments');
    const whop = require('../server/services/payments/whop');
    const original = config.payments.whop;
    const send = (body, headers = {}) => fetch(baseUrl + '/api/payments/webhooks/whop', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body
    });
    try {
      // Payments not set up: nothing is accepted
      assert.strictEqual((await send('{}')).status, 503);

      config.payments.whop = { ...original, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: 'whop_test_key_not_real_123456', webhookSecret: 'ws_test_secret_not_real_abcdef', companyId: 'biz_test', envProblem: null };
      const body = JSON.stringify({ type: 'payment.succeeded', data: { id: 'pay_test_1', total: { amount: '10.00', decimals: 2, currency: 'usd' } } });
      const ts = String(Math.floor(Date.now() / 1000));
      const good = { 'webhook-id': 'msg_test_1', 'webhook-timestamp': ts, 'webhook-signature': whop.signWebhook(body, { id: 'msg_test_1', timestamp: ts }) };

      assert.strictEqual((await send(body)).status, 401, 'No signature');
      assert.strictEqual((await send(body, { ...good, 'webhook-signature': 'v1,' + Buffer.alloc(32, 1).toString('base64') })).status, 401, 'Wrong signature');
      assert.strictEqual((await send(body.replace('10.00', '99.00'), good)).status, 401, 'Changed body');
      const otherSecret = whop.signWebhook(body, { id: 'msg_test_1', timestamp: ts, secret: 'ws_someone_else' });
      assert.strictEqual((await send(body, { ...good, 'webhook-signature': otherSecret })).status, 401, 'Signed with another secret (e.g. the real Whop instead of the sandbox)');
      const oldTs = String(Math.floor(Date.now() / 1000) - 10 * 60);
      assert.strictEqual((await send(body, { 'webhook-id': 'msg_test_1', 'webhook-timestamp': oldTs, 'webhook-signature': whop.signWebhook(body, { id: 'msg_test_1', timestamp: oldTs }) })).status, 401, 'Old timestamp (a replayed webhook)');
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM payment_events')).n), 0, 'Nothing rejected is stored');

      // Several signatures in one header (secret rotation): one valid is enough
      const res = await send(body, { ...good, 'webhook-signature': `v1,${Buffer.alloc(32, 2).toString('base64')} ${good['webhook-signature']}` });
      assert.strictEqual(res.status, 200);
      const row = await db.get("SELECT * FROM payment_events WHERE event_id = 'msg_test_1'");
      assert.strictEqual(row.provider, 'whop');
      assert.strictEqual(row.provider_env, 'sandbox');
      assert.strictEqual(row.type, 'payment.succeeded');
      assert.strictEqual(row.status, 'processed', 'Step 3: the handler looks for our order (none here — nothing changes)');
      const again = await send(body, good);
      assert.strictEqual(again.status, 200);
      assert.strictEqual((await again.json()).duplicate, true, 'The same webhook twice — processed once');
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM payment_events')).n), 1);

      // A handler failed → 500, Whop sends it again → processed again
      let fail = true;
      let calls = 0;
      payments.onEvent('membership.activated', async (event) => {
        if (event.objectId !== 'mem_test_1') return;
        calls++;
        if (fail) throw new Error('boom with whop_test_key_not_real_123456');
      });
      const mBody = JSON.stringify({ type: 'membership.activated', data: { id: 'mem_test_1' } });
      const mHeaders = { 'webhook-id': 'msg_test_2', 'webhook-timestamp': ts, 'webhook-signature': whop.signWebhook(mBody, { id: 'msg_test_2', timestamp: ts }) };
      assert.strictEqual((await send(mBody, mHeaders)).status, 500);
      const failed = await db.get("SELECT status, error FROM payment_events WHERE event_id = 'msg_test_2'");
      assert.strictEqual(failed.status, 'failed');
      assert(!failed.error.includes('whop_test_key_not_real_123456'), 'The key never lands in the database');
      fail = false;
      assert.strictEqual((await send(mBody, mHeaders)).status, 200);
      assert.strictEqual((await db.get("SELECT status FROM payment_events WHERE event_id = 'msg_test_2'")).status, 'processed');
      assert.strictEqual(calls, 2);

      // /api/health tells the mode and «set / not set» — never the key or the secret
      const healthText = await (await fetch(baseUrl + '/api/health')).text();
      const health = JSON.parse(healthText);
      assert.strictEqual(health.payments.whop.env, 'sandbox');
      assert.strictEqual(health.payments.whop.configured, true);
      assert(!healthText.includes('whop_test_key_not_real') && !healthText.includes('ws_test_secret_not_real'));
    } finally {
      config.payments.whop = original;
    }
  });

  await test('91. Оплаты: запрос к Whop — адрес песочницы, ключ только в заголовке, в ошибках его нет', async () => {
    const config = require('../server/config');
    const whop = require('../server/services/payments/whop');
    const original = config.payments.whop;
    const realFetch = global.fetch;
    try {
      await assert.rejects(whop.request('GET', '/companies/biz_test'), /WHOP_ENV/, 'No mode — no requests at all');
      const key = 'whop_test_key_not_real_987654';
      config.payments.whop = { ...original, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: key, webhookSecret: 'ws_x_not_real', envProblem: null };
      let seen = null;
      global.fetch = async (url, options) => {
        seen = { url: String(url), auth: options.headers.Authorization };
        return new Response(JSON.stringify({ error: { message: `Invalid key ${key}` } }), { status: 401 });
      };
      const err = await whop.request('GET', '/companies/biz_test').then(() => null, e => e);
      assert(err, 'An error answer becomes an error');
      assert.strictEqual(seen.url, 'https://sandbox-api.whop.com/api/v1/companies/biz_test');
      assert.strictEqual(seen.auth, `Bearer ${key}`);
      assert.strictEqual(err.providerStatus, 401);
      assert(!err.message.includes(key), 'The key is hidden in the error');
      assert(err.message.includes('[скрыто]'));
      global.fetch = async () => new Response(JSON.stringify({ id: 'biz_test' }), { status: 200 });
      assert.strictEqual((await whop.request('GET', '/companies/biz_test')).id, 'biz_test');
    } finally {
      global.fetch = realFetch;
      config.payments.whop = original;
    }
  });

  await test('92. Оплаты: учёт в центах без дробей, доли сходятся до цента, Whop — только по флагу payments_whop', async () => {
    const config = require('../server/config');
    const payments = require('../server/services/payments');
    const { moneyToMinor, splitCharge } = payments.ledger;
    assert.strictEqual(moneyToMinor({ amount: '10.00', decimals: 2 }), 1000);
    assert.strictEqual(moneyToMinor({ amount: '10.5', decimals: 2 }), 1050);
    assert.strictEqual(moneyToMinor({ amount: '1500', decimals: 0 }), 1500);
    assert.strictEqual(moneyToMinor({ amount: '0.29', decimals: 2 }), 29, 'No float: 0.29 * 100 = 28.999…');
    assert.strictEqual(moneyToMinor({ amount: '1.005', decimals: 2 }), null, 'More digits than the currency has');
    assert.strictEqual(moneyToMinor({ amount: 'abc', decimals: 2 }), null);
    for (const amount of [0, 1, 99, 1000, 4999, 123457]) {
      const s = splitCharge(amount, { platformBps: 1000, marketerBps: 1500 });
      assert.strictEqual(s.seller + s.platform + s.marketer, amount, `Shares add up for ${amount}`);
      assert.strictEqual(s.applicationFee, s.platform + s.marketer);
    }
    assert.deepStrictEqual(splitCharge(999, { platformBps: 1000 }), { seller: 900, platform: 99, marketer: 0, applicationFee: 99 }, 'Fees round down, the rest is the seller’s');
    assert.throws(() => splitCharge(100, { platformBps: 6000, marketerBps: 5000 }), /100%/);
    assert.throws(() => splitCharge(10.5), /integer/);

    // Who sells through Whop: only with the provider set up AND the flag on for this seller
    const seller = await authService.findOrCreateTelegramUser({ id: 920001, first_name: 'Продавец', last_name: 'Оплаты' }, 'expert');
    const originalWhop = config.payments.whop;
    const originalFeatures = config.features;
    try {
      config.features = ['payments_whop:all'];
      assert.strictEqual(await payments.isEnabledForSeller(seller.id), false, 'Not set up — manual mode');
      config.payments.whop = { ...originalWhop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: 'k_not_real_1', webhookSecret: 's_not_real_1', envProblem: null };
      assert.strictEqual(await payments.isEnabledForSeller(seller.id), true);
      config.features = [];
      assert.strictEqual(await payments.isEnabledForSeller(seller.id), false, 'Flag off — manual mode');
    } finally {
      config.payments.whop = originalWhop;
      config.features = originalFeatures;
    }
  });

  await test('93. Юридические документы: /privacy, /terms, /dpa, /dmca с версией и датой, раздел DMCA по якорю', async () => {
    const legalDocs = require('../server/services/legal-docs');
    assert.deepStrictEqual(legalDocs.versions(), { privacy: 'v1.2', terms: 'v1.2', dpa: 'v1.2' });
    for (const [slug, title] of [['privacy', 'Smartflow Privacy Policy'], ['terms', 'Smartflow Terms of Service'], ['dpa', 'Smartflow Data Processing Addendum']]) {
      const res = await fetch(`${baseUrl}/${slug}`);
      assert.strictEqual(res.status, 200, slug);
      assert.ok(/text\/html/.test(res.headers.get('content-type')), slug);
      const html = await res.text();
      assert.strictEqual((html.match(/<h1/g) || []).length, 1, `${slug}: one title`);
      assert.ok(html.includes(title) && html.includes('Version 1.2 · Effective December 1, 2026'), slug);
      // Footer on every page: Privacy and Terms links (Google sign-in verification)
      assert.ok(html.includes('href="/privacy"') && html.includes('href="/terms"'), `${slug}: footer`);
      assert.ok(!html.includes('<script'), `${slug}: no scripts`);
    }
    const terms = await (await fetch(`${baseUrl}/terms`)).text();
    assert.ok(terms.includes('<h2 id="dmca">14. Copyright complaints (DMCA)</h2>'));
    assert.ok(terms.includes('<a href="mailto:Tomiris@techsmartflow.com">'));
    const privacy = await (await fetch(`${baseUrl}/privacy`)).text();
    assert.ok(privacy.includes('<table>') && privacy.includes('<td>Supabase</td>'));
    const dmca = await (await fetch(`${baseUrl}/dmca`)).text();
    assert.ok(dmca.includes('/terms#dmca'));
    // The markdown sources themselves are never served
    assert.strictEqual((await fetch(`${baseUrl}/legal/privacy.md`)).status, 404);
    // The landing techsmartflow.com carries the same pages (landing/public/*.html, npm run build:legal)
    // and links to every document in the footer of both languages
    for (const { slug, html } of legalDocs.allPages()) {
      const file = path.join(__dirname, '..', 'landing', 'public', `${slug}.html`);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), html, `landing/public/${slug}.html is out of date: run npm run build:legal`);
    }
    for (const page of ['index.html', 'ru/index.html']) {
      const landing = fs.readFileSync(path.join(__dirname, '..', 'landing', 'public', page), 'utf8');
      for (const href of ['/privacy', '/terms', '/dpa', '/dmca']) assert.ok(landing.includes(`href="${href}"`), `${page}: ${href}`);
    }
  });

  await test('94. Выплаты: без флага или без Whop раздела нет, помощник (без бизнес-профиля) подключить не может', async () => {
    const config = require('../server/config');
    const originalWhop = config.payments.whop;
    const originalFeatures = config.features;
    try {
      const seller = await tokenFor({ id: 930001, first_name: 'Маркетолог', last_name: 'Выплаты' });
      await api('POST', '/api/projects', seller, { name: 'Продавец выплат' });
      // Whop not set up, flag on
      config.features = ['payments_whop:all'];
      let res = await api('GET', '/api/payments/payouts', seller);
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body, { available: false, reason: 'off' });
      assert.strictEqual((await api('POST', '/api/payments/payouts/connect', seller, { email: 'a@example.com' })).body.code, 'PAYOUTS_OFF');
      // Whop set up, flag off
      config.payments.whop = { ...originalWhop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: 'whop_test_key_payouts_123', webhookSecret: 'ws_payouts_not_real', envProblem: null };
      config.features = [];
      res = await api('GET', '/api/payments/payouts', seller);
      assert.strictEqual(res.body.available, false);
      assert.strictEqual((await api('POST', '/api/payments/payouts/connect', seller, { email: 'a@example.com' })).status, 403);
      // A person without a business (e.g. only an assistant) cannot connect
      config.features = ['payments_whop:all'];
      const assistant = await tokenFor({ id: 930002, first_name: 'Только', last_name: 'Помощник' });
      res = await api('GET', '/api/payments/payouts', assistant);
      assert.deepStrictEqual(res.body, { available: false, reason: 'not_business' });
      const denied = await api('POST', '/api/payments/payouts/connect', assistant, { email: 'b@example.com' });
      assert.strictEqual(denied.status, 403);
      assert.strictEqual(denied.body.code, 'NOT_BUSINESS');
      // Without signing in — nothing
      assert.strictEqual((await api('GET', '/api/payments/payouts', null)).status, 401);
    } finally {
      config.payments.whop = originalWhop;
      config.features = originalFeatures;
    }
  });

  await test('95. Выплаты: «Подключить» создаёт один подаккаунт Whop и даёт ссылку на проверку личности', async () => {
    const config = require('../server/config');
    const originalWhop = config.payments.whop;
    const originalFeatures = config.features;
    const realFetch = global.fetch;
    const key = 'whop_test_key_connect_456789';
    const calls = [];
    try {
      config.features = ['payments_whop:all'];
      config.payments.whop = { ...originalWhop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: key, webhookSecret: 'ws_connect_not_real', envProblem: null };
      global.fetch = async (url, options = {}) => {
        const u = String(url);
        if (!u.startsWith('https://sandbox-api.whop.com/')) return realFetch(url, options);
        const body = options.body ? JSON.parse(options.body) : null;
        calls.push({ method: options.method, path: u.replace('https://sandbox-api.whop.com/api/v1', ''), body, auth: options.headers.Authorization });
        if (u.endsWith('/accounts') && options.method === 'POST') return new Response(JSON.stringify({ id: 'biz_child_94', email: body.email }), { status: 200 });
        if (u.endsWith('/account_links')) return new Response(JSON.stringify({ url: `https://sandbox.whop.com/onboarding/${body.use_case}/xyz`, expires_at: '2026-11-28T00:00:00Z' }), { status: 200 });
        return new Response('{}', { status: 404 });
      };
      const seller = await tokenFor({ id: 940001, first_name: 'Автор', last_name: 'Сообщества' });
      const sellerId = authService.verifySessionToken(seller).userId;
      await api('POST', '/api/projects', seller, { name: 'Продавец 94' });

      let res = await api('GET', '/api/payments/payouts', seller);
      assert.strictEqual(res.body.available, true);
      assert.strictEqual(res.body.status, 'not_connected');
      assert.strictEqual(res.body.connected, false);
      assert.strictEqual(res.body.env, 'sandbox');

      // A Telegram account has no e-mail: the server asks for it
      res = await api('POST', '/api/payments/payouts/connect', seller, {});
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, 'EMAIL_REQUIRED');
      assert.strictEqual((await api('POST', '/api/payments/payouts/connect', seller, { email: 'not-an-email' })).body.code, 'BAD_EMAIL');
      assert.strictEqual(calls.length, 0, 'Nothing goes to Whop before the e-mail is right');

      res = await api('POST', '/api/payments/payouts/connect', seller, { email: 'Author@Example.com' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.url, 'https://sandbox.whop.com/onboarding/account_onboarding/xyz');
      const create = calls.find(c => c.path === '/accounts');
      assert.strictEqual(create.body.email, 'author@example.com');
      assert.strictEqual(create.body.external_id, sellerId, 'Our account id: a retry returns the same sub-account');
      assert.strictEqual(create.auth, `Bearer ${key}`);
      const link = calls.find(c => c.path === '/account_links');
      assert.strictEqual(link.body.account_id, 'biz_child_94');
      assert.strictEqual(link.body.use_case, 'account_onboarding');
      assert(link.body.return_url.startsWith(config.webAppUrl));
      const rows = await db.all('SELECT * FROM payment_accounts WHERE user_id = ?', [sellerId]);
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].provider_account_id, 'biz_child_94');
      assert.strictEqual(rows[0].provider_env, 'sandbox');

      // Pressed again: no second sub-account, only a new link
      res = await api('POST', '/api/payments/payouts/connect', seller, {});
      assert.strictEqual(res.status, 200, 'The e-mail is not needed again');
      assert.strictEqual(calls.filter(c => c.path === '/accounts').length, 1);
      assert.strictEqual(calls.filter(c => c.path === '/account_links').length, 2);
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM payment_accounts WHERE user_id = ?', [sellerId])).n), 1);
      assert(!JSON.stringify(res.body).includes(key));
    } finally {
      global.fetch = realFetch;
      config.payments.whop = originalWhop;
      config.features = originalFeatures;
    }
  });

  await test('96. Выплаты: статусы Whop → «не подключено / на проверке / готово», кабинет выплат, Whop не отвечает', async () => {
    const config = require('../server/config');
    const whop = require('../server/services/payments/whop');
    // How Whop's answers become our statuses
    assert.strictEqual(whop.sellerStatus(null).status, 'not_connected');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: null } }).status, 'not_connected');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'not_started' } } }).status, 'not_connected');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'pending' } } }).status, 'pending');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'manual_review' } } }).status, 'pending');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'approved' } }, capabilities: { accept_card_payments: 'pending' } }).status, 'pending', 'Approved, but cards not on yet');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'approved' } }, capabilities: { accept_card_payments: 'active' } }).status, 'ready');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'approved' } } }).status, 'ready', 'No capabilities in the answer — the approval is enough');
    assert.strictEqual(whop.sellerStatus({ verification: { individual: { status: 'rejected' } } }).status, 'rejected');

    const originalWhop = config.payments.whop;
    const originalFeatures = config.features;
    const realFetch = global.fetch;
    const key = 'whop_test_key_status_13579';
    let account = { id: 'biz_child_94', verification: { individual: { status: 'pending' } } };
    let down = false;
    let gets = 0;
    try {
      config.features = ['payments_whop:all'];
      config.payments.whop = { ...originalWhop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: key, webhookSecret: 'ws_status_not_real', envProblem: null };
      global.fetch = async (url, options = {}) => {
        const u = String(url);
        if (!u.startsWith('https://sandbox-api.whop.com/')) return realFetch(url, options);
        if (down) throw new Error(`connect ECONNREFUSED (key ${key})`);
        if (u.endsWith('/accounts/biz_child_94')) { gets++; return new Response(JSON.stringify(account), { status: 200 }); }
        if (u.endsWith('/account_links')) {
          const body = JSON.parse(options.body);
          return new Response(JSON.stringify({ url: `https://sandbox.whop.com/${body.use_case}/abc` }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      };
      const seller = await tokenFor({ id: 940001, first_name: 'Автор', last_name: 'Сообщества' });
      const sellerId = authService.verifySessionToken(seller).userId;
      const makeOld = () => db.run("UPDATE payment_accounts SET updated_at = '2020-01-01 00:00:00' WHERE user_id = ?", [sellerId]);

      await makeOld();
      let res = await api('GET', '/api/payments/payouts', seller);
      assert.strictEqual(res.body.status, 'pending');
      assert.strictEqual(res.body.connected, true);
      // Asked again right away: no second request to Whop
      await api('GET', '/api/payments/payouts', seller);
      assert.strictEqual(gets, 1);

      // The dashboard is only for a connected account
      assert.strictEqual((await api('POST', '/api/payments/payouts/dashboard', seller)).body.url, 'https://sandbox.whop.com/payouts_portal/abc');

      // Whop is down: the last known status stays, the screen does not break
      down = true;
      await makeOld();
      res = await api('GET', '/api/payments/payouts', seller);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, 'pending');
      assert.strictEqual(res.body.stale, true);
      res = await api('POST', '/api/payments/payouts/connect', seller, {});
      assert.strictEqual(res.status, 502);
      assert.strictEqual(res.body.code, 'PROVIDER_UNAVAILABLE');
      assert(/^[A-Z0-9]{4}$/.test(res.body.errorCode), 'A code for support');
      assert(!JSON.stringify(res.body).includes(key));
      const logged = await db.get('SELECT message FROM error_log WHERE code = ?', [res.body.errorCode]);
      assert(logged && !logged.message.includes(key), 'The key is not in the error log either');

      // Approved → ready, and then Whop is not asked any more
      down = false;
      account = { id: 'biz_child_94', verification: { individual: { status: 'approved' } }, capabilities: { accept_card_payments: 'active' } };
      await makeOld();
      assert.strictEqual((await api('GET', '/api/payments/payouts', seller)).body.status, 'ready');
      const before = gets;
      await makeOld();
      assert.strictEqual((await api('GET', '/api/payments/payouts', seller)).body.status, 'ready');
      assert.strictEqual(gets, before);

      // Someone without a sub-account cannot open the dashboard
      const other = await tokenFor({ id: 950001, first_name: 'Без', last_name: 'Выплат' });
      await api('POST', '/api/projects', other, { name: 'Продавец 95' });
      assert.strictEqual((await api('POST', '/api/payments/payouts/dashboard', other)).body.code, 'NOT_CONNECTED');
    } finally {
      global.fetch = realFetch;
      config.payments.whop = originalWhop;
      config.features = originalFeatures;
    }
  });

  await test('97. Проверка комиссии на продлениях: только владелица, только песочница, нужны процент и готовые выплаты', async () => {
    const config = require('../server/config');
    const originalWhop = config.payments.whop;
    const originalBps = config.payments.platformFeeBps;
    const savedAdmins = config.adminUsers;
    try {
      const owner = await tokenFor({ id: 970001, first_name: 'Владелица', last_name: 'Оплат' });
      const ownerId = authService.verifySessionToken(owner).userId;
      const stranger = await tokenFor({ id: 970002, first_name: 'Чужой', last_name: 'Человек' });
      config.adminUsers = ['970001'];
      config.payments.whop = { ...originalWhop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: 'whop_test_key_feetest_97', webhookSecret: 'ws_feetest_not_real', envProblem: null };
      config.payments.platformFeeBps = 100;

      assert.strictEqual((await api('GET', '/api/admin/payments/fee-test', stranger)).status, 403, 'Not the team');
      // The overview tells the panel it is the sandbox (the tile is shown only then)
      assert.strictEqual((await api('GET', '/api/admin/overview', owner)).body.system.paymentsEnv, 'sandbox');

      // Payouts not ready yet
      let res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.available, false);
      assert.strictEqual(res.body.blocker.code, 'NOT_READY');
      assert.strictEqual((await api('POST', '/api/admin/payments/fee-test', owner)).body.code, 'NOT_READY');

      await db.run(`INSERT INTO payment_accounts (id, user_id, provider, provider_env, provider_account_id, status) VALUES ('pac_test_97', ?, 'whop', 'sandbox', 'biz_owner_97', 'ready')`, [ownerId]);
      // No SmartFlow percentage in Railway
      config.payments.platformFeeBps = null;
      assert.strictEqual((await api('GET', '/api/admin/payments/fee-test', owner)).body.blocker.code, 'NO_FEE');
      config.payments.platformFeeBps = 100;
      // Real (production) Whop: never
      config.payments.whop = { ...config.payments.whop, env: 'production', apiBase: 'https://api.whop.com/api/v1' };
      assert.strictEqual((await api('GET', '/api/admin/payments/fee-test', owner)).body.blocker.code, 'NOT_SANDBOX');
      assert.strictEqual((await api('POST', '/api/admin/payments/fee-test', owner)).status, 400);
      assert.notStrictEqual((await api('GET', '/api/admin/overview', owner)).body.system.paymentsEnv, 'sandbox');
      config.payments.whop = { ...config.payments.whop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1' };

      res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.body.available, true);
      assert.strictEqual(res.body.test, null);
      assert.strictEqual(res.body.expectedFeeMinor, 5, '1% of $5 = 5 cents');
    } finally {
      config.payments.whop = originalWhop;
      config.payments.platformFeeBps = originalBps;
      config.adminUsers = savedAdmins;
    }
  });

  await test('98. Проверка комиссии: подписка $5 раз в неделю с комиссией 1%, итог по продлениям, отмена', async () => {
    const config = require('../server/config');
    const originalWhop = config.payments.whop;
    const originalBps = config.payments.platformFeeBps;
    const savedAdmins = config.adminUsers;
    const realFetch = global.fetch;
    const key = 'whop_test_key_feetest_98765';
    const calls = [];
    let payments = [];
    const fees = {};
    // Billing periods Whop refuses (the sandbox refused daily ones on 27 Nov.)
    let refusedPeriods = [1];
    try {
      const owner = await tokenFor({ id: 970001, first_name: 'Владелица', last_name: 'Оплат' });
      config.adminUsers = ['970001'];
      config.payments.whop = { ...originalWhop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: key, webhookSecret: 'ws_feetest_not_real', envProblem: null };
      config.payments.platformFeeBps = 100;
      const checkout = { id: 'ch_98', purchase_url: 'https://sandbox.whop.com/checkout/ch_98', variant: { id: 'plan_98' } };
      global.fetch = async (url, options = {}) => {
        const u = String(url);
        if (!u.startsWith('https://sandbox-api.whop.com/')) return realFetch(url, options);
        const path = u.replace('https://sandbox-api.whop.com/api/v1', '');
        calls.push({ method: options.method, path, body: options.body ? JSON.parse(options.body) : null });
        const json = (b) => new Response(JSON.stringify(b), { status: 200 });
        if (path === '/checkout_configurations' && options.method === 'POST') {
          const period = JSON.parse(options.body).variant.billing_period;
          if (refusedPeriods.includes(period)) {
            return new Response(JSON.stringify({ error: { message: 'Failed to create dynamic plan: You cannot offer daily subscriptions. We recommend using a monthly billing period' } }), { status: 400 });
          }
          return json(checkout);
        }
        if (path === '/checkout_configurations/ch_98') return json(checkout);
        if (path === '/products' && options.method === 'POST') return json({ id: 'prod_98' });
        if (path.startsWith('/payments?')) return json({ data: payments, page_info: {} });
        const m = path.match(/^\/payments\/([^/]+)\/fees$/);
        if (m) return json({ data: fees[m[1]] || [] });
        if (/^\/memberships\/[^/]+\/cancel$/.test(path)) return json({ id: 'mem_98', status: 'canceled' });
        return new Response('{}', { status: 404 });
      };

      // Whop refuses every period: the owner sees Whop's reason, not «не отвечает»
      refusedPeriods = [1, 7, 30];
      let res = await api('POST', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.status, 502);
      assert.strictEqual(res.body.code, 'PROVIDER_REFUSED');
      assert(res.body.message.startsWith('Whop отказал: Failed to create dynamic plan'), res.body.message);
      assert(!res.body.message.includes(key));
      assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM payment_orders WHERE kind = 'fee_test'")).n), 0, 'Nothing is saved when Whop refused');
      // Weekly refused too → monthly
      refusedPeriods = [1, 7];
      calls.length = 0;
      res = await api('POST', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.billingPeriodDays, 30);
      assert.deepStrictEqual(calls.filter(c => c.path === '/checkout_configurations').map(c => c.body.variant.billing_period), [7, 30]);
      assert.strictEqual((await api('GET', '/api/admin/payments/fee-test', owner)).body.test.billingPeriodDays, 30);
      await api('POST', '/api/admin/payments/fee-test/cancel', owner);
      // Weekly allowed (the usual case)
      refusedPeriods = [1];
      calls.length = 0;
      res = await api('POST', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.billingPeriodDays, 7);
      assert.strictEqual(res.body.purchaseUrl, 'https://sandbox.whop.com/checkout/ch_98');
      const create = calls.find(c => c.path === '/checkout_configurations' && c.method === 'POST');
      assert.strictEqual(create.body.variant.account_id, 'biz_owner_97', 'Charged straight to the seller’s sub-account');
      assert.strictEqual(create.body.variant.billing_type, 'renewal');
      assert.strictEqual(create.body.variant.billing_period, 7, 'Once a week: Whop does not allow daily subscriptions');
      assert.strictEqual(create.body.variant.initial_price, 5);
      assert.strictEqual(create.body.variant.renewal_price, 5);
      assert.strictEqual(create.body.variant.application_fee_amount, 0.05, 'SmartFlow 1%');
      assert.strictEqual(create.body.variant.product_id, 'prod_98', 'Whop needs a product for a subscription');
      const order = await db.get("SELECT * FROM payment_orders WHERE kind = 'fee_test' AND status <> 'canceled' ORDER BY created_at DESC LIMIT 1");
      assert.strictEqual(order.subject_id, 'plan_98');
      assert.strictEqual(Number(order.platform_fee_bps), 100);

      // Not paid yet
      res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.body.test.purchaseUrl, 'https://sandbox.whop.com/checkout/ch_98');
      assert.deepStrictEqual(res.body.payments, []);
      assert.strictEqual(res.body.verdict, 'waiting');
      assert(calls.some(c => c.path.startsWith('/payments?') && c.path.includes('account_id=biz_owner_97') && c.path.includes('variant_id=plan_98')));

      // The first payment, with the fee
      payments = [{ id: 'pay_1', status: 'paid', billing_reason: 'subscription_create', total: 5, paid_at: '2026-11-27T10:00:00Z', membership: { id: 'mem_98' } }];
      fees.pay_1 = [{ origin: 'whop_processing_fee', amount: { amount: '0.45', decimals: 2 } }, { origin: 'application_fee', amount: { amount: '0.05', decimals: 2 } }];
      res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.body.payments.length, 1);
      assert.strictEqual(res.body.payments[0].kind, 'first');
      assert.strictEqual(res.body.payments[0].amountMinor, 500);
      assert.strictEqual(res.body.payments[0].feeMinor, 5, 'Only the application fee, not Whop’s own fees');
      assert.strictEqual(res.body.verdict, 'waiting', 'No renewal yet');

      // The renewal came without the fee → failed
      payments.push({ id: 'pay_2', status: 'paid', billing_reason: 'subscription_cycle', total: { amount: '5.00', decimals: 2 }, paid_at: '2026-11-28T10:00:00Z', membership: { id: 'mem_98' } });
      fees.pay_2 = [{ origin: 'whop_processing_fee', amount: { amount: '0.45', decimals: 2 } }];
      res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.body.payments[1].kind, 'renewal');
      assert.strictEqual(res.body.payments[1].feeMinor, 0);
      assert.strictEqual(res.body.verdict, 'failed');

      // ...and with the fee → passed
      fees.pay_2.push({ origin: 'application_fee', amount: { amount: '0.05', decimals: 2 } });
      res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.body.verdict, 'passed');
      // A failed renewal attempt does not count either way
      payments.push({ id: 'pay_3', status: 'open', billing_reason: 'subscription_cycle', total: 5, created_at: '2026-11-29T10:00:00Z' });
      assert.strictEqual((await api('GET', '/api/admin/payments/fee-test', owner)).body.verdict, 'passed');
      assert(!JSON.stringify(res.body).includes(key));

      // Cancel: the buyer's subscription is stopped right away
      res = await api('POST', '/api/admin/payments/fee-test/cancel', owner);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.canceled, 1);
      const cancelCall = calls.find(c => c.path === '/memberships/mem_98/cancel');
      assert.strictEqual(cancelCall.body.cancel_at_period_end, false);
      res = await api('GET', '/api/admin/payments/fee-test', owner);
      assert.strictEqual(res.body.test.canceled, true);
      assert.strictEqual(res.body.test.purchaseUrl, null);
      assert.strictEqual((await api('POST', '/api/admin/payments/fee-test/cancel', owner)).body.code, 'NO_TEST');
      const logged = await db.get("SELECT action FROM admin_actions WHERE action = 'payments:fee-test-cancel'");
      assert(logged, 'Written to the team log');
    } finally {
      global.fetch = realFetch;
      config.payments.whop = originalWhop;
      config.payments.platformFeeBps = originalBps;
      config.adminUsers = savedAdmins;
    }
  });

  // ---------------- Design system (docs/design/, decision 27 Nov.) ----------------
  // design.js runs in a sandbox with a tiny document: flags come from SF.feature like on the phone
  function loadDesignSystem(features = []) {
    const vm = require('vm');
    const attrs = {};
    const head = [];
    const document = {
      documentElement: {
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; }
      },
      head: { appendChild: (el) => head.push(el) },
      getElementById: (id) => head.find(el => el.id === id) || null,
      createElement: () => ({})
    };
    const window = { document, SF: { feature: (n) => features.includes(n) } };
    window.window = window;
    for (const file of ['design.js', 'design-showcase.js']) vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'), window);
    return { ds: window.SF.ds, SF: window.SF, attrs, head, setFeatures: (list) => { features = list; } };
  }
  const designCss = () => fs.readFileSync(path.join(__dirname, '../css/design.css'), 'utf8');
  // "--ds-x: #hex" inside the first block that matches the selector start
  function tokensOf(css, selectorStart) {
    const at = css.indexOf(selectorStart);
    assert.ok(at >= 0, `no block ${selectorStart}`);
    const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
    const out = {};
    for (const m of body.matchAll(/(--ds-[a-z0-9-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
    return out;
  }
  function contrast(a, b) {
    const lum = (hex) => {
      const n = parseInt(hex.slice(1), 16);
      const ch = [n >> 16, (n >> 8) & 255, n & 255].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  }

  await test('99. Дизайн-система: токены — палитра макета, Golos Text, отступы 4–24, радиусы, тёмная тема и контраст 4,5:1', async () => {
    const css = designCss();
    const light = tokensOf(css, ':root,\n.ds-theme-light');
    const dark = tokensOf(css, ':root[data-theme="dark"],\n.ds-theme-dark');
    // The palette from docs/design/README.md, exactly
    const palette = { '--ds-red': '#E3121F', '--ds-teal': '#1BC6B4', '--ds-teal-ink': '#0B2E2A', '--ds-ink': '#161213',
      '--ds-fog': '#F2F0EF', '--ds-line': '#E6E1DF', '--ds-muted': '#6A6262', '--ds-surface': '#FFFFFF' };
    for (const [k, v] of Object.entries(palette)) assert.strictEqual(light[k], v, k);
    assert.ok(/--ds-font:\s*"Golos Text"/.test(css));
    for (const [k, px] of [[1, 4], [2, 8], [3, 12], [4, 16], [6, 24]]) assert.strictEqual(light[`--ds-space-${k}`], `${px}px`);
    for (const k of ['xs', 'sm', 'md', 'lg', 'xl']) assert.ok(/^\d+px$/.test(light[`--ds-radius-${k}`]), k);
    // Dark theme: every color token of the light one is redefined
    const colors = Object.keys(light).filter(k => /^#/.test(light[k]));
    assert.ok(colors.length >= 18);
    for (const k of colors) assert.ok(/^#[0-9A-F]{6}$/i.test(dark[k] || ''), `dark ${k}`);
    // Contrast at least 4.5:1 for every text on its background, in both themes
    const pairs = [['on-red', 'red'], ['teal-ink', 'teal'], ['ink', 'surface'], ['ink', 'fog'], ['ink', 'page'], ['muted', 'surface'],
      ['muted', 'fog'], ['ink-2', 'fog'], ['red-ink', 'surface'], ['red-deep', 'red-tint'], ['teal-text', 'surface'],
      ['teal-text', 'teal-tint'], ['on-ink', 'ink'], ['ink', 'red-tint']];
    for (const [theme, t] of [['light', light], ['dark', dark]]) {
      for (const [fg, bg] of pairs) {
        const c = contrast(t[`--ds-${fg}`], t[`--ds-${bg}`]);
        assert.ok(c >= 4.5, `${theme}: ${fg} on ${bg} = ${c.toFixed(2)}`);
      }
    }
    // The new look for the old screens: neutrals and Golos Text only under data-design="v2", in both themes
    assert.ok(css.includes(':root[data-design="v2"] {') && css.includes(':root[data-design="v2"][data-theme="dark"] {'));
    assert.ok(/\[data-design="v2"\] body/.test(css));
    // Touch targets and fields: buttons at least 44, fields 16px (iPhone does not zoom in)
    assert.ok(/--ds-tap:\s*44px/.test(css));
    assert.ok(/\.ds-btn \{[^}]*min-height: 46px/.test(css));
    assert.ok(/\.ds-input \{[^}]*font-size: 16px/.test(css));
    assert.ok(/prefers-reduced-motion/.test(css));
    // As in the mockups: white page, flat cards and buttons without shadows (only in the new look)
    assert.ok(/:root\[data-design="v2"\] \{[^}]*--c-page: 255 255 255/.test(css));
    assert.ok(/\[data-design="v2"\] \.glass-card-3d \{[^}]*box-shadow: none/.test(css));
    assert.ok(/\[data-design="v2"\] \.btn-3d-tiffany \{[^}]*box-shadow: none/.test(css));
  });

  await test('100. Дизайн-система: базовые компоненты рисуются, текст людей экранируется', async () => {
    const { ds } = loadDesignSystem();
    const evil = '<img src=x onerror=alert(1)>';
    const noRawHtml = (html) => assert.ok(!html.includes('<img src=x'), html);
    // Button: variants; a disabled one always says why
    for (const v of ['primary', 'dark', 'outline', 'quiet', 'good', 'soft']) assert.ok(ds.button({ text: 'A', variant: v }).includes(`ds-btn-${v}`));
    noRawHtml(ds.button({ text: evil }));
    const off = ds.button({ text: 'Опубликовать', disabled: true, reason: 'Сначала заполните описание' });
    assert.ok(off.includes(' disabled') && off.includes('ds-btn-reason') && off.includes('Сначала заполните описание') && !off.includes('onclick'));
    assert.ok(ds.button({ text: 'X', disabled: true }).includes('ds-btn-reason'));
    // Field: label tied to the input, hint, error state
    const f = ds.field({ label: 'Название', value: evil, hint: 'Подсказка', id: 'f1' });
    assert.ok(f.includes('for="f1"') && f.includes('id="f1"') && f.includes('aria-describedby="f1-hint"'));
    noRawHtml(f);
    const bad = ds.field({ label: 'Ссылка', error: 'Нужна ссылка https://' });
    assert.ok(bad.includes('ds-field-error') && bad.includes('aria-invalid="true"') && bad.includes('Нужна ссылка'));
    assert.ok(ds.field({ multiline: true, value: evil }).includes('<textarea'));
    noRawHtml(ds.search({ value: evil }));
    // Card, badge, counter, status
    assert.ok(ds.card('x').includes('ds-card') && ds.card('x', { fog: true }).includes('ds-card-fog'));
    assert.ok(ds.card('x', { onclick: 'go()' }).includes('role="button"'));
    for (const t of ['good', 'neutral', 'new', 'warn']) assert.ok(ds.badge('b', t).includes(`ds-badge-${t}`));
    assert.ok(ds.badge('b', 'pink').includes('ds-badge-neutral'));
    noRawHtml(ds.badge(evil));
    assert.strictEqual(ds.count(0), '');
    assert.ok(ds.count(3).includes('>3<') && ds.count(250).includes('99+'));
    assert.deepStrictEqual(Object.keys(ds.STATUSES), ['waiting_human', 'objections', 'not_finished', 'bought', 'refused']);
    assert.ok(ds.status('waiting_human').includes('ds-status-waiting') && ds.status('waiting_human').includes('Ждут человека'));
    assert.ok(ds.status('bought').includes('ds-status-bought') && ds.status('unknown').includes('ds-status-unfinished'));
    // Chat: role pale gray under the name, my / incoming bubbles, the expert's check mark, ready answers
    const head = ds.chatHead({ name: evil, role: 'ИИ-консультант' });
    assert.ok(head.includes('ds-role') && head.includes('ИИ-консультант'));
    noRawHtml(head);
    assert.ok(ds.bubble('a', { mine: true }).includes('ds-bubble-mine') && ds.bubble('a').includes('ds-bubble-in'));
    assert.ok(ds.bubble('a', { author: 'Имя · эксперт', expert: true }).includes('badge-check'));
    // A person's messages are red: mine solid, another person's pale; AI stays fog
    assert.ok(ds.bubble('a', { author: 'Имя · эксперт', expert: true }).includes('ds-bubble-human'));
    assert.ok(ds.bubble('a', { human: true }).includes('ds-bubble-human') && !ds.bubble('a').includes('ds-bubble-human'));
    assert.ok(/\.ds-bubble-mine \{[^}]*background: var\(--ds-red\);[^}]*color: var\(--ds-on-red\)/.test(designCss()));
    assert.ok(/\.ds-bubble-human \{ background: var\(--ds-red-tint\)/.test(designCss()));
    // ...only in chats with AI and personal chats: in groups and Комьюнити people's messages are turquoise, AI stays fog
    assert.ok(ds.bubble('a', { mine: true, place: 'group' }).includes('ds-bubble-teal'));
    assert.ok(ds.bubble('a', { human: true, place: 'group' }).includes('ds-bubble-teal'));
    assert.ok(!ds.bubble('a', { mine: true }).includes('ds-bubble-teal'));
    assert.ok(ds.bubble('a', { mine: true, place: 'community' }).includes('ds-bubble-teal'));
    assert.ok(ds.bubble('a', { human: true, place: 'community' }).includes('ds-bubble-teal'));
    assert.ok(!ds.bubble('a', { place: 'community' }).includes('ds-bubble-teal'));
    assert.ok(/\.ds-bubble-teal\.ds-bubble-mine \{ background: var\(--ds-teal\); color: var\(--ds-teal-ink\)/.test(designCss()));
    noRawHtml(ds.bubble(evil));
    const rep = ds.replies(['Первый', 'Второй'], { selected: 1, onclick: 'pick($i)' });
    assert.ok(rep.includes('pick(0)') && rep.includes('pick(1)') && rep.includes('aria-pressed="true"'));
    assert.strictEqual(ds.replies([]), '');
    // Bottom menu: the active tab marked, Buddy is the mascot, counters
    const nav = ds.tabbar([{ id: 'a', label: 'А', icon: 'store' }, { id: 'b', label: 'Бадди', buddy: true }, { id: 'c', label: 'Чаты', icon: 'x', count: 2 }], 'a');
    assert.ok(nav.includes('ds-tabbar') && nav.includes('aria-current="page"') && nav.includes('si-buddy') && nav.includes('ds-count'));
    // Loading / empty / error
    const sk = ds.skeleton({ rows: 4 });
    assert.strictEqual((sk.match(/ds-skel-row/g) || []).length, 4);
    assert.ok(sk.includes('aria-busy="true"'));
    const em = ds.empty({ title: 'Пусто', text: evil, button: { text: 'Действие', onclick: 'x()' } });
    assert.strictEqual((em.match(/<button/g) || []).length, 1, 'one button on an empty screen');
    assert.ok(em.includes('ds-btn-soft'), 'the way out of an empty screen is a neutral step (pale turquoise)');
    noRawHtml(em);
    // Catalog parts from MK-Catalog: tabs with an underline, black chosen chip, step preview, list row (2 lines, ✓, badges)
    const tb = ds.tabs([{ id: 'a', label: 'Шаблоны', num: 'N' }, { id: 'b', label: evil }], 'a');
    assert.ok(tb.includes('aria-selected="true"') && tb.includes('ds-tab-num'));
    noRawHtml(tb);
    assert.ok(ds.chips([{ id: 'a', label: 'Раздел' }], 'a').includes('aria-pressed="true"'));
    assert.ok(ds.thumb({ steps: 5 }).includes('5 шагов') && ds.thumb({ steps: 3, tone: 'teal' }).includes('3 шага') && ds.thumb({ steps: 1 }).includes('1 шаг<'));
    const it = ds.item({ title: evil, meta: 'Автор', verified: true, badges: [{ text: 'N% в покупку', tone: 'good' }], preview: ds.thumb({ steps: 5 }) });
    assert.ok(it.includes('ds-item-title') && it.includes('badge-check') && it.includes('ds-badge-good') && it.includes('ds-thumb'));
    noRawHtml(it);
    // Parts from the three roles' mockups
    const path5 = ds.stepPath([{ title: 'A' }, { title: 'B' }, { title: evil, note: 'Здесь кнопка «Купить»' }], { done: 1, sale: 2 });
    assert.strictEqual((path5.match(/ds-step-num/g) || []).length, 3);
    assert.ok(path5.includes('ds-step-done') && path5.includes('ds-step-sale') && path5.includes('ds-step-note'));
    noRawHtml(path5);
    const ed = ds.stepEditor([{ title: 'A', mine: true }, { title: 'B', warn: true }], { current: 1 });
    assert.ok(ed.includes('aria-current="step"') && ed.includes('ваш текст') && ed.includes('ds-step-warn'));
    assert.ok(ds.stats([{ value: 'N%', label: 'в покупку', good: true }, { value: 'N', label: 'подключили' }]).includes('ds-stat-good'));
    const ch = ds.choice([{ id: 'a', title: 'A' }, { id: 'b', title: 'B', disabled: true, reason: 'Автор не продаёт разово' }], { selected: 'a', onclick: 'pick(\'$id\')' });
    assert.ok(ch.includes('role="radiogroup"') && ch.includes('aria-checked="true"') && ch.includes('aria-disabled="true"') && ch.includes('Автор не продаёт разово'));
    assert.ok(!/pick\('b'\)/.test(ch), 'a disabled choice cannot be picked');
    assert.ok(ds.choice([{ id: 'a', title: 'A' }], { tiles: true }).includes('ds-tiles'));
    assert.ok(ds.segmented([{ id: 'w', label: 'Неделя' }, { id: 'm', label: 'Месяц' }], 'm').includes('aria-pressed="true"'));
    const tg = ds.toggle({ title: '% от продаж', on: true, value: 'N%' });
    assert.ok(tg.includes('role="switch"') && tg.includes('aria-checked="true"') && tg.includes('ds-value-box'));
    assert.ok(ds.progress(2, 5).includes('2 из 5') && (ds.progress(2, 5).match(/class="on"/g) || []).length === 2);
    const cl = ds.checklist([{ text: 'A', done: true }, { text: 'B', done: false, action: 'Написать' }], { title: 'Перед публикацией' });
    assert.ok(cl.includes('Перед публикацией · 1 из 2') && cl.includes('ds-check-todo') && cl.includes('Написать'));
    const al = ds.alert({ title: 'Нет ссылки на оплату.', text: evil, action: 'Добавить', onclick: 'add()' });
    assert.ok(al.includes('ds-alert') && al.includes('add()'));
    noRawHtml(al);
    assert.ok(ds.focusCard({ title: 't', bars: [{ value: 50 }, { value: 20, loss: true }] }).includes('ds-bar-loss'));
    const ab = ds.actionBar({ price: 'N%', sub: 'с каждой продажи', button: { text: 'Подключить' } });
    assert.ok(ab.includes('ds-actionbar') && ab.includes('ds-btn-good'));
    const sh = ds.sheet({ title: 'Подключить шаблон', body: 'x', onclose: 'close()' });
    assert.ok(sh.includes('role="dialog"') && sh.includes('aria-label="Закрыть"') && sh.includes('close()'));
    const of = ds.offerCard({ title: evil, options: [{ id: 'o', label: 'Сразу', price: '[цена]' }], selected: 'o', button: { text: 'Перейти к оплате' }, fineprint: 'Деньги идут эксперту напрямую' });
    assert.ok(of.includes('ds-offer') && of.includes('aria-checked="true"') && of.includes('ds-btn-good') && of.includes('ds-fineprint'));
    noRawHtml(of);
    assert.ok(ds.giftCard({ title: 'g', button: { text: 'Записать' } }).includes('ds-btn-good'), '«Записать» is turquoise');
    assert.ok(ds.composer().includes('ds-mic') && ds.composer().includes('работает на SmartFlow'));
    assert.ok(ds.conditions([{ when: 'пишет «дорого»', then: 'показать отзыв' }]).includes('ds-cond'));
    assert.ok(ds.avatar({ name: 'Имя · помощница' }).includes('>ИП<') && ds.avatar({ name: 'a', kind: 'ai' }).includes('ds-avatar-ai'));
    assert.ok(ds.screenHead({ title: 'T', sub: 'Черновик', back: 'back()' }).includes('aria-label="Назад"'));
    // Disabled buttons are gray, as in the mockups
    assert.ok(/\.ds-btn:disabled \{ background: var\(--ds-fog\)/.test(designCss()));
    const er = ds.error({ text: 'Нет интернета', retry: 'reload()', code: 'K7P2' });
    assert.ok(er.includes('role="alert"') && er.includes('Повторить') && er.includes('reload()') && er.includes('K7P2'));
  });

  await test('101. Дизайн-система: новый вид и витрина — только с флагом design-v2 (BETA_USERS)', async () => {
    // On the phone: <html data-design="v2"> and the font only with the flag; switching it off returns the old look
    const off = loadDesignSystem([]);
    assert.strictEqual(off.ds.apply(), false);
    assert.strictEqual(off.attrs['data-design'], undefined);
    assert.strictEqual(off.head.length, 0);
    const beta = loadDesignSystem(['design-v2']);
    assert.strictEqual(beta.ds.FLAG, 'design-v2');
    assert.strictEqual(beta.ds.apply(), true);
    assert.strictEqual(beta.attrs['data-design'], 'v2');
    assert.ok(beta.head[0].href.includes('Golos+Text'));
    beta.ds.apply();
    assert.strictEqual(beta.head.length, 1, 'the font is added once');
    beta.setFeatures([]);
    beta.ds.apply();
    assert.strictEqual(beta.attrs['data-design'], undefined);
    // The showcase holds every base component
    // The showcase: the three roles' paths from the mockups and «Детали»; together they hold every part
    const sc = beta.SF.dsShowcase;
    assert.strictEqual(sc.ROLES.map(r => r.label).join(','), 'Клиент,Эксперт,Маркетолог,Детали');
    const pages = {};
    for (const r of sc.ROLES) { sc.setRole(r.id); pages[r.id] = sc.render(); assert.ok(pages[r.id].includes('data-no-tr')); }
    const has = (id, classes) => classes.forEach(cls => assert.ok(pages[id].includes(cls), `${id}: ${cls}`));
    has('client', ['ds-chat-head', 'ds-role', 'ИИ-помощница', 'ds-reply', 'ds-bubble-mine', 'ds-offer', 'ds-option', 'ds-gift', 'ds-date', 'ds-composer', 'ds-mic', 'ds-powered']);
    has('expert', ['ds-tabs', 'ds-chip', 'ds-item', 'ds-thumb', 'ds-tabbar', 'ds-head', 'ds-stats', 'ds-step-sale', 'ds-actionbar', 'ds-sheet', 'ds-choice', 'ds-alert', 'ds-btn-reason']);
    has('marketer', ['ds-progress', 'ds-pill', 'ds-tiles', 'ds-segmented', 'ds-steps-edit', 'ds-step-mine', 'ds-step-warn', 'ds-cond', 'ds-toggle', 'ds-checklist', 'ds-check-todo', 'ds-big', 'ds-focus', 'ds-bars']);
    has('parts', ['ds-swatch', 'ds-btn-primary', 'ds-btn-good', 'ds-input', 'ds-badge', 'ds-status', 'ds-bubble-teal', 'ds-skel', 'ds-empty', 'ds-error']);
    // Every positive action is turquoise (owner's decision 27 Nov.); red only for the urgent
    const all = Object.values(pages).join('');
    for (const label of ['Перейти к оплате', 'Подключить', 'Подключить и запустить', 'Опубликовать', 'Записать']) {
      const found = [...all.matchAll(/<button[^>]*class="([^"]*)"[^>]*>(?:<i[^>]*><\/i>)?([^<]*)</g)].filter(m => m[2] === label);
      assert.ok(found.length, label);
      for (const m of found) assert.ok(m[1].includes('ds-btn-good'), `${label}: ${m[1]}`);
    }
    assert.ok(beta.ds.button({ text: 'x' }).includes('ds-btn-good'), 'a button is positive (turquoise) by default');
    // Neutral steps («Дальше», «Скопировать ссылку») are pale turquoise, not like «Купить» / «Записать»
    for (const label of ['Дальше', 'Скопировать ссылку']) {
      const found = [...all.matchAll(/<button[^>]*class="([^"]*)"[^>]*>([^<]*)</g)].filter(m => m[2] === label);
      assert.ok(found.length, label);
      for (const m of found) assert.ok(m[1].includes('ds-btn-soft'), `${label}: ${m[1]}`);
    }
    assert.ok(/\[data-design="v2"\] \.btn-3d-tiffany \{ background: var\(--ds-teal\)/.test(designCss()));
    // The owner's rules in the paths: no «SI-», no review before publishing, the client's role starts with «ИИ-»
    for (const html of Object.values(pages)) {
      assert.ok(!/SI-|на проверку|без регистрации|Позвать/.test(html));
      for (const m of html.matchAll(/class="ds-role">([^<]*)</g)) assert.ok(m[1].startsWith('ИИ-'), m[1]);
    }
    // Settings show the showcase row and screen only with the flag
    const profile = fs.readFileSync(path.join(__dirname, '../js/screens/profile.js'), 'utf8');
    // ...and only to the team: with design-v2:all the clients get the new look, not the showcase
    assert.ok(/SF\.ds && SF\.ds\.on\(\) && me\.staffRole \? row\(\{ icon: 'palette', label: 'Дизайн-система'/.test(profile));
    assert.ok(profile.includes("route.screen === 'design' && SF.ds && SF.ds.on() && state.me.staffRole && SF.dsShowcase"));
    // On the server: FEATURES=design-v2:beta reaches only the people from BETA_USERS
    const appInfo = require('../server/services/app-info');
    const saved = { features: config.features, betaUsers: config.betaUsers };
    try {
      config.features = ['design-v2:beta'];
      config.betaUsers = [String(studentTg.id)];
      assert.deepStrictEqual((await api('GET', '/api/auth/me', tokenStudent)).body.app.features, ['design-v2']);
      assert.deepStrictEqual((await api('GET', '/api/auth/me', tokenOwner)).body.app.features, []);
    } finally {
      Object.assign(config, saved);
    }
  });

  await test('102. Дизайн-система подключена: порядок стилей, скрипт до экранов, без цветов в коде компонентов', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    const at = (s) => html.indexOf(s);
    assert.ok(at('css/app.css') < at('css/design.css') && at('css/design.css') < at('css/tailwind.css') && at('css/design.css') > 0);
    assert.ok(at('js/ui.js') < at('js/design.js') && at('js/design.js') < at('js/design-showcase.js') && at('js/design-showcase.js') < at('js/screens/'));
    assert.ok(html.includes('window.SFApplyTheme = applyTheme'));
    const js = fs.readFileSync(path.join(__dirname, '../js/design.js'), 'utf8');
    assert.ok(!/[^&]#[0-9a-f]{3,6}\b/i.test(js), 'colors only through tokens in css/design.css');
    // The renderer calls apply() before drawing; the menu counter is red in the new look
    const app = fs.readFileSync(path.join(__dirname, '../js/app.js'), 'utf8');
    // «Template» look goes away in the new look: no colored icons in Settings rows, no logo and photo in every header
    const css = designCss();
    assert.ok(/\[data-design="v2"\] \.settings-row-icon \{ display: none; \}/.test(css));
    assert.ok(css.includes('[data-design="v2"] .app-header-logo') && app.includes('app-header-logo') && app.includes('app-header-me'));
    assert.ok(fs.readFileSync(path.join(__dirname, '../js/screens/profile.js'), 'utf8').includes('settings-row-icon'));
    assert.ok(app.includes('if (SF.ds) SF.ds.apply();') && app.includes('SF.ds.count(badges[t.id])'));
  });

  // ---------- Оплаты через Whop, шаг 3а: подписка эксперта на шаблон маркетолога ----------
  const whopSetup = async () => {
    const config = require('../server/config');
    const saved = { whop: config.payments.whop, bps: config.payments.platformFeeBps, features: config.features, fetch: global.fetch };
    config.payments.whop = { ...saved.whop, env: 'sandbox', apiBase: 'https://sandbox-api.whop.com/api/v1', apiKey: 'whop_test_key_3a_24680', webhookSecret: 'ws_3a_not_real_secret', envProblem: null };
    config.payments.platformFeeBps = 100;
    config.features = ['funnels:all', 'payments_whop:all'];
    const calls = [];
    const state = { fees: {}, payments: {}, products: 0, checkouts: 0 };
    global.fetch = async (url, options = {}) => {
      const u = String(url);
      if (!u.startsWith('https://sandbox-api.whop.com/')) return saved.fetch(url, options);
      const path = u.replace('https://sandbox-api.whop.com/api/v1', '');
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push({ method: options.method, path, body });
      const json = (b) => new Response(JSON.stringify(b), { status: 200 });
      if (path === '/products' && options.method === 'POST') { state.products++; return json({ id: `prod_${state.products}` }); }
      if (path === '/checkout_configurations' && options.method === 'POST') {
        state.checkouts++;
        return json({ id: `ch_${state.checkouts}`, purchase_url: `https://sandbox.whop.com/checkout/ch_${state.checkouts}`, variant: { id: `plan_${state.checkouts}` } });
      }
      let m = path.match(/^\/payments\/([^/]+)\/fees$/);
      if (m) return json({ data: state.fees[m[1]] || [] });
      m = path.match(/^\/payments\/([^/?]+)$/);
      if (m) return json(state.payments[m[1]] || { id: m[1] });
      return new Response('{}', { status: 404 });
    };
    const restore = () => {
      config.payments.whop = saved.whop;
      config.payments.platformFeeBps = saved.bps;
      config.features = saved.features;
      global.fetch = saved.fetch;
    };
    return { config, calls, state, restore };
  };
  const whopHook = async (type, data, id) => {
    const whop = require('../server/services/payments/whop');
    const body = JSON.stringify({ id, type, timestamp: new Date().toISOString(), data });
    const ts = String(Math.floor(Date.now() / 1000));
    return fetch(baseUrl + '/api/payments/webhooks/whop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': whop.signWebhook(body, { id, timestamp: ts }) },
      body
    });
  };
  const appFee = (amount) => [{ origin: 'whop_processing_fee', amount: { amount: '0.90', decimals: 2 } }, { origin: 'application_fee', amount: { amount, decimals: 2 } }];
  let shop3a = null;

  // Payments notify in the background (a failed notification must not break a payment): wait for the row up to 3 s
  const eventually = async (fn, ms = 3000) => {
    const until = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v || Date.now() > until) return v;
      await new Promise(r => setTimeout(r, 50));
    }
  };
  await test('103. Шаблон с оплатой через SmartFlow: цена в $ и политика возврата, страница оплаты Whop на подаккаунте маркетолога', async () => {
    const w = await whopSetup();
    try {
      const mk = await tokenFor({ id: 1030001, first_name: 'Маркетолог', last_name: 'Whop' });
      const mkId = authService.verifySessionToken(mk).userId;
      const ex = await tokenFor({ id: 1030002, first_name: 'Эксперт', last_name: 'Whop' });
      const noPayouts = await tokenFor({ id: 1030003, first_name: 'Без', last_name: 'Выплат' });
      const src = (await api('POST', '/api/projects/quick-start', mk, { goal: 'sell', about: 'маркетолог', offer: 'Курс', priceLabel: '$29', link: 'https://pay.example.com/a' })).body;
      const src2 = (await api('POST', '/api/projects/quick-start', noPayouts, { goal: 'sell', about: 'маркетолог', offer: 'Курс', priceLabel: '$29', link: 'https://pay.example.com/b' })).body;
      const base = { projectId: src.id, title: 'Подписка на шаблон', niche: 'Коучинг', description: 'О шаблоне', result: 'Результат', priceType: 'monthly', priceLabel: '$29 в месяц' };
      const post = (body, token = mk) => api('POST', '/api/ready-funnels', token, body);

      // Payouts not ready yet: without a link — no
      assert.strictEqual((await post({ ...base, priceAmount: '29', refundPolicy: '7 дней' })).status, 400, 'No ready payouts — the own link is still needed');
      await db.run(`INSERT INTO payment_accounts (id, user_id, provider, provider_env, provider_account_id, status) VALUES ('pac_3a_mk', ?, 'whop', 'sandbox', 'biz_mk_3a', 'ready')`, [mkId]);
      assert.strictEqual((await post({ ...base })).status, 400, 'No price and no link');
      assert.strictEqual((await post({ ...base, priceAmount: 'abc', refundPolicy: '7 дней' })).body.message, 'Цена — число в долларах, например 29 или 29.90');
      assert.strictEqual((await post({ ...base, priceAmount: '0.5', refundPolicy: '7 дней' })).status, 400, 'From $1');
      assert.strictEqual((await post({ ...base, priceAmount: '29' })).body.message, 'Напишите политику возврата — покупатель увидит её перед оплатой');
      const created = await post({ ...base, priceAmount: '29', refundPolicy: 'Возврат в течение 7 дней, если шаблон не подключали' });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const funnel = created.body.funnel;
      assert.strictEqual(funnel.priceMinor, 2900);
      // Another marketer without payouts: the link is still required
      assert.strictEqual((await post({ ...base, projectId: src2.id, priceAmount: '29', refundPolicy: '7 дней' }, noPayouts)).status, 400);

      // The expert sees the payment window
      let page = (await api('GET', `/api/ready-funnels/${funnel.id}`, ex)).body.funnel;
      assert.deepStrictEqual(page.online, { priceMinor: 2900, currency: 'usd', priceLabel: '$29 / мес', refundPolicy: 'Возврат в течение 7 дней, если шаблон не подключали', recurring: true });
      // Flag off for the seller — the old way
      w.config.features = ['funnels:all'];
      assert.strictEqual((await api('GET', `/api/ready-funnels/${funnel.id}`, ex)).body.funnel.online, null);
      assert.strictEqual((await api('POST', `/api/ready-funnels/${funnel.id}/checkout`, ex)).body.code, 'SELLER_NOT_READY');
      w.config.features = ['funnels:all', 'payments_whop:all'];

      assert.strictEqual((await api('POST', `/api/ready-funnels/${funnel.id}/checkout`, mk)).body.code, 'OWN', 'Not one’s own');
      const res = await api('POST', `/api/ready-funnels/${funnel.id}/checkout`, ex);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      assert.strictEqual(res.body.url, 'https://sandbox.whop.com/checkout/ch_1');
      const product = w.calls.find(c => c.path === '/products');
      assert.strictEqual(product.body.account_id, 'biz_mk_3a', 'The product is on the marketer’s sub-account');
      const ch = w.calls.find(c => c.path === '/checkout_configurations');
      assert.strictEqual(ch.body.variant.account_id, 'biz_mk_3a', 'Direct charge to the marketer');
      assert.strictEqual(ch.body.variant.product_id, 'prod_1');
      assert.strictEqual(ch.body.variant.billing_type, 'renewal');
      assert.strictEqual(ch.body.variant.billing_period, 30);
      assert.strictEqual(ch.body.variant.initial_price, 29);
      assert.strictEqual(ch.body.variant.renewal_price, 29);
      assert.strictEqual(ch.body.variant.currency, 'usd');
      assert.strictEqual(ch.body.variant.application_fee_amount, 0.29, 'SmartFlow 1%');
      const order = await db.get('SELECT * FROM payment_orders WHERE id = ?', [res.body.orderId]);
      assert.strictEqual(ch.body.metadata.smartflow_order, order.id);
      assert.strictEqual(order.status, 'pending');
      assert.strictEqual(order.kind, 'template_subscription');
      assert.strictEqual(Number(order.amount_minor), 2900);
      assert.strictEqual((await db.get('SELECT whop_product_id FROM ready_funnels WHERE id = ?', [funnel.id])).whop_product_id, 'sandbox:biz_mk_3a:prod_1', 'Kept with the mode and the sub-account');
      // Pressed again: the product is not made twice
      await api('POST', `/api/ready-funnels/${funnel.id}/checkout`, ex);
      assert.strictEqual(w.state.products, 1);
      // Nothing is open before Whop says «paid»
      page = (await api('GET', `/api/ready-funnels/${funnel.id}`, ex)).body.funnel;
      assert.strictEqual(page.myPurchase, null);
      assert(!JSON.stringify(w.calls).includes('whop_test_key_3a') && !JSON.stringify(res.body).includes('whop_test_key_3a'));
      shop3a = { mk, mkId, ex, exId: authService.verifySessionToken(ex).userId, funnelId: funnel.id, orderId: order.id };
    } finally {
      w.restore();
    }
  });

  await test('104. Вебхук «оплачено» открывает шаблон один раз, продления продлевают, без комиссии — предупреждение, спор', async () => {
    assert(shop3a, 'test 103 made the order');
    const w = await whopSetup();
    const savedAdmins = require('../server/config').adminUsers;
    try {
      const { ex, exId, mkId, funnelId, orderId } = shop3a;
      w.state.fees.pay_3a_1 = appFee('0.29');
      const paid = { id: 'pay_3a_1', status: 'paid', billing_reason: 'subscription_create', total: { amount: '29.00', decimals: 2 }, paid_at: new Date().toISOString(), membership_id: 'mem_3a', metadata: { smartflow_order: orderId } };
      assert.strictEqual((await whopHook('payment.succeeded', paid, 'msg_3a_1')).status, 200);
      let p = await db.get('SELECT * FROM funnel_purchases WHERE expert_id = ? AND funnel_id = ?', [exId, funnelId]);
      assert.strictEqual(p.status, 'active');
      assert.strictEqual(p.payment_order_id, orderId);
      const toDate = require('../server/services/payments/checkout').toDate;
      const days = (toDate(p.paid_until) - Date.now()) / 86400000;
      assert(days > 31 && days < 33, `Paid for a month + 2 days of grace (${days})`);
      const order = await db.get('SELECT * FROM payment_orders WHERE id = ?', [orderId]);
      assert.strictEqual(order.status, 'paid');
      assert.strictEqual(order.provider_membership_id, 'mem_3a');
      const shares = await db.all('SELECT role, amount_minor FROM payment_shares WHERE order_id = ? ORDER BY role', [orderId]);
      assert.deepStrictEqual(shares.map(s => [s.role, Number(s.amount_minor)]), [['platform', 29], ['seller', 2871]]);
      assert(await eventually(() => db.get(`SELECT id FROM notifications WHERE user_id = ? AND text LIKE '%Оплата прошла%'`, [exId])), 'The expert is told');
      assert(await eventually(() => db.get(`SELECT id FROM notifications WHERE user_id = ? AND text LIKE '%Новая подписка%'`, [mkId])), 'The marketer is told');

      // The same payment again (another delivery id): no second charge, no second purchase
      assert.strictEqual((await whopHook('payment.succeeded', paid, 'msg_3a_1b')).status, 200);
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM payment_charges WHERE order_id = ?', [orderId])).n), 1);
      assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM funnel_purchases WHERE expert_id = ? AND funnel_id = ?', [exId, funnelId])).n), 1);
      // The expert's page: bought, renews by itself; paying again is not offered
      const page = (await api('GET', `/api/ready-funnels/${funnelId}`, ex)).body.funnel;
      assert.strictEqual(page.myPurchase.status, 'active');
      assert.strictEqual(page.myPurchase.online, true);
      assert.strictEqual((await api('POST', `/api/ready-funnels/${funnelId}/checkout`, ex)).body.code, 'ALREADY');

      // A renewal (found by the membership, no metadata) moves the date on
      await db.run(`UPDATE funnel_purchases SET paid_until = '2020-01-01 00:00:00' WHERE id = ?`, [p.id]);
      w.state.fees.pay_3a_2 = appFee('0.29');
      await whopHook('payment.succeeded', { id: 'pay_3a_2', status: 'paid', billing_reason: 'subscription_cycle', total: { amount: '29.00', decimals: 2 }, paid_at: new Date().toISOString(), membership_id: 'mem_3a' }, 'msg_3a_2');
      p = await db.get('SELECT * FROM funnel_purchases WHERE id = ?', [p.id]);
      assert(toDate(p.paid_until) > new Date(Date.now() + 30 * 86400000), 'Renewed');

      // A renewal without the SmartFlow fee → a warning in the support panel
      const owner = await tokenFor({ id: 1040009, first_name: 'Владелица', last_name: 'Панели' });
      require('../server/config').adminUsers = ['1040009'];
      let warnings = (await api('GET', '/api/admin/overview', owner)).body.system.warnings;
      assert(!warnings.some(x => x.includes('без комиссии SmartFlow')));
      w.state.fees.pay_3a_3 = [{ origin: 'whop_processing_fee', amount: { amount: '0.90', decimals: 2 } }];
      await whopHook('payment.succeeded', { id: 'pay_3a_3', status: 'paid', billing_reason: 'subscription_cycle', total: { amount: '29.00', decimals: 2 }, membership_id: 'mem_3a' }, 'msg_3a_3');
      warnings = (await api('GET', '/api/admin/overview', owner)).body.system.warnings;
      assert(warnings.some(x => x.includes('1 продление подписки без комиссии SmartFlow')), warnings.join(' | '));

      // A dispute: the seller is told, access stays
      await whopHook('dispute.created', { id: 'dsp_1', status: 'needs_response', payment: { id: 'pay_3a_3' } }, 'msg_3a_d1');
      assert.strictEqual((await db.get('SELECT status FROM payment_orders WHERE id = ?', [orderId])).status, 'disputed');
      assert.strictEqual((await db.get('SELECT status FROM funnel_purchases WHERE id = ?', [p.id])).status, 'active', 'Access stays while the seller tries to agree');
      assert(await eventually(() => db.get(`SELECT id FROM notifications WHERE user_id = ? AND text LIKE '%открыл спор%'`, [mkId])));
      // The dispute is lost: the money went back → access closes by itself
      await whopHook('dispute.updated', { id: 'dsp_1', status: 'lost', payment: { id: 'pay_3a_3' } }, 'msg_3a_d2');
      const ended = await db.get('SELECT * FROM funnel_purchases WHERE id = ?', [p.id]);
      assert.strictEqual(ended.status, 'ended');
      assert(ended.reason.includes('Спор'));
      assert.strictEqual((await db.get('SELECT status FROM payment_orders WHERE id = ?', [orderId])).status, 'refunded');
      assert(await eventually(() => db.get(`SELECT id FROM notifications WHERE user_id = ? AND text LIKE '%вернулись вам%'`, [exId])));
    } finally {
      require('../server/config').adminUsers = savedAdmins;
      w.restore();
    }
  });

  await test('105. Возврат: частичный — доступ остаётся, полный — шаблон отключается сам (событие дважды — один раз)', async () => {
    assert(shop3a, 'test 103 made the funnel');
    const w = await whopSetup();
    try {
      const ex2 = await tokenFor({ id: 1050001, first_name: 'Второй', last_name: 'Эксперт' });
      const ex2Id = authService.verifySessionToken(ex2).userId;
      const start = await api('POST', `/api/ready-funnels/${shop3a.funnelId}/checkout`, ex2);
      assert.strictEqual(start.status, 201);
      w.state.fees.pay_3a_r = appFee('0.29');
      await whopHook('payment.succeeded', { id: 'pay_3a_r', status: 'paid', billing_reason: 'subscription_create', total: { amount: '29.00', decimals: 2 }, membership_id: 'mem_3a_r', metadata: { smartflow_order: start.body.orderId } }, 'msg_3a_r1');
      const p = await db.get('SELECT * FROM funnel_purchases WHERE expert_id = ? AND funnel_id = ?', [ex2Id, shop3a.funnelId]);
      assert.strictEqual(p.status, 'active');

      w.state.payments.pay_3a_r = { id: 'pay_3a_r', refunded_amount: { amount: '10.00', decimals: 2 } };
      await whopHook('refund.created', { id: 'rf_1', status: 'pending', payment_id: 'pay_3a_r' }, 'msg_3a_r2');
      assert.strictEqual((await db.get('SELECT status FROM funnel_purchases WHERE id = ?', [p.id])).status, 'active', 'Not finished yet');
      await whopHook('refund.updated', { id: 'rf_1', status: 'succeeded', payment_id: 'pay_3a_r' }, 'msg_3a_r3');
      assert.strictEqual((await db.get('SELECT status FROM funnel_purchases WHERE id = ?', [p.id])).status, 'active', 'A part back — access stays');
      assert.strictEqual(Number((await db.get('SELECT refunded_minor FROM payment_charges WHERE provider_payment_id = ?', ['pay_3a_r'])).refunded_minor), 1000);

      w.state.payments.pay_3a_r = { id: 'pay_3a_r', refunded_amount: { amount: '29.00', decimals: 2 } };
      await whopHook('refund.updated', { id: 'rf_2', status: 'succeeded', payment_id: 'pay_3a_r' }, 'msg_3a_r4');
      await whopHook('refund.updated', { id: 'rf_2', status: 'succeeded', payment_id: 'pay_3a_r' }, 'msg_3a_r5');
      const ended = await db.get('SELECT * FROM funnel_purchases WHERE id = ?', [p.id]);
      assert.strictEqual(ended.status, 'ended');
      assert(ended.reason.includes('Возврат'));
      assert.strictEqual((await db.get('SELECT status FROM payment_orders WHERE id = ?', [start.body.orderId])).status, 'refunded');
      assert.deepStrictEqual((await db.all('SELECT DISTINCT status FROM payment_shares WHERE order_id = ?', [start.body.orderId])).map(r => r.status), ['canceled']);
      await eventually(async () => Number((await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND text LIKE '%Возврат $29.00%'`, [shop3a.mkId])).n) >= 1);
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND text LIKE '%Возврат $29.00%'`, [shop3a.mkId])).n), 1, 'Told once');
      // Someone else's order cannot be paid into: the webhook needs our order and Whop's signature
      assert.strictEqual((await fetch(baseUrl + '/api/payments/webhooks/whop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    } finally {
      w.restore();
    }
  });

  // ---------- Живой лендинг, шаг 1 (docs/LIVE-LANDING.md): гость без входа и перенос при входе ----------
  const landingService = require('../server/services/landing-service');
  const landingLogin = async (email, guestToken) => {
    await db.run('DELETE FROM email_codes WHERE email = ?', [email]);
    const a = await api('POST', '/api/auth/email/start', null, { email });
    return (await api('POST', '/api/auth/email/verify', null, { email, code: a.body.devCode, guestToken })).body;
  };
  const SI_AUTHOR = { type: 'si' };
  const CLIENT_AUTHOR = { type: 'client' };
  const projA = projectA;
  const projB = (await projectService.getUserProjects(expertB_InternalId)).owned[0];

  await test('106. Лендинг: гость — один на устройство; второй запрос с его пропуском не создаёт нового', async () => {
    await db.run('DELETE FROM email_codes'); // лимит писем с одного адреса за час: в тестах все письма с одного адреса
    const first = await api('POST', '/api/landing/guest', null, { lang: 'en' });
    assert.strictEqual(first.status, 201);
    assert.strictEqual(first.body.created, true);
    const guest = await db.get('SELECT * FROM users WHERE id = ?', [first.body.guest.id]);
    assert.strictEqual(Number(guest.is_guest), 1);
    assert.strictEqual(guest.lang, 'en');
    assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM platform_subscriptions WHERE user_id = ?`, [guest.id])).n), 0, 'A guest gets no subscription');
    const again = await api('POST', '/api/landing/guest', first.body.token, {});
    assert.strictEqual(again.status, 200);
    assert.strictEqual(again.body.created, false);
    assert.strictEqual(again.body.guest.id, guest.id, 'The same guest');
    assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM users WHERE id = ?`, [guest.id])).n), 1);
    // A signed-in person needs no guest
    assert.strictEqual((await api('POST', '/api/landing/guest', tokenClient, {})).status, 409);
    // Not found in the people search
    const found = await api('GET', '/api/people/search?q=' + encodeURIComponent('Гость'), tokenClient);
    assert(!((found.body && (found.body.people || found.body.results)) || []).some(p => p.id === guest.id), 'Guests are not in the search');
  });

  await test('107. Лендинг: гостевой пропуск не открывает ничего, кроме лендинга и входа', async () => {
    const g = (await api('POST', '/api/landing/guest', null, {})).body;
    for (const url of ['/api/chat', '/api/auth/me', '/api/projects', '/api/me/pulse', '/api/buddy/messages']) {
      const r = await api('GET', url, g.token);
      assert.strictEqual(r.status, 401, url);
      assert.strictEqual(r.body.code, 'GUEST_NOT_ALLOWED', url);
    }
    assert.strictEqual((await api('POST', `/api/chat/${projA.slug}/messages`, g.token, { text: 'Привет' })).body.code, 'GUEST_NOT_ALLOWED');
    // Where signing in is optional, a guest pass counts as no sign-in (the page works as for anyone)
    assert.strictEqual((await api('GET', '/api/templates', g.token)).status, 200);
  });

  await test('108. Лендинг: гость у двух экспертов → вход по почте → обе переписки в «Чатах» аккаунта', async () => {
    const g = (await api('POST', '/api/landing/guest', null, {})).body;
    const leadA = await chatService.leadForUser(projA, g.guest.id);
    await chatService.saveMessage(leadA, SI_AUTHOR, 'Что для вас сейчас главное?');
    await chatService.saveMessage(leadA, CLIENT_AUTHOR, 'Перестать срываться по вечерам');
    await chatService.saveMessage(leadA, SI_AUTHOR, 'Понимаю…');
    const leadB = await chatService.leadForUser(projB, g.guest.id);
    await chatService.saveMessage(leadB, CLIENT_AUTHOR, 'Сколько стоит?');
    await db.run(`INSERT INTO landing_progress (project_id, user_id, max_block, max_index) VALUES (?, ?, 'program', 2)`, [projA.id, g.guest.id]);

    const res = await landingLogin('landing.two@example.com', g.token);
    assert(res.token, 'Signed in');
    assert.deepStrictEqual(res.claimed, { clients: 2, messages: 4 });
    const me = res.user.id;
    const mine = await db.all('SELECT * FROM clients WHERE external_client_id = ? ORDER BY project_id', [me]);
    assert.strictEqual(mine.length, 2, 'A chat with each SI-seller');
    assert(mine.every(c => c.name === 'landing.two'), 'The client now has the account name');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clients WHERE external_client_id = ?', [g.guest.id])).n), 0);
    const msgs = await api('GET', `/api/chat/${projA.slug}/messages`, res.token);
    assert.deepStrictEqual(msgs.body.messages.map(m => m.text), ['Что для вас сейчас главное?', 'Перестать срываться по вечерам', 'Понимаю…']);
    assert((await api('GET', '/api/chat', res.token)).body.chats.some(c => c.slug === projA.slug), 'In the «Чаты» list');
    assert.strictEqual((await db.get('SELECT max_block FROM landing_progress WHERE project_id = ? AND user_id = ?', [projA.id, me])).max_block, 'program');
    // The guest pass is used up: it is not the same guest any more
    assert.strictEqual(await landingService.guestFromToken(g.token), null);
    assert.strictEqual((await db.get('SELECT merged_into FROM users WHERE id = ?', [g.guest.id])).merged_into, me);
    const next = await api('POST', '/api/landing/guest', g.token, {});
    assert.strictEqual(next.body.created, true, 'A used guest pass gives a new guest');
    assert.notStrictEqual(next.body.guest.id, g.guest.id);
  });

  await test('109. Лендинг: перенос в уже существующую переписку — одна переписка, статус «дальше», лишнего не появилось', async () => {
    const acc = await landingLogin('landing.merge@example.com');
    const accLead = await chatService.leadForUser(projA, acc.user.id);
    await chatService.saveMessage(accLead, CLIENT_AUTHOR, 'Первое от аккаунта');
    await db.run(`INSERT INTO landing_progress (project_id, user_id, max_block, max_index, views) VALUES (?, ?, 'why', 1, 2)`, [projA.id, acc.user.id]);
    const g = (await api('POST', '/api/landing/guest', null, {})).body;
    const gLead = await chatService.leadForUser(projA, g.guest.id);
    await chatService.saveMessage(gLead, CLIENT_AUTHOR, 'От гостя со страницы');
    await db.run(`UPDATE clients SET funnel_status = 'objections', qualification_answers = ? WHERE id = ?`, [JSON.stringify({ time: '10' }), gLead.id]);
    await db.run(`INSERT INTO client_events (id, project_id, client_id, type, actor) VALUES (?, ?, ?, 'client_message', 'client')`, ['ev_land_' + Date.now(), projA.id, gLead.id]).catch(() => {});
    await db.run(`INSERT INTO landing_progress (project_id, user_id, max_block, max_index, views) VALUES (?, ?, 'pricing', 6, 1)`, [projA.id, g.guest.id]);
    const before = Number((await db.get('SELECT COUNT(*) AS n FROM clients WHERE project_id = ?', [projA.id])).n);

    const res = await landingLogin('landing.merge@example.com', g.token);
    assert.deepStrictEqual(res.claimed, { clients: 1, messages: 1 });
    const rows = await db.all('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [projA.id, acc.user.id]);
    assert.strictEqual(rows.length, 1, 'One chat with this SI-seller');
    assert.strictEqual(rows[0].id, accLead.id, 'The account keeps its own chat');
    assert.strictEqual(rows[0].funnel_status, 'objections', 'The further status wins');
    assert.strictEqual(JSON.parse(rows[0].qualification_answers).time, '10', 'Answers from the page are kept');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clients WHERE project_id = ?', [projA.id])).n), before - 1, 'Exactly the guest client is gone');
    const texts = (await db.all('SELECT text FROM conversations WHERE client_id = ? ORDER BY id', [accLead.id])).map(r => r.text);
    assert.deepStrictEqual(texts, ['Первое от аккаунта', 'От гостя со страницы'], 'Messages merged in time order');
    const prog = await db.get('SELECT * FROM landing_progress WHERE project_id = ? AND user_id = ?', [projA.id, acc.user.id]);
    assert.strictEqual(prog.max_block, 'pricing');
    assert.strictEqual(Number(prog.views), 3);
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM landing_progress WHERE user_id = ?', [g.guest.id])).n), 0);
  });

  await test('110. Лендинг: не гостевой или уже перенесённый пропуск — переноса нет, вход работает', async () => {
    const other = await landingLogin('landing.other@example.com');
    const otherLead = await chatService.leadForUser(projA, other.user.id);
    await chatService.saveMessage(otherLead, CLIENT_AUTHOR, 'Чужая переписка');
    // Someone tries to pass a real person's session as a «guest» pass: nothing moves
    const res = await landingLogin('landing.thief@example.com', other.token);
    assert(res.token);
    assert.strictEqual(res.claimed, null);
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clients WHERE external_client_id = ?', [other.user.id])).n), 1, 'The other person keeps their chat');
    // A used guest pass moves nothing a second time
    const g = (await api('POST', '/api/landing/guest', null, {})).body;
    await chatService.saveMessage(await chatService.leadForUser(projB, g.guest.id), CLIENT_AUTHOR, 'Вопрос');
    assert.strictEqual((await landingLogin('landing.once@example.com', g.token)).claimed.clients, 1);
    const twice = await landingLogin('landing.twice@example.com', g.token);
    assert.strictEqual(twice.claimed, null);
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clients WHERE external_client_id = ?', [twice.user.id])).n), 0);
    // Telegram sign-in takes the guest pass too
    const g2 = (await api('POST', '/api/landing/guest', null, {})).body;
    await chatService.saveMessage(await chatService.leadForUser(projA, g2.guest.id), CLIENT_AUTHOR, 'Из Telegram');
    const tgUser = { id: 300777, first_name: 'Лендинг', username: 'landing_tg' };
    const tg = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, tgUser), guestToken: g2.token });
    assert.strictEqual(tg.status, 200);
    assert.deepStrictEqual(tg.body.claimed, { clients: 1, messages: 1 });
  });

  await test('111. Миграция 041: таблицы и поля живого лендинга, RLS на новых таблицах', async () => {
    const sql = fs.readFileSync(path.join(__dirname, '../server/db/migrations/041_live_landing.sql'), 'utf8');
    assert(sql.includes('ALTER TABLE landing_pages ENABLE ROW LEVEL SECURITY'));
    assert(sql.includes('ALTER TABLE landing_progress ENABLE ROW LEVEL SECURITY'));
    await db.get('SELECT project_id, status, blocks, chips, structure_from, published_at FROM landing_pages LIMIT 1');
    await db.get('SELECT project_id, user_id, max_block, max_index, views FROM landing_progress LIMIT 1');
    await db.get('SELECT landing_block, landing_kind, landing_window FROM conversations LIMIT 1');
    await db.get('SELECT is_guest, merged_into FROM users LIMIT 1');
    if (TEST_DRIVER === 'postgres') {
      const rls = await db.all(`SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('landing_pages', 'landing_progress')`);
      assert.strictEqual(rls.length, 2);
      assert(rls.every(r => r.relrowsecurity === true || r.relrowsecurity === 't'), 'RLS is on');
    }
  });

  await test('112. Лендинг: «будильник» убирает пустых и давних гостей, людей не трогает', async () => {
    const now = new Date();
    const ago = (days) => new Date(now.getTime() - days * 86400 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const empty = await landingService.createGuest();
    const active = await landingService.createGuest();
    const idle = await landingService.createGuest();
    const young = await landingService.createGuest();
    await db.run('UPDATE users SET created_at = ? WHERE id IN (?, ?, ?)', [ago(120), empty.id, active.id, idle.id]);
    const activeLead = await chatService.leadForUser(projA, active.id);
    await chatService.saveMessage(activeLead, CLIENT_AUTHOR, 'Недавний вопрос');
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(10), activeLead.id]);
    const idleLead = await chatService.leadForUser(projA, idle.id);
    await chatService.saveMessage(idleLead, CLIENT_AUTHOR, 'Давний вопрос');
    await db.run('UPDATE clients SET last_activity = ? WHERE id = ?', [ago(100), idleLead.id]);
    await db.run('UPDATE users SET created_at = ? WHERE id = ?', [ago(400), expertA_InternalId]);
    await landingService.cleanupGuests(now);
    const exists = async (id) => Number((await db.get('SELECT COUNT(*) AS n FROM users WHERE id = ?', [id])).n) === 1;
    assert.strictEqual(await exists(empty.id), false, 'An empty old guest is removed');
    assert.strictEqual(await exists(idle.id), false, 'A guest idle for 90 days is removed');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clients WHERE id = ?', [idleLead.id])).n), 0, 'with their chat');
    assert.strictEqual(await exists(active.id), true, 'A guest with a recent chat stays');
    assert.strictEqual(await exists(young.id), true, 'A new guest stays');
    assert.strictEqual(await exists(expertA_InternalId), true, 'People are never touched');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM conversations WHERE client_id = ?', [activeLead.id])).n), 1);
  });

  // ---------- Живой лендинг, шаг 2: страница, вопросы после блоков, окошки «Под вас» ----------
  const landExpert = await landingLogin('landing.expert@example.com');
  const makeSeller = async (name) => {
    const p = await projectService.createProject(landExpert.user.id, { name });
    await db.run(`UPDATE projects SET status = 'active' WHERE id = ?`, [p.id]);
    return db.get('SELECT * FROM projects WHERE id = ?', [p.id]);
  };
  const landSeller = await makeSeller('Лендинг Анны');
  await db.run('UPDATE projects SET faq = ? WHERE id = ?', [JSON.stringify([{ q: 'Можно ли вернуть деньги?', a: 'Да, в течение 7 дней после оплаты.' }]), landSeller.id]);
  const LAND_BLOCKS = [
    { type: 'hero', fields: { badge: 'Онлайн-программа', title: 'Есть спокойно — без срывов', subtitle: 'Программа питания' },
      question: { text: 'Что для вас сейчас главное?', options: [
        { label: 'Перестать срываться', answer: 'Срывы — из-за голодного дня.', go: 'why', remember: { key: 'goal', value: 'evening' } },
        { label: 'Похудеть без диет', answer: 'Через привычки, без запретов.', go: 'why', remember: { key: 'goal', value: 'nodiet' } }
      ] } },
    { type: 'why', fields: { title: 'Почему не работает сила воли', text: 'Питание держится на привычках.', items: [{ title: 'Голодный день', text: 'Пропущенный обед' }] } },
    { type: 'inside', fields: { title: 'Что внутри', items: [] } },
    { type: 'program', fields: { title: 'Программа', items: [{ title: 'Разбор дня', text: 'Меню' }, { title: 'Тарелка', text: 'Без запретов' }] },
      question: { text: 'Сколько времени в день у вас есть?', options: [
        { label: '10–15 минут', answer: 'Подойдёт «Сама».', go: 'pricing', remember: { key: 'time', value: '10' } },
        { label: 'Около получаса', answer: 'Подойдёт «С Анной».', go: 'pricing' }
      ] } },
    { type: 'reviews', fields: {} },
    { type: 'pricing', fields: { title: 'Выберите формат', items: [{ name: 'Сама', price: '24 900 ₸', points: ['4 недели'] }, { name: 'С Анной', price: '49 900 ₸', points: [] }] } },
    { type: 'faq', fields: { title: 'Частые вопросы' } },
    { type: 'book', fields: { title: 'Бесплатный разбор', text: '15 минут' } }
  ];
  await landingService.savePage(landSeller.id, { status: 'published', blocks: LAND_BLOCKS });
  const newGuest = async () => (await api('POST', '/api/landing/guest', null, {})).body;

  await test('113. Лендинг: страница открывается без входа; черновик и скрытый продавец — 404; старый адрес работает', async () => {
    const page = await api('GET', `/api/landing/${landSeller.slug}`);
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.body.me, null);
    assert.deepStrictEqual(page.body.page.blocks.map(b => b.id), ['hero', 'why', 'program', 'pricing', 'faq', 'book']);
    assert.strictEqual(page.body.page.blocks[0].question.options[0].answer, 'Срывы — из-за голодного дня.', 'Answers come with the page');
    assert.strictEqual(page.body.page.blocks[0].question.options[0].remember, undefined, 'What is remembered is not shown');
    assert.strictEqual(page.body.page.blocks[0].question.options[0].goLabel, 'Смотреть: почему так ↓');
    assert.strictEqual(page.body.page.blocks.find(b => b.id === 'faq').faq[0].q, 'Можно ли вернуть деньги?');
    assert(page.body.page.chips.includes('Подобрать под меня'));
    const draft = await makeSeller('Черновик');
    await landingService.savePage(draft.id, { status: 'draft', blocks: LAND_BLOCKS });
    const d = await api('GET', `/api/landing/${draft.slug}`);
    assert.strictEqual(d.status, 404);
    assert.strictEqual(d.body.code, 'LANDING_NOT_PUBLISHED');
    await db.run('INSERT INTO project_slug_aliases (slug, project_id) VALUES (?, ?)', ['anna-old-landing', landSeller.id]);
    assert.strictEqual((await api('GET', '/api/landing/anna-old-landing')).status, 200, 'An old address still opens the page');
    await db.run('UPDATE projects SET hidden_by_staff = 1 WHERE id = ?', [landSeller.id]);
    const hidden = await api('GET', `/api/landing/${landSeller.slug}`);
    await db.run('UPDATE projects SET hidden_by_staff = 0 WHERE id = ?', [landSeller.id]);
    assert.strictEqual(hidden.status, 404);
    assert.strictEqual(hidden.body.code, 'NOT_FOUND');
    assert.strictEqual((await api('GET', '/api/landing/no-such-seller')).status, 404);
  });

  await test('114. Лендинг: блок «Отзывы» — только с настоящими отзывами; пустые блоки не приходят; блоки 3–12, hero и book всегда', async () => {
    const normal = landingService.normalizeBlocks([{ type: 'why' }, { type: 'why' }, { type: 'bogus' }]);
    assert.deepStrictEqual(normal.map(b => b.id), ['hero', 'why', 'why-2', 'book'], 'hero first, book last, repeated type gets its own id');
    assert.strictEqual(landingService.normalizeBlocks(Array.from({ length: 20 }, () => ({ type: 'program' }))).length, landingService.MAX_BLOCKS);
    const g = await newGuest();
    const reviewer = await landingLogin('landing.reviewer@example.com');
    const lead = await chatService.leadForUser(landSeller, reviewer.user.id);
    await db.run(`INSERT INTO reviews (id, project_id, client_id, author_user_id, rating, text, hidden_at) VALUES ('rv_land_h', ?, ?, ?, 5, 'Скрытый', CURRENT_TIMESTAMP)`, [landSeller.id, lead.id, reviewer.user.id]);
    let page = (await api('GET', `/api/landing/${landSeller.slug}`, g.token)).body.page;
    assert(!page.blocks.some(b => b.type === 'reviews'), 'A hidden review does not count');
    await db.run(`UPDATE reviews SET hidden_at = NULL, text = 'Помогло!' WHERE id = 'rv_land_h'`);
    page = (await api('GET', `/api/landing/${landSeller.slug}`, g.token)).body.page;
    const reviews = page.blocks.find(b => b.type === 'reviews');
    assert(reviews, 'With a real review the block shows');
    assert.strictEqual(reviews.reviews[0].text, 'Помогло!');
    await db.run(`DELETE FROM reviews WHERE id = 'rv_land_h'`);
  });

  await test('115. Лендинг: ответ на вопрос после блока — 3 сообщения в переписку, вход «landing», запомнено, видно после перезагрузки', async () => {
    const g = await newGuest();
    assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/answer`, null, { blockId: 'hero', option: 0 })).status, 401, 'Needs a pass');
    assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/answer`, g.token, { blockId: 'hero', option: 7 })).body.code, 'NO_OPTION');
    assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/answer`, g.token, { blockId: 'faq', option: 0 })).body.code, 'NO_QUESTION');
    const r = await api('POST', `/api/landing/${landSeller.slug}/answer`, g.token, { blockId: 'hero', option: 1 });
    assert.strictEqual(r.status, 201);
    assert.deepStrictEqual(r.body, { answer: 'Через привычки, без запретов.', go: 'why', goLabel: 'Смотреть: почему так ↓' });
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [landSeller.id, g.guest.id]);
    assert.strictEqual(lead.entry, 'landing');
    assert.strictEqual(JSON.parse(lead.qualification_answers).goal, 'nodiet');
    const msgs = await db.all('SELECT sender, text, landing_kind, landing_block FROM conversations WHERE client_id = ? ORDER BY created_at, id', [lead.id]);
    assert.deepStrictEqual(msgs.map(m => [m.sender, m.text, m.landing_kind, m.landing_block]), [
      ['ai', 'Что для вас сейчас главное?', 'question', 'hero'],
      ['client', 'Похудеть без диет', 'question', 'hero'],
      ['ai', 'Через привычки, без запретов.', 'question', 'hero']
    ]);
    const again = await api('GET', `/api/landing/${landSeller.slug}`, g.token);
    assert.deepStrictEqual(again.body.me.answers, { hero: 1 });
    // Answers spend no AI limit
    assert.strictEqual(await (async () => Number((await db.get(`SELECT COUNT(*) AS n FROM conversations WHERE client_id = ? AND landing_kind = 'window'`, [lead.id])).n))(), 0);
  });

  await test('116. Лендинг: окошко «Под вас» — без ключа ответ из FAQ или передача эксперту; с ИИ — блок только из страницы', async () => {
    const g = await newGuest();
    const faqAsk = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'А можно вернуть деньги?', currentBlockId: 'program' });
    assert.strictEqual(faqAsk.status, 201);
    assert.strictEqual(faqAsk.body.window.blockId, 'faq', 'The window stands before the FAQ block');
    assert.strictEqual(faqAsk.body.window.answer, 'Да, в течение 7 дней после оплаты.');
    assert.strictEqual(faqAsk.body.window.handoff, false);
    const unknown = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Вы работаете с вегетарианцами?', currentBlockId: 'program' });
    assert.strictEqual(unknown.body.window.blockId, 'program', 'Unknown — before the block being read');
    assert.strictEqual(unknown.body.window.handoff, true);
    assert.strictEqual(unknown.body.window.answer, landingService.NO_ANSWER_TEXT);
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [landSeller.id, g.guest.id]);
    assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM direct_inquiries WHERE client_id = ? AND status = 'waiting'`, [lead.id])).n), 1, 'The expert gets the question in «Мне написали»');
    assert(Number((await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND text LIKE '%вегетарианцами%'`, [landExpert.user.id])).n) >= 1, 'The expert is told (at Buddy; no Telegram for this expert)');
    // With AI: a block that is not on the page becomes the current one; a product only from the page
    const realFetch = global.fetch;
    const originalKey = config.openaiApiKey;
    let sentPage = null;
    config.openaiApiKey = 'sk-test-not-real';
    global.fetch = async (url, options) => {
      if (String(url).startsWith('https://api.openai.com/')) {
        const body = JSON.parse(options.body);
        const system = body.messages[0].content;
        if (system.includes('Блоки страницы')) {
          sentPage = system;
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'Под ваше время — «Сама».', blockId: 'secret-block', options: ['Да', 'Нет', 'Очень длинный вариант ответа, который не помещается в кнопку'], recommendProduct: 'pricing:0', handoff: false }) } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
      }
      return realFetch(url, options);
    };
    try {
      const ai = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Что мне подойдёт?', currentBlockId: 'why' });
      assert.strictEqual(ai.status, 201);
      assert.strictEqual(ai.body.window.blockId, 'why', 'Not on the page → the current block');
      assert.deepStrictEqual(ai.body.window.recommend, { id: 'pricing:0', name: 'Сама', price: '24 900 ₸' });
      assert.strictEqual(ai.body.window.options.length, 3);
      assert(ai.body.window.options.every(o => o.length <= 40));
      assert(sentPage.includes('[pricing] Цены') && sentPage.includes('24 900 ₸'), 'The AI gets the page blocks');
      assert(sentPage.includes('handoff'), 'The AI gets the landing rules');
      // A tap on an option goes into the same window
      const more = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Да', windowId: ai.body.window.id });
      assert.strictEqual(more.body.window.id, ai.body.window.id);
      const win = (await api('GET', `/api/landing/${landSeller.slug}`, g.token)).body.me.windows.find(w => w.id === ai.body.window.id);
      assert.deepStrictEqual(win.messages.map(m => m.from), ['client', 'ai', 'client', 'ai']);
    } finally {
      global.fetch = realFetch;
      config.openaiApiKey = originalKey;
    }
    assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: '   ' })).body.code, 'EMPTY');
  });

  await test('117. Лендинг: лимит ответов ИИ гостю; ответы на вопросы лимит не тратят; после входа вопрос получает ответ', async () => {
    const saved = { day: config.landingGuestAiPerDay, ip: config.landingGuestAiPerIp };
    try {
      config.landingGuestAiPerDay = 2;
      config.landingGuestAiPerIp = 1000;
      const g = await newGuest();
      for (let i = 0; i < 2; i++) assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Вопрос номер ' + i })).status, 201);
      const third = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Третий вопрос про вегетарианцев' });
      assert.strictEqual(third.status, 429);
      assert.strictEqual(third.body.code, 'GUEST_LIMIT');
      assert(third.body.window.pending, 'The question is kept');
      assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/answer`, g.token, { blockId: 'program', option: 0 })).status, 201, 'Answers do not spend the limit');
      // Signed in: the kept question gets its answer
      const acc = await landingLogin('landing.limit@example.com', g.token);
      assert.strictEqual(acc.claimed.clients, 1);
      const retry = await api('POST', `/api/landing/${landSeller.slug}/ask`, acc.token, { windowId: third.body.window.id, retry: true });
      assert.strictEqual(retry.status, 201);
      assert.strictEqual(retry.body.window.question, 'Третий вопрос про вегетарианцев');
      const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [landSeller.id, acc.user.id]);
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM conversations WHERE client_id = ? AND landing_window = ? AND sender = 'client'`, [lead.id, third.body.window.id])).n), 1, 'The question is not saved twice');
      // The limit by address
      config.landingGuestAiPerDay = 100;
      config.landingGuestAiPerIp = 0;
      const g2 = await newGuest();
      assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/ask`, g2.token, { text: 'Вопрос' })).body.code, 'GUEST_LIMIT');
    } finally {
      config.landingGuestAiPerDay = saved.day;
      config.landingGuestAiPerIp = saved.ip;
    }
  });

  await test('118. Лендинг: «Подобрать под меня» по вопросам эксперта; докуда дошёл — без самого эксперта', async () => {
    const g = await newGuest();
    const p1 = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Подобрать под меня', pick: true, currentBlockId: 'hero' });
    assert.strictEqual(p1.status, 201);
    assert(p1.body.window.id.startsWith('wp_'));
    assert.strictEqual(p1.body.window.blockId, 'why', 'Before the block after the start');
    assert.strictEqual(p1.body.window.answer, 'Что для вас сейчас главное?');
    assert.deepStrictEqual(p1.body.window.options, ['Перестать срываться', 'Похудеть без диет']);
    const p2 = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: 'Перестать срываться', windowId: p1.body.window.id });
    assert.strictEqual(p2.body.window.answer, 'Срывы — из-за голодного дня. Сколько времени в день у вас есть?');
    assert.deepStrictEqual(p2.body.window.options, ['10–15 минут', 'Около получаса']);
    const p3 = await api('POST', `/api/landing/${landSeller.slug}/ask`, g.token, { text: '10–15 минут', windowId: p1.body.window.id });
    assert.strictEqual(p3.body.window.answer, 'Подойдёт «Сама».');
    assert.strictEqual(p3.body.window.jumpBlockId, 'pricing');
    // Progress: the furthest block; the expert's own visits are not counted
    await api('POST', `/api/landing/${landSeller.slug}/view`, g.token, {});
    await api('POST', `/api/landing/${landSeller.slug}/view`, g.token, { blockIndex: 3 });
    await api('POST', `/api/landing/${landSeller.slug}/view`, g.token, { blockIndex: 1 });
    const prog = await db.get('SELECT * FROM landing_progress WHERE project_id = ? AND user_id = ?', [landSeller.id, g.guest.id]);
    assert.strictEqual(prog.max_block, 'pricing');
    assert.strictEqual(Number(prog.max_index), 3);
    await api('POST', `/api/landing/${landSeller.slug}/view`, landExpert.token, { blockIndex: 2 });
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM landing_progress WHERE project_id = ? AND user_id = ?', [landSeller.id, landExpert.user.id])).n), 0);
    assert.strictEqual((await api('POST', `/api/landing/${landSeller.slug}/view`, null, {})).status, 200, 'Without a pass: nothing to count');
  });

  await test('119. Лендинг: эксперт ответил сам — ИИ на странице молчит; сообщения со страницы видны в переписке с пометкой блока', async () => {
    const acc = await landingLogin('landing.paused@example.com');
    await api('POST', `/api/landing/${landSeller.slug}/answer`, acc.token, { blockId: 'hero', option: 0 });
    const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [landSeller.id, acc.user.id]);
    await chatService.setResponsible(lead, { type: 'human', userId: landExpert.user.id });
    const r = await api('POST', `/api/landing/${landSeller.slug}/ask`, acc.token, { text: 'Когда старт?' });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.window.paused, true);
    assert.strictEqual(r.body.window.answer, null);
    const chat = await api('GET', `/api/chat/${landSeller.slug}/messages`, acc.token);
    const fromPage = chat.body.messages.filter(m => m.landingKind);
    assert.strictEqual(fromPage[0].landingBlock, 'hero');
    assert.strictEqual(fromPage.at(-1).text, 'Когда старт?');
    assert.strictEqual(fromPage.at(-1).landingKind, 'window');
  });

  await test('120. Telegram выключен: вход закрыт, бот молчит, ссылки на сайт, в приложении и текстах нет Telegram', async () => {
    const notifyService = require('../server/services/notify-service');
    const appInfo = require('../server/services/app-info');
    const saved = config.telegramEnabled;
    config.telegramEnabled = false;
    try {
      // Sign-in through Telegram is closed
      const tgLogin = await api('POST', '/api/auth/telegram', null, { initData: createTelegramInitData(process.env.TELEGRAM_BOT_TOKEN, { id: 300901, first_name: 'Тест' }) });
      assert.strictEqual(tgLogin.status, 403);
      assert.strictEqual(tgLogin.body.code, 'TELEGRAM_DISABLED');
      // The bot sends nothing; the notification stays at Buddy
      telegramBot.testOutbox.length = 0;
      await notifyService.notifyUser(clientUser.id, 'Проверка без Telegram', { buttonText: 'Открыть' });
      assert.strictEqual(telegramBot.testOutbox.length, 0, 'Nothing goes to Telegram');
      assert.strictEqual(Number((await db.get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND text = 'Проверка без Telegram'`, [clientUser.id])).n), 1, 'Saved at Buddy');
      // Links lead to the website, not t.me
      assert.strictEqual(telegramBot.miniAppLink('S_support'), `${config.webAppUrl}/?startapp=S_support`);
      const info = await appInfo.forUser(clientUser.id);
      assert.strictEqual(info.telegram, false);
      assert(!info.appLink.includes('t.me'));
      assert.strictEqual((await api('GET', '/api/health')).body.telegram.enabled, false);
      // «Поделиться контактом» is a Telegram feature: not offered and closed
      const contact = await api('POST', `/api/chat/${projectA.slug}/contact`, tokenClient, { response: 'x' });
      assert.strictEqual(contact.status, 403);
      assert.strictEqual(contact.body.code, 'TELEGRAM_DISABLED');
      const lead = await chatService.leadForUser(projectA, clientUser.id);
      const tools = await chatService.chatTools(projectA, lead, [{ sender: 'ai', text: 'Оставьте, пожалуйста, ваш номер телефона' }]);
      assert.strictEqual(tools.contact, false);
    } finally {
      config.telegramEnabled = saved;
    }
    // With Telegram on, everything is as before
    assert(telegramBot.miniAppLink('S_support').startsWith('https://t.me/'));
    // The app does not load Telegram's script and says nothing about Telegram to people
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const index = read('index.html');
    assert(index.includes('window.SF_TELEGRAM_ENABLED = false;'), 'Switched off in the app');
    assert(!/^\s*<script src="https:\/\/telegram\.org/m.test(index), 'Telegram script is not loaded by default');
    const screens = ['js/screens/chats.js', 'js/screens/groups.js', 'js/screens/community.js', 'js/screens/office.js', 'js/screens/buddy.js', 'js/screens/funnels.js', 'js/screens/profile.js'];
    for (const f of screens) {
      const src = read(f);
      for (const phrase of ['Откройте приложение в Telegram', 'после входа через Telegram', 'для Telegram в настройках', 'и в Telegram', 'сообщение в Telegram', 'Instagram, Telegram']) {
        assert(!src.includes(phrase), `${f}: «${phrase}»`);
      }
    }
    // techsmartflow.com and the legal documents
    for (const f of ['landing/public/index.html', 'landing/public/ru/index.html']) {
      const html = read(f);
      assert(!html.includes('t.me/'), `${f}: no t.me links`);
      assert(!html.includes('Telegram'), `${f}: no Telegram`);
    }
    for (const f of ['legal/terms.md', 'legal/dpa.md']) assert(!read(f).includes('Telegram'), f);
    const privacy = read('legal/privacy.md');
    assert(privacy.includes('version: v1.2'));
    assert.strictEqual(privacy.split('\n').filter(l => l.includes('Telegram')).length, 1, 'Only the paragraph that Smartflow no longer uses Telegram');
    assert(read('legal/terms.md').includes('Prices for checkout through Smartflow are in US dollars'));
  });

  await test('113. Проверка оплат по шагам: версия API Whop, $ на карточке, отмена подписки, налог и невидимые удержания без ложной тревоги, продукт на режим', async () => {
    assert(shop3a, 'test 103 made the funnel');
    const w = await whopSetup();
    const savedAdmins = require('../server/config').adminUsers;
    const headers = [];
    const fetchBefore = global.fetch;
    global.fetch = async (url, options = {}) => {
      if (String(url).startsWith('https://sandbox-api.whop.com/') || String(url).startsWith('https://api.whop.com/')) headers.push(options.headers || {});
      if (String(url).startsWith('https://api.whop.com/')) return fetchBefore(String(url).replace('https://api.whop.com/', 'https://sandbox-api.whop.com/'), options);
      if (/\/memberships\/[^/]+\/cancel$/.test(String(url))) {
        w.calls.push({ method: options.method, path: String(url).replace(/^.*\/api\/v1/, ''), body: JSON.parse(options.body) });
        return new Response(JSON.stringify({ id: 'mem', status: 'active' }), { status: 200 });
      }
      return fetchBefore(url, options);
    };
    try {
      const ex3 = await tokenFor({ id: 1060001, first_name: 'Третий', last_name: 'Эксперт' });
      const ex3Id = authService.verifySessionToken(ex3).userId;
      // The card in the catalogue shows the real price in dollars, whatever the author typed
      await db.run(`UPDATE ready_funnels SET price_label = '15 000 ₸' WHERE id = ?`, [shop3a.funnelId]);
      const page = (await api('GET', `/api/ready-funnels/${shop3a.funnelId}`, ex3)).body.funnel;
      assert.strictEqual(page.priceLabel, '$29 / мес');

      const start = await api('POST', `/api/ready-funnels/${shop3a.funnelId}/checkout`, ex3);
      assert.strictEqual(start.status, 201);
      assert(headers.length && headers.every(h => h['Api-Version-Date'] === '2026-11-13-1'), 'Every request to Whop names the API version');

      // Whop added a tax on top ($31.90): the fee is still checked against the price → no false alarm
      w.state.fees.pay_6_1 = appFee('0.29');
      await whopHook('payment.succeeded', { id: 'pay_6_1', status: 'paid', billing_reason: 'subscription_create', total: { amount: '31.90', decimals: 2 }, membership_id: 'mem_6', metadata: { smartflow_order: start.body.orderId } }, 'msg_6_1');
      w.state.fees.pay_6_2 = appFee('0.29');
      await whopHook('payment.succeeded', { id: 'pay_6_2', status: 'paid', billing_reason: 'subscription_cycle', total: { amount: '31.90', decimals: 2 }, membership_id: 'mem_6' }, 'msg_6_2');
      // The fees cannot be seen at all (an empty list): unknown, not «no fee»
      await whopHook('payment.succeeded', { id: 'pay_6_3', status: 'paid', billing_reason: 'subscription_cycle', total: { amount: '29.00', decimals: 2 }, membership_id: 'mem_6' }, 'msg_6_3');
      const unknown = await db.get(`SELECT application_fee_minor FROM payment_charges WHERE provider_payment_id = 'pay_6_3'`);
      assert.strictEqual(unknown.application_fee_minor, null);
      const owner = await tokenFor({ id: 1060009, first_name: 'Владелица', last_name: 'Аудит' });
      require('../server/config').adminUsers = ['1060009'];
      const noFee = await require('../server/services/payments/events').renewalsWithoutFee();
      assert.strictEqual(noFee, 1, 'Only the one from test 104 (fee really missing); tax and unknown fees are not alarms');

      // The expert cancels the subscription: no more renewals, the template works to the end of the month
      const p = (await api('GET', `/api/ready-funnels/${shop3a.funnelId}`, ex3)).body.funnel.myPurchase;
      assert.strictEqual(p.subscriptionCanceled, false);
      const other = await tokenFor({ id: 1060002, first_name: 'Чужой', last_name: 'Человек' });
      assert.strictEqual((await api('POST', `/api/ready-funnels/purchases/${p.id}/cancel-subscription`, other)).status, 404, 'Not someone else’s');
      const res = await api('POST', `/api/ready-funnels/purchases/${p.id}/cancel-subscription`, ex3);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const cancel = w.calls.find(c => c.path === '/memberships/mem_6/cancel');
      assert.strictEqual(cancel.body.cancel_at_period_end, true, 'Access stays to the end of the paid month');
      const after = (await api('GET', `/api/ready-funnels/${shop3a.funnelId}`, ex3)).body.funnel.myPurchase;
      assert.strictEqual(after.subscriptionCanceled, true);
      assert.strictEqual(after.status, 'active');
      assert.strictEqual((await db.get('SELECT status FROM funnel_purchases WHERE id = ?', [p.id])).status, 'active');

      // Real Whop instead of the sandbox: the sandbox product is not reused — a new one is made
      w.config.payments.whop = { ...w.config.payments.whop, env: 'production', apiBase: 'https://api.whop.com/api/v1' };
      await db.run(`INSERT INTO payment_accounts (id, user_id, provider, provider_env, provider_account_id, status) VALUES ('pac_3a_mk_prod', ?, 'whop', 'production', 'biz_mk_real', 'ready')`, [shop3a.mkId]);
      const before = w.state.products;
      const ex4 = await tokenFor({ id: 1060003, first_name: 'Четвёртый', last_name: 'Эксперт' });
      assert.strictEqual((await api('POST', `/api/ready-funnels/${shop3a.funnelId}/checkout`, ex4)).status, 201);
      assert.strictEqual(w.state.products, before + 1);
      assert.strictEqual((await db.get('SELECT whop_product_id FROM ready_funnels WHERE id = ?', [shop3a.funnelId])).whop_product_id, `production:biz_mk_real:prod_${before + 1}`);
      void ex3Id;
    } finally {
      require('../server/config').adminUsers = savedAdmins;
      global.fetch = fetchBefore;
      w.restore();
    }
  });

  await test('114. Часовой пояс: приложение сообщает его с каждым запросом, летнее время учитывается, неизвестен — Нью-Йорк', async () => {
    const tz = require('../server/services/tz-service');
    const config = require('../server/config');
    const broadcastService = require('../server/services/broadcast-service');
    // Summer and winter time are counted by the zone name
    assert.strictEqual(tz.offsetAt('America/New_York', new Date('2026-01-15T12:00:00Z')), -300);
    assert.strictEqual(tz.offsetAt('America/New_York', new Date('2026-07-01T12:00:00Z')), -240);
    assert.strictEqual(tz.offsetAt('Asia/Tashkent', new Date('2026-07-01T12:00:00Z')), 300);
    assert.strictEqual(tz.offsetAt('Mars/Base'), null);
    assert.strictEqual(tz.validName('Europe/Moscow; DROP TABLE users'), false);

    const token = await tokenFor({ id: 1140001, first_name: 'Клиент', last_name: 'Пояс' });
    const userId = authService.verifySessionToken(token).userId;
    const call = (headers) => fetch(baseUrl + '/api/me/pulse', { headers: { Authorization: `Bearer ${token}`, ...headers } });
    // Any screen — the device's zone is remembered (before, only Buddy and booking a meeting did it)
    assert.strictEqual((await call({ 'X-Time-Zone': 'America/Chicago', 'X-Tz-Offset': '-300' })).status, 200);
    await new Promise(r => setTimeout(r, 50));
    let row = await db.get('SELECT tz_name, tz_offset_minutes FROM users WHERE id = ?', [userId]);
    assert.strictEqual(row.tz_name, 'America/Chicago');
    assert.strictEqual(Number(row.tz_offset_minutes), tz.offsetAt('America/Chicago'));
    // A broken name is ignored; the zone stays
    await call({ 'X-Time-Zone': 'not a zone', 'X-Tz-Offset': '9999' });
    await new Promise(r => setTimeout(r, 50));
    row = await db.get('SELECT tz_name FROM users WHERE id = ?', [userId]);
    assert.strictEqual(row.tz_name, 'America/Chicago');
    // The browser may send the headers (CORS)
    const pre = await fetch(baseUrl + '/api/me/pulse', { method: 'OPTIONS', headers: { Origin: 'https://app.techsmartflow.com', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,x-time-zone,x-tz-offset' } });
    assert(/x-time-zone/i.test(pre.headers.get('access-control-allow-headers') || ''), 'Allowed from the app');

    // Broadcasts and «Клиент замолчал»: the client's own hour, with summer time
    await db.run(`UPDATE users SET tz_name = 'America/New_York' WHERE id = ?`, [userId]);
    tz.forget(userId);
    assert.strictEqual(await broadcastService.localHour({ external_client_id: userId }, new Date('2026-07-01T13:00:00Z')), 9, 'Summer: UTC−4');
    assert.strictEqual(await broadcastService.localHour({ external_client_id: userId }, new Date('2026-01-15T13:00:00Z')), 8, 'Winter: UTC−5');
    // Unknown zone — New York (the main market), unless DEFAULT_TZ_OFFSET_MINUTES is set
    const saved = config.defaultTzOffset;
    try {
      config.defaultTzOffset = null;
      assert.strictEqual(await broadcastService.localHour({ external_client_id: 'tg_someone' }, new Date('2026-07-01T13:00:00Z')), 9);
      config.defaultTzOffset = 180;
      assert.strictEqual(await broadcastService.localHour({ external_client_id: 'tg_someone' }, new Date('2026-07-01T13:00:00Z')), 16);
    } finally {
      config.defaultTzOffset = saved;
    }
  });

  // ---------------- Живой лендинг, шаг 3: экран клиента (js/screens/landing.js) ----------------
  // Разметка собирается чистыми функциями — проверяем без браузера; в браузере — npm run test:landing (критерии 17–25)
  await test('121. Лендинг для клиента: адрес /l/<slug>, окошко перед блоком, трек, шторка, всё по-английски; ссылка L_ и вход несут гостя', async () => {
    const vm = require('vm');
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const box = { SF: {}, document: { documentElement: {} }, location: { search: '', pathname: '/' }, history: { replaceState() {} },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, confirm() {}, prompt() {}, alert() {}, URLSearchParams };
    box.window = box;
    vm.createContext(box);
    vm.runInContext(read('js/i18n.js'), box);
    vm.runInContext(read('js/screens/landing.js'), box);
    const L = box.SF.landing;
    // Адрес: /l/<slug> и ?startapp=L_<slug>; чужое — не лендинг
    assert.strictEqual(L.slugFromLocation({ pathname: '/l/Anna-Food', search: '' }), 'anna-food');
    assert.strictEqual(L.slugFromLocation({ pathname: '/', search: '?startapp=L_anna-food' }), 'anna-food');
    assert.strictEqual(L.slugFromLocation({ pathname: '/l/../etc', search: '' }), null);
    assert.strictEqual(L.slugFromLocation({ pathname: '/', search: '?startapp=anna-food' }), null);
    assert.strictEqual(L.slugFromLocation({ pathname: '/l/a/b', search: '' }), null);

    const q = { text: 'Сколько времени?', options: [{ label: '10 минут', answer: 'Подойдёт «Сама».', go: 'pricing', goLabel: 'Смотреть: цены ↓' }, { label: 'Полчаса', answer: 'Лучше с Анной.', go: null, goLabel: '' }] };
    const st = L.newState('anna-food');
    st.status = 'ok';
    st.page = {
      slug: 'anna-food', chips: ['Подобрать под меня', 'Сколько стоит?'],
      expert: { name: 'Анна Ким', roleTitle: 'ИИ-помощница Анны' }, cta: { kind: 'book', label: 'Записаться на разбор' },
      blocks: [
        { id: 'hero', type: 'hero', name: 'Начало', fields: { title: 'Есть спокойно <b>' }, question: q },
        { id: 'pricing', type: 'pricing', name: 'Цены', fields: { title: 'Формат' }, products: [{ id: 'pricing:0', name: 'Сама', price: '$49', points: [] }], question: null },
        { id: 'book', type: 'book', name: 'Запись', fields: { title: 'Разбор' }, question: q }
      ]
    };
    // Окошки с сервера: вопрос клиента, его выбор кнопкой и последний ответ; без ответа — ждёт входа
    st.windows = L.windowsFromMe({ windows: [
      { id: 'w_1', blockId: 'pricing', messages: [{ from: 'client', text: 'Сколько стоит?' }, { from: 'ai', text: 'Есть два формата.' }, { from: 'client', text: 'Сама' }, { from: 'ai', text: '$49 за 4 недели.' }] },
      { id: 'w_2', blockId: 'hero', messages: [{ from: 'client', text: 'А скидки?' }] }
    ] });
    assert.deepStrictEqual(st.windows.map(w => [w.id, w.question, w.picked.join(), w.answer, w.unanswered]),
      [['w_1', 'Сколько стоит?', 'Сама', '$49 за 4 недели.', false], ['w_2', 'А скидки?', '', '', true]]);
    st.answers.hero = 0;
    const html = L.html.feed(st);
    const order = [...html.matchAll(/data-(win|block|q)="([^"]+)"/g)].map(m => `${m[1]}:${m[2]}`);
    assert.deepStrictEqual(order, ['win:w_2', 'block:hero', 'q:hero', 'win:w_1', 'block:pricing', 'block:book'],
      'Окошко — перед своим блоком, следующий блок за ним; у «Запись» вопроса нет, блок без вопроса — без карточки');
    assert(html.includes('Есть спокойно &lt;b&gt;') && !html.includes('<b>Есть'), 'Текст эксперта экранирован');
    assert(/lp-opt on[^>]*aria-pressed="true"/.test(html), 'Выбранный вариант подсвечен');
    assert(html.includes('Подойдёт «Сама».') && html.includes('Смотреть: цены ↓'), 'Ответ эксперта и кнопка действия — сразу, без сервера');
    assert(html.includes('ИИ-помощница Анны</span> · вопрос вам'), 'Клиент видит, что вопрос задаёт ИИ');
    // Трек: номер, название, точки над частями с окошками, «✦ Под вас · K»
    st.current = 1;
    const track = L.html.track(st);
    assert(track.includes('2 из 3') && track.includes('>Цены<'));
    assert.strictEqual((track.match(/lp-track-dot/g) || []).length, 2);
    assert(track.includes('Под вас · 2'));
    assert(/lp-track-part done/.test(track) && /lp-track-part now/.test(track));
    // Шторка входа: число действий на странице; без них — другой текст; кнопки Telegram нет
    st.sheet = { from: 'header' };
    const sheet = L.html.sheet(st);
    assert(sheet.includes('Все ваши вопросы и ответы со страницы (4) перейдут в раздел «Чаты». Там же придёт ответ Анна Ким.'), sheet);
    assert(!/Telegram/.test(sheet));
    const empty = L.newState('x');
    empty.page = st.page;
    empty.sheet = { from: 'header' };
    assert(L.html.sheet(empty).includes('Переписка с помощницей и ответы Анна Ким будут в разделе «Чаты».'));
    // «Вы остановились»: стрелка в сторону места, число мест
    st.places = [{ top: 100, name: 'Начало' }, { top: 900, name: 'Цены' }];
    assert(L.html.back(st, 2000).includes('«Цены»') && L.html.back(st, 2000).includes('↑') && L.html.back(st, 2000).includes('lp-back-count">2'));
    assert(L.html.back(st, 10).includes('↓'));
    // Заданные подсказки исчезают
    st.used.add('Сколько стоит?');
    assert(!L.html.chips(st).includes('Сколько стоит?') && L.html.chips(st).includes('Подобрать под меня'));

    // Все строки экрана — в словаре: по-английски не остаётся русских слов (кроме текстов эксперта и имён)
    box.SF.setLang('en');
    const src = read('js/screens/landing.js').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    const phrases = new Set();
    for (const m of src.matchAll(/>([^<>`${}\n]*[А-Яа-яЁё][^<>`${}\n]*)</g)) phrases.add(m[1].trim());
    for (const m of src.matchAll(/(?:placeholder|aria-label|text|title)(?:="|: ')([^"'$]*[А-Яа-яЁё][^"'$]*)["']/g)) phrases.add(m[1].trim());
    const left = [...phrases].filter(t => t && box.SF.t(t) === t);
    assert.deepStrictEqual(left, [], 'Нет перевода');
    for (const t of ['Начало', 'Почему так', 'Программа', 'Что внутри', 'Отзывы', 'Цены', 'Вопросы', 'Запись', 'Сколько стоит?', 'Как это проходит?', 'Есть отзывы?', 'А если я брошу?',
      'Подобрать под меня', 'Записаться ↓', 'Написать вопрос', landingService.NO_ANSWER_TEXT, 'Цена по запросу', 'Перенесено со страницы', 'Вернуться на страницу']) {
      assert.notStrictEqual(box.SF.t(t), t, `Нет перевода: ${t}`);
    }
    assert.strictEqual(box.SF.t('3 из 9'), '3 of 9');
    assert.strictEqual(box.SF.t('Смотреть: цены ↓'), 'See: prices ↓');
    assert.strictEqual(box.SF.t('О Анна'), 'About Анна');

    // Подключение: страница отдельная (без меню), адрес /l/ берёт файлы от корня, L_ в ссылках, вход несёт пропуск гостя
    const index = read('index.html');
    assert(/<script src="js\/screens\/landing\.js"><\/script>/.test(index));
    assert(index.indexOf("document.write('<base href=\"/\">')") > 0 && index.indexOf('<base') < index.indexOf('manifest.webmanifest'), 'base — до первого файла');
    const appJs = read('js/app.js');
    assert(/param\.startsWith\('L_'\)/.test(appJs) && /SF\.landing && SF\.landing\.active\) return;/.test(appJs));
    const client = read('js/api-client.js');
    assert.strictEqual((client.match(/guestToken: guestTokenNow\(\)/g) || []).length, 3, 'Все три входа переносят гостя');
    assert(/localStorage\.removeItem\(GUEST_KEY\)/.test(client), 'После входа пропуск гостя убран');
    assert(/onSessionExpiredCallback && !ownToken/.test(client), '401 гостя не выкидывает из приложения');
    // Сервер отдаёт приложение по адресу лендинга (на Cloudflare — так же, single-page-application)
    const res = await fetch(`${baseUrl}/l/${landSeller.slug}`);
    assert.strictEqual(res.status, 200);
    assert(/<div id="app-root"/.test(await res.text()));
  });

  // ---------------- Живой лендинг, шаг 4: редактор в Офисе (критерии 12–14) ----------------
  const savedFeatures = config.features;
  config.features = ['live-landing:all'];
  const editSeller = await makeSeller('Редактор лендинга');
  const ownerTok = landExpert.token;
  const editUrl = (id, tail = '') => `/api/projects/${id}/landing${tail}`;

  await test('122. Редактор лендинга: владелец правит, помощник только смотрит, чужой — 403; длины и 12 блоков проверяются; без флага — закрыто', async () => {
    // Без флага live-landing — закрыто
    config.features = [];
    const off = await api('GET', editUrl(editSeller.id), ownerTok);
    assert.strictEqual(off.status, 403);
    assert.strictEqual(off.body.code, 'FEATURE_OFF');
    config.features = ['live-landing:all'];
    // Пустой лендинг
    let r = await api('GET', editUrl(editSeller.id), ownerTok);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.page, null);
    assert.strictEqual(r.body.canEdit, true);
    assert(r.body.link.endsWith(`/l/${editSeller.slug}`));
    // Сохранить
    const blocks = [
      { type: 'hero', fields: { title: 'Есть спокойно' } },
      { type: 'why', fields: { title: 'Почему', text: 'Привычки' } },
      { type: 'why', fields: { title: 'Ещё почему', text: 'Сон' } },
      { type: 'book', fields: { title: 'Запись' } }
    ];
    r = await api('PUT', editUrl(editSeller.id), ownerTok, { blocks, chips: ['Сколько стоит?'] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.page.blocks.map(b => b.id), ['hero', 'why', 'why-2', 'book']);
    assert.deepStrictEqual(r.body.page.chips, ['Сколько стоит?']);
    assert.strictEqual(r.body.page.status, 'draft');
    // id блока постоянный: переставили — «why-2» остался «why-2» (окошки клиентов не теряются)
    const swapped = r.body.page.blocks.map(b => ({ id: b.id, type: b.type, fields: b.fields }));
    [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
    r = await api('PUT', editUrl(editSeller.id), ownerTok, { blocks: swapped });
    assert.deepStrictEqual(r.body.page.blocks.map(b => b.id), ['hero', 'why-2', 'why', 'book']);
    assert.strictEqual(r.body.page.blocks[1].fields.title, 'Ещё почему');
    // Длины и число блоков
    const long = await api('PUT', editUrl(editSeller.id), ownerTok, { blocks: [{ type: 'hero', fields: { title: 'Я'.repeat(71) } }] });
    assert.strictEqual(long.status, 400);
    assert.strictEqual(long.body.code, 'TOO_LONG');
    assert(/Начало.*заголовок.*70/.test(long.body.message), long.body.message);
    const longAnswer = await api('PUT', editUrl(editSeller.id), ownerTok, { blocks: [{ type: 'hero', fields: { title: 'Ок' }, question: { text: 'Что?', options: [{ label: 'Да', answer: 'Я'.repeat(301) }] } }] });
    assert.strictEqual(longAnswer.body.code, 'TOO_LONG');
    const many = await api('PUT', editUrl(editSeller.id), ownerTok, { blocks: Array.from({ length: 13 }, () => ({ type: 'why' })) });
    assert.strictEqual(many.status, 400);
    assert.strictEqual(many.body.code, 'TOO_MANY_BLOCKS');
    // Чужой — 403
    const stranger = await landingLogin('landing.stranger@example.com');
    assert.strictEqual((await api('GET', editUrl(editSeller.id), stranger.token)).status, 403);
    assert.strictEqual((await api('PUT', editUrl(editSeller.id), stranger.token, { blocks })).status, 403);
    // Помощник: видит, но не правит, не публикует и не видит цифры
    const helper = await landingLogin('landing.helper@example.com');
    const code = (await db.get('SELECT support_code FROM users WHERE id = ?', [helper.user.id])).support_code;
    await require('../server/services/business-service').addAssistant(landExpert.user.id, code, editSeller.business_id);
    const seen = await api('GET', editUrl(editSeller.id), helper.token);
    assert.strictEqual(seen.status, 200);
    assert.strictEqual(seen.body.canEdit, false);
    assert.strictEqual(seen.body.role, 'assistant');
    for (const [method, tail, body] of [['PUT', '', { blocks }], ['POST', '/publish', {}], ['POST', '/draft', {}], ['GET', '/stats?days=7', null]]) {
      const res = await api(method, editUrl(editSeller.id, tail), helper.token, body || undefined);
      assert.strictEqual(res.status, 403, `${method} ${tail}`);
    }
    // Публикация: без заголовка «Начало» нельзя; с ним — страница открывается клиентам
    await api('PUT', editUrl(editSeller.id), ownerTok, { blocks: [{ type: 'hero', fields: { title: '' } }, { type: 'book' }] });
    const noHero = await api('POST', editUrl(editSeller.id, '/publish'), ownerTok);
    assert.strictEqual(noHero.body.code, 'HERO_EMPTY');
    assert.strictEqual((await api('GET', `/api/landing/${editSeller.slug}`)).body.code, 'LANDING_NOT_PUBLISHED');
    await api('PUT', editUrl(editSeller.id), ownerTok, { blocks });
    const pub = await api('POST', editUrl(editSeller.id, '/publish'), ownerTok);
    assert.strictEqual(pub.body.page.status, 'published');
    assert.strictEqual((await api('GET', `/api/landing/${editSeller.slug}`)).status, 200);
    // Чего не хватает — красная точка: блок «Почему» без текста
    const miss = await api('PUT', editUrl(editSeller.id), ownerTok, { blocks: [...blocks.slice(0, 1), { type: 'why', fields: { title: 'Почему' } }, blocks[3]] });
    assert.deepStrictEqual(miss.body.page.blocks.find(b => b.type === 'why').missing, ['Текст']);
    const unpub = await api('POST', editUrl(editSeller.id, '/unpublish'), ownerTok);
    assert.strictEqual(unpub.body.page.status, 'draft');
  });

  await test('123. Черновик лендинга без ключа OpenAI: из карточки, профиля, «Вопросов и ответов» и продуктов — без выдуманных отзывов и цен; повторно не перезаписывает', async () => {
    const seller = await makeSeller('Черновик из карточки');
    await db.run(`UPDATE projects SET offer = 'Питание без срывов за 4 недели', description = 'Разберём ваш день', price_label = '$49', faq = ? WHERE id = ?`,
      [JSON.stringify([{ q: 'Можно вернуть деньги?', a: 'Да, 7 дней.' }]), seller.id]);
    const r = await api('POST', editUrl(seller.id, '/draft'), ownerTok);
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const page = r.body.page;
    assert.strictEqual(page.status, 'draft', 'Черновик не публикуется');
    assert.deepStrictEqual(page.blocks.map(b => b.type), ['hero', 'why', 'program', 'inside', 'about', 'reviews', 'pricing', 'faq', 'book']);
    const by = (t) => page.blocks.find(b => b.type === t);
    assert.strictEqual(by('hero').fields.title, 'Питание без срывов за 4 недели');
    assert.strictEqual(by('hero').fields.subtitle, 'Разберём ваш день');
    assert.deepStrictEqual(by('pricing').fields.items, [{ name: 'Черновик из карточки', price: '$49', points: [] }], 'Цена — только введённая экспертом');
    assert(by('reviews').missing.length, 'Отзывов нет — блок помечен, ничего не выдумано');
    assert.strictEqual(JSON.stringify(by('reviews').fields), JSON.stringify({ title: '' }));
    assert.deepStrictEqual(by('why').missing, ['Заголовок', 'Текст'], 'Чего нет в карточке — пустое поле с точкой');
    assert.deepStrictEqual(by('faq').missing, [], 'FAQ из карточки');
    assert(by('faq').question.options.length >= 2);
    assert.strictEqual(by('pricing').question.options[0].label, 'Черновик из карточки');
    const again = await api('POST', editUrl(seller.id, '/draft'), ownerTok);
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.body.code, 'PAGE_EXISTS');

    // С ИИ: тексты блоков от ИИ, но цены, отзывы и регалия под фото — только введённые экспертом
    const aiSeller = await makeSeller('Черновик с ИИ');
    await db.run(`UPDATE projects SET offer = 'Оффер эксперта', price_label = '$99' WHERE id = ?`, [aiSeller.id]);
    const originalKey = config.openaiApiKey;
    const realFetch = global.fetch;
    config.openaiApiKey = 'sk-test-not-real';
    global.fetch = async (url, options) => {
      if (!String(url).includes('openai.com')) return realFetch(url, options);
      const blocks = [
        { type: 'hero', fields: { badge: 'Новинка', title: 'Заголовок от ИИ', subtitle: 'Подзаголовок', credential: 'Выдуманная регалия' }, question: { text: 'Что главное?', options: [{ label: 'А', answer: 'Ответ А', go: 'why' }, { label: 'Б', answer: 'Ответ Б', go: 'book' }] } },
        { type: 'why', fields: { title: 'Почему', text: 'Потому что', items: [{ title: 'Раз', text: 'два' }] } },
        { type: 'pricing', fields: { title: 'Цены', items: [{ name: 'Выдумка', price: '$1', points: [] }] } },
        { type: 'reviews', fields: { title: 'Отзывы' }, reviews: [{ text: 'Выдуманный отзыв' }] }
      ];
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ blocks }) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      const ai = await api('POST', editUrl(aiSeller.id, '/draft'), ownerTok);
      assert.strictEqual(ai.status, 201, JSON.stringify(ai.body));
      const get = (t) => ai.body.page.blocks.find(x => x.type === t);
      assert.strictEqual(get('hero').fields.title, 'Заголовок от ИИ');
      assert.strictEqual(get('hero').fields.credential, '', 'Регалию ИИ не пишет');
      assert.strictEqual(get('hero').question.options.length, 2);
      assert.strictEqual(get('why').fields.text, 'Потому что');
      assert.deepStrictEqual(get('pricing').fields.items, [{ name: 'Черновик с ИИ', price: '$99', points: [] }], 'Цены — только эксперта');
      assert(!JSON.stringify(ai.body.page).includes('Выдуманный отзыв') && !JSON.stringify(ai.body.page).includes('Выдумка'));
    } finally {
      config.openaiApiKey = originalKey;
      global.fetch = realFetch;
    }
  });

  await test('124. «Посмотреть как клиент» не попадает в цифры; цифры: открыли, ответили, спросили, перешли в чат, «Записаться», где уходят; шаблон — блоки задаёт автор', async () => {
    const seller = await makeSeller('Цифры лендинга');
    await db.run(`UPDATE projects SET faq = ? WHERE id = ?`, [JSON.stringify([{ q: 'Можно вернуть деньги?', a: 'Да, 7 дней.' }]), seller.id]);
    const q = { text: 'Что главное?', options: [{ label: 'Срывы', answer: 'Понятно.' }, { label: 'Вес', answer: 'Ясно.' }] };
    await api('PUT', editUrl(seller.id), ownerTok, { blocks: [
      { type: 'hero', fields: { title: 'Есть спокойно' }, question: q },
      { type: 'why', fields: { title: 'Почему', text: 'Привычки' }, question: q },
      { type: 'faq', fields: {} },
      { type: 'book', fields: {} }
    ] });
    await api('POST', editUrl(seller.id, '/publish'), ownerTok);
    // Эксперт смотрит как клиент: открыл, ответил, спросил, нажал «Записаться» — ничего не считается
    await api('POST', `/api/landing/${seller.slug}/view`, ownerTok, {});
    await api('POST', `/api/landing/${seller.slug}/answer`, ownerTok, { blockId: 'hero', option: 0 });
    await api('POST', `/api/landing/${seller.slug}/ask`, ownerTok, { text: 'Можно вернуть деньги?', currentBlockId: 'hero' });
    await api('POST', `/api/landing/${seller.slug}/view`, ownerTok, { blockIndex: 3 });
    await api('POST', `/api/landing/${seller.slug}/cta`, ownerTok, {});
    const self = await db.get('SELECT entry FROM clients WHERE project_id = ? AND external_client_id = ?', [seller.id, landExpert.user.id]);
    assert.strictEqual(self.entry, 'self', 'Проверочная переписка');
    const page = await api('GET', `/api/landing/${seller.slug}`, ownerTok);
    assert.strictEqual(page.body.isTeam, true, 'Страница знает, что это проверка');
    let st = await api('GET', editUrl(seller.id, '/stats?days=7'), ownerTok);
    assert.strictEqual(st.status, 200);
    assert.deepStrictEqual([st.body.opened, st.body.answered, st.body.asked, st.body.toChat, st.body.ctaClicks], [0, 0, 0, 0, 0]);
    assert(st.body.reach.every(x => x.people === 0));
    // Настоящие люди: читатель без пропуска, гость (ответил, спросил, дошёл до 2-го блока), вошедший, написавший в чат
    await api('POST', `/api/landing/${seller.slug}/view`, null, {});
    const g = await newGuest();
    await api('POST', `/api/landing/${seller.slug}/view`, g.token, {});
    await api('POST', `/api/landing/${seller.slug}/answer`, g.token, { blockId: 'hero', option: 1 });
    await api('POST', `/api/landing/${seller.slug}/ask`, g.token, { text: 'Можно вернуть деньги?', currentBlockId: 'why' });
    await api('POST', `/api/landing/${seller.slug}/view`, g.token, { blockIndex: 1 });
    const buyer = await landingLogin('landing.stats@example.com', g.token);
    await api('POST', `/api/chat/${seller.slug}/messages`, buyer.token, { text: 'Хочу записаться' });
    await api('POST', `/api/landing/${seller.slug}/cta`, null, {});
    st = await api('GET', editUrl(seller.id, '/stats?days=30'), ownerTok);
    assert.strictEqual(st.body.opened, 2, 'Открытия — и без пропуска');
    assert.strictEqual(st.body.answered, 1);
    assert.strictEqual(st.body.asked, 1);
    assert.strictEqual(st.body.toChat, 1, 'Вошёл и написал в чат');
    assert.strictEqual(st.body.ctaClicks, 1);
    assert.deepStrictEqual(st.body.reach.map(x => [x.id, x.people]), [['hero', 1], ['why', 1], ['faq', 0], ['book', 0]]);
    // В «Клиентах» — пометка «с лендинга» и последний блок
    const clients = await api('GET', `/api/projects/${seller.id}/clients`, ownerTok);
    const lead = clients.body.find(c => c.external_client_id === buyer.user.id);
    assert.strictEqual(lead.entry, 'landing');
    assert.strictEqual(lead.landing_stop, 'Почему так');

    // Шаблон: лендинг продавца шаблона копируется при запуске; эксперт заполняет, но набор блоков не меняет
    await db.run(`INSERT INTO landing_pages (project_id, status, blocks, chips) VALUES ('tmp-none', 'draft', '[]', '[]')`).catch(() => {});
    const target = await makeSeller('Купленный шаблон');
    const copied = await require('../server/services/landing-editor').copyFromTemplate(seller.id, target.id, 'rf_test');
    assert.strictEqual(copied, true);
    let t = await api('GET', editUrl(target.id), ownerTok);
    assert.strictEqual(t.body.page.locked, true);
    assert.strictEqual(t.body.page.status, 'draft');
    const filled = t.body.page.blocks.map(b => ({ id: b.id, type: b.type, on: b.on, fields: b.type === 'hero' ? { title: 'Мой текст' } : b.fields, question: b.question }));
    t = await api('PUT', editUrl(target.id), ownerTok, { blocks: filled });
    assert.strictEqual(t.status, 200, 'Заполнить можно');
    assert.strictEqual(t.body.page.blocks[0].fields.title, 'Мой текст');
    for (const changed of [filled.slice(0, -2).concat(filled.slice(-1)), [filled[0], filled[2], filled[1], filled[3]], [...filled.slice(0, -1), { type: 'inside' }, filled[filled.length - 1]], filled.map(b => (b.type === 'why' ? { ...b, on: false } : b))]) {
      const res = await api('PUT', editUrl(target.id), ownerTok, { blocks: changed });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.code, 'STRUCTURE_LOCKED');
    }
    config.features = savedFeatures;
  });

  // ---------- Оплаты через Whop, шаг 3б: платное сообщество ----------
  let shop3b = null;
  await test('125. Платное сообщество через SmartFlow: цена в $, политика возврата, срок; страница оплаты на подаккаунте автора', async () => {
    const w = await whopSetup();
    try {
      const author = await tokenFor({ id: 1150001, first_name: 'Автор', last_name: 'Сообщества' });
      const authorId = authService.verifySessionToken(author).userId;
      const member = await tokenFor({ id: 1150002, first_name: 'Участник', last_name: 'Платный' });
      const prof = (await api('GET', '/api/me/profile', author)).body.user.profile;
      await api('PUT', '/api/me/profile', author, { ...prof, businessAgreedAt: new Date().toISOString() });
      const base = { name: 'Клуб по подписке', joinMode: 'paid', priceType: 'monthly', priceLabel: '' };
      const post = (body) => api('POST', '/api/communities', author, body);

      // No ready payouts: without the own link — no
      let res = await post({ ...base, priceAmount: '19', refundPolicy: '7 дней' });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, 'NO_PAYMENT_URL');
      await db.run(`INSERT INTO payment_accounts (id, user_id, provider, provider_env, provider_account_id, status) VALUES ('pac_3b_author', ?, 'whop', 'sandbox', 'biz_author_3b', 'ready')`, [authorId]);
      assert.strictEqual((await post({ ...base, priceAmount: '19' })).body.code, 'NO_REFUND_POLICY');
      assert.strictEqual((await post({ ...base, priceAmount: 'много', refundPolicy: '7 дней' })).body.code, 'BAD_PRICE');
      assert.strictEqual((await post({ ...base, priceType: 'once', priceAmount: '50', refundPolicy: '7 дней', accessDays: '0' })).body.code, 'BAD_DAYS');
      res = await post({ ...base, priceAmount: '19', refundPolicy: 'Возврат в течение 7 дней' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const monthlyId = res.body.communityId;
      res = await post({ ...base, name: 'Разовый курс', priceType: 'once', priceAmount: '50', refundPolicy: 'Без возврата после доступа', accessDays: '90' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const onceId = res.body.communityId;
      res = await post({ ...base, name: 'Навсегда', priceType: 'once', priceAmount: '30', refundPolicy: '3 дня' });
      const foreverId = res.body.communityId;

      // The buyer sees the payment window; the card shows the dollars
      let page = (await api('GET', `/api/communities/${monthlyId}`, member)).body;
      assert.strictEqual(page.priceLabel, '$19 / мес');
      assert.deepStrictEqual(page.online, { priceMinor: 1900, currency: 'usd', priceLabel: '$19 / мес', refundPolicy: 'Возврат в течение 7 дней', recurring: true, accessDays: null });
      page = (await api('GET', `/api/communities/${onceId}`, member)).body;
      assert.strictEqual(page.online.recurring, false);
      assert.strictEqual(page.online.accessDays, 90);
      assert.strictEqual((await api('GET', `/api/communities/${foreverId}`, member)).body.online.accessDays, null, 'No term — forever');
      // The owner's own view keeps the settings for editing
      const own = (await api('GET', `/api/communities/${onceId}`, author)).body;
      assert.strictEqual(own.priceMinor, 5000);
      assert.strictEqual(own.accessDays, 90);

      assert.strictEqual((await api('POST', `/api/communities/${monthlyId}/checkout`, author)).body.code, 'OWN');
      res = await api('POST', `/api/communities/${monthlyId}/checkout`, member);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const ch = w.calls.filter(c => c.path === '/checkout_configurations').pop();
      assert.strictEqual(ch.body.variant.account_id, 'biz_author_3b', 'Direct charge to the author');
      assert.strictEqual(ch.body.variant.billing_type, 'renewal');
      assert.strictEqual(ch.body.variant.initial_price, 19);
      assert.strictEqual(ch.body.variant.application_fee_amount, 0.19, 'SmartFlow 1%');
      const orderMonthly = res.body.orderId;
      res = await api('POST', `/api/communities/${onceId}/checkout`, member);
      const ch2 = w.calls.filter(c => c.path === '/checkout_configurations').pop();
      assert.strictEqual(ch2.body.variant.billing_type, 'one_time');
      assert.strictEqual(ch2.body.variant.billing_period, undefined);
      assert.strictEqual(Number((await db.get('SELECT access_days FROM payment_orders WHERE id = ?', [res.body.orderId])).access_days), 90);
      // Nothing is open before Whop says «paid»
      assert.strictEqual((await api('GET', `/api/communities/${monthlyId}`, member)).body.me.access, false);
      shop3b = { author, authorId, member, memberId: authService.verifySessionToken(member).userId, monthlyId, onceId, foreverId, orderMonthly, orderOnce: res.body.orderId };
    } finally {
      w.restore();
    }
  });

  await test('126. Сообщество: «оплачено» открывает доступ сам, разовый срок кончается, подписку можно отменить, возврат закрывает доступ', async () => {
    assert(shop3b, 'test 115 made the orders');
    const w = await whopSetup();
    try {
      const { member, memberId, authorId, monthlyId, onceId, foreverId, orderMonthly, orderOnce } = shop3b;
      w.state.fees.pay_3b_m = appFee('0.19');
      await whopHook('payment.succeeded', { id: 'pay_3b_m', status: 'paid', billing_reason: 'subscription_create', total: { amount: '19.00', decimals: 2 }, membership_id: 'mem_3b', metadata: { smartflow_order: orderMonthly } }, 'msg_3b_1');
      let page = (await api('GET', `/api/communities/${monthlyId}`, member)).body;
      assert.strictEqual(page.me.access, true, 'Inside without the author confirming');
      assert.strictEqual(page.me.online, true);
      assert.strictEqual(page.me.subscription, true);
      assert.strictEqual((await api('GET', `/api/communities/${monthlyId}/feed`, member)).status, 200);
      assert.strictEqual((await api('POST', `/api/communities/${monthlyId}/checkout`, member)).body.code, 'ALREADY');
      const toldAuthor = await db.get(`SELECT id FROM notifications WHERE user_id = ? AND text LIKE '%Новый участник оплатил%'`, [authorId]);
      assert(!toldAuthor, 'Communities notify on the phone only, not at Buddy');

      // One-time with a term: open, then the term ends
      w.state.fees.pay_3b_o = appFee('0.50');
      await whopHook('payment.succeeded', { id: 'pay_3b_o', status: 'paid', billing_reason: 'one_time', total: { amount: '50.00', decimals: 2 }, metadata: { smartflow_order: orderOnce } }, 'msg_3b_2');
      const toDate = require('../server/services/payments/checkout').toDate;
      let mOnce = await db.get('SELECT * FROM community_members WHERE community_id = ? AND user_id = ?', [onceId, memberId]);
      const days = (toDate(mOnce.paid_until) - Date.now()) / 86400000;
      assert(days > 89 && days < 91, `90 days (${days})`);
      assert.strictEqual((await api('GET', `/api/communities/${onceId}`, member)).body.me.access, true);
      await db.run(`UPDATE community_members SET paid_until = '2020-01-01 00:00:00' WHERE community_id = ? AND user_id = ?`, [onceId, memberId]);
      page = (await api('GET', `/api/communities/${onceId}`, member)).body;
      assert.strictEqual(page.me.access, false, 'The term is over');
      assert(page.online, 'Can pay again');

      // One-time without a term: forever
      const start = await api('POST', `/api/communities/${foreverId}/checkout`, member);
      w.state.fees.pay_3b_f = appFee('0.30');
      await whopHook('payment.succeeded', { id: 'pay_3b_f', status: 'paid', billing_reason: 'one_time', total: { amount: '30.00', decimals: 2 }, metadata: { smartflow_order: start.body.orderId } }, 'msg_3b_3');
      const mF = await db.get('SELECT paid_until FROM community_members WHERE community_id = ? AND user_id = ?', [foreverId, memberId]);
      assert.strictEqual(mF.paid_until, null);
      assert.strictEqual((await api('GET', `/api/communities/${foreverId}`, member)).body.me.access, true);

      // The member cancels the subscription: no renewals, access to the end of the month
      const fetchBefore = global.fetch;
      const cancels = [];
      global.fetch = async (url, options = {}) => {
        if (/\/memberships\/[^/]+\/cancel$/.test(String(url))) { cancels.push(JSON.parse(options.body)); return new Response('{}', { status: 200 }); }
        return fetchBefore(url, options);
      };
      try {
        const res = await api('POST', `/api/communities/${monthlyId}/cancel-subscription`, member);
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.me.subscriptionCanceled, true);
        assert.strictEqual(res.body.me.access, true);
        assert.strictEqual(cancels[0].cancel_at_period_end, true);
      } finally {
        global.fetch = fetchBefore;
      }

      // A full refund: access closes by itself
      w.state.payments.pay_3b_m = { id: 'pay_3b_m', refunded_amount: { amount: '19.00', decimals: 2 } };
      await whopHook('refund.updated', { id: 'rf_3b', status: 'succeeded', payment_id: 'pay_3b_m' }, 'msg_3b_4');
      const mM = await db.get('SELECT status, decline_reason FROM community_members WHERE community_id = ? AND user_id = ?', [monthlyId, memberId]);
      assert.strictEqual(mM.status, 'removed');
      assert(mM.decline_reason.includes('Возврат'));
      assert.strictEqual((await api('GET', `/api/communities/${monthlyId}`, member)).body.me.access, false);
    } finally {
      w.restore();
    }
  });

  // ---------------- Marketplace in the new look (step 2 of «Внедрение дизайна», mockups MK-Catalog / MK-States) ----------------
  // The real screen files run in a sandbox with small stand-ins for the store, the server and the flags
  function loadMarketplace({ features = ['design-v2', 'funnels'], remote = {}, failed = {}, funnels = null } = {}) {
    const vm = require('vm');
    const notified = [];
    const window = {
      document: { documentElement: { getAttribute: () => null, setAttribute() {}, removeAttribute() {} }, head: { appendChild() {} }, getElementById: () => null, createElement: () => ({}), addEventListener() {} },
      funnelStore: { data: { remote: { niches: { sections: [{ id: 'health', label: 'Здоровье и питание' }], niches: [{ id: 'n1', name: 'Нутрициология', section: 'health', experts: 2, templates: 2 }] }, ...remote } }, notify: () => notified.push(1) },
      smartFlowApi: { readyFunnels: { catalogue: async () => (funnels || { funnels: [] }) } }
    };
    const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
    window.SF = {
      screens: {}, actions: {}, esc, js: (v) => esc(String(v ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")),
      feature: (n) => features.includes(n), MASCOTS: { consultant: 'images/mascots/si-consultant.webp' },
      info: () => '<button class="info"></button>', emptyState: (m, t) => `<div class="old-empty">${t}</div>`, showToast() {},
      appLink: () => '', patch() {},
      data: {
        signedIn: () => true, loadError: (k) => failed[k] || null, invalidate() {}, marketplace() {}, niches() {},
        ensure: (key, fn) => Promise.resolve().then(fn)
      }
    };
    window.window = window;
    for (const file of ['design.js', 'niches.js', 'screens/marketplace.js', 'screens/funnels.js']) {
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'), window);
    }
    const state = (ui = {}) => ({ remote: window.funnelStore.data.remote, ui: { marketplaceSearch: '', ...ui }, office: { consultants: [] } });
    return { SF: window.SF, state, render: (route = {}, ui) => window.SF.screens.marketplace.render({ screen: 'list', ...route }, state(ui)) };
  }
  const sampleSellers = [
    { id: 'p1', slug: 's1', name: 'Анна', offer: 'Питание без срывов', priceMode: 'fixed', priceLabel: '25 000 ₸', niche: { id: 'n1', name: 'Нутрициология', section: 'health' }, reviews: { count: 3, average: 4.7 } },
    { id: 'p2', slug: 's2', name: '<b>Ерлан</b>', offer: 'Разбор бизнеса', priceMode: 'free', niche: null, reviews: null }
  ];

  await test('129. Маркетплейс в новом виде: вкладки, поиск, фильтры и плитки специалистов — те же данные', async () => {
    const m = loadMarketplace({ remote: { marketplace: sampleSellers } });
    const html = m.render();
    for (const cls of ['ds-tabs', 'ds-search', 'ds-chips', 'ds-tiles-grid', 'ds-tile']) assert.ok(html.includes(cls), cls);
    assert.ok(html.includes('aria-selected="true"') && html.includes('Специалисты') && html.includes('Шаблоны ИИ‑продавцов'));
    // Same data as before: price as the expert set it, the offer, the name; the rating only with reviews
    assert.ok(html.includes('25 000 ₸') && html.includes('Бесплатно') && html.includes('Питание без срывов'));
    assert.strictEqual((html.match(/ds-tile-rating/g) || []).length, 1, 'no invented rating');
    assert.ok(html.includes('4,7') && html.includes('(3)'));
    assert.ok(!html.includes('<b>Ерлан</b>') && html.includes('&lt;b&gt;Ерлан'), 'names are escaped');
    // Same actions: a tile opens the card, the search keeps what is typed
    const code = html.replace(/&#039;/g, "'");
    assert.ok(code.includes("SF.push('consultant', { id: 'p1' })") && html.includes('data-keep="market-search"') && html.includes('SF.actions.searchMarket(this.value)'));
    // The filter: the same keys, chips in the new look (chosen one pressed)
    assert.ok(html.includes("SF.patch({ sec: 'health', nic: '' })") && html.includes('ds-chip" aria-pressed="true"'));
    // Search filters on the phone, like before
    assert.ok(!m.render({}, { marketplaceSearch: 'разбор' }).includes('Питание без срывов'));
    // Without the flag: the old look, untouched
    const old = loadMarketplace({ features: ['funnels'], remote: { marketplace: sampleSellers } }).render();
    assert.ok(!old.includes('ds-tile') && old.includes('glass-card-3d'));
  });

  await test('128. Маркетплейс в новом виде: загрузка, пусто, ошибка — по правилу четырёх состояний', async () => {
    // Loading: the skeleton in the shape of tiles, not «Загружаю…»
    let html = loadMarketplace({ remote: { marketplace: null } }).render();
    assert.ok(html.includes('aria-busy="true"') && html.includes('ds-tiles-grid') && !html.includes('Загружаю'));
    // Error before anything loaded: human words + «Повторить» with the code, no endless skeleton
    html = loadMarketplace({ remote: { marketplace: null }, failed: { marketplace: { message: 'x', code: 'K7P2' } } }).render();
    assert.ok(html.includes('ds-error') && html.includes('Повторить') && html.includes('SF.actions.retryMarket()') && html.includes('K7P2'));
    assert.ok(!html.includes('aria-busy'));
    // Error after data was loaded: the tiles stay on the screen
    html = loadMarketplace({ remote: { marketplace: sampleSellers }, failed: { marketplace: { message: 'x' } } }).render();
    assert.ok(html.includes('ds-error') && html.includes('Показываем то, что загрузили раньше') && html.includes('Питание без срывов'));
    // Empty: one phrase and exactly one button, for each reason
    const oneButton = (h) => { const e = h.slice(h.indexOf('ds-empty')); return (e.match(/<button/g) || []).length === 1; };
    const cases = [
      [loadMarketplace({ remote: { marketplace: [] } }).render(), 'Витрина только открывается', 'Обновить'],
      [loadMarketplace({ remote: { marketplace: sampleSellers } }).render({}, { marketplaceSearch: 'нет такого' }), 'Ничего не нашли', 'Сбросить поиск'],
      [loadMarketplace({ remote: { marketplace: [sampleSellers[1]] } }).render({ sec: 'health' }), 'В этой нише пока никого', 'Все разделы']
    ];
    for (const [h, phrase, button] of cases) {
      assert.ok(h.includes('ds-empty') && h.includes(phrase) && h.includes(button), phrase);
      assert.ok(oneButton(h), `${phrase}: one button`);
    }
    // The phone remembers a failed load and forgets it after a good one (js/data.js)
    const vm = require('vm');
    let fail = true;
    const notes = [];
    const w = { SF: {}, funnelStore: { notify: () => notes.push(1), setRemote() {} }, smartFlowApi: { isSignedIn: () => true, getMarketplace: async () => { if (fail) { const e = new Error('Сервер долго не отвечает'); e.errorCode = 'AB12'; throw e; } return { consultants: [] }; } } };
    w.window = w;
    w.addEventListener = () => {};
    Object.assign(w, { document: { hidden: true, addEventListener() {} }, console: { warn() {}, log() {} }, setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, Date, Promise });
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/data.js'), 'utf8'), w);
    await w.SF.data.marketplace();
    assert.strictEqual(w.SF.data.loadError('marketplace').code, 'AB12');
    fail = false;
    w.SF.data.invalidate('marketplace');
    await w.SF.data.marketplace();
    assert.strictEqual(w.SF.data.loadError('marketplace'), null);
    assert.ok(notes.length >= 2, 'the screen is redrawn on both changes');
  });

  await test('127. Маркетплейс → «Шаблоны ИИ‑продавцов» в новом виде: строки как в MK-Catalog, только настоящие цифры', async () => {
    const funnels = { funnels: [
      { id: 'f1', title: 'Курс через урок', author: { name: 'Автор' }, niche: 'Нутрициология', nicheId: 'n1', nicheSection: 'health', steps: [{ title: 'a' }, { title: 'b' }, { title: 'c' }, { title: 'd' }, { title: 'e' }], priceLabel: '10%', priceTypeLabel: '% с продаж', results: { experts: 31, salesShare: 7 } },
      { id: 'f2', title: '<i>Новый</i>', author: { name: 'Автор 2' }, niche: '', steps: [{ title: 'a' }, { title: 'b' }, { title: 'c' }], priceLabel: 'Бесплатно', priceTypeLabel: '', results: { experts: 1, salesShare: null } },
      { id: 'f3', title: 'Без цифр', author: { name: 'Автор 3' }, steps: [{ title: 'a' }], priceLabel: '5 000 ₸', priceTypeLabel: 'разово', results: null }
    ] };
    const m = loadMarketplace({ funnels });
    assert.ok(m.render({ mtab: 'biz' }).includes('aria-busy="true"'), 'loading → skeleton');
    await m.SF.funnels.loadInline({});
    await new Promise(r => setTimeout(r, 0));
    const html = m.render({ mtab: 'biz' });
    for (const cls of ['ds-tabs', 'ds-search', 'ds-list', 'ds-item', 'ds-thumb']) assert.ok(html.includes(cls), cls);
    assert.ok(html.includes('5 шагов') && html.includes('3 шага') && html.includes('1 шаг<'));
    // Real numbers only: the share of buyers when the server sends it (from 30 clients), the number of experts
    assert.strictEqual((html.match(/% купили/g) || []).length, 1);
    assert.ok(html.includes('7% купили') && html.includes('Используют 31 эксперт') && html.includes('Используют 1 эксперт<'));
    assert.ok(!html.includes('мало данных') && !html.includes('★'), 'nothing invented');
    // Where the client buys is not stored yet: no red «sale» bar on the preview
    assert.ok(!html.includes('ds-thumb-sale'));
    assert.ok(html.replace(/&#039;/g, "'").includes("SF.push('office-funnel', { id: 'f1' })") && !html.includes('<i>Новый</i>'));
    // Filter by niche with the template keys, empty with one button
    const none = m.render({ mtab: 'biz', tnic: 'nope' });
    assert.ok(none.includes('Ничего не нашлось') && none.includes('Сбросить поиск'));
  });

  await test('132. События живого лендинга (утверждены владелицей 3 дек.): 8 названий, без имён и текстов; эксперт на своей странице не считается', async () => {
    const sent = [];
    const ana = require('../server/services/analytics-service');
    ana._setClientForTests({ capture: (e) => sent.push(e) });
    config.features = ['live-landing:all'];
    try {
      const seller = await makeSeller('События лендинга');
      await db.run(`UPDATE projects SET faq = ?, cta_kind = 'book' WHERE id = ?`, [JSON.stringify([{ q: 'Можно вернуть деньги?', a: 'Да, 7 дней.' }]), seller.id]);
      const q = { text: 'Что главное?', options: [{ label: 'Срывы', answer: 'Понятно.' }, { label: 'Вес', answer: 'Ясно.' }] };
      await landingService.savePage(seller.id, { status: 'published', blocks: [{ type: 'hero', fields: { title: 'Есть спокойно' }, question: q }, { type: 'why', fields: { title: 'Почему', text: 'Привычки' } }, { type: 'faq' }, { type: 'book' }] });
      const url = (tail) => `/api/landing/${seller.slug}${tail}`;
      // Эксперт смотрит как клиент — ни одного события
      await api('POST', url('/view'), landExpert.token, {});
      await api('POST', url('/answer'), landExpert.token, { blockId: 'hero', option: 0 });
      await api('POST', url('/ask'), landExpert.token, { text: 'Можно вернуть деньги?', currentBlockId: 'hero', from: 'chip' });
      await api('POST', url('/cta'), landExpert.token, {});
      await api('POST', url('/auth-opened'), landExpert.token, { from: 'header' });
      assert.deepStrictEqual(sent.filter(e => e.event.startsWith('landing_')).map(e => e.event), [], 'Проверка экспертом не считается');
      // Клиент: открыл, дошёл до блока, ответил, спросил, упёрся в лимит, открыл шторку, нажал «Записаться», вошёл
      await api('POST', url('/view'), null, { inTelegram: false });
      const g = await newGuest();
      await api('POST', url('/view'), g.token, { blockIndex: 1 });
      await api('POST', url('/answer'), g.token, { blockId: 'hero', option: 1 });
      await api('POST', url('/ask'), g.token, { text: 'Можно вернуть деньги?', currentBlockId: 'hero', from: 'chip' });
      const savedLimit = config.landingGuestAiPerDay;
      config.landingGuestAiPerDay = 1;
      assert.strictEqual((await api('POST', url('/ask'), g.token, { text: 'Ещё вопрос', currentBlockId: 'why' })).status, 429);
      config.landingGuestAiPerDay = savedLimit;
      await api('POST', url('/auth-opened'), g.token, { from: 'limit' });
      await api('POST', url('/cta'), g.token, {});
      const user = await landingLogin('landing.events@example.com', g.token);
      const ev = (name) => sent.filter(e => e.event === name).map(e => e.properties);
      assert.deepStrictEqual(ev('landing_viewed').map(p => [p.consultant_id, p.is_guest, p.in_telegram]), [[seller.id, true, false]]);
      assert.deepStrictEqual(ev('landing_block_reached').map(p => [p.block, p.index]), [['why', 1]]);
      assert.deepStrictEqual(ev('landing_question_answered').map(p => [p.block, p.option_index]), [['hero', 1]]);
      assert.deepStrictEqual(ev('landing_ai_asked').map(p => [p.from, p.block, p.handoff]), [['chip', 'faq', false]]);
      assert.deepStrictEqual(ev('landing_guest_limit').map(p => p.consultant_id), [seller.id]);
      assert.deepStrictEqual(ev('landing_auth_opened').map(p => p.from), ['limit']);
      assert.deepStrictEqual(ev('landing_cta_clicked').map(p => p.cta_kind), ['book']);
      const claimed = ev('landing_claimed');
      assert.strictEqual(claimed.length, 1);
      assert.strictEqual(claimed[0].clients_moved, 1);
      assert(claimed[0].messages_moved >= 5);
      // Без личных данных: ни имён, ни текстов, ни внутренних id людей
      const all = JSON.stringify(sent.filter(e => e.event.startsWith('landing_')));
      for (const secret of ['Можно вернуть', 'Срывы', 'Вес', 'landing.events', user.user.id, g.guest.id]) assert(!all.includes(secret), `Нет «${secret}»`);
    } finally {
      ana._setClientForTests(null);
      config.features = savedFeatures;
    }
  });

  await new Promise(resolve => httpServer.close(resolve));

  console.log('\n------------------------------------------------------');
  console.log(`  TEST RESULTS: ${passed} PASSED, ${failed} FAILED (TOTAL: ${passed + failed})`);
  console.log('------------------------------------------------------\n');

  db.closeDatabase();
  // Cleanup test database
  if (fs.existsSync(TEST_DB_FILE)) {
    fs.unlinkSync(TEST_DB_FILE);
  }

  if (failed > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  runAllTests().catch(err => {
    console.error('Fatal test error:', err);
    process.exit(1);
  });
}

module.exports = { runAllTests };
