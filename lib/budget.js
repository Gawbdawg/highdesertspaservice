// Budget tracker: bank transactions (from Plaid or imported CSV statements), tax-ready
// categories, per-category monthly budgets, and "remember this merchant" rules.
//
// Data lives in data.json like everything else (see lib/store.js):
//   bankConnections  — one per linked bank login: { institutionName, itemId,
//                      accessTokenEnc, cursor, status, lastSyncedAt, lastError }
//   bankAccounts     — { connectionId|null, plaidAccountId|null, name, mask, type,
//                      subtype, balance, source: 'plaid'|'csv' }
//   bankTransactions — { accountId, plaidTransactionId|null, importKey|null, date,
//                      description, merchant, amount (POSITIVE = money out, Plaid's
//                      convention), pending, category, use: 'business'|'personal',
//                      note, categorySource: 'auto'|'rule'|'manual', plaidCategory }
//   budgets          — { category, monthlyAmount }
//   budgetRules      — { match (lowercase merchant text), category, use }
const store = require('./store');
const plaid = require('./plaidClient');
const secretBox = require('./secretBox');

// Categories follow the IRS Schedule C expense lines, like QuickBooks Self-Employed,
// so the year-end export lines up with what goes on the tax return.
const CATEGORIES = [
  { key: 'income_customers', label: 'Customer payments', kind: 'income', line: 'Gross receipts (line 1)' },
  { key: 'income_other', label: 'Other income', kind: 'income', line: 'Other income (line 6)' },
  { key: 'advertising', label: 'Advertising & marketing', kind: 'expense', line: 'Line 8' },
  { key: 'vehicle', label: 'Vehicle & fuel', kind: 'expense', line: 'Line 9' },
  { key: 'contract_labor', label: 'Contract labor', kind: 'expense', line: 'Line 11' },
  { key: 'insurance', label: 'Insurance', kind: 'expense', line: 'Line 15' },
  { key: 'interest', label: 'Interest & loan fees', kind: 'expense', line: 'Line 16' },
  { key: 'professional', label: 'Legal & professional', kind: 'expense', line: 'Line 17' },
  { key: 'office', label: 'Office & postage', kind: 'expense', line: 'Line 18' },
  { key: 'rent', label: 'Rent & storage', kind: 'expense', line: 'Line 20' },
  { key: 'repairs', label: 'Repairs & equipment', kind: 'expense', line: 'Line 21' },
  { key: 'supplies', label: 'Chemicals, parts & supplies', kind: 'expense', line: 'Line 22' },
  { key: 'taxes_licenses', label: 'Taxes & licenses', kind: 'expense', line: 'Line 23' },
  { key: 'travel', label: 'Travel', kind: 'expense', line: 'Line 24a' },
  { key: 'meals', label: 'Meals', kind: 'expense', line: 'Line 24b' },
  { key: 'utilities', label: 'Utilities', kind: 'expense', line: 'Line 25' },
  { key: 'wages', label: 'Wages & tech payouts', kind: 'expense', line: 'Line 26' },
  { key: 'phone', label: 'Phone & internet', kind: 'expense', line: 'Line 27a' },
  { key: 'software', label: 'Software & subscriptions', kind: 'expense', line: 'Line 27a' },
  { key: 'bank_fees', label: 'Bank & card fees', kind: 'expense', line: 'Line 27a' },
  { key: 'other_expense', label: 'Other expenses', kind: 'expense', line: 'Line 27a' },
  { key: 'transfer', label: 'Transfer / card payment', kind: 'transfer', line: 'Not a business expense' },
  { key: 'uncategorized', label: 'Uncategorized', kind: 'none', line: '' },
];
const CAT_BY_KEY = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));

