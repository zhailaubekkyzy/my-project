// server/routes/auth.js - Authentication Routes
const express = require('express');
const analytics = require('../services/analytics-service');
const partnerService = require('../services/partner-service');
const router = express.Router();
const authService = require('../services/auth-service');
const projectService = require('../services/project-service');
const subscriptionService = require('../services/subscription-service');
const { requireAuth, BLOCKED_RESPONSE } = require('../middleware/auth');
const supportService = require('../services/support-service');
const appInfo = require('../services/app-info');
const config = require('../config');
const db = require('../db');
const landingService = require('../services/landing-service');

/**
 * POST /api/auth/telegram
 * Authenticates user via Telegram WebApp initData
 */
router.post('/telegram', async (req, res, next) => {
  try {
    // Telegram выключен (решение владелицы 1 дек.): вход только по почте и через Google
    if (!config.telegramEnabled) {
      return res.status(403).json({
        error: 'forbidden',
        code: 'TELEGRAM_DISABLED',
        message: 'Вход через Telegram выключен. Войдите по почте или через Google.'
      });
    }
    const { initData } = req.body;

    if (!initData) {
      return res.status(400).json({
        error: 'bad_request',
        message: 'Параметр initData обязателен для авторизации через Telegram'
      });
    }

    // Cryptographic verification of HMAC-SHA256 and expiration
    const verification = authService.verifyTelegramInitData(initData);
    if (!verification.valid) {
      const isExpired = verification.error === 'expired_auth_data';
      return res.status(401).json({
        error: 'unauthorized',
        code: isExpired ? 'TELEGRAM_INITDATA_EXPIRED' : 'INVALID_TELEGRAM_SIGNATURE',
        message: isExpired
          ? 'Данные авторизации Telegram устарели. Пожалуйста, перезапустите Mini App.'
          : 'Поддельная или поврежденная подпись Telegram авторизации.',
        details: verification.error
      });
    }

    if (!verification.user || !verification.user.id) {
      return res.status(400).json({
        error: 'bad_request',
        message: 'Telegram initData не содержит информации о пользователе'
      });
    }

    // Find or create permanent internal user (new = first sign-in ever: the link they came by gets them)
    const knownBefore = await db.get(
      `SELECT user_id FROM auth_identities WHERE provider = 'telegram' AND provider_user_id = ?`, [String(verification.user.id)]
    );
    // Everyone signs up as an expert: the old "marketer" role is not given to new people
    const user = await authService.findOrCreateTelegramUser(verification.user, 'expert');
    if (user.status === 'blocked') {
      supportService.setBlocked(user.id, true);
      return res.status(403).json(BLOCKED_RESPONSE);
    }
    // For the support panel: when the person was last here and whether the bot may write to them
    const writeAllowed = verification.user.allows_write_to_pm;
    await db.run(
      'UPDATE users SET last_seen_at = CURRENT_TIMESTAMP, telegram_write_allowed = COALESCE(?, telegram_write_allowed), tg_lang = COALESCE(?, tg_lang) WHERE id = ?',
      [typeof writeAllowed === 'boolean' ? (writeAllowed ? 1 : 0) : null, String(verification.user.language_code || '').slice(0, 8) || null, user.id]
    );
    user.tg_lang = String(verification.user.language_code || '').slice(0, 8) || user.tg_lang;
    analytics.capture('app_opened', user.id);
    // A link with a source or an invitation: counted from the signed start parameter only
    if (verification.startParam) {
      await partnerService.recordVisit(user, verification.startParam, !knownBefore).catch(err => console.warn('[SmartFlow links]', err.message));
    }
    const token = authService.generateSessionToken(user);
    // Живой лендинг: всё, что человек сделал на страницах до входа (гостем), — в его аккаунт
    const claimed = await landingService.claimFromToken(req.body.guestToken, user.id);

    // Fetch user projects and subscription
    const projects = await projectService.getUserProjects(user.id);
    const subscription = await subscriptionService.getPlatformSubscription(user.id);

    res.json({
      token,
      user: { ...(await supportService.sessionUser(user)), telegramId: user.telegramId },
      app: await appInfo.forUser(user.id),
      projects,
      subscription,
      signedUp: !knownBefore, // первый вход: без ссылки телефон открывает Маркетплейс
      claimed
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------
// Вход через браузер, часть 1 (решения владелицы 23 нояб.): почта + код из письма. Тот же ответ, что у Telegram.
// ---------------------------------------------------------------
const emailLogin = require('../services/email-login');
const clientIp = (req) => String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.ip || '').trim();
const emailRoute = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof emailLogin.EmailLoginError) return res.status(err.status).json({ error: 'bad_request', code: err.code, message: err.message });
    next(err);
  }
};

/** POST /api/auth/email/start { email, lang } — a letter with a 6-digit code (lang: 'en' — the letter in English) */
router.post('/email/start', emailRoute(async (req, res) => {
  const body = req.body || {};
  const result = await emailLogin.start(body.email, clientIp(req), body.lang === 'en' ? 'en' : 'ru');
  analytics.capture('email_code_requested', null); // no e-mail in the numbers: anonymous
  res.json(result);
}));

/** POST /api/auth/email/verify { email, code } — signs in (a new person gets a new account) */
router.post('/email/verify', emailRoute(async (req, res) => {
  const user = await emailLogin.verify((req.body || {}).email, (req.body || {}).code);
  if (user.status === 'blocked') {
    supportService.setBlocked(user.id, true);
    return res.status(403).json(BLOCKED_RESPONSE);
  }
  await db.run('UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);
  analytics.capture('app_opened', user.id, { method: 'email', signed_up: Boolean(user.created) });
  const token = authService.generateSessionToken(user, { expiresIn: config.webJwtExpiresIn });
  const claimed = await landingService.claimFromToken((req.body || {}).guestToken, user.id);
  res.json({
    token,
    user: await supportService.sessionUser(user),
    app: await appInfo.forUser(user.id),
    projects: await projectService.getUserProjects(user.id),
    subscription: await subscriptionService.getPlatformSubscription(user.id),
    signedUp: Boolean(user.created),
    claimed
  });
}));

// ---------- Sign-in through Google (part 3; owner's decisions 23 Nov.) ----------
const googleLogin = require('../services/google-login');

/** GET /api/auth/google/config — { clientId } (null: the button is not shown) */
router.get('/google/config', (req, res) => {
  res.json({ clientId: config.googleClientId || null });
});

/** POST /api/auth/google { idToken, nonce } — signs in (a new person gets a new account) */
router.post('/google', async (req, res, next) => {
  try {
    const who = await googleLogin.verify((req.body || {}).idToken, (req.body || {}).nonce);
    const user = await authService.findOrCreateGoogleUser(who);
    if (user.status === 'blocked') {
      supportService.setBlocked(user.id, true);
      return res.status(403).json(BLOCKED_RESPONSE);
    }
    await db.run('UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);
    analytics.capture('app_opened', user.id, { method: 'google', signed_up: Boolean(user.created) });
    const claimed = await landingService.claimFromToken((req.body || {}).guestToken, user.id);
    res.json({
      token: authService.generateSessionToken(user, { expiresIn: config.webJwtExpiresIn }),
      user: await supportService.sessionUser(user),
      app: await appInfo.forUser(user.id),
      projects: await projectService.getUserProjects(user.id),
      subscription: await subscriptionService.getPlatformSubscription(user.id),
      signedUp: Boolean(user.created),
      claimed
    });
  } catch (err) {
    if (err instanceof googleLogin.GoogleLoginError) return res.status(err.status).json({ error: 'bad_request', code: err.code, message: err.message });
    next(err);
  }
});

/**
 * GET /api/auth/me
 * Retrieves current authenticated user profile and projects
 */
router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const user = await db.get('SELECT * FROM users WHERE id = ?', [req.user.userId]);
    if (!user) {
      return res.status(404).json({ error: 'not_found', message: 'Пользователь не найден' });
    }

    const projects = await projectService.getUserProjects(user.id);
    const subscription = await subscriptionService.getPlatformSubscription(user.id);
    const funnelSubs = await subscriptionService.getExpertFunnelSubscriptions(user.id);

    res.json({
      user: await supportService.sessionUser(user),
      app: await appInfo.forUser(user.id),
      projects,
      subscription,
      funnelSubscriptions: funnelSubs
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/auth/dev-login
 * Development & pitch demo login helper.
 * STRICT SECURITY REQUIREMENT: Absolutely blocked in production environment!
 */
router.post('/dev-login', async (req, res, next) => {
  try {
    // Only on a developer's computer: never on Railway or in the test copy (APP_ENV=staging)
    if (config.isProd || !config.devLoginAllowed) {
      return res.status(403).json({
        error: 'forbidden',
        message: 'Dev-логин строго запрещен в production окружении.'
      });
    }

    const { role = 'expert', userId: requestedUserId } = req.body;

    let targetUserId = requestedUserId;
    if (!targetUserId) {
      if (role === 'marketer') {
        targetUserId = 'user_demo_marketer_gromov';
      } else {
        targetUserId = 'user_demo_expert_elena';
      }
    }

    const user = await db.get('SELECT * FROM users WHERE id = ?', [targetUserId]);
    if (!user) {
      return res.status(404).json({ error: 'not_found', message: 'Демо-пользователь не найден в БД' });
    }

    let roles = ['expert'];
    try {
      roles = JSON.parse(user.roles);
    } catch (e) {}

    const token = authService.generateSessionToken({ ...user, roles });
    const projects = await projectService.getUserProjects(user.id);
    const subscription = await subscriptionService.getPlatformSubscription(user.id);

    res.json({
      token,
      user: await supportService.sessionUser(user),
      app: await appInfo.forUser(user.id),
      projects,
      subscription,
      isDevBypass: true
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
