// server/index.js - SmartFlow Core Backend Entrypoint
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');
const config = require('./config');
const analytics = require('./services/analytics-service');
const db = require('./db');
const migrator = require('./db/migrator');
const scheduler = require('./services/scheduler-service');
const followupService = require('./services/followup-service');

// The server alarm clock (once a minute): "Клиент замолчал" scenarios; later meetings and webinars
scheduler.register('silent-clients', followupService.runSilentScenarios);
scheduler.register('buddy-reminders', require('./services/buddy-service').runReminders);
scheduler.register('meeting-reminders', require('./services/calendar-service').runMeetingReminders);
scheduler.register('broadcasts', require('./services/broadcast-service').runBroadcasts);
scheduler.register('buddy-welcome', require('./services/welcome-service').runWelcomes);
scheduler.register('guest-cleanup', require('./services/landing-service').runGuestCleanup);
const errorHandler = require('./middleware/error-handler');
const { renderIndexHtml } = require('./asset-version');

// Route modules
const authRoutes = require('./routes/auth');
const projectRoutes = require('./routes/projects');
const clientRoutes = require('./routes/clients');
const conversationRoutes = require('./routes/conversations');
const templateRoutes = require('./routes/templates');
const subscriptionRoutes = require('./routes/subscriptions');
const publicRoutes = require('./routes/public');
const meRoutes = require('./routes/me');
const mediaRoutes = require('./routes/media');
const chatRoutes = require('./routes/chat');
const marketplaceRoutes = require('./routes/marketplace');
const feedbackRoutes = require('./routes/feedback');
const brainRoutes = require('./routes/brain');
const supportRoutes = require('./routes/support');
const adminRoutes = require('./routes/admin');
const businessRoutes = require('./routes/business');
const supportService = require('./services/support-service');
const siEngine = require('./services/si-engine');

const app = express();

