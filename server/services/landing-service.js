// server/services/landing-service.js - Живой лендинг AI-продавца (docs/LIVE-LANDING.md).
//
// Шаг 1 (этот файл сейчас): гость без входа и перенос его переписок в аккаунт при входе.
//  - Гость — строка users с is_guest = 1. Один на устройство на все лендинги: телефон хранит его пропуск
//    (JWT с guest: true) и показывает его при каждом действии на любой странице.
//  - Гостевой пропуск принимают только /api/landing/* и вход (middleware/auth.js → allowGuest);
//    requireAuth отвечает GUEST_NOT_ALLOWED.
//  - При входе (Telegram, почта, Google) телефон присылает guestToken → claimGuest переносит всё на аккаунт:
//    у каждого продавца, где гость что-то делал, — своя переписка в «Чатах» (clients.external_client_id = userId).
//  - Гостей без дела убирает «будильник» (cleanupGuests).
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const authService = require('./auth-service');
const { mediaUrl } = require('./media-service');

const newId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
const sqlTime = (date) => date.toISOString().slice(0, 19).replace('T', ' ');
const toDate = (value) => (value instanceof Date ? value : new Date(String(value).replace(' ', 'T') + (/[Z+]/.test(String(value)) ? '' : 'Z')));

// Всё, что принадлежит клиенту (записи с client_id): при переносе — к существующему клиенту аккаунта
const CLIENT_TABLES = ['conversations', 'client_events', 'direct_inquiries', 'payment_receipts', 'voice_messages', 'meetings', 'reviews', 'broadcast_recipients'];

// Статус воронки «дальше» — чтобы при слиянии не откатить клиента назад
const FUNNEL_RANK = { not_finished: 0, objections: 1, waiting_human: 2, refused: 3, bought: 4 };

const GUEST_NAME = 'Гость';

function parseJson(str, fallback = {}) {
  try {
    const v = JSON.parse(str || '');
    return v && typeof v === 'object' ? v : fallback;
  } catch (e) {
    return fallback;
  }
}

function displayNameOf(user) {
  return (parseJson(user.profile).displayName || '').trim() || user.display_name;
}

// ---------- Гость ----------

// Новые гости с одного адреса за последний час (в памяти: защита от того, кто плодит гостей)
const guestsByIp = new Map();
function tooManyGuests(ip, now = Date.now()) {
  if (!ip) return false;
  const hourAgo = now - 3600 * 1000;
  const list = (guestsByIp.get(ip) || []).filter(t => t > hourAgo);
  guestsByIp.set(ip, list);
  return list.length >= config.landingGuestsPerIpHour;
}
function noteGuest(ip, now = Date.now()) {
  if (!ip) return;
  guestsByIp.set(ip, (guestsByIp.get(ip) || []).concat([now]));
}

/** Пропуск гостя → строка гостя, если он действует (гость, не перенесён, не удалён); иначе null. */
async function guestFromToken(token) {
  const decoded = token ? authService.verifySessionToken(String(token)) : null;
  if (!decoded || !decoded.guest || !decoded.userId) return null;
  const guest = await db.get('SELECT * FROM users WHERE id = ? AND is_guest = 1', [decoded.userId]);
  if (!guest || guest.merged_into || guest.status === 'blocked') return null;
  return guest;
}

/** Действующий гость по id (для маршрутов лендинга: перенесённый гость больше не принимается). */
async function activeGuest(userId) {
  const guest = await db.get('SELECT * FROM users WHERE id = ? AND is_guest = 1', [userId]);
  return guest && !guest.merged_into && guest.status !== 'blocked' ? guest : null;
}

function guestToken(guest) {
  return authService.generateGuestToken(guest);
}

/**
 * Новый гость. lang — язык страницы ('en' / 'ru'). Без лишнего: ни подписки, ни номера поддержки.
 */
async function createGuest({ lang = 'ru' } = {}) {
  const id = newId('usr');
  await db.run(
    `INSERT INTO users (id, display_name, username, avatar_url, roles, status, is_demo, is_guest, lang)
     VALUES (?, ?, NULL, NULL, ?, 'active', 0, 1, ?)`,
    [id, GUEST_NAME, JSON.stringify(['guest']), lang === 'en' ? 'en' : 'ru']
  );
  await db.run(
    `INSERT INTO auth_identities (id, user_id, provider, provider_user_id, metadata) VALUES (?, ?, 'guest', ?, NULL)`,
    [newId('ident'), id, crypto.randomBytes(16).toString('hex')]
  );
  return db.get('SELECT * FROM users WHERE id = ?', [id]);
}

