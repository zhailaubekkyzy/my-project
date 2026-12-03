// server/services/landing-editor.js - Живой лендинг, шаг 4: редактор в Офисе, черновик, публикация, цифры
// (docs/LIVE-LANDING.md, раздел 8).
//
// Права: владелец продавца правит; помощник бизнеса только смотрит; остальным — 403. Видно при флаге `live-landing`
// у владельца бизнеса (FEATURES=live-landing:beta → BETA_USERS).
// Кто решает набор блоков (решение владелицы 30 нояб.): у своего продавца — эксперт; у продавца из купленного шаблона —
// автор шаблона (landing_pages.structure_from = 'template:<id>'): эксперт только заполняет тексты, сервер не даёт
// добавить, убрать, выключить или переставить блоки.
const db = require('../db');
const config = require('../config');
const landing = require('./landing-service');

const { LandingError } = landing;
const DRAFT_TYPES = ['hero', 'why', 'program', 'inside', 'about', 'reviews', 'pricing', 'faq', 'book'];
const DAY_MS = 86400 * 1000;

function parseJson(str, fallback) {
  if (!str) return fallback;
  if (typeof str === 'object') return str;
  try { return JSON.parse(str); } catch (e) { return fallback; }
}
const today = (date = new Date()) => date.toISOString().slice(0, 10);
const sqlTime = (date) => date.toISOString().slice(0, 19).replace('T', ' ');

// ---------- Доступ ----------

async function access(userId, projectId, { write = false } = {}) {
  const project = await db.get('SELECT * FROM projects WHERE id = ?', [String(projectId || '')]);
  if (!project) throw new LandingError('AI-продавец не найден', 404, 'NOT_FOUND');
  let role = null;
  if (project.owner_id === userId) role = 'owner';
  else if (project.business_id) {
    const business = require('./business-service');
    if (await business.roleIn(project.business_id, userId).catch(() => null) === business.ROLES.ASSISTANT) role = 'assistant';
  }
  if (!role) throw new LandingError('Нет доступа к этому AI-продавцу', 403, 'ACCESS_DENIED');
  if (!(await require('./app-info').isOn('live-landing', project.owner_id))) {
    throw new LandingError('Лендинг пока доступен не всем', 403, 'FEATURE_OFF');
  }
  if (write && role !== 'owner') throw new LandingError('Править лендинг может только владелец бизнеса', 403, 'OWNER_ONLY');
  return { project, role };
}

// ---------- Что видит эксперт ----------

// Чего не хватает в блоке (красная точка в списке) — те же правила, что у страницы клиента (пустой блок не показывается)
function missingOf(block, { faqCount, reviewCount, productCount }) {
  const f = block.fields || {};
  const out = [];
  if (block.type === 'hero' && !f.title) out.push('Заголовок');
  if (block.type === 'why') { if (!f.title) out.push('Заголовок'); if (!f.text) out.push('Текст'); }
  if (block.type === 'program' || block.type === 'inside') {
    if (!f.title) out.push('Заголовок');
    if ((f.items || []).length < 2) out.push(block.type === 'program' ? 'Хотя бы 2 шага' : 'Хотя бы 2 пункта');
  }
  if (block.type === 'about' && !f.text) out.push('Текст о себе');
  if (block.type === 'reviews' && !reviewCount) out.push('Нет отзывов клиентов — блок скрыт, пока они не появятся');
  if (block.type === 'faq' && !faqCount) out.push('Нет «Вопросов и ответов» в карточке продавца');
  if (block.type === 'pricing' && !(f.items || []).length && !productCount) out.push('Нет продуктов и цен');
  return out;
}

async function counts(project) {
  const faqCount = require('./faq').normalizeFaq(project.faq).length;
  const reviews = (await require('./review-service').publicReviews(project.id)).reviews || [];
  const productCount = (await landing.productsOf(project)).length;
  return { faqCount, reviewCount: reviews.length, productCount };
}

async function view(userId, projectId) {
  const { project, role } = await access(userId, projectId);
  const row = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [project.id]);
  const link = `${config.webAppUrl}/l/${project.slug}`;
  if (!row) return { page: null, role, canEdit: role === 'owner', slug: project.slug, link, types: landing.TYPES, maxBlocks: landing.MAX_BLOCKS };
  const blocks = landing.normalizeBlocks(row.blocks);
  const c = await counts(project);
  return {
    page: {
      status: row.status,
      blocks: blocks.map(b => ({ ...b, missing: b.on ? missingOf(b, c) : [] })),
      chips: parseJson(row.chips, []),
      locked: Boolean(row.structure_from),
      structureFrom: row.structure_from || null,
      publishedAt: row.published_at || null,
      updatedAt: row.updated_at || null
    },
    role,
    canEdit: role === 'owner',
    slug: project.slug,
    link,
    types: landing.TYPES,
    maxBlocks: landing.MAX_BLOCKS,
    faqCount: c.faqCount,
    productCount: c.productCount
  };
}

