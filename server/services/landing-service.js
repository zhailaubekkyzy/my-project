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
    const claimed = await claimGuest(guest.id, userId);
    if (claimed && claimed.clients) {
      require('./analytics-service').capture('landing_claimed', userId, { clients_moved: claimed.clients, messages_moved: claimed.messages });
    }
    return claimed;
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

// ======================================================================================
// Шаг 2: страница, вопросы после блоков, окошки «Под вас» (ТЗ, разделы 6, 7, 12, 13)
// ======================================================================================

const TYPES = ['hero', 'why', 'program', 'inside', 'about', 'reviews', 'pricing', 'faq', 'book'];
const TRACK_NAMES = { hero: 'Начало', why: 'Почему так', program: 'Программа', inside: 'Что внутри', about: 'Об эксперте', reviews: 'Отзывы', pricing: 'Цены', faq: 'Вопросы', book: 'Запись' };
const MIN_BLOCKS = 3;
const MAX_BLOCKS = 12;
const MAX_CHIPS = 6;
const QUESTION_LIMIT = 500;
const GO_SPECIAL = ['book', 'input'];
const ASK_FROM = ['input', 'chip', 'pick', 'window_option'];
const NO_ANSWER_TEXT = 'Точного ответа на странице нет, угадывать не буду. Передала вопрос эксперту — ответ придёт в Чаты.';
const SELLER_LIMIT_TEXT = 'Дальше лучше спросить эксперта лично: нажмите «Продолжить в чате» — ответ придёт туда.';
const GUEST_LIMIT_TEXT = 'Чтобы продолжить разговор, войдите — переписка и ответы сохранятся';

class LandingError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const clean = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
const line = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const listOf = (v) => (Array.isArray(v) ? v : []);

function normalizeItems(raw, max, fields) {
  return listOf(raw).slice(0, max).map(item => {
    const out = {};
    for (const [key, limit] of Object.entries(fields)) {
      out[key] = Array.isArray(limit) ? listOf(item && item[key]).slice(0, limit[0]).map(x => line(x, limit[1])).filter(Boolean) : line(item && item[key], limit);
    }
    return out;
  }).filter(item => Object.values(item).some(v => (Array.isArray(v) ? v.length : v)));
}

// Поля каждого типа блока и их длины (ТЗ, 7.1)
function normalizeFields(type, f = {}) {
  switch (type) {
    case 'hero': return { badge: line(f.badge, 30), title: line(f.title, 70), subtitle: clean(f.subtitle, 160), credential: line(f.credential, 60) };
    case 'why': return { title: line(f.title, 80), text: clean(f.text, 400), items: normalizeItems(f.items, 4, { title: 40, text: 160 }) };
    case 'program': return { title: line(f.title, 80), items: normalizeItems(f.items, 8, { title: 60, text: 200 }) };
    case 'inside': return { title: line(f.title, 80), items: normalizeItems(f.items, 6, { title: 40, text: 120 }) };
    case 'about': return { title: line(f.title, 80), credential: line(f.credential, 60), text: clean(f.text, 600), tags: listOf(f.tags).slice(0, 4).map(t => line(t, 40)).filter(Boolean) };
    case 'reviews': return { title: line(f.title, 80) };
    case 'pricing': return { title: line(f.title, 80), items: normalizeItems(f.items, 4, { name: 60, price: 30, points: [5, 80] }) };
    case 'faq': return { title: line(f.title, 80) };
    case 'book': return { title: line(f.title, 70), text: clean(f.text, 200) };
    default: return {};
  }
}

function normalizeQuestion(q, blockIds) {
  if (!q || typeof q !== 'object') return null;
  const text = line(q.text, 90);
  const options = listOf(q.options).slice(0, 4).map(o => {
    const go = o && o.go ? String(o.go) : null;
    const remember = o && o.remember && typeof o.remember === 'object' && /^[a-z_]{1,20}$/.test(String(o.remember.key || ''))
      ? { key: String(o.remember.key), value: line(o.remember.value, 40) } : null;
    return {
      label: line(o && o.label, 40),
      answer: clean(o && o.answer, 300),
      go: go && (GO_SPECIAL.includes(go) || blockIds.includes(go)) ? go : null,
      goLabel: line(o && o.goLabel, 30),
      remember
    };
  }).filter(o => o.label && o.answer);
  return text ? { text, options } : null;
}

