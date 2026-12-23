// Advanced Budget analyses: recurring bills, cash-flow forecast, trends, and job
// profitability. Everything is computed on request from data already in data.json
// (bank transactions from lib/budget.js, plus the app's own jobs, invoices and
// timesheets) — nothing new is stored except what the admin dismisses/edits.
//
// Amount convention (same as lib/budget.js): a bank transaction's `amount` is POSITIVE
// for money out and NEGATIVE for money in.
const store = require('./store');
const { businessDate, businessDateDaysAgo } = require('./timezone');
const { summarizeByDay } = require('./timesheet');

let pricing = null;
function priceFor(appt) {
  // Same price the app would invoice: home/owner custom price → catalog, plus upcharges.
  if (!pricing) pricing = require('./autoInvoice');
  const service = appt.serviceId ? store.getById('services', appt.serviceId) : null;
  let base = 0;
  if (service) {
    try { base = Number(pricing.resolvePrice(service, appt.customerId).price) || 0; } catch (e) { base = 0; }
  }
  const addons = (appt.addons || []).reduce((s, a) => s + (Number(a.price) || 0), 0);
  return round2(base + addons);
}

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
const DAY = 86400000;
function toUTC(d) { const [y, m, dd] = d.split('-').map(Number); return Date.UTC(y, m - 1, dd); }
function fromUTC(t) { return new Date(t).toISOString().slice(0, 10); }
function addDays(d, n) { return fromUTC(toUTC(d) + n * DAY); }
function daysBetween(a, b) { return Math.round((toUTC(b) - toUTC(a)) / DAY); }
function median(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function normalizeMerchant(text) {
  return String(text || '').toLowerCase().replace(/['’`]/g, '').replace(/[#*]\s*\d+/g, ' ')
    .replace(/\b\d{3,}\b/g, ' ').replace(/[^a-z0-9& ]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^the /, '');
}

function categoryInfo() {
  return Object.fromEntries(require('./budget').CATEGORIES.map((c) => [c.key, c]));
}

function postedBusiness() {
  return store.getAll('bankTransactions').filter((t) => !t.pending && t.use !== 'personal' && t.date);
}

// =====================================================================
// 1) Recurring bills & subscriptions
// =====================================================================
const CADENCES = [
  { key: 'weekly', label: 'Weekly', days: 7, tol: 2, perMonth: 52 / 12 },
  { key: 'biweekly', label: 'Every 2 weeks', days: 14, tol: 3, perMonth: 26 / 12 },
  { key: 'monthly', label: 'Monthly', days: 30.4, tol: 5, perMonth: 1 },
  { key: 'quarterly', label: 'Quarterly', days: 91, tol: 12, perMonth: 1 / 3 },
  { key: 'yearly', label: 'Yearly', days: 365, tol: 25, perMonth: 1 / 12 },
];

// Spending that repeats but isn't a bill (fuel, supply runs, meals…) is left out.
const NOT_BILLS = new Set(['supplies', 'vehicle', 'meals', 'repairs', 'travel']);

function detectRecurring({ today = businessDate() } = {}) {
  const cats = categoryInfo();
  const settings = store.getSettings().budgetRecurring || { dismissed: [] };
  const dismissed = new Set(settings.dismissed || []);
  const groups = new Map();
  postedBusiness().forEach((t) => {
    if (t.amount <= 0) return; // money out only
    const kind = (cats[t.category] || {}).kind;
    if (kind === 'transfer' || NOT_BILLS.has(t.category)) return;
    const key = normalizeMerchant(t.merchant || t.description);
    if (key.length < 3) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  });

  // Merge names where one contains the other — the same bill can appear as
  // "State Farm" (bank's merchant name) and "STATE FARM INSURANCE" (CSV description).
  const keys = [...groups.keys()].sort((a, b) => a.length - b.length);
  keys.forEach((short) => {
    if (!groups.has(short)) return;
    keys.forEach((long) => {
      if (long === short || !groups.has(long) || !long.includes(short)) return;
      const seen = new Set(groups.get(short).map((t) => `${t.date}|${t.amount}`));
      groups.get(long).forEach((t) => { if (!seen.has(`${t.date}|${t.amount}`)) groups.get(short).push(t); });
      groups.delete(long);
    });
  });

  const out = [];
  groups.forEach((all, key) => {
    // The same charge can arrive twice (bank feed + an imported CSV of the same
    // account). Collapse same-amount charges within 3 days of each other.
    all.sort((a, b) => a.date.localeCompare(b.date));
    const txns = [];
    all.forEach((t) => {
      const dup = txns.find((x) => Math.abs(x.amount - t.amount) < 0.01 && Math.abs(daysBetween(x.date, t.date)) <= 3);
      if (!dup) txns.push(t);
    });
    if (txns.length < 2) return;
    const gaps = [];
    for (let i = 1; i < txns.length; i++) gaps.push(daysBetween(txns[i - 1].date, txns[i].date));
    const gap = median(gaps);
    const cadence = CADENCES.find((c) => Math.abs(gap - c.days) <= c.tol);
    if (!cadence) return;
    // Need the gaps to be consistent, and at least 3 charges unless it's quarterly/yearly.
    const consistent = gaps.filter((g) => Math.abs(g - cadence.days) <= cadence.tol * 1.6).length;
    if (consistent < Math.max(1, gaps.length - 1)) return;
    if (txns.length < 3 && !['quarterly', 'yearly'].includes(cadence.key)) return;
    const amounts = txns.map((t) => t.amount);
    const typical = median(amounts.slice(0, -1).length ? amounts.slice(0, -1) : amounts);
    // Amounts should be in the same ballpark (allows small usage-based variation).
    const uncategorized = txns[txns.length - 1].category === 'uncategorized' || !txns[txns.length - 1].category;
    const tol = uncategorized ? 0.10 : 0.35;
    const spread = amounts.filter((a) => Math.abs(a - typical) <= Math.max(3, typical * tol)).length;
    if (spread < Math.ceil(amounts.length * (uncategorized ? 0.75 : 0.6))) return;

    const last = txns[txns.length - 1];
    let next = addDays(last.date, Math.round(cadence.days));
    while (next < today) next = addDays(next, Math.round(cadence.days));
    const lateBy = daysBetween(addDays(last.date, Math.round(cadence.days)), today);
    const priceChangePct = typical > 0 ? round2(((last.amount - typical) / typical) * 100) : 0;
    out.push({
      key,
      name: last.merchant || last.description,
      category: last.category,
      categoryLabel: (cats[last.category] || {}).label || 'Uncategorized',
      cadence: cadence.key,
      cadenceLabel: cadence.label,
      cadenceDays: cadence.days,
      count: txns.length,
      typicalAmount: round2(typical),
      lastAmount: round2(last.amount),
      lastDate: last.date,
      nextDate: next,
      monthlyCost: round2(typical * cadence.perMonth),
      yearlyCost: round2(typical * cadence.perMonth * 12),
      priceChangePct,
      priceIncrease: priceChangePct >= 5 && last.amount - typical >= 2,
      // If a monthly bill is well past due, it may have been cancelled.
      possiblyStopped: lateBy > Math.max(cadence.tol * 2, cadence.days * 0.5),
      dismissed: dismissed.has(key),
      history: txns.slice(-8).map((t) => ({ date: t.date, amount: t.amount })),
    });
  });
  out.sort((a, b) => b.monthlyCost - a.monthlyCost);
  const active = out.filter((r) => !r.dismissed && !r.possiblyStopped);
  return {
    bills: out,
    monthlyTotal: round2(active.reduce((s, r) => s + r.monthlyCost, 0)),
    yearlyTotal: round2(active.reduce((s, r) => s + r.yearlyCost, 0)),
    increases: active.filter((r) => r.priceIncrease).length,
    dueNext7: active.filter((r) => daysBetween(today, r.nextDate) <= 7).length,
  };
}

function setRecurringDismissed(key, dismissed) {
  const cur = store.getSettings().budgetRecurring || { dismissed: [] };
  const set = new Set(cur.dismissed || []);
  if (dismissed) set.add(key); else set.delete(key);
  store.updateSettings({ budgetRecurring: { ...cur, dismissed: [...set] } });
  return [...set];
}

// =====================================================================
// 2) Cash-flow forecast
// =====================================================================
function forecast({ days = 60, today = businessDate(), lowAlert } = {}) {
  days = Math.min(120, Math.max(14, Number(days) || 60));
  const cats = categoryInfo();
  const settings = store.getSettings().budgetForecast || {};
  const includeTaxes = settings.includeTaxes !== false;
  const includeTransfers = settings.includeTransfers !== false;
  const threshold = lowAlert !== undefined ? Number(lowAlert) : (Number(settings.lowBalanceAlert) || 1000);

  // Starting point: cash in connected checking/savings accounts. Credit-card balances
  // are money owed, so they're listed but not counted as cash.
  const accounts = store.getAll('bankAccounts');
  const cashAccounts = accounts.filter((a) => a.type === 'depository' && typeof a.balance === 'number');
  const cardAccounts = accounts.filter((a) => a.type === 'credit' && typeof a.balance === 'number');
  const startingCash = round2(cashAccounts.reduce((s, a) => s + a.balance, 0));
  const hasBalance = cashAccounts.length > 0;

  const events = []; // { date, amount (+ in / - out), label, kind }
  const end = addDays(today, days);

  // a) Recurring bills on their expected dates
  const rec = detectRecurring({ today }).bills.filter((r) => !r.dismissed && !r.possiblyStopped);
  rec.forEach((r) => {
    let d = r.nextDate;
    while (d <= end) {
      events.push({ date: d, amount: -r.typicalAmount, label: r.name, kind: 'bill' });
      d = addDays(d, Math.round(r.cadenceDays));
    }
  });

  // b) Money owed to the business: sent invoices, on their due date (or 14 days out)
  // Overdue ones trickle in: up to 30 days late over the next 4 weeks, 31 to 90 days late
  // over the 4 weeks after that, and older ones aren't counted on at all.
  const overdue = { recent: [], older: [], stale: [] };
  store.getAll('invoices').filter((i) => i.status === 'sent' && Number(i.amount) > 0).forEach((i) => {
    const inv = { due: i.dueDate || addDays(i.issuedDate || today, 14), amount: round2(Number(i.amount) - (Number(i.waveAmountPaid) || 0)), label: `Invoice #${i.id}`, kind: 'invoice' };
    const late = daysBetween(inv.due, today);
    if (late <= 0) { if (inv.due <= end) events.push({ ...inv, date: inv.due }); }
    else overdue[late <= 30 ? 'recent' : late <= 90 ? 'older' : 'stale'].push(inv);
  });
  [['recent', 3, 28], ['older', 28, 56]].forEach(([k, from, to]) => {
    const list = overdue[k].sort((a, b) => b.due.localeCompare(a.due));
    list.forEach((inv, n) => {
      const date = addDays(today, from + Math.round(((n + 0.5) / list.length) * (to - from)));
      if (date <= end) events.push({ ...inv, date, late: true });
    });
  });
  const notCounted = { count: overdue.stale.length, total: round2(overdue.stale.reduce((s, i) => s + i.amount, 0)) };

  // c) Booked jobs not yet invoiced: paid ~7 days after the visit
  const invoicedAppts = new Set(store.getAll('invoices').map((i) => i.appointmentId).filter(Boolean));
  store.getAll('appointments').forEach((a) => {
    if (a.status !== 'scheduled' || !a.date || a.date < today || invoicedAppts.has(a.id)) return;
    const pay = addDays(a.date, 7);
    if (pay > end) return;
    const price = priceFor(a);
    if (price > 0) events.push({ date: pay, amount: price, label: 'Booked job', kind: 'job' });
  });

  // d) Everyday spending that isn't a recurring bill: average of the last 90 days
  const recKeys = new Set(rec.map((r) => r.key));
  const since = businessDateDaysAgo(90);
  const variable = postedBusiness().filter((t) => t.date >= since && t.amount > 0
    && ['expense', 'none'].includes((cats[t.category] || { kind: 'none' }).kind)
    && !recKeys.has(normalizeMerchant(t.merchant || t.description)));
  const dailyVariable = round2(variable.reduce((s, t) => s + t.amount, 0) / 90);

  // e) Card payments whose purchases we never got (see lib/budget.js): real money going out
  // that the everyday average above can't see.
  const budget = require('./budget');
  const dailyMissingCard = round2(budget.cardPaymentsWithoutPurchases().filter((r) => r.date >= since).reduce((s, r) => s + r.amount, 0) / 90);

  // f) Customer payments beyond what's already booked or billed: booked jobs alone miss new
  // customers and repairs, so top expected income up to the last 90 days' usual pace.
  const recentIncome = -postedBusiness().filter((t) => t.date >= since && (cats[t.category] || {}).kind === 'income').reduce((s, t) => s + t.amount, 0);
  const knownIn = events.filter((e) => e.amount > 0).reduce((s, e) => s + e.amount, 0);
  const dailyOtherIncome = round2(Math.max(0, (recentIncome / 90) * days - knownIn) / days);

  // g) Money moved to accounts that aren't connected here (owner's pay, savings), net of
  // what came back. Moves between two connected accounts cancel out.
  const acctById = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const moved = postedBusiness().filter((t) => t.date >= since && t.category === 'transfer'
    && (acctById[t.accountId] || {}).type !== 'credit' && !budget.isCardPayment(t, acctById[t.accountId]));
  const dailyTransfers = includeTransfers ? round2(Math.max(0, moved.reduce((s, t) => s + t.amount, 0)) / 90) : 0;

  // h) Estimated tax on its due dates
  if (includeTaxes) {
    const thisYear = Number(today.slice(0, 4));
    [thisYear - 1, thisYear, thisYear + 1].forEach((year) => {
      const est = budget.taxEstimate(year, today);
      est.dueDates.filter((d) => d.due >= today && d.due <= end).forEach((d) => {
        // Early in a tax year there's too little to go on, so use last year's amount.
        const early = year > thisYear || (year === thisYear && Number(today.slice(5, 7)) <= 2);
        const each = early ? budget.taxEstimate(year - 1, today).quarterlyPayment : est.quarterlyPayment;
        const owed = Math.min(each, Math.max(0, each * d.quarter - est.paidSoFar));
        if (owed > 0) events.push({ date: d.due, amount: -round2(owed), label: `Estimated tax, Q${d.quarter} ${year}`, kind: 'tax' });
      });
    });
  }

  // Technician pay: if wages don't already flow through the bank feed, use the
  // timesheets' average daily pay over the last 60 days.
  const wagesInBank = variable.some((t) => t.category === 'wages' || t.category === 'contract_labor');
  let dailyLabor = 0;
  if (!wagesInBank) {
    const since60 = businessDateDaysAgo(60);
    const techsById = Object.fromEntries(store.getAll('technicians').map((x) => [x.id, x]));
    const pay = summarizeByDay(store.getAll('timeEntries').filter((e) => e.date >= since60 && e.date < today), (id) => techsById[id])
      .reduce((s, d) => s + d.pay, 0);
    dailyLabor = round2(pay / 60);
  }

  // Build the day-by-day line
  const byDay = {};
  events.forEach((e) => { (byDay[e.date] = byDay[e.date] || []).push(e); });
  const series = [];
  let bal = startingCash;
  let low = { date: today, balance: bal };
  let totalIn = 0;
  let totalOut = 0;
  for (let i = 0; i <= days; i++) {
    const d = addDays(today, i);
    const evs = byDay[d] || [];
    const inn = evs.filter((e) => e.amount > 0).reduce((s, e) => s + e.amount, 0) + (i > 0 ? dailyOtherIncome : 0);
    const out = -evs.filter((e) => e.amount < 0).reduce((s, e) => s + e.amount, 0) + (i > 0 ? dailyVariable + dailyLabor + dailyMissingCard + dailyTransfers : 0);
    bal = round2(bal + inn - out);
    totalIn += inn;
    totalOut += out;
    series.push({ date: d, balance: bal, in: round2(inn), out: round2(out) });
    if (bal < low.balance) low = { date: d, balance: bal };
  }
  // What the line is made of, for the "What's included" list
  const sumKind = (...kinds) => round2(events.filter((e) => kinds.includes(e.kind) && e.date <= end).reduce((s, e) => s + e.amount, 0));
  const parts = {
    billed: sumKind('invoice'),
    booked: sumKind('job'),
    otherIncome: round2(dailyOtherIncome * days),
    everyday: -round2((dailyVariable + dailyLabor) * days),
    missingCard: -round2(dailyMissingCard * days),
    bills: sumKind('bill'),
    transfers: -round2(dailyTransfers * days),
    taxes: sumKind('tax'),
  };
  // Without a real starting balance the line only shows the CHANGE in cash, so a
  // "below your alert" warning would be meaningless.
  const firstBelow = hasBalance ? series.find((p) => p.balance < threshold) : null;
  return {
    today,
    days,
    hasBalance,
    startingCash,
    cardsOwed: round2(cardAccounts.reduce((s, a) => s + a.balance, 0)),
    endingCash: bal,
    expectedIn: round2(totalIn),
    expectedOut: round2(totalOut),
    dailyVariable,
    dailyLabor,
    dailyMissingCard,
    parts,
    notCounted,
    includeTaxes,
    includeTransfers,
    lowPoint: low,
    threshold,
    alert: firstBelow ? { date: firstBelow.date, balance: firstBelow.balance } : null,
    series,
    upcoming: events.filter((e) => e.date <= addDays(today, 21)).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 25)
      .map((e) => ({ ...e, amount: round2(e.amount) })),
  };
}

// =====================================================================
// 3) Trends & comparisons
// =====================================================================
function monthAdd(m, n) {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
}

function trendsDetail(month = businessDate().slice(0, 7)) {
  const cats = categoryInfo();
  const txns = postedBusiness();
  const months = [];
  for (let i = 12; i >= 0; i--) months.push(monthAdd(month, -i));
  const agg = (m) => {
    const rows = txns.filter((t) => t.date.startsWith(m));
    const inc = -rows.filter((t) => (cats[t.category] || {}).kind === 'income').reduce((s, t) => s + t.amount, 0);
    const exp = rows.filter((t) => (cats[t.category] || {}).kind === 'expense').reduce((s, t) => s + t.amount, 0);
    const byCat = {};
    rows.filter((t) => (cats[t.category] || {}).kind === 'expense').forEach((t) => { byCat[t.category] = (byCat[t.category] || 0) + t.amount; });
    return { month: m, income: round2(inc), expenses: round2(exp), profit: round2(inc - exp), marginPct: inc > 0 ? round2(((inc - exp) / inc) * 100) : null, byCat };
  };
  const series = months.map(agg);
  const cur = series[series.length - 1];
  const prev = series[series.length - 2];
  const lastYear = series[0];
  const change = (a, b) => (b ? round2(((a - b) / Math.abs(b)) * 100) : null);
  const compare = (other) => other && {
    month: other.month,
    income: other.income, expenses: other.expenses, profit: other.profit,
    incomeChangePct: change(cur.income, other.income),
    expensesChangePct: change(cur.expenses, other.expenses),
    profitChangePct: change(cur.profit, other.profit),
  };

  // Category trends: this month vs. the average of the 3 months before it, plus a
  // 6-month mini history for each category that had spending.
  const catKeys = new Set();
  series.slice(-6).forEach((s) => Object.keys(s.byCat).forEach((k) => catKeys.add(k)));
  const categories = [...catKeys].map((k) => {
    const hist = series.slice(-6).map((s) => round2(s.byCat[k] || 0));
    const prior3 = series.slice(-4, -1).map((s) => s.byCat[k] || 0);
    const avg3 = prior3.reduce((a, b) => a + b, 0) / 3;
    return {
      key: k,
      label: (cats[k] || {}).label || k,
      thisMonth: round2(cur.byCat[k] || 0),
      avg3: round2(avg3),
      changePct: avg3 > 0 ? round2((((cur.byCat[k] || 0) - avg3) / avg3) * 100) : null,
      history: hist,
    };
  }).sort((a, b) => b.thisMonth - a.thisMonth || b.avg3 - a.avg3);

  const ytdMonths = series.filter((s) => s.month.slice(0, 4) === month.slice(0, 4) && s.month <= month);
  const lyMonths = series.filter((s) => s.month.slice(0, 4) === String(Number(month.slice(0, 4)) - 1) && s.month.slice(5) <= month.slice(5));
  const sum = (arr, k) => round2(arr.reduce((s, x) => s + x[k], 0));
  return {
    month,
    series: series.map(({ byCat, ...rest }) => rest),
    current: { income: cur.income, expenses: cur.expenses, profit: cur.profit, marginPct: cur.marginPct },
    vsLastMonth: compare(prev),
    vsLastYear: lastYear && (lastYear.income || lastYear.expenses) ? compare(lastYear) : null,
    ytd: { income: sum(ytdMonths, 'income'), expenses: sum(ytdMonths, 'expenses'), profit: sum(ytdMonths, 'profit') },
    lastYtd: lyMonths.length && (sum(lyMonths, 'income') || sum(lyMonths, 'expenses'))
      ? { income: sum(lyMonths, 'income'), expenses: sum(lyMonths, 'expenses'), profit: sum(lyMonths, 'profit') } : null,
    categories,
  };
}

// =====================================================================
// 4) Job profitability
// =====================================================================
// Revenue per job comes from its invoice (or its line on a monthly combined invoice),
// falling back to the price the app would charge. Job costs:
//   - technician labor: that technician's timesheet pay for the day, split across the
//     jobs they completed that day (so a 4-job day's pay is shared 4 ways)
//   - supplies / chemicals / repairs-equipment / vehicle spending from the bank,
//     spread evenly across all completed jobs in the period
// It's an estimate — clearly labelled as such in the UI.
const DIRECT_COST_CATS = ['supplies', 'repairs', 'vehicle'];

function profitability({ from, to } = {}) {
  const today = businessDate();
  to = to || today;
  from = from || `${to.slice(0, 7)}-01`;
  const customers = Object.fromEntries(store.getAll('customers').map((c) => [c.id, c]));
  const techs = Object.fromEntries(store.getAll('technicians').map((t) => [t.id, t]));
  const owners = Object.fromEntries(store.getAll('owners').map((o) => [o.id, o]));
  const jobs = store.getAll('appointments').filter((a) => a.status === 'completed' && a.date >= from && a.date <= to);

  // Revenue lookup
  const revByAppt = {};
  store.getAll('invoices').forEach((inv) => {
    if (inv.status === 'cancelled' || inv.status === 'void') return;
    if (inv.appointmentId && !(Array.isArray(inv.lineItems) && inv.lineItems.length)) revByAppt[inv.appointmentId] = Number(inv.amount) || 0;
    (inv.lineItems || []).forEach((li) => { if (li.appointmentId) revByAppt[li.appointmentId] = Number(li.amount) || 0; });
  });

  // Labor: timesheet pay per tech per day, shared across that tech's completed jobs that day
  const days = summarizeByDay(store.getAll('timeEntries').filter((e) => e.date >= from && e.date <= to), (id) => techs[id]);
  const payByTechDay = {};
  days.forEach((d) => { payByTechDay[`${d.technicianId}|${d.date}`] = (payByTechDay[`${d.technicianId}|${d.date}`] || 0) + d.pay; });
  const jobsByTechDay = {};
  jobs.forEach((j) => { const k = `${j.technicianId}|${j.date}`; jobsByTechDay[k] = (jobsByTechDay[k] || 0) + 1; });

  // Shared direct costs from the bank for the same period
  const directCosts = postedBusiness().filter((t) => t.date >= from && t.date <= to && t.amount > 0 && DIRECT_COST_CATS.includes(t.category));
  const directTotal = round2(directCosts.reduce((s, t) => s + t.amount, 0));
  const perJobDirect = jobs.length ? directTotal / jobs.length : 0;

  const rows = jobs.map((j) => {
    const revenue = round2(revByAppt[j.id] !== undefined ? revByAppt[j.id] : priceFor(j));
    const k = `${j.technicianId}|${j.date}`;
    const labor = round2(jobsByTechDay[k] ? (payByTechDay[k] || 0) / jobsByTechDay[k] : 0);
    const supplies = round2(perJobDirect);
    const profit = round2(revenue - labor - supplies);
    return { id: j.id, date: j.date, customerId: j.customerId, technicianId: j.technicianId, revenue, labor, supplies, profit,
      estimatedRevenue: revByAppt[j.id] === undefined };
  });

  const group = (keyFn, nameFn) => {
    const m = {};
    rows.forEach((r) => {
      const k = keyFn(r);
      if (!m[k]) m[k] = { key: k, name: nameFn(r), jobs: 0, revenue: 0, labor: 0, supplies: 0, profit: 0 };
      const g = m[k];
      g.jobs++; g.revenue += r.revenue; g.labor += r.labor; g.supplies += r.supplies; g.profit += r.profit;
    });
    return Object.values(m).map((g) => ({
      ...g, revenue: round2(g.revenue), labor: round2(g.labor), supplies: round2(g.supplies), profit: round2(g.profit),
      marginPct: g.revenue > 0 ? round2((g.profit / g.revenue) * 100) : null,
      perJob: g.jobs ? round2(g.profit / g.jobs) : 0,
    })).sort((a, b) => b.profit - a.profit);
  };

  const byHome = group((r) => r.customerId, (r) => (customers[r.customerId] || {}).name || 'Unknown home');
  const byTech = group((r) => r.technicianId || 0, (r) => (techs[r.technicianId] || {}).name || 'Unassigned');
  const byOwner = group((r) => (customers[r.customerId] || {}).ownerId || 0,
    (r) => { const o = owners[(customers[r.customerId] || {}).ownerId]; return o ? o.name : 'No owner'; });

  const tot = rows.reduce((t, r) => ({ revenue: t.revenue + r.revenue, labor: t.labor + r.labor, supplies: t.supplies + r.supplies, profit: t.profit + r.profit }),
    { revenue: 0, labor: 0, supplies: 0, profit: 0 });
  return {
    from, to,
    jobs: rows.length,
    totals: { revenue: round2(tot.revenue), labor: round2(tot.labor), supplies: round2(tot.supplies), profit: round2(tot.profit),
      marginPct: tot.revenue > 0 ? round2((tot.profit / tot.revenue) * 100) : null,
      perJob: rows.length ? round2(tot.profit / rows.length) : 0 },
    directTotal,
    estimatedRevenueJobs: rows.filter((r) => r.estimatedRevenue).length,
    byHome: byHome.slice(0, 50),
    byTech,
    byOwner: byOwner.filter((o) => o.key).slice(0, 30),
  };
}

module.exports = { detectRecurring, setRecurringDismissed, forecast, trendsDetail, profitability, _internal: { normalizeMerchant, median, addDays } };