// Plaid's own "personal finance category" → our tax category. Detailed codes win
// over primary ones. Anything unmapped stays Uncategorized for the admin to review.
const PLAID_DETAILED = {
  TRANSPORTATION_GAS: 'vehicle',
  TRANSPORTATION_PARKING: 'vehicle',
  TRANSPORTATION_TOLLS: 'vehicle',
  GENERAL_SERVICES_AUTOMOTIVE: 'vehicle',
  GENERAL_SERVICES_INSURANCE: 'insurance',
  GENERAL_SERVICES_ACCOUNTING_AND_FINANCIAL_PLANNING: 'professional',
  GENERAL_SERVICES_CONSULTING_AND_LEGAL: 'professional',
  GENERAL_SERVICES_POSTAGE_AND_SHIPPING: 'office',
  GENERAL_SERVICES_STORAGE: 'rent',
  GENERAL_MERCHANDISE_OFFICE_SUPPLIES: 'office',
  GENERAL_MERCHANDISE_ELECTRONICS: 'repairs',
  HOME_IMPROVEMENT_HARDWARE: 'supplies',
  HOME_IMPROVEMENT_REPAIR_AND_MAINTENANCE: 'repairs',
  HOME_IMPROVEMENT_POOLS_AND_SPAS: 'supplies',
  RENT_AND_UTILITIES_TELEPHONE: 'phone',
  RENT_AND_UTILITIES_INTERNET_AND_CABLE: 'phone',
  RENT_AND_UTILITIES_RENT: 'rent',
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: 'taxes_licenses',
  GOVERNMENT_AND_NON_PROFIT_GOVERNMENT_DEPARTMENTS_AND_AGENCIES: 'taxes_licenses',
  LOAN_PAYMENTS_CREDIT_CARD_PAYMENT: 'transfer',
  BANK_FEES_INTEREST_CHARGE: 'interest',
  INCOME_INTEREST_EARNED: 'income_other',
  INCOME_WAGES: 'income_other',
};
const PLAID_PRIMARY = {
  INCOME: 'income_customers',
  TRANSFER_IN: 'transfer',
  TRANSFER_OUT: 'transfer',
  BANK_FEES: 'bank_fees',
  RENT_AND_UTILITIES: 'utilities',
  TRAVEL: 'travel',
  FOOD_AND_DRINK: 'meals',
};

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function normalizeMerchant(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/['’`]/g, '')              // "Leslie's" and "LESLIES" are the same store
    .replace(/[#*]\s*\d+/g, ' ')       // store numbers: "home depot #4021"
    .replace(/\b\d{3,}\b/g, ' ')        // long digit runs (card / ref numbers)
    .replace(/[^a-z0-9& ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^the /, '');              // "The Home Depot" (Plaid) vs "HOME DEPOT" (bank CSV)
}

function ruleFor(txn, rules) {
  const text = normalizeMerchant(`${txn.merchant || ''} ${txn.description || ''}`);
  // Longest match wins, so "home depot pro" can override "home depot".
  return rules
    .filter((r) => r.match && text.includes(r.match))
    .sort((a, b) => b.match.length - a.match.length)[0] || null;
}

// Card processors and payment apps pay customers' money out to the bank as deposits
// that Plaid often labels as transfers; treat those as customer payments.
const PAYMENT_PROCESSORS = /\b(stripe|square|sq \*|paypal|venmo|zelle|mobile deposit|remote deposit|cash app)\b/i;

// Stripe payouts and mobile/remote check deposits are always customer income: the owner's
// standing rule, so it wins over saved store rules. Money in only (Plaid: negative
// amount); Stripe refunds or fees going out are not touched.
const INCOME_DEPOSITS = /\bstripe\b|\bmobile\s*(?:banking\s*)?(?:check\s*)?dep|\bmbl\s*dep|\bremote\s*(?:check\s*)?dep|\be-?deposit\b/i;

function isIncomeDeposit(txn) {
  return Number(txn.amount) < 0 && INCOME_DEPOSITS.test(`${txn.merchant || ''} ${txn.description || ''}`);
}

function markIncomeDeposit(txn) {
  txn.category = 'income_customers';
  txn.use = 'business';
  txn.categorySource = 'auto';
  txn.reviewed = true;
  return txn;
}

function autoCategory(txn) {
  const pfc = txn.plaidCategory || {};
  if (txn.amount < 0 && PAYMENT_PROCESSORS.test(`${txn.merchant || ''} ${txn.description || ''}`)) return 'income_customers';
  if (pfc.detailed === 'TRANSFER_IN_DEPOSIT') return 'income_customers';
  if (pfc.detailed && PLAID_DETAILED[pfc.detailed]) return PLAID_DETAILED[pfc.detailed];
  if (pfc.primary && PLAID_PRIMARY[pfc.primary]) return PLAID_PRIMARY[pfc.primary];
  // CSV imports and unmapped Plaid rows: money coming in is most likely a customer payment.
  if (txn.amount < 0) return 'income_customers';
  return 'uncategorized';
}

// Fill category/use on a transaction that the admin hasn't set by hand.
function categorize(txn, rules) {
  if (txn.categorySource === 'manual') return txn;
  if (isIncomeDeposit(txn)) return markIncomeDeposit(txn);
  const rule = ruleFor(txn, rules);
  if (rule) {
    txn.category = rule.category;
    if (rule.use) txn.use = rule.use;
    txn.categorySource = 'rule';
    txn.reviewed = true;
  } else {
    txn.category = autoCategory(txn);
    txn.categorySource = 'auto';
  }
  if (!txn.use) txn.use = 'business';
  return txn;
}

// Each bank account has a use: 'mixed' (default — ask per transaction), 'business'
// (a dedicated business account: everything is Business; ones with a category skip
// Review, uncategorized ones stay so a category gets picked) or 'personal' (everything
// is Personal and skips Review — personal spending doesn't count toward the business).
function accountUse(acct) {
  if (!acct) return 'mixed';
  if (acct.accountUse === 'business' || acct.accountUse === 'personal') return acct.accountUse;
  return acct.businessOnly ? 'business' : 'mixed';
}

function applyBusinessOnly(row, acct) {
  const use = accountUse(acct);
  if (use === 'mixed' || row.categorySource === 'manual') return row;
  row.use = use;
  if (use === 'personal') {
    row.reviewed = true;
  } else if ((row.category || 'uncategorized') !== 'uncategorized') {
    row.reviewed = true;
  }
  return row;
}

function nextIdIn(data, collection) {
  const id = data.nextId[collection] || 1;
  data.nextId[collection] = id + 1;
  return id;
}

// ---------- Plaid connections ----------

async function addConnection({ publicToken, institutionName }) {
  if (!secretBox.hasKey()) {
    const err = new Error('BANK_TOKEN_KEY is not set on the server, so bank access can’t be stored safely yet.');
    err.status = 503;
    throw err;
  }
  const { accessToken, itemId } = await plaid.exchangePublicToken(publicToken);
  const conn = store.create('bankConnections', {
    institutionName: institutionName || 'Bank',
    itemId,
    accessTokenEnc: secretBox.encrypt(accessToken),
    cursor: null,
    status: 'ok',
    lastSyncedAt: null,
    lastError: null,
  });
  await syncConnection(conn.id);
  return store.getById('bankConnections', conn.id);
}

async function refreshAccounts(conn, accessToken) {
  const accounts = await plaid.getAccounts(accessToken);
  const data = store.readData();
  for (const a of accounts) {
    let row = data.bankAccounts.find((x) => x.plaidAccountId === a.account_id);
    const fields = {
      connectionId: conn.id,
      plaidAccountId: a.account_id,
      name: a.name || a.official_name || 'Account',
      officialName: a.official_name || '',
      mask: a.mask || '',
      type: a.type || '',
      subtype: a.subtype || '',
      balance: a.balances ? a.balances.current : null,
      available: a.balances ? a.balances.available : null,
      source: 'plaid',
      updatedAt: new Date().toISOString(),
    };
    if (row) Object.assign(row, fields);
    else data.bankAccounts.push({ id: nextIdIn(data, 'bankAccounts'), ...fields, createdAt: new Date().toISOString() });
  }
  store.writeData(data);
}

function fromPlaidTxn(t, accountId) {
  return {
    accountId,
    plaidTransactionId: t.transaction_id,
    pendingTransactionId: t.pending_transaction_id || null,
    date: t.authorized_date && t.pending ? t.authorized_date : t.date,
    description: t.name || t.merchant_name || '',
    merchant: t.merchant_name || '',
    amount: round2(t.amount),
    pending: !!t.pending,
    plaidCategory: t.personal_finance_category
      ? { primary: t.personal_finance_category.primary, detailed: t.personal_finance_category.detailed }
      : null,
  };
}

const syncing = new Set();

async function syncConnection(connectionId) {
  const id = Number(connectionId);
  if (syncing.has(id)) return { skipped: true };
  syncing.add(id);
  try {
    const conn = store.getById('bankConnections', id);
    if (!conn) throw new Error('Bank connection not found');
    const accessToken = secretBox.decrypt(conn.accessTokenEnc);
    await refreshAccounts(conn, accessToken);

    // Pull every page first, then apply in one write. If the data changes on Plaid's
    // side mid-pagination, start over from the saved cursor (Plaid's documented rule).
    let pages;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        pages = { added: [], modified: [], removed: [], cursor: conn.cursor };
        let more = true;
        while (more) {
          const page = await plaid.syncTransactionsPage(accessToken, pages.cursor);
          pages.added.push(...page.added);
          pages.modified.push(...page.modified);
          pages.removed.push(...page.removed);
          pages.cursor = page.nextCursor;
          more = page.hasMore;
        }
        break;
      } catch (e) {
        if (e.code !== 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' || attempt === 2) throw e;
      }
    }

    const data = store.readData();
    const rules = data.budgetRules;
    const acctById = Object.fromEntries(data.bankAccounts.map((a) => [a.id, a]));
    const acctByPlaid = Object.fromEntries(data.bankAccounts.filter((a) => a.plaidAccountId).map((a) => [a.plaidAccountId, a.id]));
    const byPlaidId = new Map(data.bankTransactions.filter((t) => t.plaidTransactionId).map((t) => [t.plaidTransactionId, t]));

    // A pending charge that posts arrives as "removed pending + added posted". Keep the
    // admin's category/note from the pending row on the posted one.
    const removedIds = new Set(pages.removed.map((r) => r.transaction_id));
    const removedRows = new Map();
    removedIds.forEach((tid) => { if (byPlaidId.has(tid)) removedRows.set(tid, byPlaidId.get(tid)); });

    let added = 0;
    let modified = 0;
    for (const t of pages.added) {
      if (byPlaidId.has(t.transaction_id)) continue;
      const base = fromPlaidTxn(t, acctByPlaid[t.account_id] || null);
      const prior = base.pendingTransactionId && (removedRows.get(base.pendingTransactionId) || byPlaidId.get(base.pendingTransactionId));
      const row = { id: nextIdIn(data, 'bankTransactions'), ...base, note: '', createdAt: new Date().toISOString() };
      if (prior && prior.categorySource === 'manual') {
        Object.assign(row, { category: prior.category, use: prior.use, note: prior.note || '', categorySource: 'manual' });
      } else {
        categorize(row, rules);
        applyBusinessOnly(row, acctById[row.accountId]);
      }
      data.bankTransactions.push(row);
      byPlaidId.set(row.plaidTransactionId, row);
      added++;
    }
    for (const t of pages.modified) {
      const row = byPlaidId.get(t.transaction_id);
      if (!row) continue;
      Object.assign(row, fromPlaidTxn(t, acctByPlaid[t.account_id] || row.accountId), { updatedAt: new Date().toISOString() });
      categorize(row, rules);
      applyBusinessOnly(row, acctById[row.accountId]);
      modified++;
    }
    const before = data.bankTransactions.length;
    data.bankTransactions = data.bankTransactions.filter((t) => !(t.plaidTransactionId && removedIds.has(t.plaidTransactionId)));
    const removed = before - data.bankTransactions.length;

    const c = data.bankConnections.find((x) => x.id === id);
    Object.assign(c, { cursor: pages.cursor, status: 'ok', lastError: null, lastSyncedAt: new Date().toISOString() });
    store.writeData(data);
    return { added, modified, removed };
  } catch (e) {
    const needsLogin = e.code === 'ITEM_LOGIN_REQUIRED' || e.code === 'PENDING_EXPIRATION';
    const conn = store.getById('bankConnections', id);
    if (conn) {
      store.update('bankConnections', id, {
        status: needsLogin ? 'needs_reconnect' : 'error',
        lastError: e.message,
      });
    }
    throw e;
  } finally {
    syncing.delete(id);
  }
}

async function syncAll() {
  const results = [];
  for (const c of store.getAll('bankConnections')) {
    try {
      results.push({ id: c.id, ok: true, ...(await syncConnection(c.id)) });
    } catch (e) {
      results.push({ id: c.id, ok: false, error: e.message });
    }
  }
  return results;
}

async function removeConnection(connectionId, { deleteTransactions } = {}) {
  const id = Number(connectionId);
  const conn = store.getById('bankConnections', id);
  if (!conn) return false;
  try {
    await plaid.removeItem(secretBox.decrypt(conn.accessTokenEnc));
  } catch (e) {
    console.error('[budget] Plaid item remove failed (removing locally anyway):', e.message);
  }
  const data = store.readData();
  const accountIds = new Set(data.bankAccounts.filter((a) => a.connectionId === id).map((a) => a.id));
  data.bankConnections = data.bankConnections.filter((c) => c.id !== id);
  if (deleteTransactions) {
    data.bankTransactions = data.bankTransactions.filter((t) => !accountIds.has(t.accountId));
    data.bankAccounts = data.bankAccounts.filter((a) => !accountIds.has(a.id));
  } else {
    // Keep the history for taxes; the accounts just stop syncing.
    data.bankAccounts.forEach((a) => {
      if (accountIds.has(a.id)) Object.assign(a, { connectionId: null, source: 'disconnected' });
    });
  }
  store.writeData(data);
  return true;
}

// ---------- CSV statement import ----------

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

function parseMoney(v) {
  if (v === undefined || v === null) return null;
  let s = String(v).trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  s = s.replace(/[^0-9.]/g, '');
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

function parseDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return null;
}

// Works with the CSV downloads from most US banks and card issuers: finds the date,
// description and amount (or separate debit/credit) columns by their header names.
// moneyOutIsNegative: true for most banks (a $50 purchase shows as -50.00).
function importCsv({ csvText, accountId, newAccountName, moneyOutIsNegative = true }) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) throw Object.assign(new Error('That file has no rows to import.'), { status: 400 });
  const header = rows[0].map((h) => h.trim().toLowerCase());
  // Names are in order of preference; an exact header match beats a partial one.
  // (Chase files start with a "Details" column that only says DEBIT/CREDIT, so
  // "Description" has to win over it.)
  const find = (...names) => {
    for (const n of names) {
      const exact = header.indexOf(n);
      if (exact >= 0) return exact;
    }
    for (const n of names) {
      const partial = header.findIndex((h) => h.includes(n));
      if (partial >= 0) return partial;
    }
    return -1;
  };
  const iDate = find('posting date', 'transaction date', 'date');
  const iDesc = find('description', 'payee', 'merchant', 'name', 'memo', 'details');
  const iAmount = header.findIndex((h) => h === 'amount' || h.includes('amount'));
  const iDebit = find('debit', 'withdrawal', 'money out');
  const iCredit = find('credit', 'deposit', 'money in');
  if (iDate < 0 || iDesc < 0 || (iAmount < 0 && iDebit < 0 && iCredit < 0)) {
    throw Object.assign(new Error('Couldn’t find Date, Description and Amount columns in that file.'), { status: 400 });
  }

  const data = store.readData();
  let acctId = accountId ? Number(accountId) : null;
  if (!acctId) {
    const name = (newAccountName || '').trim() || 'Imported account';
    const acct = { id: nextIdIn(data, 'bankAccounts'), connectionId: null, plaidAccountId: null, name, mask: '', type: 'depository', subtype: '', balance: null, source: 'csv', createdAt: new Date().toISOString() };
    data.bankAccounts.push(acct);
    acctId = acct.id;
  } else if (!data.bankAccounts.some((a) => a.id === acctId)) {
    throw Object.assign(new Error('Account not found'), { status: 404 });
  }

  const existingKeys = new Set(data.bankTransactions.filter((t) => t.importKey).map((t) => t.importKey));
  const seenInFile = {};
  let added = 0;
  let duplicates = 0;
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const date = parseDate(r[iDate]);
    const description = (r[iDesc] || '').trim();
    let out = null; // positive = money out
    if (iAmount >= 0 && parseMoney(r[iAmount]) !== null) {
      const v = parseMoney(r[iAmount]);
      out = moneyOutIsNegative ? -v : v;
    } else {
      const debit = iDebit >= 0 ? parseMoney(r[iDebit]) : null;
      const credit = iCredit >= 0 ? parseMoney(r[iCredit]) : null;
      if (debit) out = Math.abs(debit);
      else if (credit) out = -Math.abs(credit);
    }
    if (!date || out === null || !description) { skipped++; continue; }
    out = round2(out);
    // Same date+amount+description twice in one file is legitimate (two identical
    // purchases), so the key includes how many times we've seen it in this file.
    const baseKey = `${acctId}|${date}|${out.toFixed(2)}|${description.toLowerCase()}`;
    seenInFile[baseKey] = (seenInFile[baseKey] || 0) + 1;
    const importKey = `${baseKey}|${seenInFile[baseKey]}`;
    if (existingKeys.has(importKey)) { duplicates++; continue; }
    const row = {
      id: nextIdIn(data, 'bankTransactions'),
      accountId: acctId,
      plaidTransactionId: null,
      importKey,
      date,
      description,
      merchant: '',
      amount: out,
      pending: false,
      plaidCategory: null,
      note: '',
      createdAt: new Date().toISOString(),
    };
    categorize(row, data.budgetRules);
    applyBusinessOnly(row, data.bankAccounts.find((a) => a.id === acctId));
    data.bankTransactions.push(row);
    existingKeys.add(importKey);
    added++;
  }
  store.writeData(data);
  return { accountId: acctId, added, duplicates, skipped };
}