/**
 * Блоки, как их хранит база: [{ id, type, on, fields, question }]. hero — первый, book — последний (оба всегда есть),
 * всего 3–12; повторный тип получает id «тип-2». Что не подходит — отбрасывается.
 */
function normalizeBlocks(raw) {
  let list = listOf(typeof raw === 'string' ? parseJson(raw, []) : raw).filter(b => b && TYPES.includes(b.type));
  const middle = list.filter(b => b.type !== 'hero' && b.type !== 'book').slice(0, MAX_BLOCKS - 2);
  const hero = list.find(b => b.type === 'hero') || { type: 'hero' };
  const book = list.find(b => b.type === 'book') || { type: 'book' };
  list = [hero, ...middle, book];
  // id постоянный: окошки и ответы клиентов привязаны к нему, поэтому при перестановке блок сохраняет свой id
  // (пришёл «why-2» — остаётся «why-2»); новому блоку — первый свободный «тип», «тип-2», …
  const taken = new Set();
  const ids = list.map(b => {
    const own = typeof b.id === 'string' && new RegExp(`^${b.type}(-([2-9]|1[0-2]))?$`).test(b.id) ? b.id : null;
    if (own && !taken.has(own)) { taken.add(own); return own; }
    return null;
  });
  list.forEach((b, i) => {
    if (ids[i]) return;
    let n = 1;
    while (taken.has(n === 1 ? b.type : `${b.type}-${n}`)) n++;
    ids[i] = n === 1 ? b.type : `${b.type}-${n}`;
    taken.add(ids[i]);
  });
  return list.map((b, i) => ({
    id: ids[i],
    type: b.type,
    on: b.type === 'hero' || b.type === 'book' ? true : b.on !== false,
    fields: normalizeFields(b.type, b.fields || {}),
    question: b.type === 'book' ? null : normalizeQuestion(b.question, ids)
  }));
}

function normalizeChips(raw) {
  return listOf(typeof raw === 'string' ? parseJson(raw, []) : raw).slice(0, MAX_CHIPS).map(c => line(typeof c === 'string' ? c : c && c.label, 40)).filter(Boolean);
}

