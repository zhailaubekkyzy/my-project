// server/config.js - Application Configuration & Environment Settings
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const isProd = process.env.NODE_ENV === 'production';
// Running on Railway (any environment: the working copy and the test copy). Railway sets these itself.
const isHosted = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID);

// Which copy of SmartFlow this is: the working one (production) or the test copy (staging).
// The test copy has its own bot, server and database and shows a «ТЕСТ» strip on top.
const appEnv = /^(staging|test)$/i.test(process.env.APP_ENV || '') ? 'staging' : 'production';
// Only a developer's own computer may use the dev login and the fixed dev JWT secret:
// never on Railway and never in the test copy, even if NODE_ENV was forgotten there.
const isLocalDev = !isProd && !isHosted && appEnv !== 'staging';

// List from Railway Variables: comma-separated, spaces ignored
const listOf = (value) => String(value || '').split(',').map(v => v.trim()).filter(Boolean);

// JWT secret must come from the environment. In development a fixed fallback keeps
// sessions alive across restarts; in production a missing secret falls back to a
// random per-process value (sessions reset on restart) instead of a value known from git.
function resolveJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (!isLocalDev) {
    console.warn('[SmartFlow] JWT_SECRET is not set — using a random secret. Set JWT_SECRET in Railway Variables.');
    return crypto.randomBytes(48).toString('hex');
  }
  return 'smartflow_dev_only_jwt_secret';
}

