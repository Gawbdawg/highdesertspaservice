const express = require('express');
const bodyParser = require('body-parser');
const cookieSession = require('cookie-session');
const path = require('path');

const customersRouter = require('./routes/customers');
const ownersRouter = require('./routes/owners');
const techniciansRouter = require('./routes/technicians');
const appointmentsRouter = require('./routes/appointments');
const invoicesRouter = require('./routes/invoices');
const scheduleRouter = require('./routes/schedule');
const techAuthRouter = require('./routes/techAuth');
const techPortalRouter = require('./routes/techPortal');
const ownerAuthRouter = require('./routes/ownerAuth');
const ownerPortalRouter = require('./routes/ownerPortal');
const bookingsRouter = require('./routes/bookings');
const serviceRequestsRouter = require('./routes/serviceRequests');
const settingsRouter = require('./routes/settings');
const servicesRouter = require('./routes/services');
const addonsRouter = require('./routes/addons');
const timesheetsRouter = require('./routes/timesheets');
const payoutsRouter = require('./routes/payouts');
const newsletterRouter = require('./routes/newsletter');
const exportRouter = require('./routes/export');
const adminAuthRouter = require('./routes/adminAuth');
const todayRouter = require('./routes/today');
const peopleRouter = require('./routes/people');
const payRouter = require('./routes/pay');
const budgetRouter = require('./routes/budget');
const { startAutoBankSync, fixIncomeDeposits } = require('./lib/budget');
const stripeWebhookHandler = require('./routes/stripeWebhook');
const { requireAdminAuth } = require('./lib/auth');
const { startAutoCalendarSync } = require('./lib/autoSync');
const store = require('./lib/store');

const app = express();
const PORT = process.env.PORT || 3000;

// Render sets RENDER=true on its services; NODE_ENV=production also counts.
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';

// The session cookie is signed with SESSION_SECRET. This repo is public, so a
// hard-coded fallback secret would let anyone forge an admin login cookie. In
// production with no SESSION_SECRET we use a random secret per boot instead (everyone
// has to log in again after each restart/deploy, but nobody can forge a cookie).
let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  if (IS_PRODUCTION) {
    sessionSecret = require('crypto').randomBytes(32).toString('hex');
    console.error(
      'SECURITY: SESSION_SECRET is not set. Using a random per-boot secret, so logins reset on every ' +
      'restart. Set SESSION_SECRET (a long random string) in the Render environment.'
    );
  } else {
    sessionSecret = 'highdesert-dev-only-fallback-secret-change-me';
    console.warn('Warning: SESSION_SECRET is not set — using a local-development fallback.');
  }
}

// Render terminates HTTPS at its proxy; trust one hop so req.ip is the visitor's IP
// (used by rate limiting) and req.protocol is https (secure cookies, pay links).
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Basic security headers. No full Content-Security-Policy yet — the dashboard relies on
// inline onclick handlers, which a strict CSP would block.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
  // same-origin: pay-link tokens in the URL never leak to Stripe/Wave/other sites.
  res.setHeader('Referrer-Policy', 'same-origin');
  if (IS_PRODUCTION) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

// Stripe webhook needs the exact raw request body to verify its signature, so it's
// registered here — before the global JSON body parser would consume/parse it.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), stripeWebhookHandler);

app.use(bodyParser.json({ limit: '10mb' })); // photo uploads are sent as base64 JSON
app.use(cookieSession({
  name: 'cw_session',
  secret: sessionSecret,
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
  httpOnly: true,
  sameSite: 'lax',
  secure: IS_PRODUCTION, // only ever sent over HTTPS in production
}));
// no-cache on the app's own JS/CSS/HTML so a fresh deploy is never masked by a
// browser (or an intermediate CDN) serving a stale cached copy of a page's script —
// each request still revalidates via ETag, so this doesn't meaningfully hurt speed.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(js|css|html)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));
// Job photos: only image files are ever served from here (lib/uploads.js only saves
// jpg/png/webp/gif), so nothing uploaded can run as a page on our origin.
app.use('/uploads', (req, res, next) => {
  if (!/\.(jpe?g|png|webp|gif)$/i.test(req.path)) return res.status(404).end();
  next();
}, express.static(path.join(__dirname, 'data', 'uploads'), { dotfiles: 'deny', index: false }));

// Admin login (public — the login/setup screen itself has to be reachable without a session)
app.use('/api/admin-auth', adminAuthRouter);

