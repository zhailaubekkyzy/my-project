// test/landing.e2e.js - Живой лендинг в настоящем браузере (docs/LIVE-LANDING.md, раздел 15, критерии 17–25).
//
// Запуск: npm run test:landing (нужен Playwright с Chromium; в среде Claude он уже есть). Сервер поднимается на
// временной базе SQLite с лендингом нутрициолога, без ключа OpenAI (ответы окошек — из FAQ или «передала эксперту»).
// Снимки экрана — в папку из LANDING_SHOTS (если задана).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const DB_FILE = path.join(os.tmpdir(), `sf-landing-e2e-${process.pid}.db`);
process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'sqlite';
process.env.DB_FILE = DB_FILE;
process.env.JWT_SECRET = 'sf_landing_e2e_secret_only_for_this_check';
process.env.OPENAI_API_KEY = '';
process.env.OPEN_API_KEY = '';
delete process.env.TELEGRAM_ENABLED;
delete process.env.GOOGLE_CLIENT_ID;
// Редактор лендинга в Офисе виден при флаге live-landing (шаг 4)
process.env.FEATURES = 'live-landing:all';

const SHOTS = process.env.LANDING_SHOTS || '';
const PHONE = { width: 390, height: 844 };

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err}`);
  }
}

async function seed() {
  const db = require('../server/db');
  await require('../server/db/migrator').runMigrations({ silent: true });
  const authService = require('../server/services/auth-service');
  const projectService = require('../server/services/project-service');
  const landingService = require('../server/services/landing-service');
  const expert = await authService.findOrCreateTelegramUser({ id: 9900001, first_name: 'Анна', last_name: 'Ким' }, 'expert');
  const make = async (name, slug) => {
    const p = await projectService.createProject(expert.id, { name });
    await db.run(`UPDATE projects SET status = 'active', slug = ?, role_title = 'ИИ-помощница Анны', cta_kind = 'book', cta_label = 'Записаться на разбор' WHERE id = ?`, [slug, p.id]);
    return db.get('SELECT * FROM projects WHERE id = ?', [p.id]);
  };
  const seller = await make('Питание без срывов', 'anna-food');
  await db.run('UPDATE projects SET faq = ? WHERE id = ?', [JSON.stringify([
    { q: 'Можно ли вернуть деньги?', a: 'Да, в течение 7 дней после оплаты — без объяснений.' },
    { q: 'Нужно ли считать калории?', a: 'Нет. Мы учимся собирать тарелку, а не считать.' }
  ]), seller.id]);
  const why = (title) => ({ title, text: 'Сила воли заканчивается к вечеру. Питание держится на привычках, а не на запретах.', items: [
    { title: 'Голодный день.', text: 'Пропущенный обед — и вечером организм добирает своё.' },
    { title: 'Запреты.', text: 'Чем строже правило, тем сильнее срыв.' },
    { title: 'Усталость.', text: 'Еда становится способом отдохнуть.' }
  ] });
  await landingService.savePage(seller.id, { status: 'published', blocks: [
    { type: 'hero', fields: { badge: 'Онлайн-программа · 4 недели', title: 'Есть спокойно — без срывов и диет', subtitle: 'Разберём ваш день и соберём питание, которое держится само.', credential: 'Нутрициолог, 8 лет практики' },
      question: { text: 'Что для вас сейчас главное?', options: [
        { label: 'Перестать срываться вечером', answer: 'Вечерние срывы почти всегда — из-за голодного дня. Ниже — почему так и что с этим делать.', go: 'why', remember: { key: 'goal', value: 'evening' } },
        { label: 'Похудеть без диет', answer: 'Получится через привычки, без запретов. Посмотрите программу.', go: 'program', remember: { key: 'goal', value: 'nodiet' } },
        { label: 'Пока просто смотрю', answer: 'Хорошо! Листайте — а вопросы можно задать внизу.', go: 'input' }
      ] } },
    { type: 'why', fields: why('Почему не работает сила воли'),
      question: { text: 'Какая причина ближе всего вам?', options: [
        { label: 'Голодный день', answer: 'Тогда начнём с обеда: это первая неделя программы.', go: 'program' },
        { label: 'Запреты', answer: 'Запретов не будет — только тарелка.', go: 'inside' }
      ] } },
    { type: 'program', fields: { title: 'Как проходит программа', items: [
      { title: 'Разбор вашего дня', text: 'Смотрим, где голод, а где привычка.' },
      { title: 'Тарелка без запретов', text: 'Собираем питание из того, что вы любите.' },
      { title: 'Вечер без срывов', text: 'Отдельный план на самое трудное время.' },
      { title: 'Закрепление', text: 'Неделя, чтобы всё держалось без меня.' }
    ] }, question: { text: 'Сколько времени в день у вас есть?', options: [
      { label: '10–15 минут', answer: 'Этого хватит. Под ваше время подойдёт «Сама».', go: 'pricing', remember: { key: 'time', value: '10' } },
      { label: 'Около получаса', answer: 'Тогда лучше «С Анной» — с разбором каждую неделю.', go: 'pricing', remember: { key: 'time', value: '30' } }
    ] } },
    { type: 'inside', fields: { title: 'Что внутри', items: [
      { title: '12 уроков', text: 'по 10 минут' }, { title: 'Чат с Анной', text: 'ответы в течение дня' },
      { title: 'Шаблоны тарелок', text: 'на 4 недели' }, { title: 'Разборы', text: 'раз в неделю' }
    ] } },
    { type: 'about', fields: { title: '', credential: 'Нутрициолог, 8 лет практики', text: 'Помогаю есть спокойно. Без диет и подсчёта калорий — только привычки, которые остаются.', tags: ['Диплом нутрициолога', '300+ клиентов'] } },
    { type: 'pricing', fields: { title: 'Выберите формат', items: [
      { name: 'Сама', price: '$49', points: ['12 уроков', 'Шаблоны тарелок'] },
      { name: 'С Анной', price: '$149', points: ['Всё из «Сама»', 'Разбор каждую неделю', 'Чат с Анной'] }
    ] }, question: { text: 'Какой формат вам ближе?', options: [
      { label: 'Сама', answer: 'Отличный старт. Записывайтесь — Анна пришлёт доступ.', go: 'book' },
      { label: 'Пока не знаю', answer: 'Задайте вопрос внизу — отвечу прямо здесь.', go: 'input' }
    ] } },
    { type: 'faq', fields: { title: 'Частые вопросы' } },
    { type: 'book', fields: { title: 'Бесплатный разбор питания', text: '15 минут: разберём ваш день и скажем, какой формат подойдёт.' } }
  ] });
  const draft = await make('Черновик', 'anna-draft');
  await landingService.savePage(draft.id, { status: 'draft', blocks: [{ type: 'hero', fields: { title: 'Черновик' } }] });
  return { db, seller };
}

async function main() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (e) {
    console.log('Playwright не найден — проверка лендинга в браузере пропущена.');
    return;
  }
  const { db } = await seed();
  const { app } = require('../server/index');
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  // Не localhost: там приложение само входит демо-пользователем (только на компьютере разработчика)
  const base = `http://lp.test:${server.address().port}`;
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP lp.test 127.0.0.1'] });
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
  const fresh = async (viewport = PHONE, extra = {}) => {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ...extra });
    const page = await ctx.newPage();
    // Шрифт из Google приходит в случайный момент и сдвигает блоки: в проверке — системный шрифт
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    page.on('pageerror', (err) => { console.log(`    [ошибка на странице] ${err.message}`); });
    return { ctx, page };
  };
  const feedTop = (page) => page.$eval('#lp-feed', el => el.scrollTop);
  const settle = (page, ms = 900) => page.waitForTimeout(ms);
  // Плавная прокрутка закончилась: лента стоит 300 мс; цель — не дальше, чем лента может уехать
  const scrolledTo = async (page, sel) => {
    await page.waitForFunction(() => {
      const f = document.querySelector('#lp-feed');
      const now = f.scrollTop;
      const w = window.__lpLast || { top: -1, at: 0 };
      if (w.top !== now) { window.__lpLast = { top: now, at: Date.now() }; return false; }
      return Date.now() - w.at > 300;
    }, null, { polling: 50, timeout: 5000 });
    const [top, target, max] = await page.$eval(sel, el => {
      const f = document.querySelector('#lp-feed');
      return [f.scrollTop, el.offsetTop - 8, f.scrollHeight - f.clientHeight];
    });
    assert(Math.abs(top - Math.min(max, target)) < 30, `Лента у ${sel}: ${top}, цель ${target}, предел ${max}`);
  };
  const URL = `${base}/l/anna-food`;

  console.log('Живой лендинг в браузере');

  await check('17. Четыре состояния: загрузка (скелет), пусто, ошибка с «Повторить», норма', async () => {
    const { ctx, page } = await fresh();
    let release;
    const gate = new Promise(r => { release = r; });
    await page.route('**/api/landing/anna-food', async (route) => { await gate; await route.continue(); });
    await page.goto(URL);
    await page.waitForSelector('.lp .ds-skel');
    assert(await page.$('#lp-input[disabled]'), 'Поле неактивно, пока страница грузится');
    await shot(page, '17-loading');
    release();
    await page.waitForSelector('[data-block="hero"]');
    await page.unroute('**/api/landing/anna-food');

    await page.goto(`${base}/l/anna-draft`);
    await page.waitForSelector('.ds-empty');
    assert((await page.textContent('.ds-empty')).includes('Страница пока не готова'));
    assert((await page.textContent('.ds-empty')).includes('Написать AI-продавцу'), 'Неопубликованная — кнопка в чат');
    await page.goto(`${base}/l/no-such-seller`);
    await page.waitForSelector('.ds-empty');
    assert(!(await page.$('.ds-empty button')), 'Нет такого продавца — без кнопки');

    let fail = true;
    await page.route('**/api/landing/anna-food', (route) => (fail ? route.abort() : route.continue()));
    await page.goto(URL);
    await page.waitForSelector('.ds-error');
    const errText = await page.textContent('.ds-error');
    assert(/Не удалось открыть страницу/.test(errText) && /код [A-Z0-9]{4}/.test(errText), errText);
    await shot(page, '17-error');
    fail = false;
    await page.click('.ds-error button');
    await page.waitForSelector('[data-block="hero"]');
    await shot(page, '17-normal');
    await ctx.close();
  });

  await check('18. Окошко «Под вас» встаёт перед блоком по теме, следующий блок — за ним', async () => {
    const { ctx, page } = await fresh();
    await page.goto(URL);
    await page.waitForSelector('[data-block="hero"]');
    await page.fill('#lp-input', 'Можно ли вернуть деньги?');
    await page.press('#lp-input', 'Enter');
    await page.waitForSelector('.lp-win .lp-answer');
    await settle(page);
    const order = await page.$eval('.lp-win', el => [el.getAttribute('data-for'), el.nextElementSibling && el.nextElementSibling.getAttribute('data-block')]);
    assert.deepStrictEqual(order, ['faq', 'faq'], 'Окошко прямо перед блоком «Вопросы»');
    assert((await page.textContent('.lp-win .lp-answer')).includes('7 дней'), 'Ответ из FAQ эксперта');
    assert((await page.textContent('.lp-win .lp-asked')).includes('Можно ли вернуть деньги?'));
    await scrolledTo(page, '.lp-win');
    await shot(page, '18-window');
    // Вопрос, на который на странице ответа нет: честно, без выдумок, передано эксперту
    await page.fill('#lp-input', 'А вы работаете с беременными?');
    await page.press('#lp-input', 'Enter');
    await page.waitForFunction(() => document.querySelectorAll('.lp-win .lp-answer').length === 2);
    const last = await page.$$eval('.lp-win', els => els.map(e => e.textContent));
    assert(last.some(t => t.includes('угадывать не буду') && t.includes('Передано Анна')), 'Передано эксперту');
    await ctx.close();
  });

  await check('19. Вопрос после блока: ответ эксперта виден меньше чем через 1 с, даже если сервер отвечает 5 с', async () => {
    const { ctx, page } = await fresh();
    await page.route('**/api/landing/anna-food/answer', async (route) => { await new Promise(r => setTimeout(r, 5000)); await route.continue(); });
    await page.goto(URL);
    await page.waitForSelector('[data-q="hero"]');
    const t0 = Date.now();
    await page.click('[data-q="hero"] .lp-opt >> nth=0');
    assert(await page.$('[data-q="hero"] .lp-opt.on'), 'Выбранный вариант подсвечен сразу');
    assert(await page.$('[data-q="hero"] .lp-dots'), 'Сначала три точки');
    await page.waitForSelector('[data-q="hero"] .lp-reply', { timeout: 1000 });
    assert(Date.now() - t0 < 1000);
    assert((await page.textContent('[data-q="hero"] .lp-reply')).includes('голодного дня'));
    assert((await page.textContent('[data-q="hero"] .lp-go')).includes('Смотреть: почему так ↓'));
    await shot(page, '19-answer');
    // Другой вариант — ответ меняется
    await page.click('[data-q="hero"] .lp-opt >> nth=1');
    await page.waitForFunction(() => (document.querySelector('[data-q="hero"] .lp-reply') || {}).textContent?.includes('без запретов'));
    await ctx.close();
  });

  await check('20. Трек: номер и название меняются при прокрутке, точка над частью с окошком, нажатие ведёт к блоку', async () => {
    const { ctx, page } = await fresh();
    await page.goto(URL);
    await page.waitForSelector('#lp-track');
    assert.strictEqual(await page.textContent('.lp-track-num'), '1 из 8');
    assert.strictEqual(await page.textContent('.lp-track-name'), 'Начало');
    assert.strictEqual(await page.$$eval('.lp-track-part', els => els.length), 8);
    await page.$eval('#lp-feed', (el) => { el.scrollTop = document.querySelector('[data-block="program"]').offsetTop - 20; });
    await page.waitForFunction(() => document.querySelector('.lp-track-name').textContent === 'Программа');
    assert.strictEqual(await page.textContent('.lp-track-num'), '3 из 8');
    // Нажатие на часть «Цены»
    await page.click('.lp-track-part[aria-label="Цены"]');
    await scrolledTo(page, '[data-block="pricing"]');
    assert(await page.$('[data-block="pricing"].flash'), 'Блок подсвечен после перехода');
    // Окошко → точка над частью; «✦ Под вас · 1» ведёт к окошку
    await page.fill('#lp-input', 'Можно ли вернуть деньги?');
    await page.press('#lp-input', 'Enter');
    await page.waitForSelector('.lp-win .lp-answer');
    assert(await page.$('.lp-track-part[aria-label="Вопросы"] .lp-track-dot'), 'Точка над «Вопросы»');
    assert.strictEqual((await page.textContent('.lp-track-wins')).trim(), '✦ Под вас · 1');
    await page.$eval('#lp-feed', (el) => { el.scrollTop = 0; });
    await settle(page, 300);
    await page.click('.lp-track-wins');
    await scrolledTo(page, '.lp-win');
    await shot(page, '20-track');
    await ctx.close();
  });

  await check('21. «Вы остановились»: после перехода > 250 px появляется, возвращает, исчезает сама, «×» убирает', async () => {
    const { ctx, page } = await fresh();
    await page.goto(URL);
    await page.waitForSelector('[data-q="program"]');
    await page.$eval('#lp-feed', (el) => { el.scrollTop = document.querySelector('[data-q="program"]').offsetTop - 200; });
    await settle(page, 300);
    const readAt = await feedTop(page);
    // Короткий переход (≤ 250 px) — кнопки нет
    await page.click('[data-q="program"] .lp-opt >> nth=0');
    await settle(page);
    assert(!(await page.$('#lp-back')), 'Ответ на вопрос сам не прокручивает');
    // Далёкий переход по кнопке действия «Смотреть: цены ↓»
    await page.click('[data-q="program"] .lp-go');
    await settle(page, 1300);
    assert(await page.$('#lp-back'), 'Кнопка появилась');
    assert((await page.textContent('#lp-back')).includes('«Программа»'));
    assert.strictEqual(await page.textContent('.lp-back-arrow'), '↑');
    await shot(page, '21-back');
    await page.click('.lp-back-main');
    await settle(page, 1300);
    assert(Math.abs((await feedTop(page)) - readAt) < 40, 'Вернула к месту чтения');
    assert(!(await page.$('#lp-back')), 'Место снято со стопки');
    // Исчезает сама, когда человек сам вернулся
    await page.click('[data-q="program"] .lp-go');
    await settle(page, 1400);
    assert(await page.$('#lp-back'));
    await page.$eval('#lp-feed', (el, y) => { el.scrollTop = y; }, readAt);
    await settle(page, 300);
    assert(!(await page.$('#lp-back')), 'Сама исчезла у места');
    // «×» убирает все места
    await page.click('[data-q="program"] .lp-go');
    await settle(page, 1300);
    await page.click('.lp-back-x');
    assert(!(await page.$('#lp-back')));
    await ctx.close();
  });

  await check('22. Свёрнутое окошко остаётся свёрнутым после перезагрузки', async () => {
    const { ctx, page } = await fresh();
    await page.goto(URL);
    await page.waitForSelector('[data-block="hero"]');
    await page.fill('#lp-input', 'Нужно ли считать калории?');
    await page.press('#lp-input', 'Enter');
    await page.waitForSelector('.lp-win .lp-answer');
    await page.click('.lp-win-head');
    assert(await page.$('.lp-win.closed'));
    assert((await page.textContent('.lp-win-head')).includes('«Нужно ли считать калории?»'), 'Свёрнутое — с вопросом в шапке');
    await page.reload();
    await page.waitForSelector('.lp-win');
    assert(await page.$('.lp-win.closed'), 'После перезагрузки — свёрнуто, окошко на месте');
    assert(!(await page.$('.lp-win .lp-answer:visible')));
    await page.click('.lp-win-head');
    assert((await page.textContent('.lp-win .lp-answer')).includes('тарелку'), 'Ответ восстановлен с сервера');
    await ctx.close();
  });

  await check('23. Шторка входа с числом действий → вход по почте → «Чаты» с этим продавцом и «Перенесено со страницы»', async () => {
    const { ctx, page } = await fresh();
    let devCode = '';
    page.on('response', async (res) => {
      if (res.url().endsWith('/api/auth/email/start')) { try { devCode = (await res.json()).devCode || ''; } catch (e) { /* ignore */ } }
    });
    await page.goto(URL);
    await page.waitForSelector('[data-q="hero"]');
    await page.click('[data-q="hero"] .lp-opt >> nth=0');
    await page.fill('#lp-input', 'Можно ли вернуть деньги?');
    await page.press('#lp-input', 'Enter');
    await page.waitForSelector('.lp-win .lp-answer');
    await page.click('.lp-chat-btn');
    await page.waitForSelector('.lp-sheet');
    const sheetText = await page.textContent('.lp-sheet');
    assert(sheetText.includes('Сохраним разговор в Чатах'));
    assert(sheetText.includes('со страницы (2) перейдут в раздел «Чаты»'), sheetText);
    assert(!sheetText.includes('Telegram'), 'Telegram выключен — без кнопки Telegram');
    await shot(page, '23-sheet');
    await page.click('text=Войти по почте');
    await page.waitForSelector('#login-email');
    assert(await page.$('text=← Вернуться на страницу'), 'С экрана входа можно вернуться');
    await page.fill('#login-email', 'landing-e2e@example.com');
    await page.click('button[type="submit"]');
    await page.waitForSelector('#login-code');
    assert(devCode, 'Код письма (тестовый режим)');
    await page.fill('#login-code', devCode);
    await page.click('button[type="submit"]');
    await page.waitForSelector('#chat-scroll');
    await page.waitForFunction(() => {
      const t = document.querySelector('#chat-scroll').textContent;
      return t.includes('Перенесено со страницы') && t.includes('Перестать срываться вечером') && t.includes('Можно ли вернуть деньги?');
    });
    const chatText = await page.textContent('#chat-scroll');
    assert(chatText.includes('Перестать срываться вечером') && chatText.includes('Можно ли вернуть деньги?'), `Всё со страницы — в переписке: ${chatText.slice(0, 400)}`);
    assert(await page.$('text=Вернуться на страницу'), 'Назад — на лендинг');
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('sf_guest_token')), null, 'Пропуск гостя больше не нужен');
    await shot(page, '23-chats');
    // Вошедший снова на странице: всё на месте, «Чат» сразу ведёт в переписку
    await page.click('text=Вернуться на страницу');
    await page.waitForSelector('.lp-win .lp-answer');
    assert(await page.$('[data-q="hero"] .lp-opt.on'), 'Ответ на вопрос на месте');
    await page.click('.lp-chat-btn');
    await page.waitForSelector('#chat-scroll');
    const user = await db.get(`SELECT id FROM users WHERE email = 'landing-e2e@example.com'`);
    const lead = await db.get(`SELECT entry FROM clients WHERE external_client_id = ?`, [user.id]);
    assert.strictEqual(lead.entry, 'landing');
    await ctx.close();
  });

  await check('24. 320 px без горизонтальной прокрутки; кнопки ≥ 44 px (кроме частей трека); колонка 480 px на компьютере', async () => {
    const { ctx, page } = await fresh({ width: 320, height: 640 });
    await page.goto(URL);
    await page.waitForSelector('[data-block="book"]');
    await page.click('[data-q="hero"] .lp-opt >> nth=0');
    await page.fill('#lp-input', 'Можно ли вернуть деньги?');
    await page.press('#lp-input', 'Enter');
    await page.waitForSelector('.lp-win .lp-answer');
    await settle(page);
    const wide = await page.evaluate(() => {
      const feed = document.querySelector('#lp-feed');
      return { page: document.documentElement.scrollWidth, feed: feed.scrollWidth - feed.clientWidth };
    });
    assert(wide.page <= 320 && wide.feed <= 0, JSON.stringify(wide));
    const small = await page.$$eval('.lp button', els => els
      .filter(b => !b.classList.contains('lp-track-part') && b.offsetParent)
      .map(b => {
        const r = b.getBoundingClientRect();
        const after = getComputedStyle(b, '::after');
        const grow = after.content !== 'none' && after.position === 'absolute' ? 20 : 0;
        return { text: b.textContent.trim().slice(0, 30), h: r.height + grow };
      })
      .filter(x => x.h < 44));
    assert.deepStrictEqual(small, [], 'Маленькие кнопки');
    await shot(page, '24-320');
    await ctx.close();
    const desk = await fresh({ width: 1280, height: 800 });
    await desk.page.goto(URL);
    await desk.page.waitForSelector('[data-block="hero"]');
    assert.strictEqual(await desk.page.$eval('#lp-col', el => Math.round(el.getBoundingClientRect().width)), 480);
    await shot(desk.page, '24-desktop');
    await desk.ctx.close();
  });

  await check('25. По-английски при ?lang=en: строки страницы переведены, тексты эксперта — нет', async () => {
    const { ctx, page } = await fresh();
    await page.goto(`${URL}?lang=en`);
    await page.waitForSelector('[data-block="hero"]');
    assert.strictEqual(await page.textContent('.lp-track-num'), '1 of 8');
    assert.strictEqual(await page.textContent('.lp-track-name'), 'Start');
    assert.strictEqual(await page.getAttribute('#lp-input', 'placeholder'), 'Ask — I’ll answer right on the page');
    assert((await page.textContent('.lp-chips')).includes('How much is it?'));
    assert((await page.textContent('.lp-powered')).includes('powered by SmartFlow'));
    assert((await page.textContent('[data-block="hero"] h1')).includes('Есть спокойно'), 'Текст эксперта не переводится');
    const ru = await page.$$eval('.lp :not([data-no-tr]):not([data-no-tr] *)', els => els
      .flatMap(el => [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue.trim()))
      .filter(t => /[А-Яа-яЁё]/.test(t) && !/[A-Za-z]/.test(t))); // «Tell me about Анна» — переведено, имя остаётся
    assert.deepStrictEqual(ru, [], `Непереведённое: ${JSON.stringify(ru)}`);
    await page.click('[data-q="hero"] .lp-opt >> nth=0');
    await page.waitForSelector('[data-q="hero"] .lp-reply');
    assert((await page.textContent('[data-q="hero"] .lp-label')).includes('a question for you'));
    await shot(page, '25-en');
    await ctx.close();
  });

  await check('Шаг 4. Редактор в Офисе: черновик, правка блока, публикация, цифры; помощник только смотрит', async () => {
    const { ctx, page } = await fresh();
    let devCode = '';
    page.on('response', async (res) => {
      if (res.url().endsWith('/api/auth/email/start')) { try { devCode = (await res.json()).devCode || ''; } catch (e) { /* ignore */ } }
    });
    // Эксперт входит по почте; у него бизнес-профиль и продавец с карточкой
    const login = async (email) => {
      await page.goto(`${base}/`);
      await page.waitForSelector('#login-email');
      await page.fill('#login-email', email);
      await page.click('button[type="submit"]');
      await page.waitForSelector('#login-code');
      await page.fill('#login-code', devCode);
      await page.click('button[type="submit"]');
      await page.waitForFunction(() => !document.querySelector('#login-code'));
    };
    await login('editor-e2e@example.com');
    const user = await db.get(`SELECT * FROM users WHERE email = 'editor-e2e@example.com'`);
    await db.run('UPDATE users SET profile = ? WHERE id = ?', [JSON.stringify({ displayName: 'Мария Ли', businessAgreedAt: new Date().toISOString() }), user.id]);
    const p = await require('../server/services/project-service').createProject(user.id, { name: 'Йога для спины' });
    await db.run(`UPDATE projects SET status = 'active', offer = 'Спина без боли за 3 недели', description = 'Короткие занятия дома', price_label = '$39' WHERE id = ?`, [p.id]);
    await page.reload();
    await page.waitForFunction(() => window.funnelStore && window.funnelStore.data.office && window.funnelStore.data.office.consultants.length > 0, null, { timeout: 15000 }).catch(() => {});
    await page.evaluate((id) => window.SF.openIn('profile', 'office-consultant', { id, tab: 'analytics' }), p.id);
    await page.waitForSelector('text=Лендинг');
    await page.click('button:has-text("Лендинг")');
    // Пусто → «Собрать черновик»
    await page.waitForSelector('text=Страницы пока нет');
    await shot(page, 'step4-empty');
    await page.click('text=Собрать черновик');
    await page.waitForSelector('text=Блоки ·');
    assert((await page.textContent('#screen-body')).includes('Черновик'));
    await shot(page, 'step4-list');
    // Правка блока «Почему так»: заголовок, текст и вопрос с двумя вариантами
    await page.click('button[aria-label="Править блок Почему так"]');
    await page.fill('[data-path="fields.title"]', 'Почему спина болит');
    await page.fill('[data-path="fields.text"]', 'Мы много сидим, мышцы слабеют.');
    await page.fill('[data-path="question.text"]', 'Где болит?');
    await page.click('text=＋ Добавить вариант');
    await page.click('text=＋ Добавить вариант');
    await page.fill('[data-path="question.options.0.label"]', 'Поясница');
    await page.fill('[data-path="question.options.0.answer"]', 'Начнём с мягких упражнений.');
    await page.selectOption('[data-path="question.options.0.go"]', 'book');
    await page.fill('[data-path="question.options.1.label"]', 'Шея');
    await page.fill('[data-path="question.options.1.answer"]', 'Тут поможет второй урок.');
    await shot(page, 'step4-block');
    await page.click('button:has-text("Сохранить")');
    await page.waitForSelector('text=Блоки ·');
    // Публикация → страница открывается клиентам
    await page.click('button:has-text("Опубликовать")');
    await page.waitForSelector('text=Опубликован');
    await page.waitForSelector('text=Открыли страницу');
    await shot(page, 'step4-published');
    const slug = (await db.get('SELECT slug FROM projects WHERE id = ?', [p.id])).slug;
    const client = await fresh();
    await client.page.goto(`${base}/l/${slug}`);
    await client.page.waitForSelector('[data-q="why"]');
    assert((await client.page.textContent('[data-block="why"]')).includes('Почему спина болит'));
    const sent = client.page.waitForResponse(res => res.url().endsWith(`/api/landing/${slug}/answer`));
    await client.page.click('[data-q="why"] .lp-opt >> nth=0');
    await client.page.waitForSelector('[data-q="why"] .lp-reply');
    assert.strictEqual((await sent).status(), 201, 'Ответ клиента дошёл до сервера');
    assert((await client.page.textContent('[data-q="why"] .lp-go')).includes('Записаться'));
    await client.ctx.close();
    // Цифры обновились (открыли и ответили)
    await page.click('button:has-text("7 дн.")');
    await page.waitForFunction(() => /Ответили на вопрос/.test(document.body.textContent));
    await page.reload();
    await page.evaluate((id) => window.SF.openIn('profile', 'office-landing', { id }), p.id);
    await page.waitForFunction(() => {
      const tiles = [...document.querySelectorAll('#screen-body .text-lg')].map(e => e.textContent);
      return tiles.length >= 2 && tiles[0] === '1' && tiles[1] === '1';
    }, null, { timeout: 10000 }).catch(async (e) => {
      await shot(page, 'step4-stats-fail');
      throw new Error(`Цифры: ${JSON.stringify(await page.$$eval('#screen-body .text-lg', els => els.map(x => x.textContent)))} ${(await page.textContent('#screen-body')).slice(0, 300)}`);
    });
    await ctx.close();
  });

  await browser.close();
  await new Promise(resolve => server.close(resolve));
  db.closeDatabase();
  try { fs.unlinkSync(DB_FILE); } catch (e) { /* ok */ }
  console.log(`\nЛендинг в браузере: ${passed} прошло, ${failed} не прошло`);
  if (failed) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { seed };