// ---------- Editing & rules ----------

function updateTransaction(id, { category, use, note, remember, reviewed }) {
  const data = store.readData();
  const t = data.bankTransactions.find((x) => x.id === Number(id));
  if (!t) return null;
  if (category !== undefined) {
    if (!CAT_BY_KEY[category]) throw Object.assign(new Error('Unknown category'), { status: 400 });
    t.category = category;
    t.categorySource = 'manual';
  }
  if (use !== undefined) {
    if (!['business', 'personal'].includes(use)) throw Object.assign(new Error('use must be business or personal'), { status: 400 });
    t.use = use;
    t.categorySource = 'manual';
  }
  if (note !== undefined) t.note = String(note).slice(0, 500);
  if (category !== undefined || use !== undefined) t.reviewed = true;
  if (reviewed !== undefined) t.reviewed = !!reviewed;
  t.updatedAt = new Date().toISOString();

  let applied = 0;
  if (remember) {
    const match = normalizeMerchant(t.merchant || t.description);
    if (match.length >= 3) {
      const existing = data.budgetRules.find((r) => r.match === match);
      if (existing) Object.assign(existing, { category: t.category, use: t.use, updatedAt: new Date().toISOString() });
      else data.budgetRules.push({ id: nextIdIn(data, 'budgetRules'), match, category: t.category, use: t.use, createdAt: new Date().toISOString() });
      // Apply to everything else from this merchant the admin hasn't set by hand.
      data.bankTransactions.forEach((x) => {
        if (x.id !== t.id && x.categorySource !== 'manual') {
          const before = `${x.category}|${x.use}`;
          categorize(x, data.budgetRules);
          if (`${x.category}|${x.use}` !== before) applied++;
        }
      });
    }
  }
  store.writeData(data);
  return { transaction: t, appliedToOthers: applied };
}