/**
 * Cloudflare Turnstile: проверяется, только если в Railway есть TURNSTILE_SECRET_KEY. Ошибка сети — пропускаем
 * (не держим человека за дверью из-за чужого сервиса), но пишем в лог.
 */
async function turnstileOk(token, ip) {
  if (!config.turnstileSecretKey) return true;
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret: config.turnstileSecretKey, response: String(token).slice(0, 2048) });
    if (ip) body.set('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    const data = await res.json();
    return Boolean(data && data.success);
  } catch (err) {
    console.warn('[SmartFlow Landing] Turnstile check failed:', err.message);
    return true;
  }
}

// ---------- Перенос при входе ----------

async function moveClientRows(fromClientId, toClientId) {
  let moved = 0;
  for (const table of CLIENT_TABLES) {
    try {
      const res = await db.run(`UPDATE ${table} SET client_id = ? WHERE client_id = ?`, [toClientId, fromClientId]);
      if (table === 'conversations') moved += Number(res.changes) || 0;
    } catch (err) {
      // Повтор уникальной записи (отзыв, получатель рассылки): у аккаунта она уже есть — гостевая уйдёт с клиентом
      console.warn(`[SmartFlow Landing] claim: ${table} kept on the guest client:`, err.message);
    }
  }
  return moved;
}

// Время последнего дела гостя новее, чем у аккаунта?
const isNewer = (a, b) => Boolean(a) && (!b || toDate(a) > toDate(b));

/**
 * Переносит всё, что гость сделал на лендингах, на аккаунт userId. Возвращает { clients, messages } или null,
 * если переносить нечего (не гость, уже перенесён, тот же человек).
 * Шаги можно безопасно повторить: каждая запись гостя переносится ровно один раз.
 */
