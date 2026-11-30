// server/routes/landing.js - Живой лендинг AI-продавца (docs/LIVE-LANDING.md).
// Шаг 1: гость без входа. Страница, ответы на вопросы и окошки «Под вас» — следующие шаги (раздел 16 ТЗ).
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

module.exports = router;