/** Сохранить лендинг продавца (редактор в Офисе — шаг 4 ТЗ; сейчас для тестов и черновика). */
async function savePage(projectId, { blocks, chips, status, structureFrom } = {}) {
  const normal = normalizeBlocks(blocks);
  const existing = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [projectId]);
  const st = status === 'published' ? 'published' : (status === 'draft' ? 'draft' : (existing ? existing.status : 'draft'));
  if (!existing) {
    await db.run(
      `INSERT INTO landing_pages (project_id, status, blocks, chips, structure_from, published_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [projectId, st, JSON.stringify(normal), JSON.stringify(normalizeChips(chips)), structureFrom || null, st === 'published' ? sqlTime(new Date()) : null]
    );
  } else {
    await db.run(
      `UPDATE landing_pages SET status = ?, blocks = ?, chips = ?, structure_from = COALESCE(?, structure_from),
         published_at = CASE WHEN ? = 'published' AND published_at IS NULL THEN CURRENT_TIMESTAMP ELSE published_at END,
         updated_at = CURRENT_TIMESTAMP WHERE project_id = ?`,
      [st, JSON.stringify(normal), JSON.stringify(chips === undefined ? parseJson(existing.chips, []) : normalizeChips(chips)), structureFrom || null, st, projectId]
    );
  }
  return db.get('SELECT * FROM landing_pages WHERE project_id = ?', [projectId]);
}

// ---------- Страница для клиента ----------

async function loadProject(slug) {
  const current = await require('./slug-service').canonical(String(slug || '').toLowerCase());
  if (!current) return null;
  const row = await db.get(`SELECT * FROM projects WHERE slug = ? AND status = 'active' AND COALESCE(hidden_by_staff, 0) = 0`, [current]);
  return row ? require('./inheritance').withInherited(row) : null;
}

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

async function productsOf(project) {
  if (!project.business_id) return [];
  const rows = await db.all(`SELECT * FROM products WHERE business_id = ? AND status = 'active' ORDER BY position, created_at`, [project.business_id]).catch(() => []);
  return rows.map(r => ({
    name: line(r.name, 60),
    price: r.price_mode === 'free' ? 'Бесплатно' : (r.price_mode === 'on_request' || !r.price_label ? 'Цена по запросу' : line(r.price_label, 30)),
    points: [r.result, r.format, r.duration].map(x => line(x, 80)).filter(Boolean).slice(0, 5)
  })).filter(p => p.name);
}

function goLabelOf(go, names) {
  if (go === 'book') return 'Записаться ↓';
  if (go === 'input') return 'Написать вопрос';
  return names[go] ? `Смотреть: ${names[go].toLowerCase()} ↓` : '';
}

/**
 * Страница, как её видит клиент: только включённые и заполненные блоки, отзывы — настоящие, FAQ и цены —
 * введённые экспертом. Вопрос после блока — с ответами эксперта (телефон показывает их сразу, без сервера).
 */
async function publicPage(project, page) {
  const expertName = await require('./chat-service').expertNameOf(project);
  const owner = await db.get('SELECT * FROM users WHERE id = ?', [project.owner_id]);
  const pub = owner ? require('./profile-service').toPublicUser(owner) : {};
  const faq = require('./faq').normalizeFaq(project.faq);
  const reviews = (await require('./review-service').publicReviews(project.id)).reviews || [];
  const marketplace = require('./marketplace-service');
  const blocks = [];
  for (const b of normalizeBlocks(page.blocks)) {
    if (!b.on) continue;
    const f = b.fields;
    const out = { id: b.id, type: b.type, name: b.type === 'about' && firstName(expertName) ? `О ${firstName(expertName)}` : TRACK_NAMES[b.type], fields: f };
    let filled = true;
    if (b.type === 'hero') filled = Boolean(f.title);
    if (b.type === 'why') filled = Boolean(f.title && f.text);
    if (b.type === 'program' || b.type === 'inside') filled = Boolean(f.title && f.items.length >= 2);
    if (b.type === 'about') filled = Boolean(f.text);
    if (b.type === 'reviews') { out.reviews = reviews.map(r => ({ name: r.authorName || r.name || '', rating: r.rating, text: r.text })).filter(r => r.text); filled = out.reviews.length > 0; }
    if (b.type === 'faq') { out.faq = faq; filled = faq.length > 0; }
    if (b.type === 'pricing') {
      out.products = (f.items.length ? f.items : await productsOf(project)).map((p, i) => ({ id: `${b.id}:${i}`, ...p }));
      filled = out.products.length > 0;
    }
    if (filled) blocks.push({ ...out, question: b.question });
  }
  const names = Object.fromEntries(blocks.map(b => [b.id, b.name]));
  for (const b of blocks) {
    const q = b.question;
    if (!q || q.options.length < 2) { b.question = null; continue; }
    b.question = {
      text: q.text,
      options: q.options.map(o => {
        const go = o.go && (GO_SPECIAL.includes(o.go) || names[o.go]) ? o.go : null;
        return { label: o.label, answer: o.answer, go, goLabel: go ? (o.goLabel || goLabelOf(go, names)) : '' };
      })
    };
  }
  const has = (type) => blocks.some(b => b.type === type);
  const ownChips = normalizeChips(page.chips);
  const canPick = Boolean(pickQuestions(blocks).first);
  const chips = ownChips.length ? ownChips : [
    canPick ? 'Подобрать под меня' : null,
    has('pricing') ? 'Сколько стоит?' : null,
    has('program') ? 'Как это проходит?' : null,
    has('reviews') ? 'Есть отзывы?' : null,
    firstName(expertName) ? `Расскажите про ${firstName(expertName)}` : null,
    has('program') ? 'А если я брошу?' : null
  ].filter(Boolean);
  return {
    slug: project.slug,
    status: page.status,
    blocks,
    chips,
    canPick,
    expert: { name: expertName, photoUrl: pub.photoUrl || null, roleTitle: project.role_title || 'ИИ-консультант', niche: '' },
    cta: { kind: marketplace.ctaKindOf(project), label: (project.cta_label || '').trim() || marketplace.CTA_LABELS[marketplace.ctaKindOf(project)] },
    priceMode: marketplace.priceModeOf(project)
  };
}

// «Подобрать под меня»: вопрос после первого блока, потом после программы (их варианты написал эксперт)
function pickQuestions(blocks) {
  const withQ = blocks.filter(b => b.question && b.question.options && b.question.options.length >= 2);
  const first = withQ.find(b => b.type === 'hero') || null;
  const second = withQ.find(b => b.type === 'program') || null;
  return { first, second };
}

async function pageFor(slug) {
  const project = await loadProject(slug);
  if (!project) throw new LandingError('AI-продавец не найден или выключен', 404, 'NOT_FOUND');
  const page = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [project.id]);
  if (!page || page.status !== 'published') throw new LandingError('Страница пока не готова', 404, 'LANDING_NOT_PUBLISHED');
  return { project, page, view: await publicPage(project, page) };
}

// Люди бизнеса (владелец, помощник) в цифрах лендинга не считаются
async function isTeam(project, userId) {
  if (userId === project.owner_id) return true;
  if (!project.business_id) return false;
  return Boolean(await require('./business-service').roleIn(project.business_id, userId).catch(() => null));
}

/** Что этот человек уже сделал на странице: окошки, ответы на вопросы, докуда дошёл. */
async function myState(project, view, userId) {
  const lead = await db.get('SELECT * FROM clients WHERE project_id = ? AND external_client_id = ?', [project.id, userId]);
  const progress = await db.get('SELECT max_block, max_index FROM landing_progress WHERE project_id = ? AND user_id = ?', [project.id, userId]);
  const state = { windows: [], answers: {}, progress: progress ? { block: progress.max_block, index: Number(progress.max_index) || 0 } : null };
  if (!lead) return state;
  const rows = await db.all(
    `SELECT * FROM conversations WHERE client_id = ? AND landing_kind IS NOT NULL ORDER BY created_at ASC, id ASC`, [lead.id]
  );
  const windows = new Map();
  for (const r of rows) {
    if (r.landing_kind === 'window' && r.landing_window) {
      if (!windows.has(r.landing_window)) windows.set(r.landing_window, { id: r.landing_window, blockId: r.landing_block, messages: [] });
      const w = windows.get(r.landing_window);
      w.blockId = r.landing_block || w.blockId;
      w.messages.push({ from: r.sender === 'client' ? 'client' : (r.sender === 'ai' ? 'ai' : 'expert'), text: r.text });
    }
    if (r.landing_kind === 'question' && r.sender === 'client') {
      const block = view.blocks.find(b => b.id === r.landing_block);
      const i = block && block.question ? block.question.options.findIndex(o => o.label === r.text) : -1;
      if (i >= 0) state.answers[r.landing_block] = i;
    }
  }
  state.windows = [...windows.values()];
  return state;
}

async function noteProgress(project, view, userId, blockIndex) {
  if (await isTeam(project, userId)) return;
  const index = Math.max(0, Math.min(view.blocks.length - 1, parseInt(blockIndex, 10) || 0));
  const block = view.blocks[index] ? view.blocks[index].id : null;
  const row = await db.get('SELECT * FROM landing_progress WHERE project_id = ? AND user_id = ?', [project.id, userId]);
  // Человек впервые дошёл до блока (дальше, чем был) — событие landing_block_reached
  const reached = () => require('./analytics-service').capture('landing_block_reached', userId, { consultant_id: project.id, block: block || '', index });
  if (!row) {
    await db.run('INSERT INTO landing_progress (project_id, user_id, max_block, max_index, views) VALUES (?, ?, ?, ?, 1)', [project.id, userId, block, index]);
    if (blockIndex !== undefined && blockIndex !== null) reached();
  } else if (blockIndex === undefined || blockIndex === null) {
    await db.run('UPDATE landing_progress SET views = views + 1, last_at = CURRENT_TIMESTAMP WHERE project_id = ? AND user_id = ?', [project.id, userId]);
  } else if (index > Number(row.max_index)) {
    await db.run('UPDATE landing_progress SET max_index = ?, max_block = ?, last_at = CURRENT_TIMESTAMP WHERE project_id = ? AND user_id = ?', [index, block, project.id, userId]);
    reached();
  }
}

async function leadOf(project, userId) {
  const chat = require('./chat-service');
  // Эксперт или помощник на своей странице («Посмотреть как клиент») — проверочная переписка, в цифры не идёт
  const lead = await chat.leadForUser(project, userId, { entry: (await isTeam(project, userId)) ? 'self' : 'landing' });
  if (lead.status === 'new') await db.run(`UPDATE clients SET status = 'active' WHERE id = ? AND status = 'new'`, [lead.id]);
  return lead;
}

async function remember(lead, pair) {
  if (!pair) return;
  const fresh = await db.get('SELECT qualification_answers FROM clients WHERE id = ?', [lead.id]);
  const answers = { ...parseJson(fresh && fresh.qualification_answers), [pair.key]: pair.value };
  await db.run('UPDATE clients SET qualification_answers = ? WHERE id = ?', [JSON.stringify(answers), lead.id]);
}

/**
 * Ответ на вопрос после блока: три сообщения в переписку (вопрос, выбор, ответ эксперта) с пометкой блока.
 * ИИ здесь не вызывается — ответ заранее написал эксперт; лимит гостя не тратится.
 */
async function answerQuestion(slug, userId, { blockId, option } = {}) {
  const { project, page, view } = await pageFor(slug);
  const block = view.blocks.find(b => b.id === String(blockId || ''));
  if (!block || !block.question) throw new LandingError('Такого вопроса на странице нет', 400, 'NO_QUESTION');
  const i = parseInt(option, 10);
  const opt = block.question.options[i];
  if (!opt) throw new LandingError('Такого варианта нет', 400, 'NO_OPTION');
  const chat = require('./chat-service');
  const lead = await leadOf(project, userId);
  const landing = { block: block.id, kind: 'question' };
  await chat.saveMessage(lead, { type: 'si' }, block.question.text, null, { landing });
  await chat.saveMessage(lead, { type: 'client' }, opt.label, null, { landing });
  await chat.saveMessage(lead, { type: 'si' }, opt.answer, null, { landing });
  // Что запомнить о человеке (цель, время…) — из полного вопроса (у публичного вида remember скрыт)
  const raw = normalizeBlocks(page.blocks).find(b => b.id === block.id);
  const rawOpt = raw && raw.question ? raw.question.options.find(o => o.label === opt.label) : null;
  await remember(lead, rawOpt && rawOpt.remember);
  if (!(await isTeam(project, userId))) {
    require('./analytics-service').capture('landing_question_answered', userId, { consultant_id: project.id, block: block.id, option_index: i });
  }
  return { answer: opt.answer, go: opt.go, goLabel: opt.goLabel };
}

// ---------- Окошко «Под вас» ----------

const guestAiByIp = new Map();
function ipCount(ip, add = 0) {
  if (!ip) return 0;
  const day = new Date().toISOString().slice(0, 10);
  const row = guestAiByIp.get(ip);
  const n = row && row.day === day ? row.n : 0;
  if (add) guestAiByIp.set(ip, { day, n: n + add });
  return n + add;
}

async function guestAiToday(guestId) {
  const since = sqlTime(new Date(Date.now() - 24 * 3600 * 1000));
  const row = await db.get(
    `SELECT COUNT(*) AS n FROM conversations
     WHERE sender = 'ai' AND landing_kind = 'window' AND created_at >= ?
       AND client_id IN (SELECT id FROM clients WHERE external_client_id = ?)`,
    [since, guestId]
  );
  return Number(row && row.n) || 0;
}

function pageText(view) {
  const out = [];
  for (const b of view.blocks) {
    const f = b.fields || {};
    const parts = [f.title, f.subtitle, f.text, f.credential].filter(Boolean);
    for (const it of f.items || []) parts.push([it.title || it.name, it.text, it.price, (it.points || []).join(', ')].filter(Boolean).join(' — '));
    for (const p of b.products || []) parts.push(`[${p.id}] ${p.name} — ${p.price}${p.points && p.points.length ? ' (' + p.points.join(', ') + ')' : ''}`);
    for (const q of b.faq || []) parts.push(`В: ${q.q} О: ${q.a}`);
    if (b.reviews && b.reviews.length) parts.push(`Настоящих отзывов: ${b.reviews.length}`);
    out.push(`[${b.id}] ${b.name}: ${parts.join('. ')}`);
  }
  return out.join('\n');
}

// Без ИИ: ответ из «Вопросов и ответов» эксперта, если слова вопроса совпадают
const words = (text) => String(text || '').toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(w => w.length >= 4).map(w => w.slice(0, 6));
function faqMatch(faq, text) {
  const asked = new Set(words(text));
  if (!asked.size) return null;
  let best = null;
  for (const item of faq) {
    const hits = words(item.q).filter(w => asked.has(w)).length;
    if (hits && (!best || hits > best.hits)) best = { item, hits };
  }
  return best && (best.hits >= 2 || asked.size <= 2) ? best.item : null;
}

/**
 * Вопрос человека → окошко «Под вас». body: { text, currentBlockId, windowId?, pick?, retry? }.
 * Возвращает { window: { id, blockId, question, answer, options, recommend, handoff, jumpBlockId, paused } }.
 */
async function ask(slug, who, body = {}, ip = '') {
  const { project, view } = await pageFor(slug);
  const chat = require('./chat-service');
  const blockIds = view.blocks.map(b => b.id);
  const current = blockIds.includes(String(body.currentBlockId || '')) ? String(body.currentBlockId) : blockIds[0];
  const lead = await leadOf(project, who.userId);

  // Окошко: новое или продолжение (ответ кнопкой внутри окошка / повтор после входа)
  let windowId = body.windowId ? String(body.windowId).slice(0, 40) : null;
  let windowRows = [];
  if (windowId) {
    windowRows = await db.all(`SELECT * FROM conversations WHERE client_id = ? AND landing_window = ? ORDER BY created_at ASC, id ASC`, [lead.id, windowId]);
    if (!windowRows.length) throw new LandingError('Окошко не найдено', 404, 'NO_WINDOW');
  }
  const isPick = body.pick === true || (windowId && windowId.startsWith('wp_'));
  let text = line(body.text, QUESTION_LIMIT);
  const last = windowRows[windowRows.length - 1];
  const retry = body.retry === true && last && last.sender === 'client';
  if (retry) text = last.text;
  if (!text) throw new LandingError('Напишите вопрос', 400, 'EMPTY');
  if (!windowId) windowId = `${isPick ? 'wp' : 'w'}_${crypto.randomBytes(6).toString('hex')}`;
  let blockId = windowRows.length ? (windowRows[0].landing_block || current) : current;

  const past = await chat.history(project.id, lead.id);
  const saveQuestion = async (block) => {
    if (!retry) await chat.saveMessage(lead, { type: 'client' }, text, null, { landing: { block, kind: 'window', window: windowId } });
  };
  const base = { id: windowId, blockId, question: text, answer: null, options: [], recommend: null, handoff: false, jumpBlockId: null, paused: false };

  // Эксперт отвечает сам — ИИ молчит, вопрос виден эксперту
  if (chat.isSiPaused(lead)) {
    await saveQuestion(blockId);
    return { window: { ...base, paused: true } };
  }
  // Лимиты: гость — в сутки на устройство и с адреса; вошедший — как в чате
  if (who.guest) {
    if ((await guestAiToday(who.userId)) >= config.landingGuestAiPerDay || ipCount(ip) >= config.landingGuestAiPerIp) {
      await saveQuestion(blockId);
      require('./analytics-service').capture('landing_guest_limit', who.userId, { consultant_id: project.id });
      throw Object.assign(new LandingError(GUEST_LIMIT_TEXT, 429, 'GUEST_LIMIT'), { window: { ...base, pending: true } });
    }
  } else {
    const settings = require('./ai-settings').settingsOf(project);
    const limit = Math.min(chat.MAX_CLIENT_LIMIT, Number(settings.clientLimit) || chat.DEFAULT_CLIENT_LIMIT);
    if (past.filter(m => m.sender === 'ai').length >= limit || (await chat.siRepliesToday(who.userId)) >= chat.DAILY_SI_REPLIES_PER_PERSON) {
      await saveQuestion(blockId);
      throw Object.assign(new LandingError(SELLER_LIMIT_TEXT, 429, 'SELLER_LIMIT'), { window: { ...base, pending: true } });
    }
  }

  let result = null;
  // «Подобрать под меня» по вопросам эксперта: без выдумок и без ИИ
  const pick = pickQuestions(view.blocks);
  if (isPick && pick.first) {
    const afterHero = view.blocks[1] ? view.blocks[1].id : blockId;
    if (!windowRows.length) blockId = afterHero;
    const firstOpt = pick.first.question.options.find(o => o.label === text);
    const secondOpt = pick.second ? pick.second.question.options.find(o => o.label === text) : null;
    if (firstOpt) {
      result = pick.second
        ? { answer: `${firstOpt.answer} ${pick.second.question.text}`, options: pick.second.question.options.map(o => o.label) }
        : { answer: firstOpt.answer, jumpBlockId: firstOpt.go && blockIds.includes(firstOpt.go) ? firstOpt.go : null };
    } else if (secondOpt) {
      const pricing = view.blocks.find(b => b.type === 'pricing');
      result = { answer: secondOpt.answer, jumpBlockId: secondOpt.go && blockIds.includes(secondOpt.go) ? secondOpt.go : (pricing ? pricing.id : null) };
    } else if (!windowRows.length) {
      result = { answer: pick.first.question.text, options: pick.first.question.options.map(o => o.label) };
    }
  }
  if (!result) {
    let knowledge = [];
    const si = require('./si-engine');
    if (si.isConfigured()) knowledge = await require('./brain-service').contextFor(project.id, text).catch(() => []);
    const lead2 = await db.get('SELECT qualification_answers FROM clients WHERE id = ?', [lead.id]);
    const ai = await si.generateLandingReply({
      project, expertName: await chat.expertNameOf(project), pageText: pageText(view), history: past,
      userText: text, knowledge, answers: parseJson(lead2 && lead2.qualification_answers)
    });
    if (ai) {
      const asked = si.takeAskExpert(ai.answer);
      const products = view.blocks.flatMap(b => b.products || []);
      const rec = ai.recommendProduct ? products.find(p => p.id === ai.recommendProduct) : null;
      if (!windowRows.length) blockId = ai.blockId && blockIds.includes(ai.blockId) ? ai.blockId : current;
      result = {
        answer: line(asked.text || ai.answer, 600),
        options: ai.options.map(o => line(o, 40)).filter(Boolean).slice(0, 4),
        recommend: rec ? { id: rec.id, name: rec.name, price: rec.price } : null,
        handoff: ai.handoff || Boolean(asked.question)
      };
    } else {
      const faq = view.blocks.find(b => b.type === 'faq');
      const hit = faq ? faqMatch(faq.faq, text) : null;
      if (hit) {
        if (!windowRows.length) blockId = faq.id;
        result = { answer: hit.a.slice(0, 600) };
      } else {
        result = { answer: NO_ANSWER_TEXT, handoff: true };
      }
    }
  }

  await saveQuestion(blockId);
  await chat.saveMessage(lead, { type: 'si' }, result.answer, null, { landing: { block: blockId, kind: 'window', window: windowId } });
  if (who.guest) ipCount(ip, 1);
  if (windowRows.length && windowRows[0].landing_block !== blockId) {
    await db.run('UPDATE conversations SET landing_block = ? WHERE client_id = ? AND landing_window = ?', [blockId, lead.id, windowId]);
  }
  if (result.handoff) await chat.askExpert(project, lead, text.slice(0, 300), text);
  // Откуда вопрос: поле, подсказка, «Подобрать под меня», кнопка внутри окошка (повтор после входа — не новый вопрос)
  if (!retry && !(await isTeam(project, who.userId))) {
    const from = ASK_FROM.includes(body.from) ? body.from : (isPick ? 'pick' : (windowRows.length ? 'window_option' : 'input'));
    require('./analytics-service').capture('landing_ai_asked', who.userId, { consultant_id: project.id, from, block: blockId, handoff: Boolean(result.handoff) });
  }
  await chat.analyzeAndApply(project, lead, past, text).catch(() => {});
  return {
    window: {
      ...base,
      blockId,
      answer: result.answer,
      options: result.options || [],
      recommend: result.recommend || null,
      handoff: Boolean(result.handoff),
      jumpBlockId: result.jumpBlockId || null
    }
  };
}

module.exports = {
  GUEST_NAME,
  LandingError,
  TYPES,
  MIN_BLOCKS,
  MAX_BLOCKS,
  NO_ANSWER_TEXT,
  TRACK_NAMES,
  productsOf,
  normalizeBlocks,
  normalizeChips,
  savePage,
  pageFor,
  myState,
  noteProgress,
  isTeam,
  answerQuestion,
  ask,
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
