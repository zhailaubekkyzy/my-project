// server/middleware/auth.js - Authentication Middleware
const authService = require('../services/auth-service');
const supportService = require('../services/support-service');
const config = require('../config');

const BLOCKED_RESPONSE = {
  error: 'forbidden',
  code: 'USER_BLOCKED',
  message: 'Доступ к SmartFlow приостановлен. Если это ошибка — напишите в поддержку @' + config.telegramBotUsername + '.'
};

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'unauthorized',
      code: 'AUTH_REQUIRED',
      message: 'Требуется авторизация в Telegram Mini App'
    });
  }

  const token = authHeader.split(' ')[1];
  const decoded = authService.verifySessionToken(token);

  if (!decoded) {
    return res.status(401).json({
      error: 'unauthorized',
      code: 'SESSION_EXPIRED',
      message: 'Сессия истекла или токен недействителен. Пожалуйста, выполните повторный вход.'
    });
  }

  if (supportService.isBlocked(decoded.userId)) {
    return res.status(403).json(BLOCKED_RESPONSE);
  }

  // Гость живого лендинга (человек без входа) ходит только на /api/landing/* и во вход (docs/LIVE-LANDING.md, п. 9)
  if (decoded.guest) {
    return res.status(401).json({
      error: 'unauthorized',
      code: 'GUEST_NOT_ALLOWED',
      message: 'Войдите, чтобы продолжить: переписка со страницы сохранится'
    });
  }

  req.user = decoded;
  require('../services/tz-service').rememberFromRequest(req);
  next();
}

/**
 * Как requireAuth, но пускает и гостя живого лендинга (req.user.guest = true). Только для /api/landing/*.
 */
function allowGuest(req, res, next) {
  const authHeader = req.headers.authorization;
  const decoded = authHeader && authHeader.startsWith('Bearer ') ? authService.verifySessionToken(authHeader.split(' ')[1]) : null;
  if (!decoded) {
    return res.status(401).json({ error: 'unauthorized', code: 'AUTH_REQUIRED', message: 'Требуется вход' });
  }
  if (supportService.isBlocked(decoded.userId)) {
    return res.status(403).json(BLOCKED_RESPONSE);
  }
  req.user = decoded;
  next();
}

function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    const decoded = authService.verifySessionToken(token);
    // Гостевой пропуск лендинга здесь не считается входом: для этих маршрутов гость — как человек без входа
    if (decoded && !decoded.guest && !supportService.isBlocked(decoded.userId)) {
      req.user = decoded;
    }
  }
  next();
}

module.exports = {
  BLOCKED_RESPONSE,
  requireAuth,
  optionalAuth,
  allowGuest
};
