// js/api-client.js - SmartFlow Backend API Client & Session Manager

(function (window) {
  // window.SMARTFLOW_API_BASE is injected by scripts/build-pages.js when the frontend is
  // hosted separately (Cloudflare Pages); otherwise the API is on the same origin.
  const API_BASE = window.SMARTFLOW_API_BASE || (
    window.location.origin.includes('localhost') || window.location.origin.includes('127.0.0.1')
      ? window.location.origin
      : '' // Relative in full deployment
  );

  const TOKEN_KEY = 'smartflow_auth_token_v1';
  const ERRORS_KEY = 'smartflow_recent_errors_v1';
  let sessionToken = localStorage.getItem(TOKEN_KEY) || null;
  let onSessionExpiredCallback = null;

  // ---------- Error codes ----------
  // Every failure gets a short code (K7P2). The person sees "код K7P2"; the server writes the same
  // code to its log. The last 10 failures stay on the phone and go with a complaint to support.
  const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  function newErrorCode() {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    return code;
  }

  function recentErrors() {
    try {
      return JSON.parse(localStorage.getItem(ERRORS_KEY) || '[]');
    } catch (e) {
      return [];
    }
  }

  function rememberError(entry) {
    try {
      const list = recentErrors();
      list.push({ ...entry, at: new Date().toISOString() });
      localStorage.setItem(ERRORS_KEY, JSON.stringify(list.slice(-10)));
    } catch (e) {}
  }

  // Codes made on the phone (no connection, app crash) are sent to the server when possible
  function reportError(code, message, route) {
    try {
      fetch(`${API_BASE}/api/support/errors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
        body: JSON.stringify({ code, message: String(message || '').slice(0, 1000), route })
      }).catch(() => {});
    } catch (e) {}
  }

  const withCode = (text, code) => `${text} (код ${code})`;

  // Часовой пояс устройства — с каждым запросом: сервер сам запоминает его у человека (server/services/tz-service.js)
  function timeZoneHeaders() {
    const h = { 'X-Tz-Offset': String(-new Date().getTimezoneOffset()) };
    try {
      const name = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (name) h['X-Time-Zone'] = name;
    } catch (e) { /* only the offset */ }
    return h;
  }

  async function apiFetch(endpoint, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };

    // options.authToken — свой пропуск для этого запроса (живой лендинг: пропуск гостя); такой 401 не значит,
    // что вход в приложение закончился
    const ownToken = Object.prototype.hasOwnProperty.call(options, 'authToken');
    const token = ownToken ? options.authToken : sessionToken;
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
      Object.assign(headers, timeZoneHeaders());
    }

    // Never wait forever: a reading request gives up after 20 s; sending (an SI reply, a file,
    // a voice message) may take longer, up to 90 s. options.timeoutMs overrides.
    const { timeoutMs, authToken, ...fetchOptions } = options;
    const method = String(options.method || 'GET').toUpperCase();
    const limit = timeoutMs || (method === 'GET' ? 20000 : 90000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);

    let res;
    try {
      res = await fetch(`${API_BASE}${endpoint}`, {
        ...fetchOptions,
        headers,
        signal: controller.signal
      });
    } catch (networkErr) {
      // No connection, or the server did not answer in time
      const timedOut = controller.signal.aborted;
      const code = newErrorCode();
      const reason = timedOut ? `timeout ${limit}ms` : networkErr.message;
      rememberError({ code, status: 0, path: endpoint.split('?')[0], message: reason });
      setTimeout(() => reportError(code, `network: ${reason} ${endpoint.split('?')[0]}`), 3000);
      const error = new Error(withCode(timedOut
        ? 'Сервер долго не отвечает. Попробуйте ещё раз через минуту'
        : 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз', code));
      error.status = 0;
      error.errorCode = code;
      console.warn(`[SmartFlow API] Request failed for ${endpoint}:`, reason);
      clearTimeout(timer);
      throw error;
    }

    try {
      const contentType = res.headers.get('content-type');
      let data = null;
      if (contentType && contentType.includes('application/json')) {
        data = await res.json();
      } else {
        data = await res.text();
      }

      if (!res.ok) {
        if (res.status === 401) {
          // Session expired or invalid
          console.warn('[SmartFlow API] 401 Unauthorized:', data);
          if (onSessionExpiredCallback && !ownToken) {
            onSessionExpiredCallback(data);
          }
        }
        let message = data?.message || `Ошибка сервера ${res.status}`;
        let errorCode = data?.errorCode || null;
        if (res.status !== 401) {
          // 5xx and unexpected replies get a code the person can dictate to support
          if (!errorCode && res.status >= 500) {
            errorCode = newErrorCode();
            reportError(errorCode, `http ${res.status} ${endpoint.split('?')[0]}`);
          }
          rememberError({ code: errorCode, status: res.status, path: endpoint.split('?')[0], message: String(message).slice(0, 200) });
          if (errorCode && res.status >= 500) message = withCode(message, errorCode);
        }
        const error = new Error(message);
        error.status = res.status;
        error.data = data;
        error.errorCode = errorCode;
        throw error;
      }

      return data;
    } catch (err) {
      console.warn(`[SmartFlow API] Request failed for ${endpoint}:`, err.message);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // Живой лендинг (docs/LIVE-LANDING.md): пропуск гостя — один на устройство на все лендинги. Любой вход несёт его,
  // сервер переносит всё, что гость сделал на страницах, в аккаунт; после входа пропуск больше не нужен.
  const GUEST_KEY = 'sf_guest_token';
  function guestTokenNow() {
    try { return localStorage.getItem(GUEST_KEY) || undefined; } catch (e) { return undefined; }
  }
  function signedInWith(res) {
    if (res && res.token) {
      apiClient.setToken(res.token);
      try { localStorage.removeItem(GUEST_KEY); } catch (e) { /* nothing to remove */ }
    }
    return res;
  }

  const apiClient = {
    GUEST_KEY,
    getToken() {
      return sessionToken;
    },

    setToken(token) {
      sessionToken = token;
      if (token) {
        localStorage.setItem(TOKEN_KEY, token);
      } else {
        localStorage.removeItem(TOKEN_KEY);
      }
    },

    clearToken() {
      sessionToken = null;
      localStorage.removeItem(TOKEN_KEY);
    },

    onSessionExpired(callback) {
      onSessionExpiredCallback = callback;
    },

    // Auth endpoints
    async loginWithTelegram(initData, role = 'expert') {
      const res = await apiFetch('/api/auth/telegram', {
        method: 'POST',
        body: JSON.stringify({ initData, role, guestToken: guestTokenNow() })
      });
      return signedInWith(res);
    },

    async loginDev(role = 'expert', userId = null) {
      const res = await apiFetch('/api/auth/dev-login', {
        method: 'POST',
        body: JSON.stringify({ role, userId })
      });
      if (res.token) {
        this.setToken(res.token);
      }
      return res;
    },

    // Sign-in from a browser / the installed app: a code to the e-mail, then the code (owner's decisions 23 Nov.)
    async emailLoginStart(email) {
      const lang = window.SF && window.SF.lang ? window.SF.lang() : 'ru';
      return await apiFetch('/api/auth/email/start', { method: 'POST', body: JSON.stringify({ email, lang }) });
    },
    async emailLoginVerify(email, code) {
      const res = await apiFetch('/api/auth/email/verify', { method: 'POST', body: JSON.stringify({ email, code, guestToken: guestTokenNow() }) });
      return signedInWith(res);
    },

    // Sign-in through Google (part 3): the id_token Google returned + the one-time number this device sent
    async googleConfig() {
      return await apiFetch('/api/auth/google/config');
    },
    async googleLogin(idToken, nonce) {
      const res = await apiFetch('/api/auth/google', { method: 'POST', body: JSON.stringify({ idToken, nonce, guestToken: guestTokenNow() }) });
      return signedInWith(res);
    },

    // Живой лендинг: token — пропуск вошедшего или гостя (или null — только читать страницу)
    landing: {
      async page(slug, token) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}`, { authToken: token || null });
      },
      async view(slug, token, blockIndex) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}/view`, { method: 'POST', authToken: token || null, timeoutMs: 20000, body: JSON.stringify(blockIndex == null ? {} : { blockIndex }) });
      },
      async opened(slug, token, inTelegram) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}/view`, { method: 'POST', authToken: token || null, timeoutMs: 20000, body: JSON.stringify({ inTelegram: Boolean(inTelegram) }) });
      },
      async authOpened(slug, token, from) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}/auth-opened`, { method: 'POST', authToken: token || null, timeoutMs: 20000, body: JSON.stringify({ from }) });
      },
      async guest(lang) {
        return await apiFetch('/api/landing/guest', { method: 'POST', authToken: null, timeoutMs: 20000, body: JSON.stringify({ lang }) });
      },
      async answer(slug, token, blockId, option) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}/answer`, { method: 'POST', authToken: token, timeoutMs: 20000, body: JSON.stringify({ blockId, option }) });
      },
      async cta(slug, token) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}/cta`, { method: 'POST', authToken: token || null, timeoutMs: 20000, body: '{}' });
      },
      async ask(slug, token, body) {
        return await apiFetch(`/api/landing/${encodeURIComponent(slug)}/ask`, { method: 'POST', authToken: token, body: JSON.stringify(body) });
      }
    },

    // Живой лендинг: редактор в Офисе (владелец правит, помощник смотрит)
    landingEditor: {
      async get(projectId) { return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/landing`); },
      async save(projectId, body) { return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/landing`, { method: 'PUT', body: JSON.stringify(body) }); },
      // ИИ собирает страницу до 3 минут
      async draft(projectId) { return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/landing/draft`, { method: 'POST', body: '{}', timeoutMs: 180000 }); },
      async publish(projectId, on) { return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/landing/${on ? 'publish' : 'unpublish'}`, { method: 'POST', body: '{}' }); },
      async stats(projectId, days) { return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/landing/stats?days=${encodeURIComponent(days)}`); }
    },

    async getMe() {
      return await apiFetch('/api/auth/me');
    },

    // Notifications on this device (Web Push) and «Важное на почту» (browser login, part 2)
    push: {
      status: () => apiFetch('/api/push/status'),
      subscribe: (subscription) => apiFetch('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription }) }),
      unsubscribe: (endpoint) => apiFetch('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) }),
      setEmail: (on) => apiFetch('/api/push/email', { method: 'PUT', body: JSON.stringify({ on }) }),
      test: () => apiFetch('/api/push/test', { method: 'POST' })
    },

    // Projects endpoints
    async getProjects() {
      return await apiFetch('/api/projects');
    },

    async getProject(projectId) {
      return await apiFetch(`/api/projects/${projectId}`);
    },

    async updateProject(projectId, updateData) {
      return await apiFetch(`/api/projects/${projectId}`, {
        method: 'PUT',
        body: JSON.stringify(updateData)
      });
    },

    async getProjectAnalytics(projectId) {
      return await apiFetch(`/api/projects/${projectId}/analytics`);
    },

    // CRM Clients & Messages
    async getClients(projectId) {
      return await apiFetch(`/api/projects/${projectId}/clients`);
    },

    async getMessages(projectId, clientId) {
      return await apiFetch(`/api/projects/${projectId}/conversations/${clientId}/messages`);
    },

    // The owner or the assistant answers a client personally (SI pauses for this client)
    async sendMessage(projectId, clientId, text) {
      return await apiFetch(`/api/projects/${projectId}/conversations/${clientId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text })
      });
    },

    async setClientSi(projectId, clientId, enabled) {
      return await apiFetch(`/api/projects/${projectId}/clients/${clientId}/si`, {
        method: 'POST',
        body: JSON.stringify({ enabled })
      });
    },

    // Business: members (owner + assistant) and the businesses where I am the assistant
    // businessId: one of my businesses (the one open in the Office); without it — the main one
    async getBusiness(businessId = '') {
      return await apiFetch(`/api/business${businessId ? `?businessId=${encodeURIComponent(businessId)}` : ''}`);
    },

    // Выплаты через SmartFlow (Whop, шаг 1): статус, «Подключить выплаты», кабинет выплат
    async getPayouts() {
      return await apiFetch('/api/payments/payouts');
    },

    async connectPayouts(email = '') {
      return await apiFetch('/api/payments/payouts/connect', { method: 'POST', body: JSON.stringify({ email: email || undefined }) });
    },

    async payoutsDashboard() {
      return await apiFetch('/api/payments/payouts/dashboard', { method: 'POST', body: '{}' });
    },

    async addAssistant(supportCode, businessId = '') {
      return await apiFetch('/api/business/assistants', {
        method: 'POST',
        body: JSON.stringify({ supportCode, businessId: businessId || undefined })
      });
    },

    async removeAssistant(userId, businessId = '') {
      return await apiFetch(`/api/business/assistants/${encodeURIComponent(userId)}${businessId ? `?businessId=${encodeURIComponent(businessId)}` : ''}`, { method: 'DELETE' });
    },

    // My businesses (up to 3) and their products («Бизнес-режим 2.0»)
    async listBusinesses() {
      return await apiFetch('/api/business/businesses');
    },
    async createBusiness(data) {
      return await apiFetch('/api/business/businesses', { method: 'POST', body: JSON.stringify(data) });
    },
    async updateBusiness(businessId, data) {
      return await apiFetch(`/api/business/businesses/${encodeURIComponent(businessId)}`, { method: 'PUT', body: JSON.stringify(data) });
    },
    async listProducts(businessId) {
      return await apiFetch(`/api/business/businesses/${encodeURIComponent(businessId)}/products`);
    },
    async createProduct(businessId, data) {
      return await apiFetch(`/api/business/businesses/${encodeURIComponent(businessId)}/products`, { method: 'POST', body: JSON.stringify(data) });
    },
    async updateProduct(productId, data) {
      return await apiFetch(`/api/business/products/${encodeURIComponent(productId)}`, { method: 'PUT', body: JSON.stringify(data) });
    },
    async archiveProduct(productId) {
      return await apiFetch(`/api/business/products/${encodeURIComponent(productId)}`, { method: 'DELETE' });
    },
    // «Пазл» of an SI-продавец: permissions, what to add, the expert's additions
    async getPuzzle(projectId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/puzzle`);
    },
    async setPuzzleAccess(projectId, access) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/puzzle/access`, { method: 'PUT', body: JSON.stringify(access) });
    },
    // The funnel author's puzzle: «Сохранить» of a piece, answers found in the Brain, the Brain access
    async savePuzzlePiece(projectId, pieceId, answers) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/puzzle/pieces/${encodeURIComponent(pieceId)}`, { method: 'PUT', body: JSON.stringify({ answers }) });
    },
    async suggestPuzzlePiece(projectId, pieceId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/puzzle/pieces/${encodeURIComponent(pieceId)}/suggest`, { method: 'POST', body: '{}' });
    },
    async setPuzzleBrain(projectId, on) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/puzzle/brain`, { method: 'PUT', body: JSON.stringify({ on }) });
    },
    async addSellerNote(projectId, note) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes`, { method: 'POST', body: JSON.stringify(note) });
    },
    async updateSellerNote(projectId, noteId, note) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(noteId)}`, { method: 'PUT', body: JSON.stringify(note) });
    },
    async deleteSellerNote(projectId, noteId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(noteId)}`, { method: 'DELETE' });
    },
    async attachProduct(projectId, productId) {
      return await apiFetch(`/api/business/sellers/${encodeURIComponent(projectId)}/product`, { method: 'PUT', body: JSON.stringify({ productId: productId || null }) });
    },

    // Funnel of a business: counts per status; with status — a portion of 30 clients
    async getFunnel({ businessId = '', status = '', days = '', offset = 0, projectId = '' } = {}) {
      const q = new URLSearchParams();
      if (businessId) q.set('businessId', businessId);
      if (projectId) q.set('projectId', projectId);
      if (status) q.set('status', status);
      if (days) q.set('days', String(days));
      if (offset) q.set('offset', String(offset));
      return await apiFetch(`/api/business/funnel?${q.toString()}`);
    },

    // Funnel of one SI-seller by steps: reached / here now / refused per step; with step — 30 clients on it
    async getFunnelSteps({ projectId, step = '', days = '', offset = 0 } = {}) {
      const q = new URLSearchParams({ projectId });
      if (step) q.set('step', step);
      if (days) q.set('days', String(days));
      if (offset) q.set('offset', String(offset));
      return await apiFetch(`/api/business/funnel/steps?${q.toString()}`);
    },

    // Calendar of a business: rules, free windows of the owner and the assistant, meetings
    async getCalendar(businessId = '') {
      return await apiFetch(`/api/business/calendar${businessId ? `?businessId=${encodeURIComponent(businessId)}` : ''}`);
    },

    async saveCalendarSettings(businessId, settings) {
      return await apiFetch('/api/business/calendar/settings', { method: 'PUT', body: JSON.stringify({ businessId, ...settings }) });
    },

    async saveCalendarHost(businessId, userId, host) {
      return await apiFetch(`/api/business/calendar/hosts/${encodeURIComponent(userId)}`, { method: 'PUT', body: JSON.stringify({ businessId, ...host }) });
    },

    async meetingAction(businessId, meetingId, action) {
      return await apiFetch(`/api/business/calendar/meetings/${encodeURIComponent(meetingId)}`, { method: 'POST', body: JSON.stringify({ businessId, action }) });
    },

    // A client card with the funnel status and the event journal
    async getClient(projectId, clientId) {
      return await apiFetch(`/api/projects/${projectId}/clients/${clientId}`);
    },

    // "Купил" / "Отказ" / "Вернуть в воронку"
    async markClientOutcome(projectId, clientId, outcome) {
      return await apiFetch(`/api/projects/${projectId}/clients/${clientId}/funnel`, {
        method: 'POST',
        body: JSON.stringify({ outcome })
      });
    },

    // Reviews of real clients: public list, my own review in the chat, the expert's answers
    async getCardReviews(projectId, offset = 0) {
      return await apiFetch(`/api/marketplace/consultants/${encodeURIComponent(projectId)}/reviews${offset ? `?offset=${offset}` : ''}`);
    },

    async reportReview(reviewId, reason) {
      return await apiFetch(`/api/marketplace/reviews/${encodeURIComponent(reviewId)}/report`, { method: 'POST', body: JSON.stringify({ reason }) });
    },

    async getMyReview(slug) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/review`);
    },

    async saveReview(slug, rating, text) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/review`, { method: 'POST', body: JSON.stringify({ rating, text }) });
    },

    async getProjectReviews(projectId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/reviews`);
    },

    async replyReview(projectId, reviewId, text) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/reviews/${encodeURIComponent(reviewId)}/reply`, { method: 'POST', body: JSON.stringify({ text }) });
    },

    // Broadcasts of an SI-seller (Офис → «Рассылки») and the client's "Не присылать рассылки"
    async getBroadcasts(projectId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/broadcasts`);
    },

    async planBroadcast(projectId, request) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/broadcasts/plan`, { method: 'POST', body: JSON.stringify({ request }) });
    },

    async previewBroadcast(projectId, audience) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/broadcasts/preview`, { method: 'POST', body: JSON.stringify({ audience }) });
    },

    async createBroadcast(projectId, body) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/broadcasts`, { method: 'POST', body: JSON.stringify(body) });
    },

    async broadcastAction(projectId, broadcastId, action, body = {}) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/broadcasts/${encodeURIComponent(broadcastId)}/${action}`, { method: 'POST', body: JSON.stringify(body) });
    },

    // The client opened an alternative offer above the chat (numbers only)
    async altOfferOpened(slug, projectId) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/alt-opened`, { method: 'POST', body: JSON.stringify({ projectId }) });
    },

    async setBroadcastsOff(slug, off) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/broadcasts`, { method: 'POST', body: JSON.stringify({ off }) });
    },

    // Links with a traffic source of an SI-seller (up to 3) and my invitation to SmartFlow
    async getProjectLinks(projectId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/links`);
    },

    async createProjectLink(projectId, label) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/links`, { method: 'POST', body: JSON.stringify({ label }) });
    },

    async removeProjectLink(projectId, linkId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' });
    },

    async getReferral() {
      return await apiFetch('/api/me/referral');
    },

    async getPartners() {
      return await apiFetch('/api/marketplace/partners');
    },

    async setInviteText(text) {
      return await apiFetch('/api/me/invite-text', { method: 'PUT', body: JSON.stringify({ text }) });
    },

    // Move a client to a step of the funnel by hand
    async moveClientStep(projectId, clientId, stepId) {
      return await apiFetch(`/api/projects/${projectId}/clients/${clientId}/step`, {
        method: 'POST',
        body: JSON.stringify({ stepId })
      });
    },

    async getHumanInquiries(projectId) {
      return await apiFetch(`/api/projects/${projectId}/clients/inquiries/list`);
    },

    async resolveInquiry(projectId, inquiryId) {
      return await apiFetch(`/api/projects/${projectId}/clients/inquiries/${inquiryId}/resolve`, {
        method: 'POST'
      });
    },

    // Templates & Subscriptions
    async getTemplates() {
      return await apiFetch('/api/templates');
    },

    async getSubscriptions() {
      return await apiFetch('/api/subscriptions/my');
    },

    async cancelSubscription(subId, reason) {
      return await apiFetch(`/api/subscriptions/${subId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason })
      });
    },

    // Ready-made funnels from marketers (flag `funnels`): the catalogue, one's own, publishing
    readyFunnels: {
      catalogue: (q = '', niche = '') => apiFetch(`/api/ready-funnels?q=${encodeURIComponent(q)}&niche=${encodeURIComponent(niche)}`),
      mine: () => apiFetch('/api/ready-funnels/mine'),
      get: (id) => apiFetch(`/api/ready-funnels/${encodeURIComponent(id)}`),
      checkout: (id) => apiFetch(`/api/ready-funnels/${encodeURIComponent(id)}/checkout`, { method: 'POST', body: '{}' }),
      cancelSubscription: (pid) => apiFetch(`/api/ready-funnels/purchases/${encodeURIComponent(pid)}/cancel-subscription`, { method: 'POST', body: '{}' }),
      submit: (data) => apiFetch('/api/ready-funnels', { method: 'POST', body: JSON.stringify(data) }),
      update: (id, data) => apiFetch(`/api/ready-funnels/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
      withdraw: (id) => apiFetch(`/api/ready-funnels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      // Part 2: buying (the expert), confirming (the marketer), connecting to an SI-seller
      purchases: () => apiFetch('/api/ready-funnels/purchases'),
      buy: (id, note) => apiFetch(`/api/ready-funnels/${encodeURIComponent(id)}/buy`, { method: 'POST', body: JSON.stringify({ note }) }),
      decide: (pid, decision, reason) => apiFetch(`/api/ready-funnels/purchases/${encodeURIComponent(pid)}/decision`, { method: 'POST', body: JSON.stringify({ decision, reason }) }),
      endPercent: (pid, reason) => apiFetch(`/api/ready-funnels/purchases/${encodeURIComponent(pid)}/end`, { method: 'POST', body: JSON.stringify({ reason }) }),
      apply: (pid, projectId, materials, brainAccess) => apiFetch(`/api/ready-funnels/purchases/${encodeURIComponent(pid)}/apply`, { method: 'POST', body: JSON.stringify({ projectId, materials, brainAccess }) }),
      detach: (pid) => apiFetch(`/api/ready-funnels/purchases/${encodeURIComponent(pid)}/detach`, { method: 'POST' }),
      // Step 4: the bought template becomes a new SI-продавец; a complaint about a template
      launch: (pid, data) => apiFetch(`/api/ready-funnels/purchases/${encodeURIComponent(pid)}/launch`, { method: 'POST', body: JSON.stringify(data) }),
      report: (id, reason) => apiFetch(`/api/ready-funnels/${encodeURIComponent(id)}/report`, { method: 'POST', body: JSON.stringify({ reason }) })
    },

    // The template constructor (step 5): the brief → a new SI-продавец-шаблон; a test on a demo business
    async buildTemplate(brief) {
      return await apiFetch('/api/projects/template-builder', { method: 'POST', body: JSON.stringify(brief), timeoutMs: 150000 });
    },
    async templateDemos() {
      return await apiFetch('/api/projects/template-demos');
    },
    async testTemplateOnDemo(projectId, demoId) {
      return await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/demo`, { method: 'POST', body: JSON.stringify({ demoId: demoId || '' }) });
    },

    // Sections and niches of the Marketplace (no login needed)
    async getNiches() {
      return await apiFetch('/api/niches');
    },

    // Marketplace and public profiles (no login needed)
    async getMarketplace() {
      return await apiFetch('/api/marketplace');
    },

    async getMarketplaceCard(projectId) {
      return await apiFetch(`/api/marketplace/consultants/${encodeURIComponent(projectId)}`);
    },

    async getPublicProfile(userId) {
      return await apiFetch(`/api/marketplace/profiles/${encodeURIComponent(userId)}`);
    },

    // My chats with SI-consultants (as a client)
    // People: search and conversations between people inside SmartFlow
    async searchPeople(q) {
      return await apiFetch(`/api/people/search?q=${encodeURIComponent(q)}`);
    },

    // RU/EN of the client screens and messages: 'ru' | 'en' | 'auto'
    async setLanguage(lang) {
      return await apiFetch('/api/me/lang', { method: 'PUT', body: JSON.stringify({ lang }) });
    },

    async setSearchVisibility(hidden) {
      return await apiFetch('/api/people/visibility', { method: 'PUT', body: JSON.stringify({ hidden }) });
    },

    async getPeopleChats() {
      return await apiFetch('/api/people/chats');
    },

    async getPersonMessages(userId) {
      return await apiFetch(`/api/people/${encodeURIComponent(userId)}/messages`);
    },

    async sendPersonMessage(userId, text) {
      return await apiFetch(`/api/people/${encodeURIComponent(userId)}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
    },

    // A voice (1.5 min), a photo or a round video (30 s) in a conversation with a person
    async sendPersonFile(userId, kind, blob, seconds = '') {
      return await apiFetch(`/api/people/${encodeURIComponent(userId)}/files?kind=${encodeURIComponent(kind)}&seconds=${encodeURIComponent(seconds)}`, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        body: blob
      });
    },

    async answerPerson(userId, action) {
      return await apiFetch(`/api/people/${encodeURIComponent(userId)}/answer`, { method: 'POST', body: JSON.stringify({ action }) });
    },

    async reportPerson(userId, reason) {
      return await apiFetch(`/api/people/${encodeURIComponent(userId)}/report`, { method: 'POST', body: JSON.stringify({ reason }) });
    },

    // Communities in «Комьюнити» (server/routes/communities.js): communityCall('GET', '/mine')
    async communityCall(method, path = '', body) {
      return await apiFetch(`/api/communities${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    },

    async uploadCommunityCover(communityId, image) {
      return await apiFetch(`/api/communities/${encodeURIComponent(communityId)}/cover`, {
        method: 'POST',
        headers: { 'Content-Type': image.type || 'image/jpeg' },
        body: image
      });
    },

    // A post with a photo: the text goes in the address, the photo is the body
    async createCommunityPhotoPost(communityId, { text = '', category = '', announcement = false }, photo) {
      const q = `text=${encodeURIComponent(text)}&category=${encodeURIComponent(category || '')}&announcement=${announcement ? '1' : '0'}`;
      return await apiFetch(`/api/communities/${encodeURIComponent(communityId)}/posts/photo?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': photo.type || 'image/jpeg' },
        body: photo
      });
    },

    // Group conversations in «Чаты» (server/routes/groups.js)
    async getGroups() {
      return await apiFetch('/api/groups');
    },

    async getGroup(groupId) {
      return await apiFetch(`/api/groups/${encodeURIComponent(groupId)}`);
    },

    // POST/PUT/DELETE on a group: groupCall('POST', id, '/messages', { text })
    async groupCall(method, groupId, path = '', body) {
      return await apiFetch(`/api/groups/${encodeURIComponent(groupId)}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    },

    async createGroup(name, memberIds) {
      return await apiFetch('/api/groups', { method: 'POST', body: JSON.stringify({ name, memberIds }) });
    },

    async previewGroupLink(code) {
      return await apiFetch(`/api/groups/join/${encodeURIComponent(code)}`);
    },

    async joinGroupLink(code) {
      return await apiFetch(`/api/groups/join/${encodeURIComponent(code)}`, { method: 'POST' });
    },

    // A voice (1.5 min), a photo or a round video (30 s) in a group, maybe as a reply
    async sendGroupFile(groupId, kind, blob, seconds = '', replyTo = '') {
      return await apiFetch(`/api/groups/${encodeURIComponent(groupId)}/files?kind=${encodeURIComponent(kind)}&seconds=${encodeURIComponent(seconds)}&replyTo=${encodeURIComponent(replyTo || '')}`, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        body: blob
      });
    },

    async uploadGroupPhoto(groupId, image) {
      return await apiFetch(`/api/groups/${encodeURIComponent(groupId)}/photo`, {
        method: 'POST',
        headers: { 'Content-Type': image.type || 'image/jpeg' },
        body: image
      });
    },

    async getMyChats() {
      return await apiFetch('/api/chat');
    },

    async getConsultantBySlug(slug) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}`);
    },

    async getChatMessages(slug) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/messages`);
    },

    // First visit by the consultant's link: the SI writes first
    // «Быстрый старт»: an SI-seller from a goal (consult | sell | leads | free)
    async quickStart(data) {
      return await apiFetch('/api/projects/quick-start', { method: 'POST', body: JSON.stringify(data) });
    },

    async startChat(slug, entry = null) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/start`, {
        method: 'POST',
        body: JSON.stringify(entry ? { entry } : {})
      });
    },

    // The Marketplace card: 'open' (opened) or 'cta' (pressed its button)
    async cardEvent(slug, action) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/card`, {
        method: 'POST',
        body: JSON.stringify({ action })
      });
    },

    async sendChatMessage(slug, text) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text })
      });
    },

    // Payment receipt (photo or PDF) from the client: the expert or the assistant checks it
    async uploadReceipt(slug, file) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/receipts`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file
      });
    },

    // Telegram's "Поделиться контактом": the signed answer goes to the server for checking
    async shareContact(slug, response) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/contact`, {
        method: 'POST',
        body: JSON.stringify({ response })
      });
    },

    async reviewReceipt(projectId, clientId, receiptId, action) {
      return await apiFetch(`/api/projects/${projectId}/clients/${clientId}/receipts/${receiptId}`, {
        method: 'POST',
        body: JSON.stringify({ action })
      });
    },

    // The receipt file (private: needs the session, so it is loaded as a Blob, not by a plain link)
    async getReceiptFile(projectId, clientId, receiptId) {
      const res = await fetch(`${API_BASE}/api/projects/${projectId}/clients/${clientId}/receipts/${receiptId}/file`, {
        headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}
      });
      if (!res.ok) {
        const error = new Error(res.status === 404 ? 'Чек не найден' : `Ошибка сервера ${res.status}`);
        error.status = res.status;
        throw error;
      }
      return await res.blob();
    },

    // Voice message (the recording itself); the server transcribes it and the SI answers
    async uploadVoice(slug, blob, seconds) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/voice?seconds=${encodeURIComponent(seconds)}`, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        body: blob
      });
    },

    // A private file (voice message) as a Blob: it needs the session, so no plain link
    async getPrivateBlob(path) {
      const res = await fetch(`${API_BASE}${path}`, { headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {} });
      if (!res.ok) {
        const error = new Error(res.status === 404 ? 'Не найдено' : `Ошибка сервера ${res.status}`);
        error.status = res.status;
        throw error;
      }
      return await res.blob();
    },

    // Booking a meeting in the chat with an SI-seller (the client's side)
    async getChatCalendar(slug) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/calendar`);
    },

    async bookMeeting(slug, at) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/calendar/book`, {
        method: 'POST',
        body: JSON.stringify({ at, tzOffset: -new Date().getTimezoneOffset() })
      });
    },

    async rescheduleMeeting(slug, meetingId, at) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/calendar/${encodeURIComponent(meetingId)}/reschedule`, {
        method: 'POST',
        body: JSON.stringify({ at, tzOffset: -new Date().getTimezoneOffset() })
      });
    },

    async cancelMeeting(slug, meetingId) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/calendar/${encodeURIComponent(meetingId)}/cancel`, { method: 'POST' });
    },

    // The client's own actions for the expert's journal (e.g. pressed «Купить»)
    async sendChatEvent(slug, type) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/events`, {
        method: 'POST',
        body: JSON.stringify({ type })
      });
    },

    async requestHuman(slug, reason) {
      return await apiFetch(`/api/chat/${encodeURIComponent(slug)}/human`, {
        method: 'POST',
        body: JSON.stringify({ reason })
      });
    },

    // context: phone, Telegram version, screen, last error codes (SF.supportContext in app.js)
    async sendFeedback(text, context = null) {
      return await apiFetch('/api/feedback', {
        method: 'POST',
        body: JSON.stringify({ text, context })
      });
    },

    async getMyFeedback() {
      return await apiFetch('/api/feedback/mine');
    },

    // ---------- Support panel (team only) ----------
    admin: {
      overview: () => apiFetch('/api/admin/overview'),
      pushKeys: () => apiFetch('/api/admin/push-keys', { method: 'POST' }),
      funnels: (status) => apiFetch(`/api/admin/funnels?status=${encodeURIComponent(status || 'published')}`),
      funnel: (id) => apiFetch(`/api/admin/funnels/${encodeURIComponent(id)}`),
      decideFunnel: (id, decision, note) => apiFetch(`/api/admin/funnels/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify({ decision, note }) }),
      partners: () => apiFetch('/api/admin/partners'),
      feeTest: () => apiFetch('/api/admin/payments/fee-test'),
      createFeeTest: () => apiFetch('/api/admin/payments/fee-test', { method: 'POST', body: '{}' }),
      cancelFeeTest: () => apiFetch('/api/admin/payments/fee-test/cancel', { method: 'POST', body: '{}' }),
      communities: () => apiFetch('/api/admin/communities'),
      niches: () => apiFetch('/api/admin/niches'),
      renameNiche: (id, name, section) => apiFetch(`/api/admin/niches/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ name, section }) }),
      mergeNiche: (id, intoId) => apiFetch(`/api/admin/niches/${encodeURIComponent(id)}/merge`, { method: 'POST', body: JSON.stringify({ intoId }) }),
      hideCommunity: (id, hidden) => apiFetch(`/api/admin/communities/${encodeURIComponent(id)}/hide`, { method: 'POST', body: JSON.stringify({ hidden }) }),
      feedbackList: (status) => apiFetch(`/api/admin/feedback${status ? `?status=${encodeURIComponent(status)}` : ''}`),
      feedback: (id) => apiFetch(`/api/admin/feedback/${encodeURIComponent(id)}`),
      updateFeedback: (id, patch) => apiFetch(`/api/admin/feedback/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify(patch) }),
      replyFeedback: (id, text, close) => apiFetch(`/api/admin/feedback/${encodeURIComponent(id)}/reply`, { method: 'POST', body: JSON.stringify({ text, close }) }),
      users: (q) => apiFetch(`/api/admin/users?q=${encodeURIComponent(q || '')}`),
      user: (id) => apiFetch(`/api/admin/users/${encodeURIComponent(id)}`),
      chat: (userId, clientId) => apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(clientId)}`),
      message: (userId, text) => apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/message`, { method: 'POST', body: JSON.stringify({ text }) }),
      previewFix: (userId, fixId, params) => apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/fixes/${encodeURIComponent(fixId)}/preview`, { method: 'POST', body: JSON.stringify({ params }) }),
      applyFix: (userId, fixId, params, expectedCount) => apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/fixes/${encodeURIComponent(fixId)}/apply`, { method: 'POST', body: JSON.stringify({ params, expectedCount }) }),
      errors: (code) => apiFetch(`/api/admin/errors${code ? `?code=${encodeURIComponent(code)}` : ''}`),
      actions: () => apiFetch('/api/admin/actions'),
      staff: () => apiFetch('/api/admin/staff'),
      addStaff: (supportCode) => apiFetch('/api/admin/staff', { method: 'POST', body: JSON.stringify({ supportCode }) }),
      removeStaff: (userId) => apiFetch(`/api/admin/staff/${encodeURIComponent(userId)}`, { method: 'DELETE' })
    },

    // ---------- Error codes (see the top of this file) ----------
    newErrorCode,
    recentErrors,
    rememberError,
    reportError,

    // The conversation with Buddy (personal helper); tzOffset = minutes east of UTC from the phone
    async getBuddyMessages() {
      return await apiFetch('/api/buddy/messages');
    },

    async sendBuddyMessage(text, tzOffset) {
      return await apiFetch('/api/buddy/messages', { method: 'POST', body: JSON.stringify({ text, tzOffset }) });
    },

    // A voice message to Buddy: transcribed on the server and answered like text
    async uploadBuddyVoice(blob, seconds, tzOffset) {
      return await apiFetch(`/api/buddy/voice?seconds=${encodeURIComponent(seconds)}&tzOffset=${encodeURIComponent(tzOffset)}`, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        body: blob
      });
    },

    // Buddy's calendar: plans, reminders and meetings with experts in [from, to)
    async getBuddyCalendar(from, to) {
      return await apiFetch(`/api/buddy/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    },

    async cancelBuddyPlan(id) {
      return await apiFetch(`/api/buddy/plans/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // Новичок без ссылки: Бадди поздоровается через минуту (сервер решает, новичок ли это)
    async buddyWelcome() {
      return await apiFetch('/api/buddy/welcome', { method: 'POST' });
    },

    async markBuddyRead() {
      return await apiFetch('/api/buddy/read', { method: 'POST' });
    },

    // Notifications in Buddy (the same ones the bot sends to Telegram)
    async getNotifications() {
      return await apiFetch('/api/me/notifications');
    },

    // When my notifications and conversations last changed (asked every few seconds)
    async getPulse() {
      return await apiFetch('/api/me/pulse', { timeoutMs: 10000 });
    },

    async markNotificationRead(id) {
      return await apiFetch('/api/me/notifications/read', { method: 'POST', body: JSON.stringify(id ? { id } : {}) });
    },

    // Profile & photos
    async getMyProfile() {
      return await apiFetch('/api/me/profile');
    },

    async updateMyProfile(profile) {
      return await apiFetch('/api/me/profile', {
        method: 'PUT',
        body: JSON.stringify(profile)
      });
    },

    // image: a Blob (already resized by js/media.js)
    async uploadMyPhoto(image) {
      return await apiFetch('/api/me/photo', {
        method: 'POST',
        headers: { 'Content-Type': image.type || 'image/jpeg' },
        body: image
      });
    },

    async uploadConsultantPhoto(projectId, image) {
      return await apiFetch(`/api/projects/${projectId}/photo`, {
        method: 'POST',
        headers: { 'Content-Type': image.type || 'image/jpeg' },
        body: image
      });
    },

    // ---------- SI-brain ----------
    async getBrainMaterials() {
      return await apiFetch('/api/brain/materials');
    },

    // file: a File/Blob (PDF, .docx, .txt). Pasted text is uploaded as a .txt Blob.
    async uploadBrainMaterial(file, { name, title = '', consultantIds = [], businessId = '' } = {}) {
      const query = new URLSearchParams({ name: name || file.name || 'material.txt', title, consultants: consultantIds.join(',') });
      if (businessId) query.set('businessId', businessId);
      return await apiFetch(`/api/brain/materials?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
        timeoutMs: 180000 // a long PDF is read and indexed on the server
      });
    },

    async setMaterialConsultants(materialId, consultantIds) {
      return await apiFetch(`/api/brain/materials/${encodeURIComponent(materialId)}/consultants`, {
        method: 'PUT',
        body: JSON.stringify({ consultantIds })
      });
    },

    async deleteBrainMaterial(materialId) {
      return await apiFetch(`/api/brain/materials/${encodeURIComponent(materialId)}`, { method: 'DELETE' });
    },

    async createProject(data) {
      return await apiFetch('/api/projects', {
        method: 'POST',
        body: JSON.stringify(data)
      });
    },

    // Server paths like /api/media/... live on the API host (Railway), not on the frontend host
    mediaUrl(path) {
      if (!path) return null;
      return path.startsWith('/api/') ? `${API_BASE}${path}` : path;
    },

    isSignedIn() {
      return Boolean(sessionToken);
    },

    async checkHealth() {
      return await apiFetch('/api/health');
    }
  };

  window.smartFlowApi = apiClient;
})(window);
