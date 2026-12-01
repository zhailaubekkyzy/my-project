// server/services/tz-service.js - Часовой пояс человека: узнаём сами, учитываем летнее время.
//
// Решение владелицы 1 дек.: пояс узнаём максимально точно и без вопросов. Телефон и браузер знают свой пояс по
// названию («America/New_York», «Asia/Tashkent»): приложение присылает его с каждым запросом (заголовки
// X-Time-Zone и X-Tz-Offset, js/api-client.js), сервер запоминает у человека (users.tz_name, users.tz_offset_minutes)
// при входе в любой экран — не только у Бадди и при записи на встречу, как раньше. По названию пояса сдвиг считается
// на нужный момент, поэтому переход на летнее/зимнее время (США, ЕС) учитывается сам.
// Пояс неизвестен (человек ни разу не открывал приложение после этого изменения) — Нью-Йорк, главный рынок
// (решение владелицы 1 дек.; DEFAULT_TZ_NAME в Railway меняет; DEFAULT_TZ_OFFSET_MINUTES — старый способ, цифрой).
const db = require('../db');
const config = require('../config');

const remembered = new Map(); // userId → «название|сдвиг», чтобы не писать в базу на каждый запрос
const formatters = new Map();

function cleanOffset(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= -720 && n <= 840 ? n : null;
}

function formatterOf(name) {
  if (formatters.has(name)) return formatters.get(name);
  let f = null;
  try {
    f = new Intl.DateTimeFormat('en-US', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) {
    f = null;
  }
  formatters.set(name, f);
  return f;
}

/** Настоящее ли название пояса (IANA) */
function validName(name) {
  const text = String(name || '').trim();
  return text.length > 0 && text.length <= 64 && /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(text) && Boolean(formatterOf(text));
}

/** Сдвиг от UTC в минутах для пояса name в момент at (с учётом летнего времени); null — пояс непонятен */
function offsetAt(name, at = new Date()) {
  const f = validName(name) ? formatterOf(name) : null;
  if (!f) return null;
  const parts = Object.fromEntries(f.formatToParts(at).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

/** Запасной сдвиг: DEFAULT_TZ_OFFSET_MINUTES (если задан цифрой) или пояс по умолчанию (Нью-Йорк) */
function defaultOffset(at = new Date()) {
  if (config.defaultTzOffset !== null && config.defaultTzOffset !== undefined) return config.defaultTzOffset;
  return offsetAt(config.defaultTzName, at) ?? -300;
}

/** Сдвиг человека в момент at: по названию пояса, иначе по последнему сдвигу с телефона; неизвестно — null */
function userOffset(user, at = new Date()) {
  if (!user) return null;
  if (user.tz_name && validName(user.tz_name)) return offsetAt(user.tz_name, at);
  return cleanOffset(user.tz_offset_minutes);
}

/** То же по номеру человека, с запасным поясом */
async function offsetForUserId(userId, at = new Date(), fallback = undefined) {
  const user = userId && String(userId).startsWith('usr_') ? await db.get('SELECT tz_name, tz_offset_minutes FROM users WHERE id = ?', [userId]) : null;
  const own = userOffset(user, at);
  if (own !== null) return own;
  return fallback === undefined ? defaultOffset(at) : fallback;
}

/**
 * Запомнить пояс устройства (из заголовков запроса). Пишет в базу только когда что-то поменялось.
 */
async function remember(userId, { name, offset } = {}) {
  if (!userId || !String(userId).startsWith('usr_')) return false;
  const tzName = validName(name) ? String(name).trim() : null;
  const tzOffset = tzName ? offsetAt(tzName) : cleanOffset(offset);
  if (!tzName && tzOffset === null) return false;
  const key = `${tzName || ''}|${tzOffset}`;
  if (remembered.get(userId) === key) return false;
  remembered.set(userId, key);
  if (remembered.size > 50000) remembered.clear();
  if (tzName) {
    await db.run('UPDATE users SET tz_name = ?, tz_offset_minutes = ? WHERE id = ?', [tzName, tzOffset, userId]);
  } else {
    await db.run('UPDATE users SET tz_offset_minutes = ? WHERE id = ?', [tzOffset, userId]);
  }
  return true;
}

// Из заголовков запроса; ошибки не мешают самому запросу
function rememberFromRequest(req) {
  const userId = req.user && req.user.userId;
  const name = req.headers['x-time-zone'];
  const offset = req.headers['x-tz-offset'];
  if (!userId || (!name && offset === undefined)) return;
  remember(userId, { name, offset }).catch(err => console.warn('[SmartFlow TZ] not saved:', err.message));
}

function forget(userId) {
  remembered.delete(userId);
}

module.exports = { validName, offsetAt, defaultOffset, userOffset, offsetForUserId, remember, rememberFromRequest, forget, cleanOffset };
