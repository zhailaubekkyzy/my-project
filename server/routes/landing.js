// server/routes/landing.js - Живой лендинг AI-продавца (docs/LIVE-LANDING.md).
// Шаг 1: гость без входа. Шаг 2: страница, вопросы после блоков, окошки «Под вас» (ИИ).
const express = require('express');
const router = express.Router();
const landingService = require('../services/landing-service');
const authService = require('../services/auth-service');

const clientIp = (req) => String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.ip || '').trim();

/**
 * POST /api/landing/guest { lang?, turnstileToken? }
 * Пропуск гостя — один на устройство на все лендинги. Пришли с действующим пропуском гостя — тот же гость
 * (новый не создаётся). Пришли с пропуском вошедшего человека — гость не нужен: 409 ALREADY_SIGNED_IN.
 */
router.post('/guest', async (req, res, next) => {
  try {
    const body = req.body || {};
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.split(' ')[1] : (body.guestToken || null);
    if (bearer) {
      const guest = await landingService.guestFromToken(bearer);
      if (guest) return res.json({ token: bearer, guest: { id: guest.id }, created: false });
      const decoded = authService.verifySessionToken(bearer);
      if (decoded && !decoded.guest) {
        return res.status(409).json({ error: 'conflict', code: 'ALREADY_SIGNED_IN', message: 'Вы уже вошли — гость не нужен' });
      }
    }
    const ip = clientIp(req);
    if (landingService.tooManyGuests(ip)) {
      return res.status(429).json({ error: 'too_many_requests', code: 'TOO_MANY_GUESTS', message: 'Слишком много попыток. Попробуйте через час' });
    }
    if (!(await landingService.turnstileOk(body.turnstileToken, ip))) {
      return res.status(400).json({ error: 'bad_request', code: 'TURNSTILE_FAILED', message: 'Проверка «я не робот» не прошла. Обновите страницу и попробуйте ещё раз' });
    }
    const guest = await landingService.createGuest({ lang: body.lang });
    landingService.noteGuest(ip);
    res.status(201).json({ token: landingService.guestToken(guest), guest: { id: guest.id }, created: true });
  } catch (err) {
    next(err);
  }
});

// Кто пришёл: вошедший человек, действующий гость или никто (страницу читать можно и без пропуска)
async function whoOf(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  const decoded = authService.verifySessionToken(header.split(' ')[1]);
  if (!decoded || !decoded.userId) return null;
  if (require('../services/support-service').isBlocked(decoded.userId)) return null;
  if (decoded.guest) {
    const guest = await landingService.activeGuest(decoded.userId);
    return guest ? { userId: guest.id, guest: true } : null;
  }
  return { userId: decoded.userId, guest: false };
}

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof landingService.LandingError) {
      return res.status(err.status).json({ error: err.status === 404 ? 'not_found' : 'bad_request', code: err.code, message: err.message, ...(err.window ? { window: err.window } : {}) });
    }
    next(err);
  }
};

// Действие на странице (ответ, вопрос) — только с пропуском: гостя или вошедшего
async function requireWho(req, res) {
  const who = await whoOf(req);
  if (!who) {
    res.status(401).json({ error: 'unauthorized', code: 'AUTH_REQUIRED', message: 'Нужен пропуск гостя: POST /api/landing/guest' });
    return null;
  }
  return who;
}

/**
 * GET /api/landing/:slug — страница (без пропуска тоже) и, с пропуском, что человек на ней уже сделал (me).
 * Не опубликована — 404 LANDING_NOT_PUBLISHED; продавец выключен или скрыт командой — 404 NOT_FOUND.
 */
router.get('/:slug', handle(async (req, res) => {
  const { project, view } = await landingService.pageFor(req.params.slug);
  const who = await whoOf(req);
  res.json({ page: view, me: who ? await landingService.myState(project, view, who.userId) : null, isTeam: who ? await landingService.isTeam(project, who.userId) : false });
}));

/** POST /api/landing/:slug/view { blockIndex? } — открыли страницу / дошли до блока (для «Где уходят»). */
router.post('/:slug/view', handle(async (req, res) => {
  const { project, view } = await landingService.pageFor(req.params.slug);
  const who = await whoOf(req);
  const blockIndex = (req.body || {}).blockIndex;
  // Открытие страницы считается всем, даже без пропуска (цифры эксперта: «Открыли страницу»)
  if (blockIndex === undefined || blockIndex === null) {
    await require('../services/landing-editor').countOpen(project, who && who.userId, { guest: Boolean(who && who.guest), inTelegram: (req.body || {}).inTelegram === true });
  }
  if (who) await landingService.noteProgress(project, view, who.userId, blockIndex);
  res.json({ ok: true });
}));

/** POST /api/landing/:slug/auth-opened { from } — открыли шторку входа (событие landing_auth_opened, без имён). */
router.post('/:slug/auth-opened', handle(async (req, res) => {
  const { project } = await landingService.pageFor(req.params.slug);
  const who = await whoOf(req);
  await require('../services/landing-editor').authOpened(project, who && who.userId, String((req.body || {}).from || ''));
  res.json({ ok: true });
}));

/** POST /api/landing/:slug/cta — нажали кнопку блока «Запись» (цифры эксперта, без имён). */
router.post('/:slug/cta', handle(async (req, res) => {
  const { project } = await landingService.pageFor(req.params.slug);
  const who = await whoOf(req);
  await require('../services/landing-editor').countCta(project, who && who.userId);
  res.json({ ok: true });
}));

/** POST /api/landing/:slug/answer { blockId, option } — ответ на вопрос после блока (ответ эксперта, без ИИ). */
router.post('/:slug/answer', handle(async (req, res) => {
  const who = await requireWho(req, res);
  if (!who) return;
  res.status(201).json(await landingService.answerQuestion(req.params.slug, who.userId, req.body || {}));
}));

/**
 * POST /api/landing/:slug/ask { text, currentBlockId, windowId?, pick?, retry? } — окошко «Под вас».
 * Лимит гостя — 429 GUEST_LIMIT (вопрос сохранён: после входа { windowId, retry: true } получит ответ).
 */
router.post('/:slug/ask', handle(async (req, res) => {
  const who = await requireWho(req, res);
  if (!who) return;
  res.status(201).json(await landingService.ask(req.params.slug, who, req.body || {}, clientIp(req)));
}));

module.exports = router;