// ---------- Reporting ----------

function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

function summary(month) {
  const { from, to } = monthRange(month);
  const year = month.slice(0, 4);
  const txns = store.getAll('bankTransactions');
  const budgets = store.getAll('budgets');
  const inMonth = txns.filter((t) => t.date >= from && t.date <= to && !t.pending);
  const business = inMonth.filter((t) => t.use !== 'personal');

  const byCat = {};
  CATEGORIES.forEach((c) => { byCat[c.key] = 0; });
  business.forEach((t) => { byCat[t.category || 'uncategorized'] = round2((byCat[t.category || 'uncategorized'] || 0) + t.amount); });

  const kindTotal = (kind) => round2(business
    .filter((t) => (CAT_BY_KEY[t.category] || {}).kind === kind)
    .reduce((s, t) => s + t.amount, 0));
  const moneyIn = -kindTotal('income');
  const moneyOut = kindTotal('expense');
  const uncategorized = business.filter((t) => (t.category || 'uncategorized') === 'uncategorized');

  const budgetByCat = Object.fromEntries(budgets.map((b) => [b.category, Number(b.monthlyAmount) || 0]));
  const categories = CATEGORIES.filter((c) => c.kind === 'expense').map((c) => ({
    key: c.key,
    label: c.label,
    spent: round2(byCat[c.key] || 0),
    budget: budgetByCat[c.key] || 0,
  }));
  const totalBudget = round2(categories.reduce((s, c) => s + c.budget, 0));
  const budgetedSpent = round2(categories.filter((c) => c.budget > 0).reduce((s, c) => s + c.spent, 0));

  const ytd = txns.filter((t) => t.date >= `${year}-01-01` && t.date <= to && !t.pending && t.use !== 'personal');
  const ytdIn = -round2(ytd.filter((t) => (CAT_BY_KEY[t.category] || {}).kind === 'income').reduce((s, t) => s + t.amount, 0));
  const ytdOut = round2(ytd.filter((t) => (CAT_BY_KEY[t.category] || {}).kind === 'expense').reduce((s, t) => s + t.amount, 0));

  return {
    month,
    moneyIn: round2(moneyIn),
    moneyOut,
    net: round2(moneyIn - moneyOut),
    uncategorizedCount: uncategorized.length,
    reviewCount: txns.filter(needsReview).length,
    uncategorizedAmount: round2(uncategorized.reduce((s, t) => s + Math.abs(t.amount), 0)),
    personalOut: round2(inMonth.filter((t) => t.use === 'personal' && t.amount > 0).reduce((s, t) => s + t.amount, 0)),
    totalBudget,
    budgetLeft: round2(totalBudget - budgetedSpent),
    categories,
    ytd: { year, moneyIn: ytdIn, moneyOut: ytdOut, net: round2(ytdIn - ytdOut) },
  };
}