const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd,
  isHosted,
  // true only on a developer's computer: the dev login (/api/auth/dev-login) works only then
  devLoginAllowed: isLocalDev,
  isTest: process.env.NODE_ENV === 'test',
  appEnv,
  isStaging: appEnv === 'staging',

  // Risky changes go to one person first. FEATURES = "name:beta,other:all,old:off"
  // (beta = only the people from BETA_USERS: SF-numbers, Telegram ids or usr_... ids).
  // See server/services/app-info.js
  features: listOf(process.env.FEATURES),
  betaUsers: listOf(process.env.BETA_USERS),

  // Telegram выключен (решение владелицы 1 дек.: SmartFlow отделяется от Telegram). Код весь на месте: включить —
  // TELEGRAM_ENABLED=1 в Railway и window.SF_TELEGRAM_ENABLED = true в index.html. Пока выключен: вход через Telegram
  // закрыт, бот ничего не отправляет, ссылки ведут на сайт (app.techsmartflow.com/?startapp=…), а не на t.me.
  telegramEnabled: /^(1|true|on|yes)$/i.test(String(process.env.TELEGRAM_ENABLED || '').trim()),

  // Security & Telegram Auth
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  jwtSecret: resolveJwtSecret(),
  jwtExpiresIn: '7d',
  // Signed in from a browser or the installed app (by e-mail): no Telegram to sign in again on every open
  webJwtExpiresIn: '90d',
  // Живой лендинг (docs/LIVE-LANDING.md): гость без входа — один на устройство на все лендинги, пропуск на 30 дней;
  // при входе всё, что он сделал на страницах, переносится в аккаунт
  guestJwtExpiresIn: '30d',
  landingGuestAiPerDay: Math.max(0, parseInt(process.env.LANDING_GUEST_AI_PER_DAY || '5', 10) || 0),
  landingGuestAiPerIp: Math.max(0, parseInt(process.env.LANDING_GUEST_AI_PER_IP || '30', 10) || 0),
  // Новых гостей с одного адреса в час (защита от того, кто плодит гостей)
  landingGuestsPerIpHour: 20,
  // Cloudflare Turnstile («я не робот») при выдаче гостя: проверяется, только если ключ есть в Railway
  turnstileSecretKey: (process.env.TURNSTILE_SECRET_KEY || '').trim(),
  // Модель ИИ для окошек «Под вас» на лендинге; по умолчанию как у SI
  landingModel: (process.env.LANDING_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini').trim(),

  // Letters (the sign-in code; later — important notifications): Resend (resend.com). RESEND_API_KEY in Railway;
  // MAIL_FROM — the sender on the domain confirmed in Resend
  resendApiKey: process.env.RESEND_API_KEY || '',
  mailFrom: process.env.MAIL_FROM || 'SmartFlow <no-reply@techsmartflow.com>',
  // Вход через Google (часть 3): OAuth client ID из Google Cloud (тип «Web application»); не секрет, но только в Railway
  googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
  // Web Push (часть 2): ключи VAPID — только в Railway; создать пару — панель поддержки → «Состояние системы»
  vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
  vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
  vapidSubject: (process.env.VAPID_SUBJECT || 'mailto:support@techsmartflow.com').trim(),
  // The address of the app in the browser (links in push and letters); by default the first CORS origin
  webAppUrl: (process.env.WEB_APP_URL || (process.env.CORS_ORIGINS || '').split(',')[0] || 'https://app.techsmartflow.com').trim().replace(/\/+$/, ''),
  telegramMaxAgeSeconds: 86400, // 24 hours max age for initData

  // Telegram bot that sends notifications and opens the Mini App (t.me/<bot>/<app>)
  telegramBotUsername: process.env.TELEGRAM_BOT_USERNAME || 'smartflow_ai_support_bot',
  telegramAppShortName: process.env.TELEGRAM_APP_SHORT_NAME || 'app',

  // OpenAI for SI replies. The key may have been saved in Railway as OPEN_API_KEY.
  openaiApiKey: process.env.OPENAI_API_KEY || process.env.OPEN_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  // Buddy (personal helper) may use its own, cheaper model; the same as the SI by default
  // Voice messages: OpenAI speech-to-text model
  transcribeModel: process.env.TRANSCRIBE_MODEL || 'whisper-1',
  buddyModel: process.env.BUDDY_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
  // «Кратко» in groups — its own model, not tied to Buddy (owner's decision 21 Nov.)
  // The template constructor (step 5 of «Бизнес-режим 2.0»): the strongest model, runs rarely; default — as the SI
  templateModel: process.env.TEMPLATE_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
  groupSummaryModel: process.env.GROUP_SUMMARY_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',

  // Owners of the support panel: their numbers from Profile (SF-48213), comma-separated.
  // Telegram ids (digits) and usr_... ids work too. The support team is added in the panel itself.
  adminUsers: listOf(process.env.ADMIN_USERS),

  // Frontend origins allowed by CORS (Cloudflare Pages domain, custom domain)
  corsOrigins: (process.env.CORS_ORIGINS || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean),

  // Database settings
  dbDriver: process.env.DB_DRIVER || 'sqlite',
  dbFile: process.env.DB_FILE || path.join(__dirname, '../data/smartflow.db'),
  databaseUrl: process.env.DATABASE_URL || '',

  // Supabase Settings (if used)
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',

  // PostHog Settings
  posthogApiKey: process.env.POSTHOG_API_KEY || '',
  posthogHost: process.env.POSTHOG_HOST || 'https://app.posthog.com',
  // Amplitude: the same events as PostHog, both work at once (owner's decision 18 Nov.).
  // AMPLITUDE_API_KEY = the project's API Key; AMPLITUDE_REGION = eu (default) or us — where the
  // Amplitude organisation was created. Without the key nothing is sent.
  amplitudeApiKey: (process.env.AMPLITUDE_API_KEY || '').trim(),
  amplitudeRegion: /^us$/i.test((process.env.AMPLITUDE_REGION || '').trim()) ? 'us' : 'eu',
  // A client's time zone when the phone has not told it yet (minutes east of UTC; Almaty = 300).
  // Messages to clients (broadcasts, follow-ups) go only 9:00–21:00 by the client's time.
  // Пояс неизвестен — Нью-Йорк, главный рынок (решение владелицы 1 дек.), с летним временем; DEFAULT_TZ_NAME меняет пояс,
  // DEFAULT_TZ_OFFSET_MINUTES — старый способ (одна цифра без летнего времени), если задан — главнее
  defaultTzOffset: Number.isFinite(parseInt(process.env.DEFAULT_TZ_OFFSET_MINUTES, 10)) ? parseInt(process.env.DEFAULT_TZ_OFFSET_MINUTES, 10) : null,
  defaultTzName: (process.env.DEFAULT_TZ_NAME || 'America/New_York').trim(),

  // Оплаты через платформу (Whop for Platforms, сначала песочница): server/services/payments/settings.js.
  // Без явного WHOP_ENV (sandbox / production) оплаты не запускаются; ручной режим работает всегда.
  payments: require('./services/payments/settings').resolvePaymentSettings(process.env, { appEnv }),

  // SmartFlow Business Rules
  firstUsersFreeLimit: 100,
  defaultTrialDays: 14,
  appName: 'SmartFlow',
  appSlogan: 'From idea to selling. Faster.'
};

module.exports = config;
