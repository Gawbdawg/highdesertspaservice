// Talks to Plaid's REST API directly over fetch (no SDK dependency), the same way
// lib/stripeClient.js talks to Stripe. Plaid is the service that QuickBooks
// Self-Employed, Mint, Venmo etc. use to link bank accounts: the admin signs in to
// their bank inside Plaid's own secure window (Plaid Link), and this app only ever
// receives an access token that lets it READ balances and transactions. The bank
// username/password never touch this app.
//
// SETUP (on Render → the service → Environment):
//   PLAID_CLIENT_ID  — from dashboard.plaid.com → Developers → Keys
//   PLAID_SECRET     — the secret for the environment below (sandbox and production
//                      secrets are different)
//   PLAID_ENV        — "sandbox" (fake test banks, free) or "production" (real banks)
//   BANK_TOKEN_KEY   — any long random string; used to encrypt the stored Plaid access
//                      tokens. Keep it the same forever: changing it means every bank
//                      has to be reconnected.
// Without PLAID_CLIENT_ID/PLAID_SECRET the Budget tab still works with CSV statement
// imports; only "Connect a bank" is unavailable.

const PLAID_HOSTS = {
  sandbox: 'https://sandbox.plaid.com',
  production: 'https://production.plaid.com',
};

function env() {
  const e = (process.env.PLAID_ENV || 'sandbox').toLowerCase();
  return PLAID_HOSTS[e] ? e : 'sandbox';
}

function baseUrl() {
  // PLAID_BASE_URL is only for local testing against a mock server.
  return process.env.PLAID_BASE_URL || PLAID_HOSTS[env()];
}

function isConfigured() {
  return !!(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET);
}

class PlaidError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function plaidRequest(path, body) {
  if (!isConfigured()) throw new PlaidError('Bank connections are not set up yet (PLAID_CLIENT_ID / PLAID_SECRET missing).', 'NOT_CONFIGURED', 503);
  const res = await fetch(`${baseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.PLAID_CLIENT_ID,
      secret: process.env.PLAID_SECRET,
      ...body,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.display_message || data.error_message || `Plaid request failed (${res.status})`;
    throw new PlaidError(msg, data.error_code || 'PLAID_ERROR', res.status);
  }
  return data;
}

// Short-lived token the browser uses to open Plaid Link. Pass accessToken to open
// Link in "update mode" (re-enter bank login after the bank asks for it again).
async function createLinkToken({ userId, clientName, accessToken }) {
  const body = {
    client_name: (clientName || 'Spa Service').slice(0, 30),
    user: { client_user_id: String(userId) },
    country_codes: ['US'],
    language: 'en',
  };
  if (accessToken) {
    body.access_token = accessToken;
  } else {
    body.products = ['transactions'];
    body.transactions = { days_requested: 730 };
  }
  const data = await plaidRequest('/link/token/create', body);
  return data.link_token;
}

async function exchangePublicToken(publicToken) {
  const data = await plaidRequest('/item/public_token/exchange', { public_token: publicToken });
  return { accessToken: data.access_token, itemId: data.item_id };
}

async function getAccounts(accessToken) {
  const data = await plaidRequest('/accounts/get', { access_token: accessToken });
  return data.accounts || [];
}

// One page of /transactions/sync. The caller loops while hasMore is true.
async function syncTransactionsPage(accessToken, cursor) {
  const body = { access_token: accessToken, count: 500 };
  if (cursor) body.cursor = cursor;
  const data = await plaidRequest('/transactions/sync', body);
  return {
    added: data.added || [],
    modified: data.modified || [],
    removed: data.removed || [],
    nextCursor: data.next_cursor,
    hasMore: !!data.has_more,
  };
}

async function removeItem(accessToken) {
  await plaidRequest('/item/remove', { access_token: accessToken });
}

module.exports = {
  isConfigured,
  env,
  createLinkToken,
  exchangePublicToken,
  getAccounts,
  syncTransactionsPage,
  removeItem,
  PlaidError,
};