function setBudgets(entries) {
  const data = store.readData();
  for (const { category, monthlyAmount } of entries || []) {
    if (!CAT_BY_KEY[category] || CAT_BY_KEY[category].kind !== 'expense') continue;
    const amt = Math.max(0, round2(monthlyAmount));
    const existing = data.budgets.find((b) => b.category === category);
    if (existing) Object.assign(existing, { monthlyAmount: amt, updatedAt: new Date().toISOString() });
    else data.budgets.push({ id: nextIdIn(data, 'budgets'), category, monthlyAmount: amt, createdAt: new Date().toISOString() });
  }
  store.writeData(data);
  return data.budgets;
}

function csvCell(v) {
  const s = String(v === null || v === undefined ? '' : v);
  // Leading = + - @ would be run as a formula by Excel/Sheets; prefix with a quote.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function exportYearCsv(year) {
  const accounts = Object.fromEntries(store.getAll('bankAccounts').map((a) => [a.id, a]));
  const rows = store.getAll('bankTransactions')
    .filter((t) => t.date && t.date.startsWith(String(year)) && !t.pending)
    .sort((a, b) => a.date.localeCompare(b.date));
  const lines = [['Date', 'Description', 'Account', 'Category', 'Tax line', 'Business or personal', 'Money in', 'Money out', 'Note']];
  rows.forEach((t) => {
    const cat = CAT_BY_KEY[t.category] || CAT_BY_KEY.uncategorized;
    const acct = accounts[t.accountId];
    lines.push([
      t.date,
      t.merchant || t.description,
      acct ? `${acct.name}${acct.mask ? ` ••${acct.mask}` : ''}` : '',
      cat.label,
      cat.line,
      t.use === 'personal' ? 'Personal' : 'Business',
      t.amount < 0 ? (-t.amount).toFixed(2) : '',
      t.amount > 0 ? t.amount.toFixed(2) : '',
      t.note || '',
    ]);
  });
  return lines.map((l) => l.map(csvCell).join(',')).join('\r\n');
}