// Global Middleware
// No "X-Powered-By: Express": do not tell a stranger what the server is built with
app.disable('x-powered-by');
// The same protective headers as the Cloudflare frontend (scripts/build-pages.js → _headers)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(compression());
app.use(cors({
  // CORS_ORIGINS: comma-separated frontend origins allowed to call the API, e.g.
  // https://smartflow.pages.dev. Unset → any origin (auth uses Bearer tokens, not cookies).
  origin: config.corsOrigins.length ? config.corsOrigins : '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  // X-Time-Zone / X-Tz-Offset: the device's time zone with every request (server/services/tz-service.js)
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Time-Zone', 'X-Tz-Offset'],
  maxAge: 86400 // let browsers cache the preflight for a day
}));
// Slow answers go to the Railway logs: «[SmartFlow Slow] GET /api/chat 3200ms»
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    if (ms >= 2000 && req.path.startsWith('/api/')) console.warn(`[SmartFlow Slow] ${req.method} ${req.path} ${ms}ms`);
  });
  next();
});
// Payment provider webhooks read the body exactly as sent (the signature covers those bytes): before express.json
app.use('/api/payments', require('./routes/payments'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Healthcheck & System Status Endpoint
app.get('/api/health', async (req, res) => {
  try {
    const { activeDriver } = db.getDatabase();
    // How long one trip to the database takes (Railway ↔ Supabase): more than ~100 ms means
    // the server and the database are far apart
    const pingStart = Date.now();
    await db.get('SELECT 1 AS ok');
    const pingMs = Date.now() - pingStart;
    const migrations = await migrator.getAppliedMigrations();
    res.json({
      status: 'ok',
      service: 'SmartFlow Core Backend',
      version: '1.0.0-stage1',
      // Which commit is running (Railway sets this): shows whether the latest merge reached the server
      commit: (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || null,
      environment: config.nodeEnv,
      // production = the working copy; staging = the test copy («ТЕСТ» strip, its own bot and database)
      appEnv: config.appEnv,
      database: {
        driver: activeDriver,
        pingMs,
        appliedMigrationsCount: migrations.length
      },
      telegramBot: {
        configured: Boolean(config.telegramBotToken),
        botUsername: config.telegramBotUsername
      },
      // true = the server sees the OpenAI key (the key itself is never shown)
      openai: {
        configured: siEngine.isConfigured(),
        model: config.openaiModel
      },
      // true = the server sends product numbers to PostHog (POSTHOG_API_KEY is set)
      posthog: { configured: analytics.isConfigured(), host: config.posthogHost },
      // true = the same numbers also go to Amplitude (AMPLITUDE_API_KEY is set); region eu / us
      amplitude: { configured: analytics.isAmplitudeConfigured(), region: config.amplitudeRegion },
      // true = letters with the login code go out through Resend (RESEND_API_KEY is set); the key is never shown
      mail: { configured: require('./services/mail-service').isConfigured() },
      // true = notifications to phones and computers from the browser work (VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY)
      push: { configured: require('./services/push-service').isConfigured() },
      // true = the «Войти через Google» button is shown (GOOGLE_CLIENT_ID)
      google: { configured: Boolean(config.googleClientId) },
      // Telegram выключен по решению владелицы 1 дек.; включить — TELEGRAM_ENABLED=1 (и флаг в index.html)
      telegram: { enabled: config.telegramEnabled },
      // Payments through the platform (Whop, sandbox first): env = sandbox / production / null (payments off);
      // only "set / not set" for the key and the webhook secret — never the values
      payments: require('./services/payments').status(),
      // The alarm clock: running = it checks once a minute; lastTickAt = its last check
      scheduler: await scheduler.status().then(s => ({ running: s.running, lastTickAt: s.lastTickAt })).catch(() => null),
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// API Routes Mounting
app.use('/api/auth', authRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/projects/:projectId/clients', clientRoutes);
app.use('/api/projects/:projectId/broadcasts', require('./routes/broadcasts'));
app.use('/api/projects/:projectId/conversations', conversationRoutes);
app.use('/api/templates', templateRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/me', meRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/marketplace', marketplaceRoutes);
app.use('/api/niches', require('./routes/niches'));
app.use('/api/feedback', feedbackRoutes);
app.use('/api/brain', brainRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/business', businessRoutes);
app.use('/api/buddy', require('./routes/buddy'));
app.use('/api/people', require('./routes/people'));
app.use('/api/groups', require('./routes/groups'));
app.use('/api/communities', require('./routes/communities'));
app.use('/api/ready-funnels', require('./routes/ready-funnels'));
app.use('/api/push', require('./routes/push'));
app.use('/api/landing', require('./routes/landing'));

// Serve ONLY the public frontend assets. The repository root also holds server code,
// package.json, migrations and scripts — none of it may be reachable over HTTP.
const ROOT_DIR = path.join(__dirname, '..');
const PUBLIC_DIRS = ['css', 'js', 'images'];
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

// index.html references css/js with ?v=<content hash> (see asset-version.js), so those
// requests can be cached for a year; un-versioned requests are revalidated every time.
const staticOptions = {
  dotfiles: 'deny',
  index: false,
  fallthrough: false,
  setHeaders(res) {
    const req = res.req;
    if (req && req.query && req.query.v) {
      res.setHeader('Cache-Control', `public, max-age=${ONE_YEAR_SECONDS}, immutable`);
    } else {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  }
};

for (const dir of PUBLIC_DIRS) {
  app.use(`/${dir}`, express.static(path.join(ROOT_DIR, dir), staticOptions));
}

// The app on the home screen (вход через браузер, часть 1): its description and the service worker — two files
// from the root, nothing else from there
app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/manifest+json').sendFile(path.join(ROOT_DIR, 'manifest.webmanifest'));
});
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.type('application/javascript').sendFile(path.join(ROOT_DIR, 'sw.js'));
});

// Legal documents (legal/*.md): /privacy, /terms, /dpa and /dmca — the same pages Cloudflare serves from dist/
const legalDocs = require('./services/legal-docs');
for (const { slug } of legalDocs.allPages()) {
  app.get(`/${slug}`, (req, res) => {
    const html = slug === 'dmca' ? legalDocs.renderDmca() : legalDocs.renderDoc(slug);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(html);
  });
}

// In production the stamped index.html is built once; in development it is rebuilt on
// every request so edits to css/js show up without a restart.
const prodIndexHtml = config.isProd ? renderIndexHtml() : null;
function sendIndexHtml(res) {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(prodIndexHtml || renderIndexHtml());
}

// Fallback to index.html for single-page app routing.
// Paths that look like files (have an extension) or dotfiles get 404 instead of the SPA
// shell, so probes like /package.json, /.env or /server/config.js never reveal anything.
app.get('*splat', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'not_found', message: 'API маршрут не найден' });
  }
  if (req.path === '/index.html') {
    return sendIndexHtml(res);
  }
  if (path.extname(req.path) || req.path.split('/').some(seg => seg.startsWith('.'))) {
    return res.status(404).type('text/plain').send('Not found');
  }
  sendIndexHtml(res);
});

// Error handling middleware
app.use(errorHandler);

async function startServer(port = config.port) {
  // Ensure database is initialized and latest migrations are applied
  console.log('[SmartFlow] Initializing database...');
  db.getDatabase();
  await migrator.runMigrations({ silent: false });
  // Support: numbers (SF-48213) for people who signed up earlier, the list of blocked people
  const numbered = await supportService.backfillSupportCodes();
  if (numbered) console.log(`[SmartFlow] Support numbers given to ${numbered} users`);
  await supportService.refreshBlocked();
  const unknownAdmins = await supportService.unknownAdminEntries();
  if (unknownAdmins.length) {
    console.warn(`[SmartFlow] ADMIN_USERS: nobody has ${unknownAdmins.join(', ')} — remove it from Railway Variables (safer: write your Telegram ID, digits only)`);
  }

  // Payments: without an explicit WHOP_ENV the platform payments stay off (manual mode keeps working)
  const whopProblem = config.payments.whop.envProblem;
  if (whopProblem) console.warn(`[SmartFlow Payments] ${whopProblem}. Платформенные оплаты выключены, работает ручной режим.`);
  else if (config.payments.whop.env) console.log(`[SmartFlow Payments] Whop: ${config.payments.whop.env}`);

  scheduler.start();
  // A forgotten error somewhere must not stop the whole server: it goes to the Railway logs
  process.on('unhandledRejection', (err) => {
    console.error('[SmartFlow] Unhandled error (server keeps running):', err && err.message ? err.message : err);
  });
  // Railway stops the old copy on every deploy: the waiting PostHog and Amplitude events are sent first
  process.once('SIGTERM', () => { analytics.flush().finally(() => process.exit(0)); });

  return new Promise((resolve) => {
    const server = app.listen(port, () => {
      console.log(`[SmartFlow] Backend successfully running on http://localhost:${port}`);
      resolve(server);
    });
  });
}

// Auto-start when executed directly
if (require.main === module) {
  startServer().catch(err => {
    console.error('[SmartFlow] Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { app, startServer };