async function claimGuest(guestId, userId) {
  if (!guestId || !userId || guestId === userId) return null;
  const guest = await activeGuest(guestId);
  const user = await db.get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!guest || !user || Number(user.is_guest) === 1) return null;

  const name = displayNameOf(user);
  const avatarUrl = mediaUrl(user.photo_media_id) || user.avatar_url || null;
  const guestClients = await db.all('SELECT * FROM clients WHERE external_client_id = ?', [guestId]);
  let clients = 0;
  let messages = 0;

  for (const gc of guestClients) {
    const mine = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [gc.project_id, userId]);
    if (!mine) {
      // У аккаунта не было переписки с этим продавцом: гостевая просто становится его
      await db.run(
        `UPDATE clients SET external_client_id = ?, name = ?, username = ?, avatar_url = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND external_client_id = ?`,
        [userId, name, user.username || null, avatarUrl, gc.id, guestId]
      );
      const n = await db.get('SELECT COUNT(*) AS n FROM conversations WHERE client_id = ?', [gc.id]);
      messages += Number(n.n) || 0;
    } else {
      // Переписка уже была: сообщения и журнал — в неё, статус — тот, что «дальше», гостевой клиент — удалить
      messages += await moveClientRows(gc.id, mine.id);
      const rank = (s) => FUNNEL_RANK[s || 'not_finished'] || 0;
      const status = rank(gc.funnel_status) > rank(mine.funnel_status) ? gc.funnel_status : mine.funnel_status;
      const answers = { ...parseJson(gc.qualification_answers), ...parseJson(mine.qualification_answers) };
      const guestNewer = isNewer(gc.last_activity, mine.last_activity);
      await db.run(
        `UPDATE clients SET funnel_status = ?, qualification_answers = ?,
           offer_answered_at = COALESCE(offer_answered_at, ?), objection_at = COALESCE(objection_at, ?),
           last_objection = COALESCE(last_objection, ?), step_id = COALESCE(step_id, ?), entry = COALESCE(entry, ?),
           last_message = ?, last_activity = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [status, JSON.stringify(answers), gc.offer_answered_at || null, gc.objection_at || null, gc.last_objection || null,
          gc.step_id || null, gc.entry || null,
          guestNewer ? gc.last_message : mine.last_message, guestNewer ? gc.last_activity : mine.last_activity, mine.id]
      );
      await db.run('DELETE FROM clients WHERE id = ? AND external_client_id = ?', [gc.id, guestId]);
    }
    clients += 1;
  }

  // До какого блока дошёл: у аккаунта — самое далёкое из двух
  const progress = await db.all('SELECT * FROM landing_progress WHERE user_id = ?', [guestId]);
  for (const p of progress) {
    const mine = await db.get('SELECT * FROM landing_progress WHERE project_id = ? AND user_id = ?', [p.project_id, userId]);
    if (!mine) {
      await db.run('UPDATE landing_progress SET user_id = ? WHERE project_id = ? AND user_id = ?', [userId, p.project_id, guestId]);
    } else {
      const further = Number(p.max_index) > Number(mine.max_index);
      await db.run(
        `UPDATE landing_progress SET max_index = ?, max_block = ?, views = views + ?, last_at = CURRENT_TIMESTAMP WHERE project_id = ? AND user_id = ?`,
        [further ? p.max_index : mine.max_index, further ? p.max_block : mine.max_block, Number(p.views) || 0, p.project_id, userId]
      );
      await db.run('DELETE FROM landing_progress WHERE project_id = ? AND user_id = ?', [p.project_id, guestId]);
    }
  }

  // Гость перенесён: пропуск больше не принимается, вход гостя удалён (сам гость уйдёт с уборкой)
  await db.run('UPDATE users SET merged_into = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND is_guest = 1', [userId, guestId]);
  await db.run(`DELETE FROM auth_identities WHERE user_id = ? AND provider = 'guest'`, [guestId]);
  return { clients, messages };
}

/**
 * При входе: guestToken из тела запроса → перенос. Ошибка переноса не ломает вход (пишется в лог).
 */
async function claimFromToken(token, userId) {
  if (!token) return null;
  try {
    const guest = await guestFromToken(token);
    if (!guest) return null;
    // Событие для цифр (landing_claimed, ТЗ п. 14) — после того как владелица утвердит названия
    return await claimGuest(guest.id, userId);
  } catch (err) {
    console.error('[SmartFlow Landing] claim failed:', err.message);
    return null;
  }
}

// ---------- Уборка ----------

const EMPTY_GUEST_DAYS = 30;
const IDLE_GUEST_DAYS = 90;
const CLEANUP_BATCH = 200;
let lastCleanupAt = 0;

async function deleteGuest(id) {
  await db.run('DELETE FROM clients WHERE external_client_id = ?', [id]);
  await db.run('DELETE FROM landing_progress WHERE user_id = ?', [id]);
  await db.run('DELETE FROM users WHERE id = ? AND is_guest = 1', [id]);
}

/**
 * Гости без переписки старше 30 дней, гости, не входившие 90 дней с последнего действия, и уже перенесённые —
 * удаляются. Удаляются только строки с is_guest = 1 (аккаунты людей не трогаются).
 */
async function cleanupGuests(now = new Date()) {
  const emptyBefore = sqlTime(new Date(now.getTime() - EMPTY_GUEST_DAYS * 86400 * 1000));
  const idleBefore = sqlTime(new Date(now.getTime() - IDLE_GUEST_DAYS * 86400 * 1000));
  const rows = await db.all(
    `SELECT u.id,
            u.merged_into,
            u.created_at,
            (SELECT COUNT(*) FROM clients c WHERE c.external_client_id = u.id) AS clients_n,
            (SELECT MAX(c.last_activity) FROM clients c WHERE c.external_client_id = u.id) AS last_activity
     FROM users u
     WHERE u.is_guest = 1 AND u.created_at < ?
     ORDER BY u.created_at
     LIMIT ${CLEANUP_BATCH}`,
    [emptyBefore]
  );
  let removed = 0;
  for (const r of rows) {
    const idle = !r.last_activity || toDate(r.last_activity) < toDate(idleBefore);
    if (r.merged_into || Number(r.clients_n) === 0 || idle) {
      await deleteGuest(r.id);
      removed += 1;
    }
  }
  return { removed };
}

/** Задача «будильника»: проверяет раз в час (сам «будильник» тикает раз в минуту). */
async function runGuestCleanup(now = new Date()) {
  if (now.getTime() - lastCleanupAt < 3600 * 1000) return null;
  lastCleanupAt = now.getTime();
  return cleanupGuests(now);
}

module.exports = {
  GUEST_NAME,
  createGuest,
  guestFromToken,
  activeGuest,
  guestToken,
  turnstileOk,
  tooManyGuests,
  noteGuest,
  claimGuest,
  claimFromToken,
  cleanupGuests,
  runGuestCleanup
};