// ---------- Сохранение ----------

// Длины полей и число блоков проверяются явно (критерий 12): лишнее не обрезается молча, а возвращается ошибкой
const LIMITS = {
  hero: { badge: 30, title: 70, subtitle: 160, credential: 60 },
  why: { title: 80, text: 400, items: [4, { title: 40, text: 160 }] },
  program: { title: 80, items: [8, { title: 60, text: 200 }] },
  inside: { title: 80, items: [6, { title: 40, text: 120 }] },
  about: { title: 80, credential: 60, text: 600, tags: [4, 40] },
  reviews: { title: 80 },
  pricing: { title: 80, items: [4, { name: 60, price: 30, points: [5, 80] }] },
  faq: { title: 80 },
  book: { title: 70, text: 200 }
};
const NAMES = { badge: 'бейдж', title: 'заголовок', subtitle: 'подзаголовок', credential: 'регалия', text: 'текст', items: 'пункты',
  tags: 'метки', name: 'название', price: 'цена', points: 'пункты', label: 'текст кнопки', answer: 'ответ клиенту', goLabel: 'подпись кнопки' };
const len = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().length;

function checkValue(value, limit, where) {
  if (Array.isArray(limit)) {
    const [max, inner] = limit;
    const list = Array.isArray(value) ? value : [];
    if (list.length > max) return `${where}: не больше ${max}`;
    for (const item of list) {
      const err = typeof inner === 'number' ? checkValue(item, inner, where) : checkObject(item || {}, inner, where);
      if (err) return err;
    }
    return null;
  }
  return len(value) > limit ? `${where}: до ${limit} знаков` : null;
}
function checkObject(obj, limits, where) {
  for (const [key, limit] of Object.entries(limits)) {
    const err = checkValue(obj[key], limit, `${where} · ${NAMES[key] || key}`);
    if (err) return err;
  }
  return null;
}

function validate(raw) {
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > landing.MAX_BLOCKS) throw new LandingError(`Блоков не больше ${landing.MAX_BLOCKS}`, 400, 'TOO_MANY_BLOCKS');
  for (const b of list) {
    if (!b || !landing.TYPES.includes(b.type)) throw new LandingError('Неизвестный блок', 400, 'BAD_BLOCK');
    const where = landing.TRACK_NAMES[b.type];
    const err = checkObject(b.fields || {}, LIMITS[b.type], `«${where}»`);
    if (err) throw new LandingError(`Слишком длинно — ${err}`, 400, 'TOO_LONG');
    const q = b.question;
    if (q && typeof q === 'object') {
      if (len(q.text) > 90) throw new LandingError(`Слишком длинно — «${where}» · вопрос: до 90 знаков`, 400, 'TOO_LONG');
      const options = Array.isArray(q.options) ? q.options : [];
      if (options.length > 4) throw new LandingError(`«${where}» · вариантов ответа не больше 4`, 400, 'TOO_LONG');
      for (const o of options) {
        const e = checkObject(o || {}, { label: 40, answer: 300, goLabel: 30 }, `«${where}» · вариант`);
        if (e) throw new LandingError(`Слишком длинно — ${e}`, 400, 'TOO_LONG');
      }
    }
  }
}

const shape = (blocks) => blocks.map(b => `${b.id}:${b.on ? 1 : 0}`).join(',');

async function save(userId, projectId, body = {}) {
  const { project } = await access(userId, projectId, { write: true });
  validate(body.blocks);
  const chips = Array.isArray(body.chips) ? body.chips : undefined;
  if (chips && chips.length > 6) throw new LandingError('Подсказок не больше 6', 400, 'TOO_LONG');
  if (chips && chips.some(c => len(c) > 40)) throw new LandingError('Подсказка — до 40 знаков', 400, 'TOO_LONG');
  const row = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [project.id]);
  if (row && row.structure_from) {
    // Купленный шаблон: блоки задал автор — тот же набор, порядок и включённость
    const before = landing.normalizeBlocks(row.blocks);
    const after = landing.normalizeBlocks(body.blocks);
    if (shape(before) !== shape(after)) {
      throw new LandingError('Блоки задал автор шаблона — их можно только заполнить своим текстом', 403, 'STRUCTURE_LOCKED');
    }
  }
  await landing.savePage(project.id, { blocks: body.blocks, chips });
  return view(userId, projectId);
}