// ---------- Review inbox, trends, taxes (QuickBooks SE-style views) ----------

// Transactions the admin hasn't looked at yet: sorted automatically (not by them or by
// one of their rules) and not yet confirmed. Pending charges wait until they post.
function needsReview(t) {
  return !t.pending && !t.reviewed && t.categorySource !== 'manual' && t.categorySource !== 'rule';
}

function reviewQueue(limit = 200) {
  const rows = store.getAll('bankTransactions').filter(needsReview)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.id - a.id);
  return { count: rows.length, transactions: rows.slice(0, limit) };
}

// Review "by store": everything waiting for review, grouped by merchant, so a year
// of history (often 1,000+ rows from ~50-100 stores) can be sorted one store at a time.
function reviewGroups() {
  const cats = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));
  const groups = new Map();
  store.getAll('bankTransactions').filter(needsReview).forEach((t) => {
    const key = normalizeMerchant(t.merchant || t.description) || '(no description)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  });
  const out = [];
  groups.forEach((rows, key) => {
    const counts = {};
    rows.forEach((t) => { const c = t.category || 'uncategorized'; counts[c] = (counts[c] || 0) + 1; });
    const suggested = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
    rows.sort((a, b) => a.date.localeCompare(b.date));
    out.push({
      key,
      name: rows[rows.length - 1].merchant || rows[rows.length - 1].description,
      count: rows.length,
      moneyOut: round2(rows.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0)),
      moneyIn: round2(-rows.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0)),
      firstDate: rows[0].date,
      lastDate: rows[rows.length - 1].date,
      category: suggested,
      categoryLabel: (cats[suggested] || {}).label || 'Uncategorized',
      kind: (cats[suggested] || {}).kind || 'none',
      sample: rows.slice(-3).reverse().map((t) => ({ date: t.date, description: t.description, amount: t.amount })),
    });
  });
  out.sort((a, b) => b.count - a.count || (b.moneyOut + b.moneyIn) - (a.moneyOut + a.moneyIn));
  return { stores: out.length, transactions: out.reduce((s, g) => s + g.count, 0), groups: out };
}

