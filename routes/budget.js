// Budget tracker API (admin only — mounted behind requireAdminAuth in server.js).
// See lib/budget.js for how the data is stored and categorized.
const express = require('express');
const store = require('../lib/store');
const budget = require('../lib/budget');
const plaid = require('../lib/plaidClient');
const secretBox = require('../lib/secretBox');
const { businessDate } = require('../lib/timezone');

const router = express.Router();

function fail(res, e) {
  const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
  if (status >= 500) console.error('[budget]', e.message);
  res.status(status).json({ error: e.message, code: e.code });
}

function publicConnection(c) {
  const { accessTokenEnc, cursor, ...rest } = c; // never send tokens to the browser
  return rest;
}

router.get('/status', (req, res) => {
  const accounts = store.getAll('bankAccounts');
  res.json({
    plaidConfigured: plaid.isConfigured(),
    tokenKeyConfigured: secretBox.hasKey(),
    plaidEnv: plaid.env(),
    connections: store.getAll('bankConnections').map(publicConnection),
    accounts,
    categories: budget.CATEGORIES,
    budgets: store.getAll('budgets'),
    rules: store.getAll('budgetRules'),
    // Earliest month with a bank transaction, for the Month drop-down.
    firstMonth: store.getAll('bankTransactions').reduce((min, t) => {
      const m = (t.date || '').slice(0, 7);
      return m && (!min || m < min) ? m : min;
    }, null),
  });
});