async function setStatus(userId, projectId, published) {
  const { project } = await access(userId, projectId, { write: true });
  const row = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [project.id]);
  if (!row) throw new LandingError('Сначала соберите страницу', 400, 'NO_PAGE');
  if (published) {
    const hero = landing.normalizeBlocks(row.blocks)[0];
    if (!hero.fields.title) throw new LandingError('Заполните заголовок в блоке «Начало» — без него страницу не опубликовать', 400, 'HERO_EMPTY');
  }
  await landing.savePage(project.id, { blocks: landing.normalizeBlocks(row.blocks), status: published ? 'published' : 'draft' });
  return view(userId, projectId);
}

// ---------- Черновик (8 п.2) ----------

// Из того, что эксперт уже заполнил: карточка, профиль, «Вопросы и ответы», продукты. Ничего не выдумываем:
// нет данных — пустое поле (в редакторе — красная точка), отзывы — только настоящие, цены — только введённые.
async function plainDraft(project) {
  const owner = await db.get('SELECT * FROM users WHERE id = ?', [project.owner_id]);
  const profile = owner ? parseJson(owner.profile, {}) : {};
  const expertName = await require('./chat-service').expertNameOf(project);
  const first = String(expertName || '').trim().split(/\s+/)[0] || '';
  const products = await landing.productsOf(project);
  const pricingItems = !products.length && (project.price_label || project.price_mode === 'free')
    ? [{ name: project.name, price: project.price_mode === 'free' ? 'Бесплатно' : project.price_label, points: [] }] : [];
  const priceNames = (products.length ? products : pricingItems).map(p => p.name).slice(0, 3);
  const blocks = DRAFT_TYPES.map(type => ({ type, fields: {} }));
  const by = (type) => blocks.find(b => b.type === type);
  Object.assign(by('hero').fields, {
    title: String(project.offer || project.name || '').slice(0, 70),
    subtitle: String(project.description || '').slice(0, 160),
    credential: String(profile.headline || '').slice(0, 60)
  });
  Object.assign(by('about').fields, {
    credential: String(profile.headline || '').slice(0, 60),
    text: String(profile.bio || profile.regalia || '').slice(0, 600)
  });
  by('pricing').fields.items = pricingItems;
  // Вопросы, которые не требуют знать нишу (7.3): про формат, «остался вопрос», «спросить лично»
  if (priceNames.length) {
    by('pricing').question = { text: 'Какой формат вам ближе?', options: [
      ...priceNames.map(n => ({ label: n.slice(0, 40), answer: 'Хороший выбор. Записывайтесь — пришлю подробности.', go: 'book' })),
      { label: 'Пока не знаю', answer: 'Задайте вопрос внизу страницы — отвечу прямо здесь.', go: 'input' }
    ] };
  }
  by('faq').question = { text: 'Остался вопрос?', options: [
    { label: 'Да, напишу', answer: 'Напишите его внизу страницы — отвечу прямо здесь.', go: 'input' },
    { label: 'Нет, всё понятно', answer: 'Тогда записывайтесь — начнём.', go: 'book' }
  ] };
  if (first) {
    by('about').question = { text: `Хотите задать вопрос лично ${first}?`.slice(0, 90), options: [
      { label: 'Да', answer: 'Напишите вопрос внизу страницы — передам его.', go: 'input' },
      { label: 'Пока нет', answer: 'Хорошо, листайте дальше.', go: null }
    ] };
  }
  return blocks;
}

