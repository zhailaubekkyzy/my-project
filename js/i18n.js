// i18n.js - Languages of the client screens: Russian (the source) and English (owner's decision 15 Oct.:
// RU/EN for clients — Маркетплейс, Чаты, Бадди, Профиль; the Office and the support panel stay Russian).
//
// How it works: screens are written in Russian as before; after a screen is drawn, SF.translateDom()
// replaces the Russian phrases on it by the dictionary below (whole text pieces, placeholders, aria-labels).
// What people wrote (messages, names, the expert's offers and descriptions) is never translated:
// chat bubbles and [data-no-tr] are skipped. A phrase missing here simply stays Russian.
// The language: chosen in Профиль → «Язык», otherwise Telegram's language (ru, kk, uk… → Russian).

(function (window) {
  const SF = window.SF = window.SF || {};
  const RU_FAMILY = ['ru', 'kk', 'uk', 'be', 'uz', 'ky', 'tg', 'tk', 'az', 'hy', 'ka'];
  const STORE_KEY = 'sf_lang';

  function fromTelegram() {
    // Only Telegram's own language counts; unknown (e.g. outside Telegram) — Russian
    const code = String(window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code || 'ru').slice(0, 2).toLowerCase();
    return RU_FAMILY.includes(code) ? 'ru' : 'en';
  }

  // ?lang=en|ru — from the SmartFlow home page (techsmartflow.com, owner's decision 24 Nov.): the language the person
  // read the page in goes on into the app and is remembered on this device; the mark is then removed from the address.
  function fromAddress() {
    try {
      const params = new URLSearchParams(window.location.search);
      const value = params.get('lang');
      if (!value) return null;
      params.delete('lang');
      const rest = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash);
      return value === 'en' || value === 'ru' ? value : null;
    } catch (e) { return null; }
  }

  let lang = 'ru';
  const fromLink = fromAddress();
  if (fromLink) {
    lang = fromLink;
    try { localStorage.setItem(STORE_KEY, lang); } catch (e) {}
  } else {
    try { lang = localStorage.getItem(STORE_KEY) || fromTelegram(); } catch (e) { lang = fromTelegram(); }
  }
  if (lang !== 'en') lang = 'ru';

  // Exact phrases (trimmed). Keys are the Russian text as it appears on the screen.
  const EN = {
    // Navigation and common
    'Инкубатор': 'Incubator', 'Комьюнити': 'Community', 'Маркетплейс': 'Marketplace', 'Бадди': 'Buddy', 'Чаты': 'Chats', 'Профиль': 'Profile',
    'Назад': 'Back', 'Закрыть': 'Close', 'Отмена': 'Cancel', 'Отменить': 'Cancel', 'Сохранить': 'Save', 'Изменить': 'Edit',
    'Открыть': 'Open', 'Отправить': 'Send', 'Загружаю…': 'Loading…', 'Ищу…': 'Searching…', 'скоро': 'soon', 'Ещё': 'More',
    'Написать': 'Message', 'Создать': 'Create', 'Заполнить': 'Fill in', 'Не сейчас': 'Not now', 'Включить': 'Turn on',
    'Не получилось': 'Something went wrong', 'Не отправилось': 'Not sent', 'Не сохранилось': 'Not saved',
    'Не отправилось. Попробуйте ещё раз': 'Not sent. Please try again',
    'Не отправилось. Проверьте интернет и попробуйте ещё раз': 'Not sent. Check your connection and try again',
    'Ссылка скопирована': 'Link copied', 'печатает': 'typing', 'друг': 'friend', 'Эксперт': 'Expert', 'эксперт': 'expert',
    'эксперта': 'the expert', 'Автор': 'Author', 'Фото': 'Photo', 'Чат': 'Chat', 'Переписка': 'Conversation', 'Запись': 'Recording',
    'Бесплатно': 'Free', 'Пожаловаться': 'Report', 'Поддержка': 'Support',
    'ТЕСТ · тестовая копия SmartFlow': 'TEST · SmartFlow test copy',

    // Sign-in outside Telegram (e-mail, Google) — the server's messages too
    'Проверьте почту — например, name@gmail.com': 'Check the e-mail address — for example, name@gmail.com',
    'Код уже отправлен — подождите минуту и проверьте почту, в том числе «Спам»': 'The code has already been sent — wait a minute and check your inbox, including Spam',
    'Слишком много кодов на эту почту. Попробуйте через час': 'Too many codes for this e-mail. Try again in an hour',
    'Слишком много попыток. Попробуйте через час': 'Too many attempts. Try again in an hour',
    'Вход по почте временно недоступен — попробуйте войти через Google или чуть позже': 'E-mail sign-in is unavailable right now — try Google or a bit later',
    'Не получилось отправить письмо. Проверьте почту и попробуйте ещё раз': 'Could not send the e-mail. Check the address and try again',
    'Код — 6 цифр из письма': 'The code is the 6 digits from the e-mail', 'Код уже использован — запросите новый': 'This code has been used — request a new one',
    'Код устарел — запросите новый': 'The code has expired — request a new one', 'Слишком много попыток — запросите новый код': 'Too many attempts — request a new code',
    'Неверный код': 'Wrong code', 'Новый код отправлен': 'New code sent',
    'Google сейчас не отвечает — попробуйте через минуту': 'Google is not responding — try again in a minute',
    'Вход через Google скоро заработает — войдите по почте': 'Google sign-in is coming soon — sign in with e-mail',
    'Google не подтвердил вход — попробуйте ещё раз': 'Google did not confirm the sign-in — please try again',
    'Вход через Google не совпал — нажмите кнопку ещё раз': 'The Google sign-in did not match — tap the button again',
    'У этого аккаунта Google не подтверждена почта — войдите по почте': 'This Google account has no confirmed e-mail — sign in with e-mail',
    'Вход через Google отменён': 'Google sign-in cancelled', 'Вход через Google не получился — попробуйте ещё раз': 'Google sign-in failed — please try again',
    'Вход через Google не получился': 'Google sign-in failed',

    // Groups in «Чаты»
    'Группа': 'Group', 'Новая группа': 'New group', 'Создать группу': 'Create group', 'О группе': 'About the group',
    'Название группы': 'Group name', 'Например: Йога по утрам': 'For example: Morning yoga',
    'Каждый, кого вы добавите, получит приглашение и сам решит, вступать ли. Позже можно позвать и по ссылке.': 'Everyone you add gets an invitation and decides whether to join. You can also invite by link later.',
    'Кого пригласить': 'Who to invite', 'Найти человека: имя, @ник': 'Find a person: name, @username', 'Мои переписки': 'My conversations',
    'Никого не нашли. Попробуйте имя или @ник.': 'Nobody found. Try a name or @username.', 'Найдите людей по имени в поиске выше.': 'Find people by name in the search above.',
    'Добавить людей': 'Add people', 'Пригласить': 'Invite', 'Добавить': 'Add', 'Ссылка-приглашение': 'Invitation link',
    'Приглашение в группу': 'Group invitation', 'Вступить': 'Join', 'Отказаться': 'Decline', 'Вас пригласили в группу': 'You were invited to a group',
    'приглашает вас в группу': 'invites you to the group', 'Открыть группу': 'Open group', 'Ссылка не работает': 'The link does not work',
    'Группа не найдена': 'Group not found', 'Возможно, вы вышли из неё или вас удалили.': 'Perhaps you left it or were removed.',
    'Напишите первым — поздоровайтесь с группой 🙂': 'Write first — say hello to the group 🙂',
    'Закреплено': 'Pinned', 'Кратко': 'Summary', 'Понятно': 'Got it', 'SI читает переписку': 'SI is reading the conversation',
    'Ответить': 'Reply', 'Скопировать': 'Copy', 'Закрепить': 'Pin', 'Открепить': 'Unpin', 'Удалить': 'Delete',
    'Сообщение удалено': 'Message deleted', 'Без звука': 'Mute', 'Участники': 'Members', 'Выйти из группы': 'Leave group',
    'Не присылать уведомления о новых сообщениях этой группы.': 'No notifications about new messages in this group.',
    'Сделать админом': 'Make admin', 'Снять админа': 'Remove admin', 'Удалить из группы': 'Remove from group', 'Отменить приглашение': 'Cancel invitation',
    'создатель': 'creator', 'админ': 'admin', 'приглашён(а)': 'invited',
    'Вы в группе 🙂': 'You are in the group 🙂', 'Группа создана': 'Group created', 'Приглашение отклонено': 'Invitation declined',
    'Напишите название группы': 'Write the group name', 'Вы вышли из группы': 'You left the group',
    'Сообщение закреплено': 'Message pinned', 'Откреплено': 'Unpinned', 'Удалено': 'Deleted', 'Название изменено': 'Name changed',
    'Фото группы обновлено': 'Group photo updated', 'Ссылка-приглашение скопирована': 'Invitation link copied', 'Уведомления включены': 'Notifications on',
    'Текст скопирован': 'Text copied', 'Выберите, кого пригласить': 'Choose who to invite', 'В группе может быть до 50 человек': 'A group can have up to 50 people',
    'Отменить ответ': 'Cancel reply', 'Переименовать': 'Rename', 'участн.': 'members', 'подробнее': 'details', 'до 50': 'up to 50',
    'Группа в SmartFlow': 'A group in SmartFlow', 'Новые сообщения': 'New messages',
    'Сообщение... (@ — отметить)': 'Message... (@ to mention)', 'Где меня отметили': 'Where I was mentioned',
    'Реакции на мои сообщения': 'Reactions to my messages', 'Кратко: что вы пропустили': 'Summary: what you missed',
    'сообщ. · SI может ошибаться — важное проверьте в переписке': 'messages · SI can be wrong — check what matters in the chat', 'Кратко: что я пропустил': 'Summary: what I missed',
    'Группы доступны после входа.': 'Groups are available after you sign in.',
    'Найдите человека по имени в поиске выше — и напишите ему, или создайте группу. Или найдите SI-продавца в Маркетплейсе.': 'Find a person by name in the search above and write to them, or create a group. Or find an SI-seller in the Marketplace.',

    // Communities (part 1)
    'Сообщества в SmartFlow': 'Communities in SmartFlow',
    'Найти сообщество: тема, название': 'Find a community: topic, name', 'Ничего не нашли. Попробуйте другое слово.': 'Nothing found. Try another word.',
    'Других открытых сообществ пока нет.': 'No other open communities yet.',
    'Сообщества только появляются': 'Communities are just starting',
    'Здесь появятся сообщества экспертов: лента, обсуждения, участники.': 'Expert communities will appear here: a feed, discussions, members.',
    'По заявке': 'By request', 'постов': 'posts', 'Заявка отправлена': 'Request sent', 'Ждём подтверждения оплаты': 'Waiting for payment confirmation',
    'Нужно продлить': 'Renewal needed', 'автор': 'author', 'модератор': 'moderator',
    'Лента': 'Feed', 'О сообществе': 'About', 'Заявки': 'Requests', 'Правила': 'Rules',
    'Вступить бесплатно': 'Join for free', 'Вступление по заявке': 'Joining by request', 'Отправить заявку': 'Send request',
    'Заявка отправлена — автор ответит, и мы сообщим вам.': 'Request sent — the author will answer and we will let you know.',
    'Прошлую заявку не приняли — можно отправить снова.': 'Your last request was not accepted — you can send it again.', 'Причина:': 'Reason:',
    'Платное сообщество': 'Paid community', 'Доступ закончился': 'Access has ended', 'Продавец:': 'Seller:', 'Услугу оказывает продавец. SmartFlow — платформа.': 'The seller provides the service. SmartFlow is the platform.',
    'Политика возврата': 'Refund policy', 'Оплата картой на странице Whop.': 'Pay by card on the Whop page.', 'Подписка продлевается сама каждый месяц, отменить можно в любой момент.': 'The subscription renews every month; you can cancel any time.',
    'Доступ навсегда.': 'Lifetime access.', 'Оплатить на сайте': 'Pay on the website', 'Оплатить': 'Pay', 'Открыть страницу оплаты': 'Open the payment page', 'Подписка': 'Subscription', 'Оплачено': 'Paid',
    'Отменить подписку': 'Cancel subscription', 'Подписка отменена — доступ до': 'Subscription canceled — access until', 'Продлевается сама. Оплачено до': 'Renews automatically. Paid until', 'Доступ до': 'Access until',
    'Оплатите на странице Whop — доступ откроется сам, как только оплата пройдёт': 'Pay on the Whop page — access opens as soon as the payment goes through', 'Откройте страницу оплаты кнопкой ниже': 'Open the payment page with the button below',
    'Подписка отменена': 'Subscription canceled', 'Отменить подписку? Доступ останется до конца оплаченного месяца.': 'Cancel the subscription? Access stays until the end of the paid month.', 'Месяц закончился': 'The month has ended', 'Доступ на 30 дней, потом — продление так же.': 'Access for 30 days, then renew the same way.',
    '1. Оплатить по ссылке автора': '1. Pay via the author’s link', '2. Как и когда оплатили (например: Kaspi, 21 ноября)': '2. How and when you paid (e.g. Kaspi, 21 November)',
    'Я оплатил(а)': 'I have paid', 'Деньги идут автору напрямую. Он сверит оплату и откроет доступ.': 'The money goes to the author directly. They will check and open access.',
    'Ждём, когда автор подтвердит оплату — мы сообщим вам.': 'Waiting for the author to confirm the payment — we will let you know.',
    'Оплата за следующий месяц у автора на подтверждении.': 'Payment for the next month is waiting for the author’s confirmation.',
    'Сообщество сейчас закрыто для новых участников.': 'The community is closed to new members right now.', 'Автор закрыл вам доступ к этому сообществу.': 'The author has closed access for you.',
    'Оплачено до': 'Paid until', 'оплачено до': 'paid until', 'Поделитесь мыслью, вопросом или победой…': 'Share a thought, a question or a win…',
    'Без темы': 'No topic', 'Анонс всем': 'Announce to all', 'Опубликовать': 'Publish', 'Фото прикреплено': 'Photo attached', 'Анонс': 'Announcement',
    'Посты здесь пишут автор и модераторы. Вы можете комментировать.': 'Posts here are by the author and moderators. You can comment.',
    'Пока тихо': 'Quiet so far', 'Напишите первый пост — поздоровайтесь и расскажите, зачем вы здесь.': 'Write the first post — say hello and why you are here.',
    'Скоро здесь появятся посты автора.': 'The author’s posts will appear here soon.', 'Опубликовано': 'Published', 'Напишите текст поста': 'Write the post text',
    'Комментарии': 'Comments', 'Пока нет комментариев — напишите первым.': 'No comments yet — be the first.', 'Комментарий…': 'Comment…',
    'Комментарий удалён': 'Comment deleted', 'Ответ:': 'Reply:', 'Пост': 'Post', 'Пост не найден': 'Post not found',
    'Возможно, его удалили или у вас нет доступа к сообществу.': 'It may have been deleted, or you have no access to the community.',
    'Сообщество': 'Community', 'Сообщество не найдено': 'Community not found', 'Сообщества доступны после входа.': 'Communities are available after you sign in.',
    'Продлить на месяц': 'Renew for a month', 'Оплатить по ссылке автора': 'Pay via the author’s link', 'Как и когда оплатили': 'How and when you paid',
    'Я оплатил(а) следующий месяц': 'I paid for the next month', 'Выйти': 'Leave', 'Ссылка': 'Link', 'Вы в сообществе 🙂': 'You are in the community 🙂',
    'Отправили автору на подтверждение': 'Sent to the author for confirmation', 'Вы вышли из сообщества': 'You left the community',
    'Ссылка на сообщество скопирована': 'Community link copied',
    'Открытое — в каталоге': 'Open — in the catalog', 'Скрытое — по ссылке': 'Hidden — by link',

    // Комьюнити and the personal / business profile
    'Сообщества экспертов': 'Expert communities',
    'Здесь будут сообщества: лента, курсы, участники и уровни. Вступайте бесплатно или по ссылке эксперта.': 'Communities are coming here: a feed, courses, members and levels. Join for free or via the expert\'s link.',
    'Здесь появятся SI-продавцы экспертов.': 'Experts’ SI-sellers will appear here.',
    'Мои сообщества': 'My communities', 'Пока нет сообществ.': 'No communities yet.',
    'Создать сообщество': 'Create a community',
    'Своё сообщество с курсами и аналитикой. Сколько угодно сообществ.': 'Your own community with courses and analytics. As many as you like.',
    'Перейти на бизнес-профиль': 'Switch to a business profile',
    'Бесплатно. Свои SI-продавцы, воронки, аналитика и сообщества.': 'Free. Your own SI-sellers, funnels, analytics and communities.',
    'Личный': 'Personal', 'Бизнес': 'Business',
    'Офис спрятан. SI-продавцы продолжают работать, уведомления приходят как обычно.': 'The Office is hidden. SI-sellers keep working, notifications arrive as usual.',
    'Личный профиль': 'Personal profile', 'Бизнес-профиль': 'Business profile',
    'Не удалось переключить профиль. Попробуйте ещё раз': 'Could not switch the profile. Please try again',
    'Создание сообществ появится в следующих версиях': 'Creating communities is coming in the next versions',

    // Session / errors
    'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.': 'No connection to the server. Check your internet and try again.',
    'Войдите в SmartFlow': 'Sign in to SmartFlow',
    'Сессия Telegram завершена': 'Your Telegram session has ended',
    'Вход через Telegram действует 24 часа. Все ваши данные сохранены на сервере SmartFlow.': 'Telegram sign-in lasts 24 hours. All your data is saved on the SmartFlow server.',
    'Обновить вход через Telegram': 'Sign in with Telegram again', 'Войдите заново': 'Please sign in again',
    'Обновляю вход через Telegram...': 'Signing in again…',
    'Сессия завершена': 'Your session has ended', 'Все ваши данные сохранены на сервере SmartFlow. Войдите снова, чтобы продолжить.': 'All your data is saved on the SmartFlow server. Sign in again to continue.', 'Войти снова': 'Sign in again',
    'Этот экран не открылся': 'This screen did not open', 'Код ошибки': 'Error code',
    'Написать в поддержку': 'Write to support', 'Очистить данные на телефоне': 'Clear data on this phone',
    'Очистить данные на этом устройстве': 'Clear data on this device',
    'Очистить данные на этом устройстве? Всё сохранённое на сервере останется.': 'Clear data on this device? Everything saved on the server stays.',
    'Данные на устройстве очищены': 'Data on this device cleared',

    // Marketplace
    'Все': 'All', 'Продажи': 'Sales', 'Прогрев и заявки': 'Warm-up & leads',
    // Sign-in from a browser and the app on the home screen (23 Nov.)
    'Установить на экран': 'Install on the home screen', 'Войти через Google': 'Sign in with Google', 'или': 'or', 'Вход через Google отменён': 'Google sign-in cancelled', 'Вход через Google не получился — попробуйте ещё раз': 'Google sign-in failed — please try again', 'Вход через Google не получился': 'Google sign-in failed', 'Вход по почте': 'Sign in by e-mail', 'Ваша почта': 'Your e-mail', 'Получить код': 'Get a code', 'Войти': 'Sign in', '6 цифр из письма': '6 digits from the letter', 'Другая почта': 'Another e-mail', 'Отправить ещё раз': 'Send again', 'Письмо не пришло? Проверьте «Спам».': 'No letter? Check «Spam».', 'Минутку…': 'One moment…', 'Установить SmartFlow на экран': 'Install SmartFlow on the home screen',
    // Settings (23 Nov.: «Профиль» became «Настройки»)
    'Настройки': 'Settings', 'Мой профиль': 'My profile', 'Режим': 'Mode', 'Мои бизнесы': 'My businesses', 'Язык': 'Language', 'Пригласить друзей': 'Invite friends', 'Правовая информация': 'Legal information', 'Включить бизнес-профиль': 'Turn on the business profile', 'Что это?': 'What is this?', 'Открыть ещё бизнес': 'Open another business', 'Открыть бизнес': 'Open a business',
    // Niches of the Marketplace and «Вопросы и ответы» (22 Nov.)
    'Эксперты': 'Experts', 'Специалисты': 'Specialists', 'Шаблоны': 'Templates', 'Шаблоны ИИ-продавцов': 'AI seller templates', 'Шаблоны ИИ‑продавцов': 'AI seller templates', 'Все ниши': 'All niches', 'Вопросы и ответы': 'Questions & answers',
    'В этой нише пока никого. Посмотрите другие разделы.': 'No one in this niche yet. Look at other sections.',
    'Нет вашего вопроса? Спросите SI-продавца в чате — если он не знает, ответит эксперт.': 'Your question is not here? Ask the SI seller in the chat — if it does not know, the expert will answer.',
    'Здоровье и питание': 'Health & nutrition', 'Спорт и фитнес': 'Sport & fitness', 'Психология и отношения': 'Psychology & relationships',
    'Красота и стиль': 'Beauty & style', 'Бизнес и карьера': 'Business & career', 'Маркетинг и продажи': 'Marketing & sales',
    'Финансы': 'Finance', 'Образование и языки': 'Education & languages', 'Дети и родители': 'Kids & parents',
    'Творчество и хобби': 'Creativity & hobbies', 'IT и технологии': 'IT & technology', 'Духовность и саморазвитие': 'Spirituality & self-growth',
    'Дом и недвижимость': 'Home & real estate', 'Другое': 'Other',
    'Нутрициология': 'Nutrition', 'Диетология': 'Dietetics', 'Здоровый сон': 'Healthy sleep', 'Женское здоровье': 'Women\'s health',
    'Гормональное здоровье': 'Hormonal health', 'Консультации врачей': 'Doctor consultations', 'Фитнес': 'Fitness', 'Йога': 'Yoga',
    'Пилатес': 'Pilates', 'Бег': 'Running', 'Похудение': 'Weight loss', 'Растяжка': 'Stretching', 'Психология': 'Psychology',
    'Психотерапия': 'Psychotherapy', 'Отношения и семья': 'Relationships & family', 'Сексология': 'Sexology', 'Коучинг личности': 'Life coaching',
    'Косметология': 'Cosmetology', 'Макияж': 'Make-up', 'Уход за волосами': 'Hair care', 'Стиль и имидж': 'Style & image', 'Маникюр': 'Manicure',
    'Бизнес-коучинг': 'Business coaching', 'Управление и лидерство': 'Management & leadership', 'Карьера': 'Career', 'Стартапы': 'Startups',
    'HR и найм': 'HR & hiring', 'Таргетированная реклама': 'Targeted ads', 'Личный бренд': 'Personal brand', 'Копирайтинг': 'Copywriting',
    'Продюсирование и запуски': 'Producing & launches', 'Личные финансы': 'Personal finance', 'Инвестиции': 'Investing',
    'Бухгалтерия и налоги': 'Accounting & taxes', 'Английский язык': 'English', 'Другие языки': 'Other languages',
    'Подготовка к экзаменам': 'Exam preparation', 'Школьные предметы': 'School subjects', 'Развитие детей': 'Child development',
    'Подготовка к школе': 'School readiness', 'Материнство': 'Motherhood', 'Рисование': 'Drawing', 'Музыка': 'Music',
    'Фотография': 'Photography', 'Рукоделие': 'Handicrafts', 'Кулинария': 'Cooking', 'Программирование': 'Programming', 'Дизайн': 'Design',
    'Нейросети и AI': 'Neural networks & AI', 'Аналитика данных': 'Data analytics', 'Медитация': 'Meditation', 'Астрология': 'Astrology',
    'Нумерология': 'Numerology', 'Саморазвитие': 'Self-growth', 'Недвижимость': 'Real estate', 'Дизайн интерьера': 'Interior design', 'Ремонт': 'Renovation',
    'Найти SI-продавца: имя, тема, эксперт': 'Find an SI-seller: name, topic, expert',
    'Создать своего SI-продавца': 'Create your own SI-seller', 'Мой Офис': 'My Office', 'Офис для бизнеса': 'Office for business',
    'Свой SI-продавец продаёт ваши услуги 24/7. Откройте бизнес-профиль — это бесплатно.': 'Your own SI-seller sells your services 24/7. Open a business profile — it is free.',
    'Ничего не нашли. Людей можно найти во вкладке «Чаты».': 'Nothing found. People can be found in the «Chats» tab.',
    'Витрина только открывается': 'The marketplace is just opening',
    'Здесь появятся SI-продавцы экспертов. Своего SI-продавца можно показать здесь из Офиса — включите «Показывать в Маркетплейсе».': 'Experts’ SI-sellers will appear here. You can show your own SI-seller from the Office — turn on «Show in Marketplace».',
    'Карточка не найдена': 'Card not found', 'Возможно, автор снял SI-продавца с витрины.': 'The author may have removed this SI-seller from the marketplace.',
    'Диалогов с клиентами': 'Conversations with clients', 'Отзывы': 'Reviews', 'Спросить': 'Ask', 'Купить': 'Buy',
    'Поделиться карточкой': 'Share card', 'Ответ автора:': 'Author’s reply:',
    'Пока нет отзывов. Оставить отзыв могут только клиенты, которые купили; видно только имя и первую букву фамилии.': 'No reviews yet. Only clients who bought can leave a review; only the first name and the first letter of the last name are shown.',
    'Цена по запросу': 'Price on request',
    'Получить бесплатно': 'Get it free',
    'Записаться на консультацию': 'Book a consultation',
    'Узнать цену': 'Ask the price',
    'Задать вопрос': 'Ask a question',
    'Я оплатил(а) — отправить чек': 'I have paid — send the receipt',
    'Оплата идёт напрямую автору по его ссылке. SmartFlow не принимает платежи и не берёт комиссию.': 'Payment goes directly to the author by their link. SmartFlow does not take payments or fees.',
    'После оплаты пришлите чек в чат с SI-продавцом — автор проверит оплату и откроет доступ.': 'After paying, send the receipt in the chat with the SI-seller — the author will check the payment and open access.',
    'Перейти к оплате': 'Go to payment', 'Скопировать ссылку на оплату': 'Copy payment link',
    'Автор пока не добавил ссылку на оплату. Задайте вопрос SI-продавцу или свяжитесь с автором.': 'The author has not added a payment link yet. Ask the SI-seller or contact the author.',
    'SI-продавец': 'SI-seller', 'SI-продавцы': 'SI-sellers', 'SI-консультант': 'SI-consultant', 'SI-продавец не найден': 'SI-seller not found',
    'Профиль не найден': 'Profile not found', 'Проверьте ссылку.': 'Please check the link.',
    'О себе': 'About', 'Регалии и сертификаты': 'Credentials and certificates', 'Результаты и кейсы': 'Results and cases',
    'Ссылка на оплату скопирована': 'Payment link copied', 'Ссылка на карточку скопирована': 'Card link copied',
    'Ссылка на профиль скопирована': 'Profile link copied',
    'Что не так с этим отзывом? Команда SmartFlow проверит.': 'What is wrong with this review? The SmartFlow team will check.',
    'Спасибо! Команда проверит отзыв': 'Thank you! The team will check the review',

    // Chats
    'Мои чаты': 'My chats', 'Люди в SmartFlow': 'People in SmartFlow', 'Поддержка SmartFlow': 'SmartFlow support',
    'Жалобы и предложения по платформе': 'Complaints and suggestions about the platform',
    'Жалобы, предложения и вопросы': 'Complaints, suggestions and questions', 'Жалоба, предложение или вопрос...': 'A complaint, suggestion or question…',
    'Найти чат или человека: имя, @ник, чем занимается': 'Find a chat or a person: name, @username, what they do',
    'Никого не нашли. Попробуйте имя, @ник или слово о том, чем человек занимается.': 'Nobody found. Try a name, @username or a word about what the person does.',
    'Пока нет переписок': 'No conversations yet',
    'Найдите человека по имени в поиске выше — и напишите ему. Или найдите SI-продавца в Маркетплейсе.': 'Find a person by name in the search above and message them. Or find an SI-seller in the Marketplace.',
    'Хочет с вами пообщаться': 'Wants to talk with you', 'хочет с вами пообщаться.': 'wants to talk with you.', 'Вы:': 'You:',
    'Напишите сообщение...': 'Write a message…', 'Сообщение...': 'Message…',
    'Записать голосовое': 'Record a voice message', 'Отправить голосовое': 'Send voice message', 'Записать видео-кружок': 'Record a video note',
    'Отправить фото': 'Send a photo', 'Отправить чек': 'Send receipt', 'Поделиться контактом': 'Share contact',
    'Записаться': 'Book a call', 'Моя встреча': 'My meeting', 'Ваша встреча': 'Your meeting', 'Запись на встречу': 'Book a meeting',
    'Перенести встречу': 'Reschedule the meeting', 'Перенести': 'Reschedule', 'Отменить запись': 'Cancel booking',
    'Ссылка на встречу': 'Meeting link', 'Ссылку на встречу пришлют в этот чат.': 'The meeting link will be sent to this chat.',
    'Загружаю свободное время…': 'Loading free time…', 'Готово, вы записаны': 'Done, you are booked',
    'Встреча отменена': 'The meeting is cancelled', 'Встреча перенесена': 'The meeting is rescheduled',
    'Не получилось записаться': 'Could not book', 'Не получилось отменить': 'Could not cancel',
    'Свободного времени в ближайшие две недели пока нет. Напишите в чат — эксперт подберёт время.': 'No free time in the next two weeks yet. Write in the chat — the expert will find a time.',
    'Перенести или отменить встречу можно через чат — напишите эксперту.': 'To reschedule or cancel, write to the expert in the chat.',
    'Перенести или отменить встречу теперь можно через чат — напишите эксперту.': 'To reschedule or cancel now, write to the expert in the chat.',
    'Связаться с человеком': 'Contact a person', 'Клиент нажал «Связаться с человеком»': 'The client asked to contact a person',
    'Эксперт получил ваш запрос и ответит здесь': 'The expert got your request and will reply here',
    'Не получилось отправить запрос. Попробуйте ещё раз': 'Could not send the request. Please try again',
    '👤 Эксперт скоро ответит вам лично прямо здесь.': '👤 The expert will soon reply to you personally right here.',
    'SI ответил на всё, что мог. Нажмите «Связаться с человеком»': 'SI has answered all it could. Tap «Contact a person»',
    'Готовы начать?': 'Ready to start?', 'Голосовое сообщение': 'Voice message',
    'Голосовое не отправилось. Попробуйте ещё раз': 'The voice message was not sent. Please try again',
    'Не получилось включить микрофон': 'Could not turn on the microphone', 'Не получилось проиграть голосовое': 'Could not play the voice message',
    'Не получилось открыть запись': 'Could not open the recording',
    'Разрешите доступ к микрофону для этого приложения в настройках телефона или браузера': 'Allow microphone access for this app in your phone or browser settings',
    'Нет доступа к микрофону. Разрешите микрофон для этого приложения в настройках телефона или браузера.': 'No microphone access. Allow the microphone for this app in your phone or browser settings.',
    'Нет доступа к камере. Разрешите камеру и микрофон для этого приложения в настройках телефона или браузера.': 'No camera access. Allow the camera and microphone for this app in your phone or browser settings.',
    'Отправляю голосовое…': 'Sending voice message…', 'Отправляю фото…': 'Sending photo…', 'Отправляю видео…': 'Sending video…', 'Отправляю чек…': 'Sending receipt…',
    'Чек отправлен. Эксперт проверит оплату и напишет здесь': 'Receipt sent. The expert will check the payment and write here',
    'Файл больше 5 МБ. Сделайте снимок экрана с чеком': 'The file is larger than 5 MB. Take a screenshot of the receipt',
    'Готово: эксперт увидит ваш номер': 'Done: the expert will see your number',
    'Обновите Telegram, чтобы поделиться контактом': 'Update Telegram to share your contact',
    'Переписка с SI-продавцом доступна после входа.': 'Chatting with an SI-seller is available after you sign in.',
    'Переписка доступна после входа.': 'Chatting is available after you sign in.',
    'Войдите в SmartFlow, чтобы писать людям': 'Sign in to SmartFlow to message people',
    'Человек не найден': 'Person not found', 'Возможно, ссылка устарела.': 'The link may be out of date.',
    'Возможно, ссылка устарела или эксперт выключил SI-продавца.': 'The link may be out of date, or the expert turned this SI-seller off.',
    'Принять': 'Accept', 'Заблокировать': 'Block', 'Разблокировать': 'Unblock', 'Заблокировано': 'Blocked', 'Разблокировано': 'Unblocked',
    'Переписка принята': 'Conversation accepted', 'Не интересно': 'Not interested',
    'Жалоба отправлена команде. Спасибо!': 'The complaint was sent to the team. Thank you!',
    'Спасибо, записал! Передам команде SmartFlow. Ответ придёт сюда.': 'Thank you, noted! I will pass it to the SmartFlow team. The answer will come here.',
    '👤 Команда SmartFlow': '👤 SmartFlow team',
    'Здравствуйте! Это поддержка SmartFlow. Напишите сюда жалобу, предложение или вопрос — передам команде и помогу разобраться.': 'Hello! This is SmartFlow support. Write a complaint, a suggestion or a question here — I will pass it to the team and help you figure it out.',
    'Поделитесь впечатлением — оставьте отзыв': 'Share your impression — leave a review',
    'Все увидят только ваше имя и первую букву фамилии. Отзыв можно изменить позже.': 'Everyone will see only your first name and the first letter of your last name. You can change the review later.',
    'Что понравилось, что получилось? Пара предложений поможет другим.': 'What did you like, what worked out? A couple of sentences will help others.',
    'Поставьте оценку — от 1 до 5 звёзд': 'Choose a rating — from 1 to 5 stars', 'Спасибо за отзыв!': 'Thank you for the review!', 'Отзыв обновлён': 'Review updated',
    'Не присылать рассылки': 'Do not send me announcements', 'Снова присылать рассылки': 'Send announcements again',
    'Больше не будем присылать рассылки. Переписка остаётся как была': 'No more announcements. The conversation stays as it was',
    'Рассылки снова включены': 'Announcements are on again',
    'Может подойти и это': 'This may suit you too', 'Скрыть': 'Hide',
    'Пригласить в SmartFlow': 'Invite to SmartFlow', 'Копировать': 'Copy',
    'Ваша личная ссылка. Кто впервые придёт в SmartFlow по ней или по ссылкам ваших SI-продавцов — засчитается вам.': 'Your personal link. Everyone who comes to SmartFlow for the first time by it or by your SI-sellers\u2019 links counts for you.',
    'Что вы получаете': 'What you get', '• Счётчик в профиле: сколько людей пришло от вас': '• A counter on your profile: how many people came from you',
    'Отправить приглашение': 'Send an invitation', 'Приглашение скопировано — вставьте его в чат': 'Invitation copied — paste it into a chat',
    'Текст приглашения — можно изменить': 'Invitation text — you can change it', 'Сохранить текст': 'Save the text',
    'Вернуть исходный': 'Restore the original', 'Ссылка добавится в конце сама.': 'The link is added at the end by itself.',
    'Текст приглашения сохранён': 'Invitation text saved',
    'Отправьте в любое приложение: WhatsApp, Instagram и другие. Друг попадёт сразу к своему Бадди.': 'Send it to any app: WhatsApp, Instagram and others. Your friend lands right at their own Buddy.',
    'Скопировать': 'Copy', 'Приглашение со ссылкой скопировано': 'Invitation with the link copied',
    'Приглашение скопировано — вставьте его в любое приложение': 'Invitation copied — paste it into any app',
    '• Ваши SI-продавцы — в верхних строках Маркетплейса, а знак повышает доверие клиентов': '• Your SI-sellers are in the top rows of the Marketplace, and the badge builds clients\u2019 trust',
    '• +10 сообщений Бадди в день за каждого пришедшего': '• +10 Buddy messages a day for everyone who came',
    'Откроется Telegram: выберите, кому отправить, — текст с приглашением и ссылкой уже готов. Друг попадёт сразу к своему Бадди.': 'Telegram will open: choose whom to send it to — the invitation text and link are ready. Your friend lands right at their own Buddy.',
    'Ваша личная ссылка. Кто впервые придёт в SmartFlow по ней или по ссылкам ваших SI-продавцов — засчитается вам. Самые активные получают знак «SMARTFLOW PARTNER» в профиле.': 'Your personal link. Everyone who comes to SmartFlow for the first time by it or by your SI-sellers’ links counts for you. The most active get the «SMARTFLOW PARTNER» badge on their profile.', '· скрыт командой': '· hidden by the team',

    // Buddy
    'Напишите Бадди: план, дело, напоминание…': 'Write to Buddy: a plan, a task, a reminder…',
    'Найдите SI-продавца под свою задачу в Маркетплейсе — он ответит за пару секунд.': 'Find an SI-seller for your task in the Marketplace — it replies in seconds.',
    'Открыть Маркетплейс': 'Open Marketplace', 'Открыть Офис': 'Open Office', 'Открыть Чаты': 'Open Chats', 'Открыть Профиль': 'Open Profile',
    'У меня свой продукт': 'I have my own product', 'Да, есть продукт': 'Yes, I have a product',
    'Хотите такого же SI-продавца, чтобы он общался с вашими клиентами? У вас есть свой продукт или услуга?': 'Would you like the same kind of SI-seller to talk to your clients? Do you have your own product or service?',
    'Заполните карточку SI-продавца: оффер, цену и свою ссылку на оплату. Потом отправьте его ссылку клиентам.': 'Fill in your SI-seller’s card: offer, price and your payment link. Then send its link to your clients.',
    'Заполните профиль, чтобы посетители вам доверяли. Покажу, что поднимет доверие быстрее всего.': 'Fill in your profile so visitors trust you. I will show what raises trust fastest.',
    'К профилю': 'To profile',
    'Всё готово: SI-продавец работает, профиль заполнен. Загляните в Комьюнити — там сообщества экспертов.': 'All set: your SI-seller works and your profile is filled in. Have a look at Community — expert communities are there.',
    'На сегодня сообщения Бадди закончились — продолжим завтра': 'Buddy’s messages for today are used up — let’s continue tomorrow',
    'Месяц': 'Month', 'Сегодня': 'Today', 'Завтра': 'Tomorrow', 'Открыть месяц': 'Open the month', 'Все планы дня': 'All plans of the day',
    'Прошлый месяц': 'Previous month', 'Следующий месяц': 'Next month',
    'На сегодня планов больше нет': 'No more plans for today',
    'Планов нет. Напишите Бадди, например: «завтра в 13:00 созвон»': 'No plans. Tell Buddy, e.g.: «tomorrow at 1 pm a call»',
    'В этот день планов нет. Напишите Бадди, что запланировать.': 'No plans on this day. Tell Buddy what to plan.',
    'Добавить, перенести или отменить можно словами у Бадди — текстом или голосом.': 'Add, move or cancel plans by telling Buddy — in text or by voice.',
    'Нажмите на день, чтобы увидеть планы. Точка — в этот день что-то есть.': 'Tap a day to see its plans. A dot means something is planned.',
    'Убрать из календаря?': 'Remove from the calendar?', 'Удалить из календаря': 'Remove from the calendar',
    'Не получилось убрать. Попробуйте ещё раз': 'Could not remove. Please try again',
    'Январь': 'January', 'Февраль': 'February', 'Март': 'March', 'Апрель': 'April', 'Май': 'May', 'Июнь': 'June',
    'Июль': 'July', 'Август': 'August', 'Сентябрь': 'September', 'Октябрь': 'October', 'Ноябрь': 'November', 'Декабрь': 'December',
    'Пн': 'Mo', 'Вт': 'Tu', 'Ср': 'We', 'Чт': 'Th', 'Пт': 'Fr', 'Сб': 'Sa', 'Вс': 'Su',

    // Profile
    'Редактировать': 'Edit', 'Редактировать профиль': 'Edit profile', 'Изменить фото': 'Change photo', 'Поделиться профилем': 'Share profile',
    'Что поднимет доверие': 'What raises trust', 'Заполнить профиль': 'Fill in the profile',
    'Добавьте своё фото': 'Add your photo', 'Добавьте регалии и сертификаты': 'Add credentials and certificates',
    'Добавьте результаты и кейсы': 'Add results and cases', 'Добавьте ссылки на соцсети': 'Add social media links',
    'Добавьте кнопку с вашим оффером': 'Add a button with your offer', 'Расскажите о себе': 'Tell about yourself',
    'Напишите, чем вы занимаетесь, одной строкой': 'Write what you do in one line',
    'Своё фото поднимает доверие сильнее всего. Его увидят клиенты в профиле и в Маркетплейсе.': 'Your own photo raises trust the most. Clients will see it in your profile and in the Marketplace.',
    'Имя': 'Name', 'Как вас называть': 'What to call you', 'Чем вы занимаетесь (одна строка)': 'What you do (one line)',
    'Например: нутрициолог, 8 лет практики': 'For example: nutritionist, 8 years of practice',
    'Коротко: кто вы, опыт, для кого работаете': 'Briefly: who you are, experience, whom you work for',
    'Образование, сертификаты, награды': 'Education, certificates, awards', 'Цифры и истории клиентов': 'Numbers and client stories',
    'Ссылки на соцсети': 'Social media links', 'Кнопка с оффером': 'Offer button', 'Мой оффер': 'My offer',
    'Например: Записаться на разбор': 'For example: Book a session', 'Ведёт на ссылку ниже': 'Leads to the link below',
    'https://... (ссылка на оплату или запись)': 'https://... (payment or booking link)',
    'Только ссылки, начинающиеся с https://': 'Only links that start with https://',
    'Ссылка кнопки оффера должна начинаться с https://': 'The offer button link must start with https://',
    'Профиль сохранён': 'Profile saved', 'Профиль сохранён на этом устройстве': 'Profile saved on this device',
    'Фото сохранено': 'Photo saved', 'Фото сохранено на этом устройстве': 'Photo saved on this device',
    'Не удалось загрузить фото': 'Could not upload the photo', 'Не удалось обработать фото.': 'Could not process the photo.',
    'Не удалось открыть фото. Попробуйте другое.': 'Could not open the photo. Try another one.',
    'Оставить как было': 'Keep as it was', 'Мои SI-продавцы': 'My SI-sellers', 'Панель поддержки': 'Support panel',
    'Уведомления в Telegram': 'Telegram notifications', 'Включены ✓': 'On ✓',
    'Уведомления': 'Notifications', 'Как включить': 'How to turn on', 'Запрещены': 'Blocked', 'нет в этом браузере': 'not in this browser',
    'Важное на почту': 'Important by e-mail', 'Включить уведомления': 'Turn on notifications', 'Позже': 'Later', 'Как установить': 'How to install',
    'Включите уведомления — так вы не пропустите ответы, встречи и напоминания.': 'Turn on notifications so you don’t miss replies, meetings and reminders.',
    'Чтобы не пропускать ответы, встречи и напоминания, установите SmartFlow на экран «Домой» и включите уведомления.': 'To not miss replies, meetings and reminders, add SmartFlow to your home screen and turn on notifications.',
    'Уведомления запрещены': 'Notifications are blocked', 'Готово! Уведомления включены 🔔': 'Done! Notifications are on 🔔',
    'Уведомления скоро заработают': 'Notifications are coming soon', 'Уведомления не включены': 'Notifications are not on',
    'Уведомления запрещены — их можно разрешить в настройках браузера': 'Notifications are blocked — you can allow them in the browser settings',
    'Важное будет приходить на почту, если уведомления не дошли': 'Important things will come by e-mail if a notification did not arrive',
    'Письма о важном выключены': 'Important e-mails are off', 'Не получилось сохранить': 'Could not save',
    'Без разрешения бот не сможет писать вам. Можно включить позже': 'Without permission the bot cannot write to you. You can turn it on later',
    'Готово! Уведомления будут приходить в Telegram': 'Done! Notifications will come to Telegram',
    'Показывать меня в поиске': 'Show me in search', 'Люди в SmartFlow найдут вас по имени и смогут написать.': 'People in SmartFlow can find you by name and message you.',
    'Вас снова можно найти в поиске': 'You can be found in search again', 'Вы скрыты из поиска': 'You are hidden from search',
    'Ваш номер для поддержки:': 'Your support number:', 'Номер скопирован': 'Number copied',
    'Язык интерфейса': 'Language', 'SI-брендолог': 'SI brand designer',
    'SI-брендолог проведёт короткое интервью и соберёт профиль сам — на следующем шаге': 'The SI brand designer will run a short interview and build the profile itself — in a next version',
    // Живой лендинг AI-продавца (js/screens/landing.js, docs/LIVE-LANDING.md)
    'Чат': 'Chat', 'Начало': 'Start', 'Почему так': 'Why it works', 'Программа': 'Program', 'Что внутри': 'What’s inside',
    'Цены': 'Prices', 'Вопросы': 'Questions', 'Запись': 'Sign up', 'Частые вопросы': 'FAQ', 'Готовы начать?': 'Ready to start?',
    '✦ Подобрать под меня': '✦ Find what fits me', 'Подобрать под меня': 'Find what fits me', 'Выбрать «': 'Choose «',
    '· вопрос вам': '· a question for you', 'Печатает': 'Typing', 'Под вас': 'For you', '· ответ ИИ': '· AI answer',
    'Свернуть': 'Collapse', 'Вы спросили:': 'You asked:', 'готовлю ответ под вас…': 'preparing an answer for you…',
    'Не получилось ответить': 'Could not answer', 'Повторить': 'Retry', 'Подходит вам': 'Fits you', 'Передано': 'Passed to',
    '· ответ придёт в Чаты': '· the answer will come to Chats', 'Передано эксперту · ответ придёт в Чаты': 'Passed to the expert · the answer will come to Chats',
    'Продолжить в чате': 'Continue in chat',
    'Чтобы продолжить разговор, войдите — переписка и ответы сохранятся': 'To continue the conversation, sign in — your messages and answers will be saved',
    'Дальше лучше спросить эксперта лично: нажмите «Продолжить в чате» — ответ придёт туда.': 'Better ask the expert personally now: tap «Continue in chat» — the answer will come there.',
    'Точного ответа на странице нет, угадывать не буду. Передала вопрос эксперту — ответ придёт в Чаты.': 'This page has no exact answer, and I won’t guess. I passed your question to the expert — the answer will come to Chats.',
    'Записаться ↓': 'Sign up ↓', 'Написать вопрос': 'Write a question', 'Вы остановились': 'You stopped at', 'Убрать': 'Remove',
    'Сохраним разговор в Чатах': 'Let’s save the conversation in Chats', 'Войти по почте': 'Sign in with e-mail',
    'Без входа можно читать страницу и задавать вопросы здесь': 'Without signing in you can read the page and ask questions here',
    'Спросите — отвечу прямо на странице': 'Ask — I’ll answer right on the page', 'Ваш вопрос': 'Your question',
    'Подождите ответ': 'Wait for the answer', 'работает на SmartFlow': 'powered by SmartFlow',
    'Страница пока не готова': 'The page is not ready yet', 'Написать AI-продавцу': 'Message the AI seller',
    'Не удалось открыть страницу. Проверьте интернет и попробуйте ещё раз': 'Could not open the page. Check your connection and try again',
    'Загрузка': 'Loading', 'Цена по запросу': 'Price on request', 'Бесплатно': 'Free', 'Записаться на консультацию': 'Book a consultation',
    'Сколько стоит?': 'How much is it?', 'Как это проходит?': 'How does it work?', 'Есть отзывы?': 'Any reviews?', 'А если я брошу?': 'What if I quit?',
    'Перенесено со страницы': 'Moved from the page of', 'Вы (проверка) · ваши действия не попадают в цифры': 'You (test) · your actions are not counted', 'Вернуться на страницу': 'Back to the page', '← Вернуться на страницу': '← Back to the page'
  };

  // Phrases with numbers or names inside: [RegExp of the Russian, English with $1…]
  const PATTERNS = [
    [/^(.+) · эксперт$/, (m) => `${m[1]} · expert`],
    [/^Помощник · (.+)$/, (m) => `${m[1]}’s assistant`],
    [/^Код отправлен на (.+)$/, (m) => `Code sent to ${m[1]}`],
    [/^SI-продавцов: (\d+)(?: · ждут ответа: (\d+))?$/, (m) => `SI-sellers: ${m[1]}${m[2] ? ` · waiting for a reply: ${m[2]}` : ''}`],
    [/^(\d+) диалог\.$/, (m) => `${m[1]} conv.`],
    [/^Пробный период (\d+) дн\.$/, (m) => `Trial period ${m[1]} days`],
    [/^Доступ на (\d+) дн\.$/, (m) => `Access for ${m[1]} days`],
    [/^Доверие (\d+)%$/, (m) => `Trust ${m[1]}%`],
    [/^(\d+) из (\d+)$/, (m) => `${m[1]} of ${m[2]}`],
    // Живой лендинг: части с именем эксперта и числами
    [/^О (\S+)$/, (m) => `About ${m[1]}`],
    [/^Под вас · (\d+)$/, (m) => `For you · ${m[1]}`],
    [/^Расскажите про (.+)$/, (m) => `Tell me about ${m[1]}`],
    [/^Смотреть: (.+) ↓$/, (m) => {
      const name = m[1].charAt(0).toUpperCase() + m[1].slice(1);
      const en = translate(name);
      return `See: ${en === name ? m[1] : en.toLowerCase()} ↓`;
    }],
    [/^Все ваши вопросы и ответы со страницы \((\d+)\) перейдут в раздел «Чаты»\. Там же придёт ответ (.+)\.$/,
      (m) => `All your questions and answers from the page (${m[1]}) will move to «Chats». ${m[2]}’s answer will come there too.`],
    [/^Переписка с помощницей и ответы (.+) будут в разделе «Чаты»\.$/, (m) => `The conversation with the assistant and ${m[1]}’s answers will be in «Chats».`],
    [/^Чтобы записать вас, войдите — (.+) пришлёт напоминание$/, (m) => `To book you, sign in — ${m[1]} will send a reminder`],
    [/^Привет, (.+)! Я Бадди — ваш помощник на каждый день\. Напишите, что запланировать или о чём напомнить, — я запомню\. Все уведомления тоже приходят сюда\.$/,
      (m) => `Hi, ${m[1] === 'друг' ? 'friend' : m[1]}! I’m Buddy — your helper for every day. Tell me what to plan or what to remind you about, and I’ll remember. All notifications come here too.`],
    [/^Сегодня Бадди ответит ещё на (\d+) сообщ\.$/, (m) => `Buddy will answer ${m[1]} more messages today`],
    [/^напомню в (.+)$/, (m) => `reminder at ${m[1]}`],
    [/^Ваш отзыв:$/, () => 'Your review:'],
    [/^Отзыв(?: о «(.+)»)?$/, (m) => (m[1] ? `Review of «${m[1]}»` : 'Review')],
    [/^📣 Рассылка · (.+)$/, (m) => `📣 Announcement · ${m[1]}`],
    [/^👤 (.+) лично$/, (m) => `👤 ${m[1]} personally`],
    [/^👤 Помощник (.+)$/, (m) => `👤 ${m[1]}’s assistant`],
    [/^(\d+) мин · время на вашем телефоне(.*)$/, (m) => `${m[1]} min · time on your phone${m[2].replace(' · сейчас: ', ' · now: ')}`],
    [/^(Перенести встречу на|Записаться на) (.+)\?$/, (m) => `${m[1] === 'Записаться на' ? 'Book' : 'Move the meeting to'} ${m[2]}?`],
    [/^Отменить встречу (.+)\?$/, (m) => `Cancel the meeting ${m[1]}?`],
    [/^Ваш номер в поддержке: (\S+)\. (.*)$/, (m) => `Your support number: ${m[1]}. The phone model and recent error codes are attached automatically — without your conversations.`],
    [/^Что-то пошло не так\. Код ошибки (\w+) — назовите его в поддержке$/, (m) => `Something went wrong. Error code ${m[1]} — tell it to support`],
    [/^(.+) \(код (\w+)\)$/, (m) => `${translate(m[1])} (code ${m[2]})`],
    [/^Заблокировать (.+)\? Он\(а\) больше не сможет вам писать и не найдёт вас в поиске\.$/, (m) => `Block ${m[1]}? They will no longer be able to message you or find you in search.`],
    [/^Вы заблокировали (.+)\.$/, (m) => `You blocked ${m[1]}.`],
    [/^Что случилось\? Жалоба на (.+) уйдёт команде SmartFlow вместе с последними сообщениями этой переписки, а человек будет заблокирован\.$/,
      (m) => `What happened? The complaint about ${m[1]} goes to the SmartFlow team with the last messages of this conversation, and the person will be blocked.`],
    [/^Напишите (.+) первым — например, поздоровайтесь и расскажите, чем вы занимаетесь 🙂$/, (m) => `Write to ${m[1]} first — say hello and tell what you do 🙂`],
    [/^(.+) увидит сообщение и решит, принять ли переписку\. До ответа можно отправить до (\d+) сообщений\.$/,
      (m) => `${m[1]} will see the message and decide whether to accept the conversation. Before they reply you can send up to ${m[2]} messages.`],
    [/^(.+) хочет с вами пообщаться\.$/, (m) => `${m[1]} wants to talk with you.`],
    [/^Ведёт в чат с моим SI: (.+)$/, (m) => `Leads to the chat with my SI: ${m[1]}`],
    [/^Ссылка «(.+)» должна начинаться с https:\/\/$/, (m) => `The link «${m[1]}» must start with https://`],
    [/^• (.+)$/, (m) => `• ${translate(m[1])}`],
    [/^• С (\d+) человек — знак «SMARTFLOW PARTNER» с медалью и вашим фото: его видят все в вашем профиле$/, (m) => `• From ${m[1]} people — the «SMARTFLOW PARTNER» badge with a medal and your photo, visible to everyone on your profile`],
    [/^• (\d+) человек перешли по ссылке — вы получаете знак «SMARTFLOW PARTNER»: он виден рядом с вашим фото и именем везде в SmartFlow$/, (m) => `• ${m[1]} people came by your link — you get the «SMARTFLOW PARTNER» badge: it is shown next to your photo and name everywhere in SmartFlow`],
    [/^Сообщений Бадди в день: (\d+)$/, (m) => `Buddy messages a day: ${m[1]}`],
    [/^Пришло по вашим ссылкам: (\d+)$/, (m) => `People who came by your links: ${m[1]}`],
    [/^· знак партнёра — с (\d+)$/, (m) => `· partner badge from ${m[1]}`],
    [/^(Январь|Февраль|Март|Апрель|Май|Июнь|Июль|Август|Сентябрь|Октябрь|Ноябрь|Декабрь) (\d{4})$/, (m) => `${EN[m[1]]} ${m[2]}`]
  ];

  function translate(text) {
    if (lang !== 'en' || !text) return text;
    const key = String(text).trim();
    if (!key || !/[А-Яа-яЁё]/.test(key)) return text;
    let out = EN[key];
    if (out === undefined) {
      for (const [re, fn] of PATTERNS) {
        const m = re.exec(key);
        if (m) { out = fn(m); break; }
      }
    }
    if (out === undefined) return text;
    // Keep the spaces around the phrase as they were
    const lead = String(text).match(/^\s*/)[0];
    const tail = String(text).match(/\s*$/)[0];
    return lead + out + tail;
  }

  // Not translated: what people wrote and screens that stay Russian
  const SKIP = '.chat-bubble-human, .chat-bubble-si, .chat-bubble-expert, [data-no-tr], textarea, script, style';
  const ATTRS = ['placeholder', 'aria-label', 'title'];

  function translateDom(root) {
    if (lang !== 'en' || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement && node.parentElement.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const next = translate(node.nodeValue);
      if (next !== node.nodeValue) node.nodeValue = next;
    }
    root.querySelectorAll('[placeholder], [aria-label], [title]').forEach(el => {
      if (el.closest('[data-no-tr]')) return;
      for (const attr of ATTRS) {
        const v = el.getAttribute(attr);
        if (v) {
          const next = translate(v);
          if (next !== v) el.setAttribute(attr, next);
        }
      }
    });
  }

  // Dialogs of the client screens go through the same dictionary
  const nativeConfirm = window.confirm.bind(window);
  const nativePrompt = window.prompt.bind(window);
  const nativeAlert = window.alert.bind(window);
  window.confirm = (message) => nativeConfirm(translate(message));
  window.prompt = (message, value) => nativePrompt(translate(message), value);
  window.alert = (message) => nativeAlert(translate(message));

  function setLang(next, { remember = true } = {}) {
    lang = next === 'en' ? 'en' : 'ru';
    document.documentElement.lang = lang;
    if (remember) {
      try { localStorage.setItem(STORE_KEY, lang); } catch (e) {}
    }
  }
  document.documentElement.lang = lang;

  SF.lang = () => lang;
  SF.locale = () => (lang === 'en' ? 'en-GB' : 'ru-RU');
  SF.t = translate;
  SF.translateDom = translateDom;
  SF.setLang = setLang;
  SF.langFromTelegram = fromTelegram;
})(window);