router.post('/link-token', async (req, res) => {
  try {
    let accessToken = null;
    if (req.body && req.body.connectionId) {
      const conn = store.getById('bankConnections', req.body.connectionId);
      if (!conn) return res.status(404).json({ error: 'Bank connection not found' });
      accessToken = secretBox.decrypt(conn.accessTokenEnc);
    } else if (!secretBox.hasKey()) {
      return res.status(503).json({ error: 'BANK_TOKEN_KEY is not set on the server yet, so a bank can’t be connected safely.', code: 'NO_BANK_TOKEN_KEY' });
    }
    const linkToken = await plaid.createLinkToken({
      userId: `admin-${req.session.adminId}`,
      clientName: process.env.BUSINESS_NAME || 'High Desert Spa Service',
      accessToken,
    });
    res.json({ linkToken });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/connections', async (req, res) => {
  const { publicToken, institutionName } = req.body || {};
  if (!publicToken) return res.status(400).json({ error: 'publicToken is required' });
  try {
    const conn = await budget.addConnection({ publicToken, institutionName });
    res.status(201).json(publicConnection(conn));
  } catch (e) {
    fail(res, e);
  }
});

// After "Reconnect" (Plaid update mode) succeeds, the same access token works again.
router.post('/connections/:id/reconnected', async (req, res) => {
  try {
    store.update('bankConnections', req.params.id, { status: 'ok', lastError: null });
    const result = await budget.syncConnection(req.params.id);
    res.json(result);
  } catch (e) {
    fail(res, e);
  }
});

router.post('/sync', async (req, res) => {
  try {
    res.json({ results: await budget.syncAll() });
  } catch (e) {
    fail(res, e);
  }
});

router.delete('/connections/:id', async (req, res) => {
  try {
    const ok = await budget.removeConnection(req.params.id, { deleteTransactions: req.query.deleteTransactions === '1' });
    if (!ok) return res.status(404).json({ error: 'Bank connection not found' });
    res.status(204).end();
  } catch (e) {
    fail(res, e);
  }
});

router.put('/accounts/:id', (req, res) => {
  const body = req.body || {};
  if (body.accountUse !== undefined || body.businessOnly !== undefined) {
    const use = body.accountUse !== undefined ? String(body.accountUse) : (body.businessOnly ? 'business' : 'mixed');
    try {
      const result = budget.setAccountUse(req.params.id, use);
      if (!result) return res.status(404).json({ error: 'Account not found' });
      return res.json(result);
    } catch (e) {
      return fail(res, e);
    }
  }
  const name = String(body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const updated = store.update('bankAccounts', req.params.id, { name: name.slice(0, 80) });
  if (!updated) return res.status(404).json({ error: 'Account not found' });
  res.json(updated);
});

router.delete('/accounts/:id', (req, res) => {
  const id = Number(req.params.id);
  const acct = store.getById('bankAccounts', id);
  if (!acct) return res.status(404).json({ error: 'Account not found' });
  if (acct.connectionId) return res.status(400).json({ error: 'Disconnect the bank first.' });
  const data = store.readData();
  data.bankTransactions = data.bankTransactions.filter((t) => t.accountId !== id);
  data.bankAccounts = data.bankAccounts.filter((a) => a.id !== id);
  store.writeData(data);
  res.status(204).end();
});

router.post('/import-csv', (req, res) => {
  const { csvText, accountId, newAccountName, newAccountIsCard, moneyOutIsNegative } = req.body || {};
  if (!csvText) return res.status(400).json({ error: 'csvText is required' });
  try {
    res.json(budget.importCsv({ csvText, accountId, newAccountName, newAccountIsCard: !!newAccountIsCard, moneyOutIsNegative: moneyOutIsNegative !== false }));
  } catch (e) {
    fail(res, e);
  }
});

router.get('/transactions', (req, res) => {
  const { month, accountId, category, use, q } = req.query;
  let rows = store.getAll('bankTransactions');
  if (month) rows = rows.filter((t) => t.date && t.date.startsWith(month));
  if (accountId) rows = rows.filter((t) => t.accountId === Number(accountId));
  if (category) rows = rows.filter((t) => (t.category || 'uncategorized') === category);
  if (use) rows = rows.filter((t) => (t.use || 'business') === use);
  if (q) {
    const needle = String(q).toLowerCase();
    rows = rows.filter((t) => `${t.description} ${t.merchant} ${t.note}`.toLowerCase().includes(needle));
  }
  rows = rows.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.id - a.id);
  res.json({ transactions: rows.slice(0, 1000), total: rows.length });
});

router.put('/transactions/:id', (req, res) => {
  try {
    const result = budget.updateTransaction(req.params.id, req.body || {});
    if (!result) return res.status(404).json({ error: 'Transaction not found' });
    res.json(result);
  } catch (e) {
    fail(res, e);
  }
});

router.get('/summary', (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : businessDate().slice(0, 7);
  res.json(budget.summary(month));
});

router.put('/budgets', (req, res) => {
  res.json(budget.setBudgets((req.body && req.body.budgets) || []));
});

router.delete('/rules/:id', (req, res) => {
  const ok = store.remove('budgetRules', req.params.id);
  if (!ok) return res.status(404).json({ error: 'Rule not found' });
  res.status(204).end();
});

router.get('/review', (req, res) => {
  res.json(budget.reviewQueue());
});

router.get('/review/groups', (req, res) => {
  res.json(budget.reviewGroups());
});

router.post('/review/group', (req, res) => {
  const { key, category, use, remember } = req.body || {};
  if (!key) return res.status(400).json({ error: 'key is required' });
  try {
    res.json(budget.reviewGroup(String(key), { category, use, remember: remember !== false }));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/review/mark', (req, res) => {
  res.json({ marked: budget.markReviewed((req.body && req.body.ids) || []) });
});

router.get('/trends', (req, res) => {
  const end = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : businessDate().slice(0, 7);
  const count = Math.min(24, Math.max(1, Number(req.query.months) || 12));
  res.json(budget.trends(end, count));
});

function localToday() {
  // The business is in Oregon; use Pacific time so "today" flips at local midnight.
  return businessDate();
}

router.get('/tax', (req, res) => {
  const today = localToday();
  const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : today.slice(0, 4);
  res.json({ estimate: budget.taxEstimate(year, today), settings: budget.taxSettings() });
});

router.put('/tax', (req, res) => {
  const today = localToday();
  const year = /^\d{4}$/.test((req.body && req.body.year) || '') ? req.body.year : today.slice(0, 4);
  const settings = budget.saveTaxSettings(req.body || {}, year);
  res.json({ estimate: budget.taxEstimate(year, today), settings });
});

// ---------- Advanced views: recurring bills, forecast, trends, job profitability ----------
const insights = require('../lib/budgetInsights');

router.get('/recurring', (req, res) => {
  res.json(insights.detectRecurring({ today: localToday() }));
});

router.put('/recurring/:key', (req, res) => {
  const key = String(req.params.key || '').slice(0, 120);
  res.json({ dismissed: insights.setRecurringDismissed(key, !!(req.body && req.body.dismissed)) });
});

router.get('/forecast', (req, res) => {
  res.json(insights.forecast({ days: req.query.days, today: localToday() }));
});

router.put('/forecast-settings', (req, res) => {
  const body = req.body || {};
  const next = { ...(store.getSettings().budgetForecast || {}) };
  if (body.lowBalanceAlert !== undefined) next.lowBalanceAlert = Math.max(0, Math.round(Number(body.lowBalanceAlert) || 0));
  if (body.includeTaxes !== undefined) next.includeTaxes = !!body.includeTaxes;
  if (body.includeTransfers !== undefined) next.includeTransfers = !!body.includeTransfers;
  store.updateSettings({ budgetForecast: next });
  res.json(insights.forecast({ days: req.query.days, today: localToday() }));
});

router.get('/trends-detail', (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : localToday().slice(0, 7);
  res.json(insights.trendsDetail(month));
});

router.get('/profitability', (req, res) => {
  const today = localToday();
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  let from = ok(req.query.from) ? req.query.from : null;
  let to = ok(req.query.to) ? req.query.to : null;
  if (!from || !to) {
    const period = req.query.period || 'month';
    to = today;
    if (period === 'ytd') from = `${today.slice(0, 4)}-01-01`;
    else if (period === '90') from = businessDateDaysAgoLocal(90);
    else from = `${today.slice(0, 7)}-01`;
  }
  res.json(insights.profitability({ from, to }));
});

function businessDateDaysAgoLocal(n) {
  return require('../lib/timezone').businessDateDaysAgo(n);
}

router.get('/export.csv', (req, res) => {
  const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : String(new Date().getFullYear());
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="business-transactions-${year}.csv"`);
  res.send(budget.exportYearCsv(year));
});

module.exports = router;
