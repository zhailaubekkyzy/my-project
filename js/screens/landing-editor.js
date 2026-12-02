// landing-editor.js - Живой лендинг, шаг 4: редактор в Офисе (docs/LIVE-LANDING.md, раздел 8).
//
// Где: Настройки → Мои бизнесы → Офис → Мои SI-продавцы → продавец → «Лендинг» (экран office-landing).
// Видно при флаге `live-landing` и в бизнес-профиле. Владелец правит; помощник только смотрит.
// Набор блоков у своего продавца задаёт эксперт; у продавца из купленного шаблона — автор шаблона (locked):
// эксперт только заполняет тексты. Экран в четырёх состояниях: загрузка, пусто, ошибка, норма.
(function (window) {
  const SF = window.SF = window.SF || {};
  const store = () => window.funnelStore;
  const api = () => window.smartFlowApi;
  const esc = (v) => SF.esc(v);
  const js = (v) => SF.js(v);

  const NAMES = { hero: 'Начало', why: 'Почему так', program: 'Программа', inside: 'Что внутри', about: 'Обо мне', reviews: 'Отзывы', pricing: 'Цены', faq: 'Вопросы', book: 'Запись' };
  // Поля блоков (раздел 7.1) и их длины — те же, что проверяет сервер
  const FORMS = {
    hero: [['badge', 'Бейдж', 30], ['title', 'Заголовок', 70], ['subtitle', 'Подзаголовок', 160, true], ['credential', 'Регалия под фото', 60]],
    why: [['title', 'Заголовок', 80], ['text', 'Текст', 400, true], ['items', 'Причины', 4, [['title', 'Начало жирным', 40], ['text', 'Текст', 160]]]],
    program: [['title', 'Заголовок', 80], ['items', 'Шаги (от 2)', 8, [['title', 'Название шага', 60], ['text', 'Описание', 200, true]]]],
    inside: [['title', 'Заголовок', 80], ['items', 'Плитки (от 2)', 6, [['title', 'Название', 40], ['text', 'Описание', 120]]]],
    about: [['title', 'Заголовок (необязательно)', 80], ['credential', 'Регалия', 60], ['text', 'О себе', 600, true], ['tags', 'Метки (образование, сертификаты)', 4, 40]],
    reviews: [['title', 'Заголовок', 80]],
    pricing: [['title', 'Заголовок', 80], ['items', 'Карточки цен (пусто — продукты из Мозга)', 4, [['name', 'Название', 60], ['price', 'Цена', 30], ['points', 'Пункты', 5, 40]]]],
    faq: [['title', 'Заголовок', 80]],
    book: [['title', 'Заголовок', 70], ['text', 'Текст', 200, true]]
  };
  const NOTES = {
    reviews: 'Отзывы — только настоящие, от купивших клиентов. Пока их нет, блок не показывается.',
    faq: 'Вопросы берутся из «Вопросы и ответы» в карточке продавца.',
    pricing: 'Цены — только те, что вы ввели. Пусто — показываются продукты бизнеса из Мозга.'
  };
  const INFO = 'Страница, где клиент читает о вас и задаёт вопросы ИИ. Ответы ИИ появляются прямо на странице, а вся переписка — в «Чатах» после входа.';

  // Загруженное: { data, error, loading } по продавцу; цифры — по «продавец|дни»
  const cache = {};
  const statsCache = {};
  const drafts = {}; // правка блока: копия, пока не сохранили
  let busy = false;

  const notify = () => store().notify();
  const slot = (id) => (cache[id] = cache[id] || { data: null, error: null, loading: false });

  async function load(id, force = false) {
    const s = slot(id);
    if (s.loading || (s.data && !force)) return;
    s.loading = true;
    try {
      s.data = await api().landingEditor.get(id);
      s.error = null;
    } catch (err) {
      s.error = err;
    }
    s.loading = false;
    notify();
  }
  async function loadStats(id, days, force = false) {
    const key = `${id}|${days}`;
    if (statsCache[key] && !force) return;
    statsCache[key] = { loading: true };
    try {
      statsCache[key] = { data: await api().landingEditor.stats(id, days) };
    } catch (err) {
      statsCache[key] = { error: err };
    }
    notify();
  }

  // ---------------- Экран: список блоков ----------------
  function head(c, d) {
    const page = d.page;
    const status = page ? (page.status === 'published' ? '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#81D8D0] text-[#08302c]">Опубликован</span>' : '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-sunken text-muted border border-line">Черновик</span>') : '';
    return `
      <div class="glass-card-3d p-4 space-y-3">
        <div class="flex items-center gap-2">
          <span class="text-sm font-extrabold text-ink flex-1 min-w-0 truncate">Лендинг · ${esc(c.name)}</span>
          ${status}
          ${SF.info(INFO)}
        </div>
        <div class="p-2.5 rounded-xl bg-sunken border border-line flex items-center gap-2">
          <span class="text-xs font-mono text-brand truncate flex-1">${esc(d.link)}</span>
          <button onclick="SF.copyText('${js(d.link)}')" class="px-2 py-1 rounded-lg btn-3d-tiffany text-[11px] flex items-center gap-1"><i data-lucide="copy" class="w-3 h-3"></i>Скопировать</button>
        </div>
        ${page ? `
          <div class="grid grid-cols-2 gap-2">
            <button onclick="SF.openLink('${js(d.link)}')" class="py-2.5 rounded-xl btn-3d-dark text-xs flex items-center justify-center gap-1.5"><i data-lucide="eye" class="w-3.5 h-3.5"></i>Посмотреть как клиент</button>
            ${d.canEdit ? (page.status === 'published'
              ? `<button onclick="SF.landingEditor.publish('${js(c.id)}', false)" class="py-2.5 rounded-xl btn-3d-dark text-xs">Снять с публикации</button>`
              : `<button onclick="SF.landingEditor.publish('${js(c.id)}', true)" class="py-2.5 rounded-xl btn-3d-tiffany text-xs font-bold">Опубликовать</button>`) : ''}
          </div>` : ''}
      </div>`;
  }

  function blockList(c, d) {
    const page = d.page;
    const blocks = page.blocks;
    const canStructure = d.canEdit && !page.locked;
    const rows = blocks.map((b, i) => {
      const fixed = b.type === 'hero' || b.type === 'book';
      const name = NAMES[b.type] + (blocks.filter(x => x.type === b.type).length > 1 ? ` · ${b.id}` : '');
      const title = (b.fields && (b.fields.title || b.fields.name)) || '';
      return `
        <div class="flex items-center gap-2 p-2.5 rounded-xl bg-card border border-line ${b.on ? '' : 'opacity-60'}">
          <button onclick="SF.push('office-landing', { id: '${js(c.id)}', block: '${js(b.id)}' })" class="flex-1 min-w-0 text-left flex items-center gap-2" aria-label="Править блок ${esc(name)}">
            <span class="w-6 text-center text-[11px] text-faint">${i + 1}</span>
            <span class="flex-1 min-w-0">
              <span class="block text-sm font-bold text-ink truncate">${esc(name)}${b.question ? ' <span class="text-[10px] font-semibold text-brand">· вопрос</span>' : ''}</span>
              ${title ? `<span class="block text-[11px] text-muted truncate">${esc(title)}</span>` : ''}
            </span>
            ${b.missing && b.missing.length ? `<span class="w-2.5 h-2.5 rounded-full bg-rose-500 flex-shrink-0" aria-label="Не хватает: ${esc(b.missing.join(', '))}" title="${esc(b.missing.join(', '))}"></span>` : ''}
          </button>
          ${canStructure && !fixed ? `
            <button onclick="SF.landingEditor.move('${js(c.id)}', ${i}, -1)" ${i <= 1 ? 'disabled' : ''} class="p-1.5 rounded-lg text-muted disabled:opacity-30" aria-label="Выше"><i data-lucide="chevron-up" class="w-4 h-4"></i></button>
            <button onclick="SF.landingEditor.move('${js(c.id)}', ${i}, 1)" ${i >= blocks.length - 2 ? 'disabled' : ''} class="p-1.5 rounded-lg text-muted disabled:opacity-30" aria-label="Ниже"><i data-lucide="chevron-down" class="w-4 h-4"></i></button>
            <button onclick="SF.landingEditor.remove('${js(c.id)}', ${i})" class="p-1.5 rounded-lg text-muted" aria-label="Убрать"><i data-lucide="trash-2" class="w-4 h-4"></i></button>` : ''}
        </div>`;
    }).join('');
    const missingTotal = blocks.filter(b => b.missing && b.missing.length).length;
    return `
      <div class="glass-card-3d p-4 space-y-2.5">
        <div class="flex items-center gap-2">
          <span class="text-sm font-bold text-ink flex-1">Блоки · ${blocks.length} из ${d.maxBlocks}</span>
          ${missingTotal ? `<span class="text-[11px] text-rose-500 font-semibold">не хватает: ${missingTotal}</span>` : ''}
        </div>
        ${page.locked ? `<div class="flex items-start gap-2 p-2.5 rounded-xl bg-sunken border border-line text-xs text-ink-2"><span class="flex-1">Блоки задал автор шаблона — вы заполняете их своим текстом</span>${SF.info('Какие блоки и сколько их — решает автор шаблона. Вы не добавляете, не убираете и не переставляете их: только пишете свой текст и ответы.')}</div>` : ''}
        ${rows}
        ${canStructure && blocks.length < d.maxBlocks ? `
          <div class="space-y-1.5">
            <div class="text-[11px] text-muted">＋ Добавить блок</div>
            <div class="flex flex-wrap gap-1.5">
              ${d.types.filter(t => t !== 'hero' && t !== 'book').map(t => `<button onclick="SF.landingEditor.add('${js(c.id)}', '${t}')" class="px-2.5 py-1.5 rounded-lg bg-card border border-line-2 text-xs text-ink">${NAMES[t]}</button>`).join('')}
            </div>
          </div>` : ''}
        ${!d.canEdit ? '<div class="text-[11px] text-muted">Править лендинг может только владелец бизнеса.</div>' : ''}
      </div>`;
  }

  function chipsForm(c, d) {
    if (!d.canEdit) return '';
    const chips = d.page.chips || [];
    const list = [...chips, ...Array(Math.max(0, 6 - chips.length)).fill('')].slice(0, 6);
    return `
      <form onsubmit="SF.landingEditor.saveChips(event, '${js(c.id)}')" class="glass-card-3d p-4 space-y-2">
        <div class="flex items-center gap-2"><span class="text-sm font-bold text-ink flex-1">Подсказки внизу страницы</span>${SF.info('Готовые вопросы над полем ввода. Пусто — подсказки по умолчанию: «Подобрать под меня», «Сколько стоит?» и другие, если на странице есть такой блок.')}</div>
        ${list.map((v, i) => `<input name="chip${i}" value="${esc(v)}" maxlength="40" placeholder="Подсказка ${i + 1}" class="w-full p-2.5 rounded-xl bg-sunken border border-line-2 text-sm text-ink" />`).join('')}
        <button type="submit" class="w-full py-2.5 rounded-xl btn-3d-tiffany text-xs">Сохранить подсказки</button>
      </form>`;
  }

  function statsCard(c, route) {
    const days = route.days === '7' ? '7' : '30';
    const s = statsCache[`${c.id}|${days}`];
    let body = '';
    if (!s || s.loading) body = SF.ds.skeleton({ rows: 2, thumb: false });
    else if (s.error) body = SF.ds.error({ text: 'Не получилось загрузить цифры', code: s.error.errorCode || '', retry: `SF.landingEditor.reloadStats('${js(c.id)}', '${days}')` });
    else {
      const d = s.data;
      const tiles = [['Открыли страницу', d.opened], ['Ответили на вопрос', d.answered], ['Спросили ИИ', d.asked], ['Вошли и перешли в чат', d.toChat], ['Нажали «Записаться»', d.ctaClicks]];
      const top = Math.max(1, ...d.reach.map(r => r.people));
      body = `
        <div class="grid grid-cols-2 gap-2">${tiles.map(([label, n]) => `<div class="p-2.5 rounded-xl bg-sunken border border-line"><div class="text-lg font-extrabold text-ink">${Number(n) || 0}</div><div class="text-[11px] text-muted leading-tight">${label}</div></div>`).join('')}</div>
        ${d.reach.length ? `
          <div class="space-y-1.5">
            <div class="flex items-center gap-2 text-xs font-bold text-ink">Где уходят ${SF.info('Сколько людей дошли до каждого блока (по самому дальнему блоку, который человек видел). Считаются те, кто ответил на вопрос или спросил ИИ; вы и помощник не считаетесь.')}</div>
            ${d.reach.map(r => `<div class="flex items-center gap-2 text-[11px]"><span class="w-24 truncate text-ink-2">${esc(r.name)}</span><span class="flex-1 h-2 rounded-full bg-sunken overflow-hidden"><span class="block h-full bg-[#81D8D0]" style="width:${Math.round((r.people / top) * 100)}%"></span></span><span class="w-6 text-right text-ink font-semibold">${r.people}</span></div>`).join('')}
          </div>` : ''}`;
    }
    return `
      <div class="glass-card-3d p-4 space-y-3">
        <div class="flex items-center gap-2">
          <span class="text-sm font-bold text-ink flex-1">Цифры</span>
          ${['7', '30'].map(x => `<button onclick="SF.patch({ days: '${x}' })" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold ${days === x ? 'bg-[#81D8D0] text-[#08302c]' : 'text-muted border border-line'}">${x} дн.</button>`).join('')}
        </div>
        ${body}
      </div>`;
  }

  function renderList(route) {
    const c = store().findOfficeConsultant(route.id);
    if (!c) return SF.emptyState('assistant', 'SI-продавец не найден', 'Вернитесь в Офис и выберите другого.');
    const s = slot(route.id);
    if (!s.data && s.error) {
      if (s.error.data && s.error.data.code === 'FEATURE_OFF') return SF.ds.empty({ title: 'Лендинг скоро появится', text: '' });
      return SF.ds.error({ text: 'Не получилось открыть лендинг. Проверьте интернет', code: s.error.errorCode || '', retry: `SF.landingEditor.reload('${js(route.id)}')` });
    }
    if (!s.data) return SF.ds.skeleton({ rows: 4, thumb: false });
    const d = s.data;
    const err = s.error ? SF.ds.error({ text: 'Не получилось обновить', code: s.error.errorCode || '', retry: `SF.landingEditor.reload('${js(route.id)}')` }) : '';
    if (!d.page) {
      return `${err}${head(c, d)}
        ${busy ? `<div class="glass-card-3d p-6 text-center space-y-2"><div class="typing-dots justify-center"><div class="typing-dot"></div><div class="typing-dot"></div><div class="typing-dot"></div></div><div class="text-sm text-ink-2">Собираю страницу из вашего Мозга…</div><div class="text-[11px] text-muted">Это может занять до 3 минут</div></div>`
          : SF.ds.empty({ title: 'Страницы пока нет', button: d.canEdit ? { text: 'Собрать черновик', onclick: `SF.landingEditor.draft('${js(c.id)}')`, variant: 'good' } : null })}`;
    }
    return `${err}${head(c, d)}${blockList(c, d)}${chipsForm(c, d)}${d.canEdit ? statsCard(c, route) : ''}`;
  }

  // ---------------- Экран: правка блока ----------------
  function draftOf(id, blockId) {
    const key = `${id}|${blockId}`;
    if (!drafts[key]) {
      const b = slot(id).data.page.blocks.find(x => x.id === blockId);
      drafts[key] = b ? JSON.parse(JSON.stringify({ fields: b.fields || {}, question: b.question || { text: '', options: [] } })) : null;
    }
    return drafts[key];
  }

  function input(path, value, max, multiline, placeholder = '', disabled = false) {
    const common = `data-path="${esc(path)}" maxlength="${max}" oninput="SF.landingEditor.set(this)" placeholder="${esc(placeholder)}" ${disabled ? 'disabled' : ''} class="w-full p-2.5 rounded-xl bg-sunken border border-line-2 text-sm text-ink"`;
    return multiline ? `<textarea ${common} rows="3">${esc(value || '')}</textarea>` : `<input ${common} value="${esc(value || '')}" />`;
  }

  function fieldForm(id, blockId, type, dr, ro) {
    return FORMS[type].map(([key, label, max, sub]) => {
      if (Array.isArray(sub) || typeof sub === 'number') {
        const list = Array.isArray(dr.fields[key]) ? dr.fields[key] : [];
        const isStrings = typeof sub === 'number';
        const rows = list.map((item, i) => `
          <div class="p-2.5 rounded-xl bg-card border border-line space-y-1.5">
            <div class="flex items-center gap-2"><span class="text-[11px] text-muted flex-1">${i + 1}</span>${ro ? '' : `<button onclick="SF.landingEditor.removeItem('${js(id)}', '${js(blockId)}', 'fields.${key}', ${i})" class="text-[11px] text-muted underline">Удалить</button>`}</div>
            ${isStrings ? input(`fields.${key}.${i}`, item, sub, false, label, ro) : sub.map(([k, l, m, extra]) => (Array.isArray(extra) || typeof extra === 'number')
              ? `<div class="space-y-1"><div class="text-[11px] text-muted">${l}</div>${(Array.isArray(item[k]) ? item[k] : []).map((p, j) => input(`fields.${key}.${i}.${k}.${j}`, p, extra, false, l, ro)).join('')}
                  ${!ro && (item[k] || []).length < m ? `<button onclick="SF.landingEditor.addItem('${js(id)}', '${js(blockId)}', 'fields.${key}.${i}.${k}', '')" class="text-[11px] text-brand font-semibold">＋ пункт</button>` : ''}</div>`
              : input(`fields.${key}.${i}.${k}`, item[k], m, Boolean(extra), l, ro)).join('')}
          </div>`).join('');
        const empty = isStrings ? '' : 'object';
        return `
          <div class="space-y-1.5">
            <div class="text-xs font-semibold text-ink-2">${label}</div>
            ${rows}
            ${!ro && list.length < max ? `<button onclick="SF.landingEditor.addItem('${js(id)}', '${js(blockId)}', 'fields.${key}', '${empty}')" class="text-xs text-brand font-semibold">＋ Добавить</button>` : ''}
          </div>`;
      }
      return `<label class="block space-y-1"><span class="text-xs font-semibold text-ink-2">${label}</span>${input(`fields.${key}`, dr.fields[key], max, sub === true, '', ro)}</label>`;
    }).join('');
  }

  function questionForm(id, blockId, dr, blocks, ro) {
    const q = dr.question || { text: '', options: [] };
    const targets = [['', 'Никуда'], ...blocks.filter(b => b.id !== blockId && b.type !== 'book').map(b => [b.id, `К блоку «${NAMES[b.type]}»`]), ['book', 'К записи'], ['input', 'В поле вопроса']];
    const opts = (q.options || []).map((o, i) => `
      <div class="p-2.5 rounded-xl bg-card border border-line space-y-1.5">
        <div class="flex items-center gap-2"><span class="text-[11px] text-muted flex-1">Вариант ${i + 1}</span>${ro ? '' : `<button onclick="SF.landingEditor.removeItem('${js(id)}', '${js(blockId)}', 'question.options', ${i})" class="text-[11px] text-muted underline">Удалить</button>`}</div>
        ${input(`question.options.${i}.label`, o.label, 40, false, 'Текст кнопки', ro)}
        ${input(`question.options.${i}.answer`, o.answer, 300, true, 'Ответ клиенту', ro)}
        <label class="flex items-center gap-2 text-[11px] text-muted">Куда вести
          <select data-path="question.options.${i}.go" onchange="SF.landingEditor.set(this)" ${ro ? 'disabled' : ''} class="flex-1 p-2 rounded-lg bg-sunken border border-line-2 text-xs text-ink">
            ${targets.map(([v, l]) => `<option value="${esc(v)}" ${String(o.go || '') === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          </select>
        </label>
      </div>`).join('');
    return `
      <div class="glass-card-3d p-4 space-y-2">
        <div class="flex items-center gap-2"><span class="text-sm font-bold text-ink flex-1">Вопрос после блока</span>${SF.info('Клиент видит вопрос с кнопками сразу после блока. Нажал — сразу видит ваш ответ (без ИИ) и кнопку туда, куда вы ведёте. Нужно хотя бы 2 варианта, иначе вопрос не показывается.')}</div>
        ${input('question.text', q.text, 90, false, 'Например: Сколько времени в день у вас есть?', ro)}
        ${opts}
        ${!ro && (q.options || []).length < 4 ? `<button onclick="SF.landingEditor.addItem('${js(id)}', '${js(blockId)}', 'question.options', 'option')" class="text-xs text-brand font-semibold">＋ Добавить вариант</button>` : ''}
      </div>`;
  }

  function renderBlock(route) {
    const s = slot(route.id);
    if (!s.data) return s.error ? SF.ds.error({ text: 'Не получилось открыть лендинг', code: s.error.errorCode || '', retry: `SF.landingEditor.reload('${js(route.id)}')` }) : SF.ds.skeleton({ rows: 3, thumb: false });
    const d = s.data;
    const b = d.page && d.page.blocks.find(x => x.id === route.block);
    if (!b) return SF.ds.empty({ title: 'Блок не найден', button: { text: 'К списку блоков', onclick: 'SF.back()' } });
    const dr = draftOf(route.id, b.id);
    const ro = !d.canEdit;
    return `
      ${b.missing && b.missing.length ? `<div class="p-2.5 rounded-xl border border-rose-500/50 bg-rose-500/10 text-xs text-ink">Не хватает: ${esc(b.missing.join(', '))}</div>` : ''}
      <div class="glass-card-3d p-4 space-y-2.5">
        <div class="flex items-center gap-2"><span class="text-sm font-bold text-ink flex-1">${esc(NAMES[b.type])}</span>${NOTES[b.type] ? SF.info(NOTES[b.type]) : ''}</div>
        ${fieldForm(route.id, b.id, b.type, dr, ro)}
      </div>
      ${b.type === 'book' ? '' : questionForm(route.id, b.id, dr, d.page.blocks, ro)}
      ${ro ? '' : `<button onclick="SF.landingEditor.saveBlock('${js(route.id)}', '${js(b.id)}')" ${busy ? 'disabled' : ''} class="w-full py-3 rounded-2xl btn-3d-tiffany text-sm font-bold">${busy ? 'Сохраняю…' : 'Сохранить'}</button>`}`;
  }

  // ---------------- Действия ----------------
  function at(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
  }
  function put(obj, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((o, k, i) => {
      if (o[k] == null) o[k] = /^\d+$/.test(keys[i + 1] || last) ? [] : {};
      return o[k];
    }, obj);
    target[last] = value;
  }
  const routeNow = () => { const st = store().data.ui; const stack = st.routes[st.tab]; return stack[stack.length - 1]; };

  async function saveBlocks(id, blocks, extra = {}) {
    if (busy) return false;
    busy = true;
    notify();
    try {
      const page = slot(id).data.page;
      slot(id).data = await api().landingEditor.save(id, { blocks, chips: extra.chips !== undefined ? extra.chips : page.chips });
      slot(id).error = null;
      SF.showToast('Сохранено');
      return true;
    } catch (err) {
      SF.showToast(SF.withErrorCode(err.message || 'Не получилось сохранить', err));
      return false;
    } finally {
      busy = false;
      notify();
    }
  }
  const plainBlocks = (id) => slot(id).data.page.blocks.map(b => ({ id: b.id, type: b.type, on: b.on, fields: b.fields, question: b.question }));

  SF.landingEditor = {
    owns: (screen) => screen === 'office-landing',
    title: (route) => (route.block ? 'Блок лендинга' : 'Лендинг'),
    render(route) {
      return route.block ? renderBlock(route) : renderList(route);
    },
    afterRender(route) {
      load(route.id);
      if (!route.block && slot(route.id).data && slot(route.id).data.canEdit && slot(route.id).data.page) loadStats(route.id, route.days === '7' ? '7' : '30');
    },
    reload(id) { slot(id).error = null; load(id, true); },
    reloadStats(id, days) { loadStats(id, days, true); },
    set(el) {
      const r = routeNow();
      const dr = draftOf(r.id, r.block);
      if (dr) put(dr, el.getAttribute('data-path'), el.value);
    },
    addItem(id, blockId, path, kind) {
      const dr = draftOf(id, blockId);
      const list = at(dr, path) || [];
      list.push(kind === 'option' ? { label: '', answer: '', go: null } : (kind === 'object' ? {} : ''));
      put(dr, path, list);
      notify();
    },
    removeItem(id, blockId, path, i) {
      const dr = draftOf(id, blockId);
      const list = at(dr, path) || [];
      list.splice(i, 1);
      notify();
    },
    async saveBlock(id, blockId) {
      const dr = draftOf(id, blockId);
      const q = dr.question && (dr.question.text || (dr.question.options || []).length)
        ? { text: dr.question.text, options: (dr.question.options || []).map(o => ({ ...o, go: o.go || null })) } : null;
      const blocks = plainBlocks(id).map(b => (b.id === blockId ? { ...b, fields: dr.fields, question: q } : b));
      if (await saveBlocks(id, blocks)) {
        delete drafts[`${id}|${blockId}`];
        SF.back();
      }
    },
    async move(id, i, dir) {
      const blocks = plainBlocks(id);
      const j = i + dir;
      if (j < 1 || j > blocks.length - 2) return;
      [blocks[i], blocks[j]] = [blocks[j], blocks[i]];
      await saveBlocks(id, blocks);
    },
    async remove(id, i) {
      const blocks = plainBlocks(id);
      if (!window.confirm(`Убрать блок «${NAMES[blocks[i].type]}»? Его тексты пропадут.`)) return;
      blocks.splice(i, 1);
      await saveBlocks(id, blocks);
    },
    async add(id, type) {
      const blocks = plainBlocks(id);
      blocks.splice(blocks.length - 1, 0, { type, on: true, fields: {}, question: null });
      await saveBlocks(id, blocks);
    },
    async saveChips(e, id) {
      e.preventDefault();
      const chips = [0, 1, 2, 3, 4, 5].map(i => String(e.target[`chip${i}`].value || '').trim()).filter(Boolean);
      await saveBlocks(id, plainBlocks(id), { chips });
    },
    async draft(id) {
      if (busy) return;
      busy = true;
      notify();
      try {
        slot(id).data = await api().landingEditor.draft(id);
        SF.showToast('Черновик готов — проверьте блоки с красной точкой');
      } catch (err) {
        SF.showToast(SF.withErrorCode(err.message || 'Не получилось собрать черновик', err));
      } finally {
        busy = false;
        notify();
      }
    },
    async publish(id, on) {
      if (busy) return;
      busy = true;
      try {
        slot(id).data = await api().landingEditor.publish(id, on);
        SF.showToast(on ? 'Страница опубликована — ссылка работает' : 'Страница снята с публикации');
      } catch (err) {
        SF.showToast(SF.withErrorCode(err.message || 'Не получилось', err));
      } finally {
        busy = false;
        notify();
      }
    }
  };
})(window);