// С ключом OpenAI: ИИ (TEMPLATE_MODEL) пишет тексты блоков и вопросы по карточке, профилю и Мозгу. Цены, отзывы и
// цифры он не задаёт — их сервер берёт только из введённого экспертом.
async function aiDraft(project, base) {
  const si = require('./si-engine');
  if (!si.isConfigured()) return null;
  const owner = await db.get('SELECT * FROM users WHERE id = ?', [project.owner_id]);
  const profile = owner ? parseJson(owner.profile, {}) : {};
  const knowledge = await require('./brain-service').contextFor(project.id, `${project.offer || ''} ${project.description || ''}`).catch(() => []);
  const faq = require('./faq').normalizeFaq(project.faq);
  const products = await landing.productsOf(project);
  const facts = [
    `Название: ${project.name || ''}`, `Оффер: ${project.offer || ''}`, `Описание: ${project.description || ''}`,
    `Ниша: ${project.niche || ''}`, `О себе: ${profile.bio || ''}`, `Регалии: ${profile.regalia || ''}`, `Результаты: ${profile.results || ''}`,
    `Продукты: ${products.map(p => `${p.name} (${p.price})`).join('; ')}`,
    `Вопросы и ответы: ${faq.map(x => `${x.q} — ${x.a}`).join(' | ')}`,
    `Материалы: ${(knowledge || []).map(k => (k.text || k.content || '')).join('\n').slice(0, 6000)}`
  ].join('\n');
  const raw = await si.callOpenAI([
    { role: 'system', content: [
      'Ты собираешь черновик лендинга эксперта из блоков. Пиши на языке материалов эксперта, коротко, тепло, без давления.',
      'Опирайся ТОЛЬКО на сведения ниже. Чего нет в сведениях — оставь пустую строку. Не выдумывай цифры, результаты, отзывы,',
      'гарантии, сроки, регалии и цены. Не обещай доход и здоровье. Без медицинских советов.',
      'Верни JSON {"blocks":[...]} с блоками в порядке: hero, why, program, inside, about, pricing, faq.',
      'Поля: hero {badge ≤30, title ≤70, subtitle ≤160}; why {title ≤80, text ≤400, items:[{title ≤40, text ≤160}] до 4};',
      'program {title ≤80, items:[{title ≤60, text ≤200}] 2–8}; inside {title ≤80, items:[{title ≤40, text ≤120}] 2–6};',
      'about {title ≤80, text ≤600, tags:[≤40] до 4}; pricing {title ≤80}; faq {title ≤80}.',
      'У каждого блока кроме book — question {text ≤90, options:[{label ≤40, answer ≤300, go}] 2–4}: вопрос клиенту и',
      'готовые ответы эксперта; go — тип блока, куда вести (why, program, inside, about, pricing, faq), "book" (запись),',
      '"input" (написать вопрос) или null.'
    ].join(' ') },
    { role: 'user', content: facts }
  ], { model: config.templateModel, response_format: { type: 'json_object' }, max_completion_tokens: 4000, timeoutMs: 150000 });
  const data = parseJson(raw, null);
  const list = data && Array.isArray(data.blocks) ? data.blocks : null;
  if (!list) return null;
  return base.map(b => {
    const ai = list.find(x => x && x.type === b.type);
    if (!ai || b.type === 'reviews' || b.type === 'book') return b;
    const fields = { ...(ai.fields || ai) };
    delete fields.type; delete fields.question;
    if (b.type === 'pricing') { delete fields.items; return { ...b, fields: { ...b.fields, title: fields.title || '' }, question: b.question || ai.question }; }
    if (b.type === 'faq') return { ...b, fields: { title: fields.title || '' }, question: ai.question || b.question };
    if (b.type === 'hero') return { ...b, fields: { ...fields, credential: b.fields.credential }, question: ai.question || b.question };
    return { ...b, fields, question: ai.question || b.question };
  });
}

async function draft(userId, projectId) {
  const { project } = await access(userId, projectId, { write: true });
  const row = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [project.id]);
  if (row) throw new LandingError('Страница уже есть — правьте её блоки', 409, 'PAGE_EXISTS');
  const withInherited = await require('./inheritance').withInherited(project);
  const base = await plainDraft(withInherited);
  const blocks = (await aiDraft(withInherited, base).catch(() => null)) || base;
  await landing.savePage(project.id, { blocks, status: 'draft' });
  return view(userId, projectId);
}

// Купленный шаблон запускается новым продавцом: его лендинг — снимок страницы продавца шаблона на момент запуска,
// черновиком; набор блоков дальше задаёт автор (structure_from), эксперт заполняет своим текстом
async function copyFromTemplate(sourceProjectId, targetProjectId, funnelId) {
  if (!sourceProjectId) return false;
  const row = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [sourceProjectId]);
  if (!row) return false;
  await landing.savePage(targetProjectId, {
    blocks: landing.normalizeBlocks(row.blocks), chips: parseJson(row.chips, []), status: 'draft', structureFrom: `template:${funnelId}`
  });
  return true;
}

// ---------- Цифры (8 п.7) ----------