// Apply one decision to every waiting transaction from a store, and remember it as a
// rule so future charges from that store are sorted automatically.
function reviewGroup(key, { category, use, remember = true }) {
  if (!CAT_BY_KEY[category]) throw Object.assign(new Error('Unknown category'), { status: 400 });
  if (!['business', 'personal'].includes(use)) throw Object.assign(new Error('use must be business or personal'), { status: 400 });
  const data = store.readData();
  const rows = data.bankTransactions.filter((t) => needsReview(t)
    && (normalizeMerchant(t.merchant || t.description) || '(no description)') === key);
  const now = new Date().toISOString();
  rows.forEach((t) => Object.assign(t, { category, use, categorySource: 'manual', reviewed: true, updatedAt: now }));
  let ruleSaved = false;
  if (remember && key.length >= 3 && key !== '(no description)') {
    const existing = data.budgetRules.find((r) => r.match === key);
    if (existing) Object.assign(existing, { category, use, updatedAt: now });
    else data.budgetRules.push({ id: nextIdIn(data, 'budgetRules'), match: key, category, use, createdAt: now });
    ruleSaved = true;
  }
  store.writeData(data);
  return { updated: rows.length, ruleSaved };
}

// Set an account to 'mixed', 'business' or 'personal'. Business/personal apply to
// everything from that account that the admin hasn't set by hand.
function setAccountUse(id, use) {
  if (!['mixed', 'business', 'personal'].includes(use)) throw Object.assign(new Error('use must be mixed, business or personal'), { status: 400 });
  const data = store.readData();
  const acct = data.bankAccounts.find((a) => a.id === Number(id));
  if (!acct) return null;
  acct.accountUse = use;
  acct.businessOnly = use === 'business';
  acct.updatedAt = new Date().toISOString();
  let marked = 0;
  let stillToCategorize = 0;
  if (use !== 'mixed') {
    data.bankTransactions.forEach((t) => {
      if (t.accountId !== acct.id || t.categorySource === 'manual') return;
      const wasWaiting = needsReview(t);
      applyBusinessOnly(t, acct);
      if (wasWaiting && !needsReview(t)) marked++;
      if (needsReview(t)) stillToCategorize++;
    });
  }
  store.writeData(data);
  return { account: acct, marked, stillToCategorize };
}

// Mark many transactions reviewed at once (accepting the suggested category).
function markReviewed(ids) {
  const want = new Set((ids || []).map(Number));
  const data = store.readData();
  let n = 0;
  data.bankTransactions.forEach((t) => {
    if (want.has(t.id) && !t.reviewed) { t.reviewed = true; t.updatedAt = new Date().toISOString(); n++; }
  });
  store.writeData(data);
  return n;
}