// Admin API — every route below requires a logged-in admin session
app.use('/api/customers', requireAdminAuth, customersRouter);
app.use('/api/owners', requireAdminAuth, ownersRouter);
app.use('/api/technicians', requireAdminAuth, techniciansRouter);
app.use('/api/appointments', requireAdminAuth, appointmentsRouter);
app.use('/api/invoices', requireAdminAuth, invoicesRouter);
app.use('/api/schedule', requireAdminAuth, scheduleRouter);
app.use('/api/bookings', requireAdminAuth, bookingsRouter);
app.use('/api/service-requests', requireAdminAuth, serviceRequestsRouter);
app.use('/api/settings', requireAdminAuth, settingsRouter);
app.use('/api/services', requireAdminAuth, servicesRouter);
app.use('/api/addons', requireAdminAuth, addonsRouter);
app.use('/api/timesheets', requireAdminAuth, timesheetsRouter);
app.use('/api/payouts', requireAdminAuth, payoutsRouter);
app.use('/api/export', requireAdminAuth, exportRouter);
app.use('/api/newsletter', requireAdminAuth, newsletterRouter);
app.use('/api/today', requireAdminAuth, todayRouter);
app.use('/api/people', requireAdminAuth, peopleRouter);
app.use('/api/budget', requireAdminAuth, budgetRouter);

// Technician portal
app.use('/api/tech-auth', techAuthRouter);
app.use('/api/tech', techPortalRouter);
app.get('/tech', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tech.html')));

// Vacation rental owner portal
app.use('/api/owner-auth', ownerAuthRouter);
app.use('/api/owner', ownerPortalRouter);
app.get('/owner', (req, res) => res.sendFile(path.join(__dirname, 'public', 'owner.html')));

// Public invoice payment page (no login — this is what customers use to pay online)
app.use('/api/pay', payRouter);
app.get('/pay/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pay.html')));

app.get('/healthz', (req, res) => res.json({ ok: true }));

// Unknown API routes get JSON, not Express's HTML page.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Last-resort error handler: log the details server-side, never send stack traces or
// internal error text to the browser (Express's default handler does when NODE_ENV
// isn't 'production', which Render doesn't set on its own).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(`[error] ${req.method} ${req.path}:`, err.stack || err.message);
  if (res.headersSent) return;
  let message = 'Something went wrong. Please try again.';
  if (err.type === 'entity.too.large') message = 'That upload is too large.';
  else if (err.type === 'entity.parse.failed') message = 'Invalid request.';
  else if (status < 500) message = 'Invalid request.';
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`High Desert Spa Service running at http://localhost:${PORT}`);
  // Make sure the repair-account feature's catalog entries (Diagnostic Visit service,
  // Emergency Service addon) exist without the admin having to add them by hand —
  // matches by name, so this is a no-op after the first run. See lib/store.js.
  // One-time extra admin login, set from Render: add NEW_ADMIN_USERNAME and
  // NEW_ADMIN_PASSWORD (8+ characters) as environment settings, restart, then delete
  // both settings. Never changes an existing login's password: if the name is already
  // taken, nothing happens.
  (() => {
    const newUser = (process.env.NEW_ADMIN_USERNAME || '').trim();
    const newPass = process.env.NEW_ADMIN_PASSWORD || '';
    if (!newUser && !newPass) return;
    if (!newUser || newPass.length < 8) {
      console.error('[admin] NEW_ADMIN_USERNAME and an 8+ character NEW_ADMIN_PASSWORD are both needed; no login was created.');
      return;
    }
    const taken = store.getAll('admins').some((a) => (a.username || '').toLowerCase() === newUser.toLowerCase());
    if (taken) {
      console.log(`[admin] A login named "${newUser}" already exists, so nothing was changed. Delete NEW_ADMIN_USERNAME and NEW_ADMIN_PASSWORD on Render.`);
      return;
    }
    store.create('admins', { name: newUser, username: newUser, passwordHash: require('./lib/auth').hashPassword(newPass) });
    console.log(`[admin] Created admin login "${newUser}". Delete NEW_ADMIN_USERNAME and NEW_ADMIN_PASSWORD on Render now.`);
  })();
  const seedResult = store.ensureDefaultCatalogEntries();
  if (seedResult.diagnosticServiceAdded) console.log('Added default "Diagnostic Visit" service ($125) to the catalog.');
  if (seedResult.emergencyAddonAdded) console.log('Added default "Emergency Service (within 24 hrs)" add-on ($75) to the catalog.');
  // Keep vacation-rental booking calendars fresh without anyone having to remember to
  // click "Sync now" — see lib/autoSync.js for details/caveats (only runs while the
  // app itself is awake).
  startAutoCalendarSync();
  // Pull new bank transactions for the Budget tab every few hours (no-op until Plaid is set up).
  // One-time: Stripe payouts and mobile deposits already saved become customer income.
  try {
    const fixed = fixIncomeDeposits();
    if (fixed) console.log(`[budget] Marked ${fixed} Stripe / mobile deposit transaction(s) as customer income.`);
  } catch (e) { console.error('[budget] income deposit cleanup failed:', e.message); }
  startAutoBankSync();
  // Notice invoices owners paid online through Wave (no-op unless Wave is connected).
  require('./lib/waveSync').startWavePaymentSync();
});