// Открытия считаются всем (и тем, кто только читал); люди бизнеса — нет
async function countOpen(project, userId, { guest = false, inTelegram = false } = {}) {
  if (userId && await landing.isTeam(project, userId)) return;
  // is_guest — не вошедший (гость или читатель без пропуска)
  require('./analytics-service').capture('landing_viewed', userId || null, { consultant_id: project.id, is_guest: Boolean(guest || !userId), in_telegram: Boolean(inTelegram) });
  const day = today();
  const res = await db.run('UPDATE landing_views SET opens = opens + 1 WHERE project_id = ? AND day = ?', [project.id, day]);
  if (!res || !res.changes) {
    await db.run('INSERT INTO landing_views (project_id, day, opens, cta) VALUES (?, ?, 1, 0)', [project.id, day])
      .catch(() => db.run('UPDATE landing_views SET opens = opens + 1 WHERE project_id = ? AND day = ?', [project.id, day]));
  }
}
async function countCta(project, userId) {
  if (userId && await landing.isTeam(project, userId)) return;
  require('./analytics-service').capture('landing_cta_clicked', userId || null, { consultant_id: project.id, cta_kind: require('./marketplace-service').ctaKindOf(project) });
  const day = today();
  const res = await db.run('UPDATE landing_views SET cta = cta + 1 WHERE project_id = ? AND day = ?', [project.id, day]);
  if (!res || !res.changes) {
    await db.run('INSERT INTO landing_views (project_id, day, opens, cta) VALUES (?, ?, 0, 1)', [project.id, day])
      .catch(() => db.run('UPDATE landing_views SET cta = cta + 1 WHERE project_id = ? AND day = ?', [project.id, day]));
  }
}

async function stats(userId, projectId, daysRaw) {
  const { project, role } = await access(userId, projectId);
  if (role !== 'owner') throw new LandingError('Цифры видит владелец бизнеса', 403, 'OWNER_ONLY');
  const days = String(daysRaw) === '7' ? 7 : 30;
  const since = new Date(Date.now() - days * DAY_MS);
  const sinceTime = sqlTime(since);
  const row = await db.get('SELECT * FROM landing_pages WHERE project_id = ?', [project.id]);
  const views = await db.get('SELECT COALESCE(SUM(opens), 0) AS opens, COALESCE(SUM(cta), 0) AS cta FROM landing_views WHERE project_id = ? AND day >= ?', [project.id, today(since)]);
  // Люди со страницы: клиенты этого продавца, кроме проверочных (эксперт, помощник — entry 'self')
  const people = async (kind) => Number((await db.get(
    `SELECT COUNT(DISTINCT c.id) AS n FROM conversations m JOIN clients c ON c.id = m.client_id
      WHERE c.project_id = ? AND COALESCE(c.entry, '') <> 'self' AND m.landing_kind = ? AND m.sender = 'client' AND m.created_at >= ?`,
    [project.id, kind, sinceTime]
  )).n) || 0;
  const answered = await people('question');
  const asked = await people('window');
  // Вошли и перешли в чат: со страницы, вошедшие (не гости), написали в чат уже не со страницы
  const toChat = Number((await db.get(
    `SELECT COUNT(DISTINCT c.id) AS n FROM clients c JOIN users u ON u.id = c.external_client_id
      WHERE c.project_id = ? AND c.entry = 'landing' AND COALESCE(u.is_guest, 0) = 0
        AND EXISTS (SELECT 1 FROM conversations m WHERE m.client_id = c.id AND m.landing_kind IS NULL AND m.sender = 'client' AND m.created_at >= ?)`,
    [project.id, sinceTime]
  )).n) || 0;
  // «Где уходят»: сколько людей дошли до каждого блока (по самому дальнему блоку, который человек видел)
  const team = [project.owner_id];
  if (project.business_id) {
    for (const m of await db.all('SELECT user_id FROM business_members WHERE business_id = ?', [project.business_id]).catch(() => [])) team.push(m.user_id);
  }
  const progress = (await db.all('SELECT user_id, max_index FROM landing_progress WHERE project_id = ? AND last_at >= ?', [project.id, sinceTime]))
    .filter(p => !team.includes(p.user_id));
  let reach = [];
  if (row) {
    const view = await landing.pageFor(project.slug).then(r => r.view).catch(() => null);
    const blocks = view ? view.blocks : [];
    reach = blocks.map((b, i) => ({ id: b.id, name: b.name, people: progress.filter(p => Number(p.max_index) >= i).length }));
  }
  return {
    days,
    opened: Number(views && views.opens) || 0,
    answered,
    asked,
    toChat,
    ctaClicks: Number(views && views.cta) || 0,
    reach
  };
}

// Открыли шторку входа (кнопка «Чат», «Продолжить в чате», «Войти» при лимите, «Запись»)
const AUTH_FROM = ['header', 'window', 'limit', 'book'];
async function authOpened(project, userId, from) {
  if (userId && await landing.isTeam(project, userId)) return;
  require('./analytics-service').capture('landing_auth_opened', userId || null, { consultant_id: project.id, from: AUTH_FROM.includes(from) ? from : 'header' });
}

module.exports = { authOpened, access, view, save, setStatus, draft, plainDraft, copyFromTemplate, countOpen, countCta, stats, missingOf };