function addMonths(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

// Business money in / out for the `count` months ending with `endMonth`.
function trends(endMonth, count = 12) {
  const months = [];
  for (let i = count - 1; i >= 0; i--) months.push(addMonths(endMonth, -i));
  const by = Object.fromEntries(months.map((m) => [m, { month: m, moneyIn: 0, moneyOut: 0 }]));
  store.getAll('bankTransactions').forEach((t) => {
    if (t.pending || t.use === 'personal' || !t.date) return;
    const row = by[t.date.slice(0, 7)];
    if (!row) return;
    const kind = (CAT_BY_KEY[t.category] || {}).kind;
    if (kind === 'income') row.moneyIn -= t.amount;
    else if (kind === 'expense') row.moneyOut += t.amount;
  });
  return months.map((m) => ({ month: m, moneyIn: round2(by[m].moneyIn), moneyOut: round2(by[m].moneyOut), profit: round2(by[m].moneyIn - by[m].moneyOut) }));
}

const TAX_DEFAULTS = { filingStatus: 'single', otherIncome: 0, stateRate: 0, paidSoFar: {} };

function taxSettings() {
  const s = store.getSettings().budgetTax || {};
  return { ...TAX_DEFAULTS, ...s, paidSoFar: s.paidSoFar || {} };
}

function saveTaxSettings(input, year) {
  const cur = taxSettings();
  const next = { ...cur };
  if (input.filingStatus !== undefined) next.filingStatus = ['single', 'married', 'head'].includes(input.filingStatus) ? input.filingStatus : 'single';
  if (input.otherIncome !== undefined) next.otherIncome = Math.max(0, round2(input.otherIncome));
  if (input.stateRate !== undefined) next.stateRate = Math.min(20, Math.max(0, round2(input.stateRate)));
  if (input.paidSoFar !== undefined && /^\d{4}$/.test(String(year))) {
    next.paidSoFar = { ...cur.paidSoFar, [year]: Math.max(0, round2(input.paidSoFar)) };
  }
  store.updateSettings({ budgetTax: next });
  return next;
}

function taxEstimate(year, today) {
  const y = String(year);
  const nowMonth = today.slice(0, 7);
  // Profit so far this year: through today for the current year, the whole year for past years.
  const endMonth = y === today.slice(0, 4) ? nowMonth : `${y}-12`;
  const monthsElapsed = Number(endMonth.slice(5, 7));
  const rows = trends(endMonth, monthsElapsed);
  const ytdProfit = rows.reduce((s, r) => s + r.profit, 0);
  const s = taxSettings();
  return require('./budgetTax').estimate({
    ytdProfit,
    monthsElapsed,
    settings: { ...s, paidSoFar: s.paidSoFar[y] || 0 },
    year: y,
    today,
  });
}

// ---------- Background sync ----------

const AUTO_SYNC_MS = 6 * 60 * 60 * 1000;
let autoStarted = false;

function startAutoBankSync() {
  if (autoStarted || !plaid.isConfigured()) return;
  autoStarted = true;
  const run = async () => {
    if (!store.getAll('bankConnections').length) return;
    const results = await syncAll();
    const ok = results.filter((r) => r.ok);
    console.log(`[bank-sync] ${ok.length}/${results.length} bank connection(s) synced; ${ok.reduce((s, r) => s + (r.added || 0), 0)} new transaction(s).`);
  };
  setTimeout(() => run().catch((e) => console.error('[bank-sync]', e.message)), 60 * 1000);
  setInterval(() => run().catch((e) => console.error('[bank-sync]', e.message)), AUTO_SYNC_MS);
}

// One-time cleanup of transactions saved before the rule above, including ones set by
// hand or by Review by store ("any Stripe transfer or mobile deposit is income").
// Runs once per database; later hand edits are left alone.
function fixIncomeDeposits() {
  const data = store.readData();
  data.settings = data.settings || {};
  if (data.settings.incomeDepositsFixedAt) return 0;
  let changed = 0;
  (data.bankTransactions || []).forEach((t) => {
    if (!isIncomeDeposit(t)) return;
    if (t.category === 'income_customers' && t.use === 'business' && t.reviewed) return;
    const acct = (data.bankAccounts || []).find((a) => a.id === t.accountId);
    markIncomeDeposit(t);
    if (accountUse(acct) === 'personal') t.use = 'personal';
    t.updatedAt = new Date().toISOString();
    changed++;
  });
  data.settings.incomeDepositsFixedAt = new Date().toISOString();
  store.writeData(data);
  return changed;
}

module.exports = {
  CATEGORIES,
  fixIncomeDeposits,
  isIncomeDeposit,
  addConnection,
  syncConnection,
  syncAll,
  removeConnection,
  importCsv,
  updateTransaction,
  summary,
  setBudgets,
  exportYearCsv,
  startAutoBankSync,
  reviewQueue,
  reviewGroups,
  setAccountUse,
  reviewGroup,
  markReviewed,
  trends,
  taxSettings,
  saveTaxSettings,
  taxEstimate,
  // exported for tests
  _internal: { parseCsv, parseMoney, parseDate, normalizeMerchant, categorize },
};
