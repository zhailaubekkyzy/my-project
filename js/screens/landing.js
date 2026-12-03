// landing.js - Живой лендинг AI-продавца для клиента (docs/LIVE-LANDING.md, разделы 4–6; вариант Б, решения 29–30 нояб.).
//
// Отдельная страница на весь экран по адресу /l/<slug> (или ?startapp=L_<slug>): без меню и шапки приложения.
// Лендинг эксперта из блоков → после каждого блока вопрос с ответами эксперта (сразу, без сервера) → внизу поле
// «Спросите — отвечу прямо на странице»: ответ ИИ — окошко «✦ Под вас» ПЕРЕД блоком по теме. Сверху трек «где я»,
// после далёкого перехода — кнопка «Вы остановились». Читать можно без входа; первое действие создаёт гостя
// (один на устройство на все лендинги), при входе всё переносится в аккаунт, переписка — в «Чатах».
//
// Разметка собирается чистыми функциями (SF.landing.html.*: их проверяют тесты без браузера), а живая страница
// меняет только нужные куски (окошко, вопрос, трек), чтобы не сбивать прокрутку и анимации.
(function (window) {
  const SF = window.SF = window.SF || {};
  const RETURN_KEY = 'sf_landing_return';
  const CLOSED_KEY = 'sf_lp_closed';
  const FAR = 250;          // дальше — запоминаем место чтения (5.5)
  const NEAR = 40;          // ближе — человек сам вернулся
  const BACK_MIN_MS = 1200; // кнопка не исчезает раньше
  const READ_LINE = 140;    // текущий блок — последний, чей верх выше «верх ленты + 140 px»
  const DOTS_MS = 700;      // точки перед ответом эксперта
  const MAX_CHIPS = 4;
  const MAX_PLACES = 5;
  const PICK_TEXT = 'Подобрать под меня';
  const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
  // Тексты, которые пишет сервер (не эксперт): их переводит словарь js/i18n.js, поэтому без data-no-tr
  const SERVER_TEXTS = new Set(['Цена по запросу', 'Бесплатно', 'Купить', 'Получить бесплатно', 'Записаться на консультацию', 'Узнать цену', 'Задать вопрос',
    'Точного ответа на странице нет, угадывать не буду. Передала вопрос эксперту — ответ придёт в Чаты.']);
  const own = (text) => (SERVER_TEXTS.has(String(text || '').trim()) ? '' : ' data-no-tr');

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
  const js = (v) => esc(String(v ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
  const initials = (name) => String(name || '').trim().split(/\s+/).slice(0, 2).map(p => p[0] || '').join('').toUpperCase() || 'S';
  const mediaUrl = (path) => (window.smartFlowApi && window.smartFlowApi.mediaUrl ? window.smartFlowApi.mediaUrl(path) : path);
  const store = (kind) => { try { return window[kind]; } catch (e) { return null; } };
  function readJson(kind, key, fallback) {
    try { const v = JSON.parse(store(kind).getItem(key) || 'null'); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function writeJson(kind, key, value) {
    try { store(kind).setItem(key, JSON.stringify(value)); } catch (e) { /* только в памяти вкладки */ }
  }
  const chatIcon = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22z"/></svg>';

  // ---------------- Адрес ----------------
  // /l/<slug> или ?startapp=L_<slug> (ссылка из Telegram и уведомлений)
  function slugFromLocation(loc) {
    const path = String((loc && loc.pathname) || '');
    const m = /^\/l\/([^/?#]+)\/?$/i.exec(path);
    let slug = m ? decodeURIComponent(m[1]) : '';
    if (!slug) {
      const param = new URLSearchParams(String((loc && loc.search) || '')).get('startapp') || '';
      if (/^L_/.test(param)) slug = param.slice(2);
    }
    slug = slug.toLowerCase();
    return SLUG_RE.test(slug) ? slug : null;
  }

  // ---------------- Состояние ----------------
  // Окошко на экране: { id, server (id есть на сервере), blockId, question, picked: [], answer, options, recommend,
  //   handoff, jumpBlockId, loading, error, limit ('GUEST_LIMIT' | 'SELLER_LIMIT'), limitText, paused }
  function windowsFromMe(me) {
    return ((me && me.windows) || []).map(w => {
      const msgs = w.messages || [];
      const clientMsgs = msgs.filter(m => m.from === 'client');
      const last = msgs[msgs.length - 1];
      const lastAnswer = [...msgs].reverse().find(m => m.from !== 'client');
      return {
        id: w.id,
        server: true,
        blockId: w.blockId,
        question: clientMsgs.length ? clientMsgs[0].text : '',
        picked: clientMsgs.slice(1).map(m => m.text),
        answer: lastAnswer ? lastAnswer.text : '',
        options: [],
        recommend: null,
        handoff: false,
        jumpBlockId: null,
        // Вопрос без ответа (лимит гостя, ошибка): после входа ИИ ответит на него сам
        unanswered: Boolean(last && last.from === 'client')
      };
    }).filter(w => w.question);
  }

  function newState(slug) {
    return {
      slug,
      status: 'loading', // loading | empty | error | ok
      emptyCanChat: false,
      errorCode: '',
      page: null,
      me: null,
      isTeam: false,
      signedIn: false,
      answers: {},     // blockId → номер варианта
      typing: {},      // blockId → идут точки перед ответом
      windows: [],
      closed: new Set(readJson('localStorage', CLOSED_KEY, [])),
      used: new Set(), // заданные подсказки исчезают
      current: 0,
      places: [],      // стопка мест чтения: { top, name }
      sending: false,
      sheet: null,     // { from, text, then }
      google: undefined
    };
  }

  // ---------------- Разметка (чистые функции) ----------------
  const blockById = (st, id) => (st.page ? st.page.blocks.find(b => b.id === id) : null);
  const bookBlock = (st) => (st.page ? st.page.blocks.find(b => b.type === 'book') : null);
  const winsOf = (st, blockId) => st.windows.filter(w => w.blockId === blockId);
  const roleOf = (st) => (st.page && st.page.expert && st.page.expert.roleTitle) || 'ИИ-консультант';
  const expertFirst = (st) => firstName(st.page && st.page.expert && st.page.expert.name);

  function avatar(expert, cls = '') {
    const photo = expert && expert.photoUrl ? mediaUrl(expert.photoUrl) : '';
    return photo
      ? `<img class="lp-ava ${cls}" src="${esc(photo)}" alt="" />`
      : `<span class="lp-ava ${cls}" aria-hidden="true" data-no-tr>${esc(initials(expert && expert.name))}</span>`;
  }

  function header(st) {
    const e = (st.page && st.page.expert) || {};
    const name = [e.name, e.niche].filter(Boolean).join(' · ');
    return `
      <div class="lp-head-row">
        ${st.page ? avatar(e) : '<span class="lp-ava ds-skel" aria-hidden="true"></span>'}
        <div class="lp-name" data-no-tr>${st.page ? esc(name) : '<span class="ds-skel ds-skel-line" style="width:60%;display:block"></span>'}</div>
        ${st.page ? `<button type="button" class="lp-chat-btn" onclick="SF.landing.chat('header')"><span>${chatIcon}Чат</span></button>` : ''}
      </div>`;
  }

  function track(st) {
    const blocks = (st.page && st.page.blocks) || [];
    if (!blocks.length) return '';
    const cur = Math.min(st.current, blocks.length - 1);
    const wins = st.windows.length;
    const parts = blocks.map((b, i) => {
      const cls = i === cur ? 'now' : (i < cur ? 'done' : '');
      const dot = winsOf(st, b.id).length ? '<span class="lp-track-dot" aria-hidden="true"></span>' : '';
      return `<button type="button" class="lp-track-part ${cls}" aria-label="${esc(b.name)}" onclick="SF.landing.goBlock('${js(b.id)}')">${dot}</button>`;
    }).join('');
    return `
      <div class="lp-track" id="lp-track">
        <div class="lp-track-top">
          <span class="lp-track-num">${cur + 1} из ${blocks.length}</span>
          <span class="lp-track-name">${esc(blocks[cur].name)}</span>
          ${wins ? `<button type="button" class="lp-track-wins" onclick="SF.landing.nextWindow()"><b>✦</b> Под вас · ${wins}</button>` : ''}
        </div>
        <div class="lp-track-bar">${parts}</div>
      </div>`;
  }

  function goButton(st, go, label, cls = '') {
    if (!go) return '';
    const red = go === 'book' || (bookBlock(st) && go === bookBlock(st).id);
    return `<button type="button" class="lp-go ${red ? 'red' : ''} ${cls}" onclick="SF.landing.go('${js(go)}')"><span>${esc(label)}</span></button>`;
  }

  function blockBody(st, b) {
    const f = b.fields || {};
    const e = st.page.expert || {};
    switch (b.type) {
      case 'hero': {
        const photo = e.photoUrl ? mediaUrl(e.photoUrl) : '';
        return `
          ${f.badge ? `<span class="lp-badge" data-no-tr>${esc(f.badge)}</span>` : ''}
          <h1 class="lp-h" data-no-tr>${esc(f.title)}</h1>
          ${f.subtitle ? `<p class="lp-p" data-no-tr>${esc(f.subtitle)}</p>` : ''}
          ${photo ? `<div class="lp-hero-photo"><img src="${esc(photo)}" alt="" /><div class="lp-hero-plate" data-no-tr>${esc(e.name)}${f.credential ? `<span>${esc(f.credential)}</span>` : ''}</div></div>` : ''}
          <div class="lp-btns">
            ${bookBlock(st) ? `<button type="button" class="lp-btn lp-btn-red" onclick="SF.landing.go('book')"><span${own(st.page.cta.label)}>${esc(st.page.cta.label)}</span></button>` : ''}
            <button type="button" class="lp-btn lp-btn-line" onclick="SF.landing.pick()">✦ Подобрать под меня</button>
          </div>`;
      }
      case 'why':
        return `<h2 class="lp-h" data-no-tr>${esc(f.title)}</h2><p class="lp-p" data-no-tr>${esc(f.text)}</p>
          ${(f.items || []).length ? `<div class="lp-items" data-no-tr>${f.items.map((it, i) => `<div class="lp-item"><span class="lp-item-n">${i + 1}</span><span>${it.title ? `<b>${esc(it.title)}</b> ` : ''}${esc(it.text)}</span></div>`).join('')}</div>` : ''}`;
      case 'program':
        return `<h2 class="lp-h" data-no-tr>${esc(f.title)}</h2><div class="lp-steps" data-no-tr>${(f.items || []).map((it, i) => `
          <div class="lp-step"><span class="lp-step-n">${i + 1}</span><div><div class="lp-step-t">${esc(it.title)}</div>${it.text ? `<div class="lp-step-d">${esc(it.text)}</div>` : ''}</div></div>`).join('')}</div>`;
      case 'inside':
        return `<h2 class="lp-h" data-no-tr>${esc(f.title)}</h2><div class="lp-tiles" data-no-tr>${(f.items || []).map(it => `<div class="lp-tile"><b>${esc(it.title)}</b><span>${esc(it.text)}</span></div>`).join('')}</div>`;
      case 'about':
        return `
          ${f.title ? `<h2 class="lp-h" data-no-tr>${esc(f.title)}</h2>` : ''}
          <div class="lp-about-top">${avatar(e)}<div><div class="lp-about-name" data-no-tr>${esc(e.name)}</div>${f.credential ? `<div class="lp-about-cred" data-no-tr>${esc(f.credential)}</div>` : ''}</div></div>
          <p class="lp-p" data-no-tr>${esc(f.text)}</p>
          ${(f.tags || []).length ? `<div class="lp-tags" data-no-tr>${f.tags.map(t => `<span class="lp-tag">${esc(t)}</span>`).join('')}</div>` : ''}`;
      case 'reviews':
        return `<h2 class="lp-h">${f.title ? `<span data-no-tr>${esc(f.title)}</span>` : 'Отзывы'}</h2>
          <div class="lp-reviews" data-no-tr>${(b.reviews || []).map(r => `<div class="lp-review">${esc(r.text)}${r.name ? `<b>${esc(r.name)}</b>` : ''}</div>`).join('')}</div>`;
      case 'pricing':
        return `<h2 class="lp-h">${f.title ? `<span data-no-tr>${esc(f.title)}</span>` : 'Цены'}</h2>
          <div class="lp-prices">${(b.products || []).map(p => `
            <div class="lp-price">
              <div class="lp-price-name" data-no-tr>${esc(p.name)}</div>
              <div class="lp-price-sum"${own(p.price)}>${esc(p.price)}</div>
              ${(p.points || []).length ? `<ul data-no-tr>${p.points.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
              ${bookBlock(st) ? `<button type="button" class="lp-btn lp-btn-teal" onclick="SF.landing.go('book')"><span>Выбрать «<span data-no-tr>${esc(p.name)}</span>»</span></button>` : ''}
            </div>`).join('')}</div>`;
      case 'faq':
        return `<h2 class="lp-h">${f.title ? `<span data-no-tr>${esc(f.title)}</span>` : 'Частые вопросы'}</h2>
          <div class="lp-faq" data-no-tr>${(b.faq || []).map(x => `<details><summary>${esc(x.q)}</summary><p>${esc(x.a)}</p></details>`).join('')}</div>`;
      case 'book':
        return `<div class="lp-book">
            <h2 class="lp-h">${f.title ? `<span data-no-tr>${esc(f.title)}</span>` : 'Готовы начать?'}</h2>
            ${f.text ? `<p class="lp-p" data-no-tr>${esc(f.text)}</p>` : ''}
            <button type="button" class="lp-btn lp-btn-red" onclick="SF.landing.cta()"><span${own(st.page.cta.label)}>${esc(st.page.cta.label)}</span></button>
          </div>`;
      default:
        return '';
    }
  }

  const BG = { why: 'fog', about: 'tint', pricing: 'fog' };
  function block(st, b) {
    return `<section class="lp-block ${BG[b.type] || ''}" data-block="${esc(b.id)}" aria-label="${esc(b.name)}">${blockBody(st, b)}</section>`;
  }

  function question(st, b) {
    const q = b.question;
    if (!q || b.type === 'book') return '';
    const chosen = Object.prototype.hasOwnProperty.call(st.answers, b.id) ? st.answers[b.id] : -1;
    const opt = q.options[chosen];
    let reply = '';
    if (opt && st.typing[b.id]) reply = '<div class="lp-dots" aria-label="Печатает"><i></i><i></i><i></i></div>';
    else if (opt) {
      reply = `<div class="lp-reply"><span data-no-tr>${esc(opt.answer)}</span>${opt.go ? (opt.go === 'input'
        ? `<button type="button" class="lp-go" onclick="SF.landing.go('input')"><span>${esc(opt.goLabel || 'Написать вопрос')}</span></button>`
        : goButton(st, opt.go, opt.goLabel)) : ''}</div>`;
    }
    return `
      <div class="lp-q" data-q="${esc(b.id)}">
        <div class="lp-label"><span class="lp-live" aria-hidden="true"></span><span><span data-no-tr>${esc(roleOf(st))}</span> · вопрос вам</span></div>
        <div class="lp-q-text" data-no-tr>${esc(q.text)}</div>
        <div class="lp-opts" data-no-tr>${q.options.map((o, i) => `<button type="button" class="lp-opt ${i === chosen ? 'on' : ''}" aria-pressed="${i === chosen}" onclick="SF.landing.answer('${js(b.id)}', ${i})">${esc(o.label)}</button>`).join('')}</div>
        ${reply}
      </div>`;
  }

  function windowHtml(st, w) {
    const closed = st.closed.has(w.id);
    const jump = w.jumpBlockId && w.jumpBlockId !== w.blockId ? blockById(st, w.jumpBlockId) : null;
    let body = '';
    if (w.loading) {
      body = '<div class="lp-wait"><span class="lp-dots" aria-hidden="true"><i></i><i></i><i></i></span>готовлю ответ под вас…</div>';
    } else if (w.error) {
      body = `<div class="lp-win-err">Не получилось ответить${w.error === '-' ? '' : ` (код ${esc(w.error)})`}</div>
        <div class="lp-win-actions"><button type="button" class="lp-btn lp-btn-quiet" onclick="SF.landing.retry('${js(w.id)}')">Повторить</button></div>`;
    } else if (w.limit === 'GUEST_LIMIT') {
      body = `<div class="lp-answer">Чтобы продолжить разговор, войдите — переписка и ответы сохранятся</div>
        <div class="lp-win-actions"><button type="button" class="lp-btn lp-btn-dark" onclick="SF.landing.chat('limit')">Войти</button></div>`;
    } else if (w.limit) {
      body = `<div class="lp-answer">${esc(w.limitText || 'Дальше лучше спросить эксперта лично: нажмите «Продолжить в чате» — ответ придёт туда.')}</div>
        <div class="lp-win-actions"><button type="button" class="lp-btn lp-btn-quiet" onclick="SF.landing.chat('window')">${chatIcon} Продолжить в чате</button></div>`;
    } else {
      const who = expertFirst(st);
      body = `
        ${w.answer ? `<div class="lp-answer"${own(w.answer)}>${esc(w.answer)}</div>` : ''}
        ${(w.options || []).map(o => `<button type="button" class="lp-win-opt" data-no-tr onclick="SF.landing.option('${js(w.id)}', '${js(o)}')">${esc(o)}</button>`).join('')}
        ${w.recommend ? `<div class="lp-rec"><div class="lp-rec-text"><span>Подходит вам</span><b><span data-no-tr>${esc(w.recommend.name)}</span>${w.recommend.price ? ` · <span${own(w.recommend.price)}>${esc(w.recommend.price)}</span>` : ''}</b></div>
          ${bookBlock(st) ? `<button type="button" class="lp-btn lp-btn-red" onclick="SF.landing.go('book')"><span${own(st.page.cta.label)}>${esc(st.page.cta.label || 'Записаться')}</span></button>` : ''}</div>` : ''}
        ${w.handoff || w.paused ? `<span class="lp-pill">Передано${who ? ` <span data-no-tr>${esc(who)}</span>` : ' эксперту'} · ответ придёт в Чаты</span>` : ''}
        <div class="lp-win-actions">
          ${jump ? `<button type="button" class="lp-btn lp-btn-line" onclick="SF.landing.goBlock('${js(jump.id)}')">Смотреть: ${esc(String(jump.name).toLowerCase())} ↓</button>` : ''}
          <button type="button" class="lp-btn lp-btn-quiet" onclick="SF.landing.chat('window')">${chatIcon} Продолжить в чате</button>
        </div>`;
    }
    return `
      <div class="lp-win ${closed ? 'closed' : ''}" data-win="${esc(w.id)}" data-for="${esc(w.blockId)}">
        <button type="button" class="lp-win-head" aria-expanded="${!closed}" onclick="SF.landing.toggle('${js(w.id)}')">
          <span class="lp-win-star" aria-hidden="true">✦</span><span class="lp-win-title">Под вас</span>
          <span class="lp-win-sub">${closed ? `· «<span data-no-tr>${esc(w.question)}</span>»` : '· ответ ИИ'}</span>
          <span class="lp-win-toggle">${closed ? 'Открыть' : 'Свернуть'}</span>
        </button>
        <div class="lp-win-body">
          <div class="lp-asked">Вы спросили: <b data-no-tr>«${esc(w.question)}»</b></div>
          ${(w.picked || []).length ? `<div class="lp-picked" data-no-tr>${w.picked.map(p => `<span>${esc(p)}</span>`).join('')}</div>` : ''}
          ${body}
        </div>
      </div>`;
  }

  function feed(st) {
    const blocks = st.page.blocks;
    return blocks.map(b => `${winsOf(st, b.id).map(w => windowHtml(st, w)).join('')}${block(st, b)}${question(st, b)}`).join('') +
      '<div class="lp-powered">работает на SmartFlow</div>';
  }

  function chips(st) {
    if (!st.page) return '';
    return (st.page.chips || []).filter(c => !st.used.has(c)).slice(0, MAX_CHIPS)
      .map(c => `<button type="button" class="lp-chip" onclick="SF.landing.chip('${js(c)}')">${esc(c)}</button>`).join('');
  }

  function bar(st) {
    return `
      <div class="lp-chips" id="lp-chips">${chips(st)}</div>
      <form class="lp-form" onsubmit="SF.landing.submit(event)">
        <input class="lp-input" id="lp-input" name="text" maxlength="500" autocomplete="off" enterkeyhint="send" placeholder="${st.sending ? 'Подождите ответ' : 'Спросите — отвечу прямо на странице'}" aria-label="Ваш вопрос" ${st.page ? '' : 'disabled'} />
        <button type="submit" class="lp-send" aria-label="${st.sending ? 'Подождите ответ' : 'Отправить'}" ${st.sending || !st.page ? 'disabled' : ''}>↑</button>
      </form>`;
  // Высота панели не меняется (ни подсказкой, ни исчезнувшими подсказками): иначе лента «уезжает» во время прокрутки
  }

  function back(st, readTop) {
    const top = st.places[st.places.length - 1];
    if (!top) return '';
    const up = top.top < readTop;
    return `
      <div class="lp-back" id="lp-back">
        <button type="button" class="lp-back-main" onclick="SF.landing.back()">
          ${st.places.length > 1 ? `<span class="lp-back-count">${st.places.length}</span>` : ''}
          <span class="lp-back-arrow" aria-hidden="true">${up ? '↑' : '↓'}</span>
          <span class="lp-back-lines"><span>Вы остановились</span><b>«${esc(top.name)}»</b></span>
        </button>
        <button type="button" class="lp-back-x" aria-label="Убрать" onclick="SF.landing.clearPlaces()"><span>×</span></button>
      </div>`;
  }

  // Сколько человек сделал на этой странице (для текста шторки)
  function actionsCount(st) {
    return Object.keys(st.answers).length + st.windows.reduce((n, w) => n + 1 + (w.picked || []).length, 0);
  }

  function sheet(st) {
    if (!st.sheet) return '';
    const who = st.page ? st.page.expert.name : '';
    const k = actionsCount(st);
    const text = st.sheet.text || (k
      ? `Все ваши вопросы и ответы со страницы (${k}) перейдут в раздел «Чаты». Там же придёт ответ ${who}.`
      : `Переписка с помощницей и ответы ${who} будут в разделе «Чаты».`);
    return `
      <div class="lp-sheet-bg" onclick="if (event.target === this) SF.landing.closeSheet()">
        <div class="lp-sheet" role="dialog" aria-modal="true" aria-labelledby="lp-sheet-title">
          <div class="lp-sheet-top"><h2 id="lp-sheet-title">Сохраним разговор в Чатах</h2><button type="button" class="lp-sheet-x" aria-label="Закрыть" onclick="SF.landing.closeSheet()">×</button></div>
          <p>${esc(text)}</p>
          ${st.google ? '<button type="button" class="lp-btn lp-btn-line" onclick="SF.landing.login(\'google\')">Войти через Google</button>' : ''}
          <button type="button" class="lp-btn ${st.google ? 'lp-btn-line' : 'lp-btn-dark'}" onclick="SF.landing.login('email')">Войти по почте</button>
          <small>Без входа можно читать страницу и задавать вопросы здесь</small>
        </div>
      </div>`;
  }

  function stateBody(st) {
    if (st.status === 'loading') {
      return `<div class="lp-state">${[0, 1, 2].map(() => (SF.ds && SF.ds.skeleton ? SF.ds.skeleton({ rows: 2, thumb: false }) : '<div class="ds-skel" style="height:120px"></div>')).join('')}</div>`;
    }
    if (st.status === 'empty') {
      const btn = st.emptyCanChat ? { text: 'Написать AI-продавцу', onclick: 'SF.landing.openPlainChat()' } : null;
      return `<div class="lp-state">${SF.ds && SF.ds.empty ? SF.ds.empty({ title: 'Страница пока не готова', button: btn }) : 'Страница пока не готова'}</div>`;
    }
    if (st.status === 'error') {
      const text = 'Не удалось открыть страницу. Проверьте интернет и попробуйте ещё раз';
      return `<div class="lp-state">${SF.ds && SF.ds.error ? SF.ds.error({ text, code: st.errorCode, retry: 'SF.landing.reload()' }) : esc(text)}</div>`;
    }
    return '';
  }

  function page(st) {
    const ok = st.status === 'ok';
    return `
      <div class="lp">
        <div class="lp-col" id="lp-col">
          <header class="lp-head" id="lp-head">${st.isTeam ? '<div class="lp-self">Вы (проверка) · ваши действия не попадают в цифры</div>' : ''}${header(st)}${ok ? track(st) : ''}</header>
          <main class="lp-feed" id="lp-feed">${ok ? feed(st) : stateBody(st)}</main>
          <div id="lp-back-slot"></div>
          <footer class="lp-bar" id="lp-bar">${ok ? bar(st) : (st.status === 'loading' ? bar({ ...st, page: null }) : '')}</footer>
          <div id="lp-sheet-slot">${sheet(st)}</div>
        </div>
      </div>`;
  }

  // ---------------- Живая страница ----------------
  let st = null;
  let root = null;
  let jumpedAt = 0;
  let progressSent = -1;
  let progressAt = 0;
  let saveAt = 0;
  let winCycle = -1;
  let tmpSeq = 0;
  let guestMem = null;

  const api = () => window.smartFlowApi;
  const $ = (sel) => (root ? root.querySelector(sel) : null);
  const feedEl = () => $('#lp-feed');

  function translate(el) {
    if (el && SF.translateDom) SF.translateDom(el);
  }

  function draw() {
    if (!root) return;
    const feedNow = feedEl();
    const keep = feedNow ? feedNow.scrollTop : 0;
    root.innerHTML = page(st);
    const f = feedEl();
    if (f && keep) f.scrollTop = keep;
    if (f) f.addEventListener('scroll', onScroll, { passive: true });
    drawBack();
    translate(root);
  }

  function drawPart(sel, html) {
    const el = $(sel);
    if (!el) return;
    el.outerHTML = html;
    translate($(sel));
  }
  const drawTrack = () => { const el = $('#lp-track'); if (el) drawPart('#lp-track', track(st)); };
  const drawQuestion = (id) => { const b = blockById(st, id); if (b) drawPart(`[data-q="${cssId(id)}"]`, question(st, b)); };
  function drawBar() {
    const el = $('#lp-bar');
    if (!el) return;
    const input = $('#lp-input');
    const value = input ? input.value : '';
    const focused = input && document.activeElement === input;
    el.innerHTML = bar(st);
    const next = $('#lp-input');
    if (next) { next.value = value; if (focused) next.focus(); }
    translate(el);
  }
  function drawBack() {
    const slot = $('#lp-back-slot');
    if (!slot) return;
    const f = feedEl();
    slot.innerHTML = back(st, f ? f.scrollTop : 0);
    // 12 px над нижней панелью (её высота зависит от подсказок и безопасной зоны iPhone)
    const el = $('#lp-back');
    const barEl = $('#lp-bar');
    if (el && barEl) el.style.bottom = `${barEl.offsetHeight + 12}px`;
    translate(slot);
  }
  function drawSheet() {
    const slot = $('#lp-sheet-slot');
    if (!slot) return;
    slot.innerHTML = sheet(st);
    translate(slot);
  }
  const cssId = (id) => String(id).replace(/["\\]/g, '');

  // Окошко: перерисовать на месте, или поставить перед своим блоком (новое — ближе к блоку)
  function placeWindow(w) {
    const f = feedEl();
    if (!f) return null;
    const old = f.querySelector(`[data-win="${cssId(w.id)}"]`);
    const anchor = f.querySelector(`[data-block="${cssId(w.blockId)}"]`);
    if (old && old.getAttribute('data-for') === w.blockId) {
      old.outerHTML = windowHtml(st, w);
    } else {
      if (old) old.remove();
      if (anchor) anchor.insertAdjacentHTML('beforebegin', windowHtml(st, w));
    }
    const el = f.querySelector(`[data-win="${cssId(w.id)}"]`);
    translate(el);
    return el;
  }

  // ---------------- Прокрутка, трек, места чтения ----------------
  function blockEls() {
    const f = feedEl();
    return f ? [...f.querySelectorAll('[data-block]')] : [];
  }

  // Окошки «Под вас» стоят перед своим блоком и считаются его частью: начало блока — его первое окошко
  function currentIndex() {
    const f = feedEl();
    const els = blockEls();
    if (!f || !els.length) return 0;
    if (f.scrollTop + f.clientHeight >= f.scrollHeight - 2) return els.length - 1;
    let cur = 0;
    els.forEach((el, i) => {
      const first = f.querySelector(`[data-for="${cssId(el.getAttribute('data-block'))}"]`);
      const top = first ? Math.min(first.offsetTop, el.offsetTop) : el.offsetTop;
      if (top <= f.scrollTop + READ_LINE) cur = i;
    });
    return cur;
  }

  function currentName() {
    const b = st.page && st.page.blocks[currentIndex()];
    return b ? b.name : '';
  }

  // Любой переход, который делает приложение: плавно, к верху цели с отступом 8 px; дальше 250 px — запомнить место
  function scrollToEl(el, { flash = false, remember = true } = {}) {
    const f = feedEl();
    if (!f || !el) return;
    const top = Math.max(0, el.offsetTop - 8);
    if (remember && Math.abs(top - f.scrollTop) > FAR) {
      st.places.push({ top: f.scrollTop, name: currentName() });
      if (st.places.length > MAX_PLACES) st.places.shift();
      jumpedAt = Date.now();
      drawBack();
    }
    try { f.scrollTo({ top, behavior: 'smooth' }); } catch (e) { f.scrollTop = top; }
    if (flash && el.classList) {
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 2200);
    }
  }

  function onScroll() {
    const f = feedEl();
    if (!f || !st || st.status !== 'ok') return;
    const cur = currentIndex();
    if (cur !== st.current) { st.current = cur; drawTrack(); }
    // Кнопка «Вы остановились» исчезает сама, если человек вернулся к месту
    const top = st.places[st.places.length - 1];
    if (top && Date.now() - jumpedAt > BACK_MIN_MS && Math.abs(f.scrollTop - top.top) < NEAR) {
      st.places.pop();
      drawBack();
    } else if (top) {
      const arrow = $('.lp-back-arrow');
      if (arrow) arrow.textContent = top.top < f.scrollTop ? '↑' : '↓';
    }
    const now = Date.now();
    if (now - saveAt > 400) {
      saveAt = now;
      writeJson('sessionStorage', `sf_lp_pos:${st.slug}`, f.scrollTop);
    }
    noteProgress(cur);
  }

  // «Где уходят»: только с пропуском (чтение без пропуска гостя не создаёт), не чаще раза в 5 с, только вперёд
  function noteProgress(cur) {
    const t = token();
    if (!t || cur <= progressSent || Date.now() - progressAt < 5000) return;
    progressSent = cur;
    progressAt = Date.now();
    api().landing.view(st.slug, t, cur).catch(() => {});
  }

  // ---------------- Пропуск: вошедший или гость ----------------
  function guestToken() {
    if (guestMem) return guestMem;
    try { return window.localStorage.getItem(api().GUEST_KEY) || null; } catch (e) { return null; }
  }
  function saveGuest(t) {
    guestMem = t;
    try { window.localStorage.setItem(api().GUEST_KEY, t); } catch (e) { /* гость живёт в памяти вкладки */ }
  }
  function dropGuest() {
    guestMem = null;
    try { window.localStorage.removeItem(api().GUEST_KEY); } catch (e) { /* нечего убирать */ }
  }
  const token = () => (st && st.signedIn ? api().getToken() : guestToken());

  // Гость создаётся при первом действии, которое пишет на сервер (6.1 п.5)
  async function ensureToken() {
    const t = token();
    if (t) return t;
    const res = await api().landing.guest(SF.lang ? SF.lang() : 'ru');
    saveGuest(res.token);
    return res.token;
  }

  // Действие с пропуском; пропуск гостя устарел (перенесён, удалён) — новый гость и ещё раз
  async function withToken(fn) {
    const t = await ensureToken();
    try {
      return await fn(t);
    } catch (err) {
      if (err.status !== 401) throw err;
      if (st.signedIn) st.signedIn = false;
      else dropGuest();
      return await fn(await ensureToken());
    }
  }

  // ---------------- Загрузка ----------------
  async function load() {
    st.status = st.page ? st.status : 'loading';
    draw();
    const session = api().getToken();
    let res;
    try {
      res = await api().landing.page(st.slug, session || guestToken());
    } catch (err) {
      const code = err.data && err.data.code;
      if (err.status === 404) {
        st.status = 'empty';
        st.emptyCanChat = code === 'LANDING_NOT_PUBLISHED';
      } else {
        st.status = 'error';
        st.errorCode = err.errorCode || (err.data && err.data.errorCode) || '';
      }
      draw();
      return;
    }
    // Пришли с пропуском вошедшего и сервер узнал человека — вошёл; иначе — гость (или пока никто)
    st.signedIn = Boolean(session && res.me);
    if (session && !res.me && guestToken()) {
      try { res = await api().landing.page(st.slug, guestToken()); } catch (e) { /* остаёмся без «моего» */ }
    }
    st.page = res.page;
    st.me = res.me;
    st.isTeam = Boolean(res.isTeam);
    st.answers = {};
    for (const [id, i] of Object.entries((res.me && res.me.answers) || {})) st.answers[id] = Number(i);
    st.windows = windowsFromMe(res.me);
    st.windows.forEach(w => st.used.add(w.question));
    st.status = 'ok';
    draw();
    const f = feedEl();
    const saved = readJson('sessionStorage', `sf_lp_pos:${st.slug}`, 0);
    if (f && saved) f.scrollTop = Number(saved) || 0;
    st.current = currentIndex();
    drawTrack();
    // Открытие — один раз, и без пропуска тоже (сам эксперт и помощник не считаются: это решает сервер)
    api().landing.opened(st.slug, token(), Boolean(SF.inTelegram && SF.inTelegram())).catch(() => {});
    // Вопросы без ответа (лимит гостя): вошедшему ИИ отвечает сам
    if (st.signedIn) st.windows.filter(w => w.unanswered).forEach(w => sendWindow(w, { windowId: w.id, retry: true }));
  }

  // ---------------- Действия ----------------
  // Вопрос после блока: ответ эксперта — сразу (700 мс точек), сервер пишет в переписку параллельно (6.2)
  function answer(blockId, i) {
    const b = blockById(st, blockId);
    if (!b || !b.question || !b.question.options[i]) return;
    st.answers[blockId] = i;
    st.typing[blockId] = true;
    drawQuestion(blockId);
    setTimeout(() => { st.typing[blockId] = false; drawQuestion(blockId); }, DOTS_MS);
    const send = () => withToken(t => api().landing.answer(st.slug, t, blockId, i));
    keep(send().catch(() => new Promise(r => setTimeout(r, 3000)).then(() => send()).catch(() => {})));
  }

  // Запросы, которые ещё идут (ответ на вопрос, вопрос ИИ): перед уходом со страницы (вход, «Чаты») ждём их до 3 с,
  // иначе переход оборвёт запрос и ответ не попадёт в переписку
  const inflight = new Set();
  function keep(promise) {
    inflight.add(promise);
    promise.finally(() => inflight.delete(promise));
    return promise;
  }
  function leave(go) {
    const wait = Promise.race([Promise.allSettled([...inflight]), new Promise(r => setTimeout(r, 3000))]);
    wait.then(go);
  }

  // Вопрос ИИ: окошко сразу перед текущим блоком, лента едет к нему; ответ сервера может перенести окошко (6.3)
  function ask(text, { pick = false, from = 'input' } = {}) {
    text = String(text || '').trim().slice(0, 500);
    if (!text || st.sending || st.status !== 'ok') return;
    const cur = st.page.blocks[currentIndex()] || st.page.blocks[0];
    const w = { id: `tmp_${++tmpSeq}`, server: false, blockId: cur.id, question: text, picked: [], answer: '', options: [], loading: true, pick };
    st.windows.push(w);
    st.used.add(text);
    drawTrack();
    drawBar();
    const el = placeWindow(w);
    scrollToEl(el);
    sendWindow(w, { text, pick, from: pick ? 'pick' : from });
  }

  async function sendWindow(w, extra) {
    st.sending = true;
    w.loading = true;
    w.error = '';
    w.limit = '';
    placeWindow(w);
    drawBar();
    const before = w.blockId;
    try {
      const cur = st.page.blocks[currentIndex()] || st.page.blocks[0];
      const res = await keep(withToken(t => api().landing.ask(st.slug, t, { currentBlockId: cur.id, ...extra })));
      applyWindow(w, res.window);
    } catch (err) {
      const data = err.data || {};
      if (err.status === 429 && (data.code === 'GUEST_LIMIT' || data.code === 'SELLER_LIMIT')) {
        w.limit = data.code;
        w.limitText = data.message || '';
        if (data.window && data.window.id) { swapId(w, data.window.id); w.server = true; }
      } else {
        w.error = err.errorCode || (data && data.errorCode) || '-';
      }
      w.loading = false;
      placeWindow(w);
    } finally {
      st.sending = false;
      drawBar();
    }
    // Ответ сервера поставил окошко перед другим блоком — окошко переезжает, лента едет к нему
    if (w.blockId !== before) scrollToEl(feedEl() && feedEl().querySelector(`[data-win="${cssId(w.id)}"]`));
  }

  function swapId(w, id) {
    if (w.id === id) return;
    const el = feedEl() && feedEl().querySelector(`[data-win="${cssId(w.id)}"]`);
    if (el) el.setAttribute('data-win', id);
    w.id = id;
  }

  function applyWindow(w, res) {
    if (!res) return;
    swapId(w, res.id);
    w.server = true;
    w.unanswered = false;
    w.loading = false;
    w.blockId = blockById(st, res.blockId) ? res.blockId : w.blockId;
    w.answer = res.answer || '';
    w.options = res.options || [];
    w.recommend = res.recommend || null;
    w.handoff = Boolean(res.handoff);
    w.paused = Boolean(res.paused);
    w.jumpBlockId = res.jumpBlockId || null;
    placeWindow(w);
    drawTrack();
  }

  // Ответ кнопкой внутри окошка — в это же окошко (окошко не плодится)
  function option(id, label) {
    const w = st.windows.find(x => x.id === id);
    if (!w || st.sending || !w.server) return;
    w.picked.push(label);
    w.options = [];
    sendWindow(w, { text: label, windowId: w.id, pick: String(w.id).startsWith('wp_') || undefined, from: 'window_option' });
  }

  function retry(id) {
    const w = st.windows.find(x => x.id === id);
    if (!w || st.sending) return;
    if (w.server) sendWindow(w, { windowId: w.id, retry: true });
    else sendWindow(w, { text: w.question, pick: w.pick || undefined });
  }

  // Переходы: к блоку, к записи, к полю вопроса
  function go(target) {
    if (target === 'input') {
      const input = $('#lp-input');
      if (input) input.focus();
      return;
    }
    const b = target === 'book' ? bookBlock(st) : blockById(st, target);
    if (b) goBlock(b.id);
  }
  function goBlock(id) {
    const el = feedEl() && feedEl().querySelector(`[data-block="${cssId(id)}"]`);
    scrollToEl(el, { flash: true });
  }
  function nextWindow() {
    const els = feedEl() ? [...feedEl().querySelectorAll('[data-win]')] : [];
    if (!els.length) return;
    winCycle = (winCycle + 1) % els.length;
    scrollToEl(els[winCycle], { flash: false });
  }
  function backTo() {
    const top = st.places.pop();
    drawBack();
    const f = feedEl();
    if (!top || !f) return;
    try { f.scrollTo({ top: top.top, behavior: 'smooth' }); } catch (e) { f.scrollTop = top.top; }
  }
  function clearPlaces() {
    st.places = [];
    drawBack();
  }
  function toggle(id) {
    if (st.closed.has(id)) st.closed.delete(id); else st.closed.add(id);
    writeJson('localStorage', CLOSED_KEY, [...st.closed].slice(-200));
    const w = st.windows.find(x => x.id === id);
    if (w) placeWindow(w);
  }

  // ---------------- Вход и «Чаты» (6.5), запись (6.6) ----------------
  // Вошедший — сразу в «Чаты» (переписка с этим продавцом); гость — шторка входа
  function chat(from, extra = {}) {
    if (st.signedIn) return toChats(extra);
    st.sheet = { from, text: extra.text || '', then: extra };
    api().landing.authOpened(st.slug, token(), from).catch(() => {});
    drawSheet();
    if (st.google === undefined && api().googleConfig) {
      st.google = null;
      api().googleConfig().then(c => { st.google = (c && c.clientId) || null; if (st.google && st.sheet) drawSheet(); }).catch(() => {});
    }
  }
  function closeSheet() {
    st.sheet = null;
    drawSheet();
  }
  function saveReturn(extra = {}) {
    writeJson('sessionStorage', RETURN_KEY, { slug: st.slug, cta: extra.cta || null, ctaLabel: extra.ctaLabel || '', at: Date.now() });
  }
  function toChats(extra) {
    saveReturn(extra);
    leave(() => window.location.assign('/'));
  }
  function login(method) {
    saveReturn((st.sheet && st.sheet.then) || {});
    if (method === 'google' && st.google && SF.startGoogleLogin) {
      leave(() => SF.startGoogleLogin(st.google));
      return;
    }
    leave(() => window.location.assign('/'));
  }
  function cta() {
    const c = st.page.cta || {};
    api().landing.cta(st.slug, token()).catch(() => {});
    const extra = { cta: c.kind || 'ask', ctaLabel: c.label || '' };
    const who = st.page.expert.name;
    if (c.kind === 'book') extra.text = `Чтобы записать вас, войдите — ${who} пришлёт напоминание`;
    chat('book', extra);
  }
  function openPlainChat() {
    saveReturn({});
    leave(() => window.location.assign('/'));
  }

  // ---------------- Запуск ----------------
  function loadFont() {
    const doc = window.document;
    if (doc.getElementById('ds-font')) return;
    const link = doc.createElement('link');
    link.id = 'ds-font';
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=Golos+Text:wght@400;500;600;700;800&display=swap';
    doc.head.appendChild(link);
  }

  function start(slug) {
    st = newState(slug);
    SF.landing.active = true;
    root = window.document.getElementById('app-root');
    if (!root) return;
    window.document.body.classList.add('lp-mode');
    loadFont();
    load();
  }

  SF.landing = {
    active: false,
    slugFromLocation,
    start,
    reload: () => load(),
    answer,
    ask,
    pick: () => ask(SF.t ? SF.t(PICK_TEXT) : PICK_TEXT, { pick: true }),
    // Подсказка — вопрос на языке человека (по-английски — переведённый текст), но «заданной» помечается исходная
    chip(text) {
      if (text === PICK_TEXT) { st.used.add(text); SF.landing.pick(); return; }
      st.used.add(text);
      ask(SF.t ? SF.t(text) : text, { from: 'chip' });
    },
    submit(e) {
      e.preventDefault();
      const input = $('#lp-input');
      if (!input) return;
      const text = input.value.trim();
      if (!text || st.sending) return;
      input.value = '';
      ask(text);
    },
    option,
    retry,
    go,
    goBlock,
    nextWindow,
    back: backTo,
    clearPlaces,
    toggle,
    chat,
    closeSheet,
    login,
    cta,
    openPlainChat,
    // Для тестов: разметка без браузера
    html: { page, feed, track, question, windowHtml, sheet, back, chips, stateBody },
    newState,
    windowsFromMe,
    state: () => st
  };
})(window);
