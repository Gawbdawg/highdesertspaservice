// Budget tab (Money → Budget): bank accounts via Plaid or CSV, transactions with
// tax categories, and monthly budgets. Server side: routes/budget.js + lib/budget.js.
// Relies on api(), money(), openModal() and closeModal() from app.js.
(function () {
  const B = {
    status: null,
    summary: null,
    txns: [],
    month: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7),
    thisMonth: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7),
    loading: false,
    view: 'dashboard',
    trends: [],
    tax: null,
    review: { count: 0, transactions: [] },
  };
  try { const v = localStorage.getItem('budgetView'); if (v) B.view = v; } catch (e) { /* private mode */ }

  const $ = (id) => document.getElementById(id);

  // Bank descriptions come from outside the app, so always escape them.
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function cat(key) {
    return (B.status.categories.find((c) => c.key === key)) || { key: 'uncategorized', label: 'Uncategorized', kind: 'none' };
  }

  function monthLabel(m) {
    const [y, mo] = m.split('-').map(Number);
    return new Date(y, mo - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }

  function shortDate(d) {
    const [y, m, day] = d.split('-').map(Number);
    return new Date(y, m - 1, day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function timeAgo(iso) {
    if (!iso) return 'never';
    const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 2) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 36) return `${hrs} hr ago`;
    return new Date(iso).toLocaleDateString();
  }

  function categoryOptions(selected) {
    const groups = [
      ['Money in', 'income'],
      ['Business expenses', 'expense'],
      ['Other', 'transfer'],
    ];
    let html = '';
    groups.forEach(([label, kind]) => {
      html += `<optgroup label="${label}">` + B.status.categories
        .filter((c) => c.kind === kind || (kind === 'transfer' && c.kind === 'none'))
        .map((c) => `<option value="${c.key}" ${c.key === selected ? 'selected' : ''}>${esc(c.label)}</option>`)
        .join('') + '</optgroup>';
    });
    return html;
  }

  // ---------- Loading ----------

  // Month drop-down: every month from the first bank transaction (at least the last 12)
  // through this month, newest first.
  function fillMonthSelect(firstMonth) {
    const sel = $('budgetMonth');
    const thisMonth = B.thisMonth;
    const step = (m, n) => { const [y, mo] = m.split('-').map(Number); const d = new Date(y, mo - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
    let oldest = step(thisMonth, -11);
    if (firstMonth && firstMonth < oldest) oldest = firstMonth;
    if (B.month < oldest) oldest = B.month;
    const months = [];
    for (let m = thisMonth; m >= oldest && months.length < 240; m = step(m, -1)) months.push(m);
    if (B.month > thisMonth) months.unshift(B.month);
    sel.innerHTML = months.map((m) => `<option value="${m}" ${m === B.month ? 'selected' : ''}>${esc(monthLabel(m))}</option>`).join('');
    sel.value = B.month;
  }

  async function loadBudgetTab() {
    if (!$('budgetMonth').options.length) fillMonthSelect(null);
    B.month = $('budgetMonth').value || B.month;
    try {
      const [status, summary, trends, tax, review] = await Promise.all([
        api('/api/budget/status'),
        api('/api/budget/summary?month=' + encodeURIComponent(B.month)),
        api('/api/budget/trends?months=12&month=' + encodeURIComponent(B.month)),
        api('/api/budget/tax?year=' + encodeURIComponent(B.month.slice(0, 4))),
        api('/api/budget/review'),
      ]);
      Object.assign(B, { status, summary, trends, tax, review });
      fillMonthSelect(status.firstMonth);
    } catch (e) {
      $('budgetPL').innerHTML = `<div class="empty-state">Could not load the budget: ${esc(e.message)}</div>`;
      return;
    }
    fillCategoryFilter();
    renderSetupNotice();
    renderDashboard();
    renderReview();
    renderTaxes();
    showView(B.view);
    await loadTransactions();
  }
  window.loadBudgetTab = loadBudgetTab;

  const VIEWS = ['dashboard', 'review', 'transactions', 'forecast', 'recurring', 'trends', 'profit', 'taxes'];
  function showView(view) {
    if (!VIEWS.includes(view)) view = 'dashboard';
    B.view = view;
    try { localStorage.setItem('budgetView', view); } catch (e) { /* ignore */ }
    document.querySelectorAll('[data-budget-view]').forEach((b) => {
      const on = b.dataset.budgetView === view;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    VIEWS.forEach((v) => { $('budgetView-' + v).hidden = v !== view; });
    // The four analysis views load on demand (public/budget-insights.js).
    if (window.loadBudgetInsight) window.loadBudgetInsight(view, B.month);
  }

  async function loadTransactions() {
    const params = new URLSearchParams({ month: B.month });
    const use = $('budgetFilterUse').value;
    const category = $('budgetFilterCategory').value;
    const q = $('budgetSearch').value.trim();
    if (use) params.set('use', use);
    if (category) params.set('category', category);
    if (q) params.set('q', q);
    try {
      const res = await api('/api/budget/transactions?' + params.toString());
      B.txns = res.transactions;
      renderTransactions(res.total);
    } catch (e) {
      document.querySelector('#budgetTable tbody').innerHTML = `<tr><td colspan="6" class="empty-state">Could not load transactions: ${esc(e.message)}</td></tr>`;
    }
  }

  async function refreshSummary() {
    const [summary, trends, tax, review] = await Promise.all([
      api('/api/budget/summary?month=' + encodeURIComponent(B.month)),
      api('/api/budget/trends?months=12&month=' + encodeURIComponent(B.month)),
      api('/api/budget/tax?year=' + encodeURIComponent(B.month.slice(0, 4))),
      api('/api/budget/review'),
    ]);
    Object.assign(B, { summary, trends, tax });
    B.review.count = review.count;
    renderDashboard();
    renderReviewBadge();
    renderTaxes();
  }

  // ---------- Rendering ----------

  function fillCategoryFilter() {
    const sel = $('budgetFilterCategory');
    const current = sel.value;
    sel.innerHTML = '<option value="">All categories</option>' + categoryOptions(current);
    sel.value = current;
  }

  function renderSetupNotice() {
    const s = B.status;
    let html = '';
    if (!s.plaidConfigured) {
      html = `<div class="budget-notice">
        <strong>Bank connections aren’t switched on yet.</strong>
        You can still import a CSV statement from your bank. To connect banks directly, add
        <code>PLAID_CLIENT_ID</code>, <code>PLAID_SECRET</code>, <code>PLAID_ENV</code> and <code>BANK_TOKEN_KEY</code> on Render.
      </div>`;
    } else if (!s.tokenKeyConfigured) {
      html = `<div class="budget-notice"><strong>One more setting needed:</strong> add <code>BANK_TOKEN_KEY</code> (a long random password) on Render so bank access can be stored encrypted.</div>`;
    } else if (s.plaidEnv === 'sandbox') {
      html = `<div class="budget-notice budget-notice-test"><strong>Test mode.</strong> “Connect a bank” shows Plaid’s pretend banks — sign in with <code>user_good</code> / <code>pass_good</code>. Switch <code>PLAID_ENV</code> to <code>production</code> for real banks.</div>`;
    }
    const broken = s.connections.filter((c) => c.status !== 'ok');
    broken.forEach((c) => {
      html += `<div class="budget-notice budget-notice-warn">
        <strong>${esc(c.institutionName)}</strong> ${c.status === 'needs_reconnect' ? 'needs you to sign in again' : 'couldn’t sync'}${c.lastError ? `: ${esc(c.lastError)}` : ''}.
        <button class="btn small" data-budget-reconnect="${c.id}">Reconnect</button>
      </div>`;
    });
    const gap = B.summary && B.summary.missingCards;
    if (gap) {
      html += `<div class="budget-notice budget-notice-warn">
        <span><strong>Card purchases are missing for ${esc(gap.year)}.</strong> There ${gap.firstDate === gap.lastDate ? 'is a card payment' : 'are card payments'} totaling ${money(gap.total)} (${esc(longDate(gap.firstDate))}${gap.firstDate === gap.lastDate ? '' : ` to ${esc(longDate(gap.lastDate))}`})${gap.cards.length ? ` for ${esc(gap.cards.join(' and '))}` : ''} with no matching purchases, so profit and taxes look too high.</span>
        <button class="btn small" data-budget-open-import>Import card statement</button>
      </div>`;
    }
    $('budgetSetupNotice').innerHTML = html;
    $('budgetConnectBtn').disabled = !(s.plaidConfigured && s.tokenKeyConfigured);
    $('budgetConnectBtn').title = $('budgetConnectBtn').disabled ? 'Bank connections need to be set up on the server first' : '';
    $('budgetSyncBtn').style.display = s.connections.length ? '' : 'none';
  }

  // ---------- Dashboard ----------

  const signed = (n) => (n < 0 ? '−' : '') + money(Math.abs(n));
  const shortMoney = (n) => {
    const a = Math.abs(n);
    const t = a >= 1000 ? '$' + (a / 1000).toFixed(a >= 10000 ? 0 : 1) + 'k' : '$' + Math.round(a);
    return (n < 0 ? '−' : '') + t;
  };

  function renderDashboard() {
    renderPL();
    renderTaxMini();
    renderTrendChart();
    renderDonut();
    renderBars();
    renderAccounts();
    renderReviewBadge();
  }

  function renderPL() {
    const s = B.summary;
    const max = Math.max(s.moneyIn, s.moneyOut, 1);
    $('budgetPL').innerHTML = `
      <div class="budget-card-head"><h3 class="surface-subheading">Profit &amp; loss · ${esc(monthLabel(s.month))}</h3></div>
      <div class="budget-pl-profit ${s.net < 0 ? 'neg' : ''}">${signed(s.net)}<span>${s.net < 0 ? 'loss' : 'profit'}</span></div>
      <div class="budget-pl-row"><span>Income</span><b class="budget-in">${money(s.moneyIn)}</b></div>
      <div class="budget-pl-bar"><i class="in" style="width:${(s.moneyIn / max * 100).toFixed(1)}%"></i></div>
      <div class="budget-pl-row"><span>Business expenses</span><b>${money(s.moneyOut)}</b></div>
      <div class="budget-pl-bar"><i class="out" style="width:${(s.moneyOut / max * 100).toFixed(1)}%"></i></div>
      <div class="budget-pl-foot">
        <span>${esc(s.ytd.year)} so far: <b>${signed(s.ytd.net)}</b> profit</span>
        ${s.reviewCount ? `<button class="budget-linkbtn" data-goto-view="review">${s.reviewCount} to review →</button>` : '<span class="budget-ok">✓ All reviewed</span>'}
      </div>
      ${s.uncategorizedCount ? `<div class="budget-pl-note">${money(s.uncategorizedAmount)} in ${s.uncategorizedCount} uncategorized transaction${s.uncategorizedCount === 1 ? '' : 's'} isn’t counted yet.</div>` : ''}`;
  }

  // Only say "behind" once we know what's been paid; until then, ask.
  function taxStatus(t) {
    if (!t.paidEntered) return `<div class="budget-taxmini-warn">Add what you’ve paid for ${esc(t.year)}${t.assumptions.stateRatePct ? '' : ' and your state tax rate'} to see if you’re on track.</div>`;
    return (t.behindBy > 0 ? `<div class="budget-taxmini-warn">About ${money(t.behindBy)} behind on payments so far</div>` : '')
      + (t.assumptions.stateRatePct ? '' : '<div class="budget-taxmini-warn">State income tax isn’t included. Add your rate.</div>');
  }

  function renderTaxMini() {
    const t = B.tax && B.tax.estimate;
    if (!t) { $('budgetTaxMini').innerHTML = ''; return; }
    const next = t.nextDue;
    $('budgetTaxMini').innerHTML = `
      <div class="budget-card-head"><h3 class="surface-subheading">Estimated taxes · ${esc(t.year)}</h3></div>
      ${t.annualTotal > 0 ? `
        <div class="budget-taxmini-amt">${money(t.quarterlyPayment)}<span>per quarter</span></div>
        <div class="budget-taxmini-sub">${next ? `Next payment due <b>${esc(longDate(next.due))}</b> (Q${next.quarter})` : 'All four payments for this year are past due dates.'}</div>
        ${taxStatus(t)}
        <div class="budget-taxmini-sub">${money(t.annualTotal)} estimated for the year (${t.effectiveRatePct}% of projected profit)</div>`
        : '<div class="budget-taxmini-sub">No estimated tax yet — the business hasn’t shown a profit this year.</div>'}
      <button class="btn small" data-goto-view="taxes">See tax details</button>`;
  }

  function longDate(d) {
    const [y, m, day] = d.split('-').map(Number);
    return new Date(y, m - 1, day).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  // Grouped bars: money in (green) and out (brand colour) for the last 12 months.
  function renderTrendChart() {
    const rows = B.trends || [];
    const W = 640, H = 220, padL = 44, padB = 26, padT = 10;
    const max = Math.max(1, ...rows.map((r) => Math.max(r.moneyIn, r.moneyOut)));
    const step = niceStep(max);
    const top = Math.ceil(max / step) * step;
    const plotW = W - padL - 6, plotH = H - padB - padT;
    const slot = plotW / rows.length, bw = Math.max(4, Math.min(14, slot * 0.32));
    const y = (v) => padT + plotH - (Math.max(0, v) / top) * plotH;
    let grid = '';
    for (let v = 0; v <= top + 0.001; v += step) {
      grid += `<line x1="${padL}" x2="${W - 6}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${padL - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${shortMoney(v)}</text>`;
    }
    const bars = rows.map((r, i) => {
      const cx = padL + slot * i + slot / 2;
      const [yy, mm] = r.month.split('-').map(Number);
      const label = new Date(yy, mm - 1, 1).toLocaleDateString(undefined, { month: 'short' });
      const sel = r.month === B.month ? ' sel' : '';
      return `<g class="bar-group${sel}" data-month="${r.month}">
        <title>${esc(monthLabel(r.month))}: ${money(r.moneyIn)} in, ${money(r.moneyOut)} out, ${signed(r.profit)} profit</title>
        <rect class="hit" x="${cx - slot / 2}" y="${padT}" width="${slot}" height="${plotH}"/>
        <rect class="b-in" x="${cx - bw - 1}" y="${y(r.moneyIn)}" width="${bw}" height="${Math.max(0, padT + plotH - y(r.moneyIn))}" rx="2"/>
        <rect class="b-out" x="${cx + 1}" y="${y(r.moneyOut)}" width="${bw}" height="${Math.max(0, padT + plotH - y(r.moneyOut))}" rx="2"/>
        <text x="${cx}" y="${H - 8}" class="axis${sel}" text-anchor="middle">${label}</text>
      </g>`;
    }).join('');
    const any = rows.some((r) => r.moneyIn || r.moneyOut);
    $('budgetTrendChart').innerHTML = any
      ? `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Money in and out by month">${grid}${bars}</svg><p class="budget-chart-hint">Tap a month to view it.</p>`
      : '<div class="empty-state">Charts appear once transactions come in.</div>';
  }

  function niceStep(max) {
    const raw = max / 4;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  }

  const DONUT_COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];

  function renderDonut() {
    const cats = B.summary.categories.filter((c) => c.spent > 0).sort((a, b) => b.spent - a.spent);
    const total = cats.reduce((s, c) => s + c.spent, 0);
    if (!total) {
      $('budgetDonut').innerHTML = `<div class="empty-state">No business expenses in ${esc(monthLabel(B.month))}.</div>`;
      return;
    }
    // Top 5 categories, the rest grouped as "Everything else".
    const shown = cats.slice(0, 5);
    const rest = cats.slice(5).reduce((s, c) => s + c.spent, 0);
    const slices = shown.map((c, i) => ({ key: c.key, label: c.label, value: c.spent, color: DONUT_COLORS[i] }));
    if (rest > 0) slices.push({ key: '', label: 'Everything else', value: rest, color: DONUT_COLORS[5] });
    const R = 70, r = 46, C = 2 * Math.PI * ((R + r) / 2), sw = R - r;
    let offset = 0;
    const rings = slices.map((sl) => {
      const len = (sl.value / total) * C;
      const seg = `<circle cx="90" cy="90" r="${(R + r) / 2}" fill="none" stroke="${sl.color}" stroke-width="${sw}"
        stroke-dasharray="${Math.max(0, len - 1.5)} ${C}" stroke-dashoffset="${-offset}" transform="rotate(-90 90 90)"><title>${esc(sl.label)}: ${money(sl.value)}</title></circle>`;
      offset += len;
      return seg;
    }).join('');
    $('budgetDonut').innerHTML = `
      <svg viewBox="0 0 180 180" class="budget-donut" role="img" aria-label="Spending by category">
        ${rings}
        <text x="90" y="86" text-anchor="middle" class="donut-total">${shortMoney(total)}</text>
        <text x="90" y="104" text-anchor="middle" class="donut-label">spent</text>
      </svg>
      <ul class="budget-donut-legend">
        ${slices.map((sl) => `<li>${sl.key ? `<button class="budget-linkbtn plain" data-budget-cat="${sl.key}">` : '<span>'}
          <i style="background:${sl.color}"></i>${esc(sl.label)}<b>${money(sl.value)}</b><em>${Math.round(sl.value / total * 100)}%</em>${sl.key ? '</button>' : '</span>'}</li>`).join('')}
      </ul>`;
  }

  function renderReviewBadge() {
    const n = B.review.count;
    const badge = $('budgetReviewBadge');
    badge.hidden = !n;
    badge.textContent = n > 99 ? '99+' : String(n);
  }

  // ---------- Review inbox ----------

  // ---- Review by store: one decision per store for big backlogs ----
  function reviewMode() {
    if (B.reviewMode) return B.reviewMode;
    return B.review.count > 30 ? 'store' : 'one';
  }

  async function renderReviewByStore() {
    const box = $('budgetReviewList');
    box.innerHTML = '<div class="empty-state">Grouping by store…</div>';
    let g;
    try { g = await api('/api/budget/review/groups'); } catch (e) { box.innerHTML = `<div class="empty-state">Could not load: ${esc(e.message)}</div>`; return; }
    $('budgetReviewModeHint').textContent = `${g.transactions} transactions from ${g.stores} store${g.stores === 1 ? '' : 's'} · one tap sorts every charge from a store and remembers it`;
    if (!g.groups.length) { renderReviewOneByOne(); return; }
    box.innerHTML = g.groups.map((s) => {
      const withYear = (d) => { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); };
      const sameYear = s.firstDate.slice(0, 4) === s.lastDate.slice(0, 4);
      const range = s.firstDate === s.lastDate ? withYear(s.firstDate)
        : sameYear ? `${shortDate(s.firstDate)} – ${withYear(s.lastDate)}` : `${withYear(s.firstDate)} – ${withYear(s.lastDate)}`;
      const total = [s.moneyOut ? money(s.moneyOut) + ' out' : '', s.moneyIn ? '+' + money(s.moneyIn) + ' in' : ''].filter(Boolean).join(' · ');
      return `<div class="budget-rcard budget-store" data-store="${esc(s.key)}">
        <div class="budget-rcard-main">
          <div class="budget-store-count"><b>${s.count}</b><small>charge${s.count === 1 ? '' : 's'}</small></div>
          <div class="budget-rcard-desc">
            <div class="budget-desc-main">${esc(s.name)}</div>
            <div class="budget-desc-sub">${esc(range)}${(() => { const d = s.sample.map((x) => x.description).filter((v, i, a) => v && v !== s.name && a.indexOf(v) === i).slice(0, 2).join(' / '); return d ? ' · ' + esc(d) : ''; })()}</div>
          </div>
          <div class="budget-rcard-amt ${s.moneyIn > s.moneyOut ? 'budget-in' : ''}">${esc(total)}</div>
        </div>
        <div class="budget-rcard-actions">
          <select class="budget-cat-select" data-store-cat aria-label="Category for all ${esc(s.name)} charges">${categoryOptions(s.category)}</select>
          <div class="budget-rcard-btns">
            ${s.kind === 'transfer'
              ? '<button class="btn budget-big" data-store-use="business">Confirm transfers</button>'
              : '<button class="btn budget-big biz" data-store-use="business">All business</button><button class="btn budget-big pers" data-store-use="personal">All personal</button>'}
          </div>
        </div>
      </div>`;
    }).join('');
  }

  // Business spending only counts once it has a category, so ask for one.
  function needsCategory(category, use, select) {
    if (category !== 'uncategorized' || use === 'personal') return false;
    alert('Pick a category first. Business charges aren’t counted until they have one.');
    select.focus();
    return true;
  }

  async function applyStore(card, use) {
    const key = card.dataset.store;
    const category = card.querySelector('[data-store-cat]').value;
    if (needsCategory(category, use, card.querySelector('[data-store-cat]'))) return;
    card.classList.add('leaving');
    try {
      await api('/api/budget/review/group', { method: 'POST', body: JSON.stringify({ key, category, use, remember: true }) });
      B.review = await api('/api/budget/review');
      setTimeout(() => card.remove(), 180);
      renderReviewBadge();
      $('budgetReviewTitle').textContent = B.review.count ? `${B.review.count} transaction${B.review.count === 1 ? '' : 's'} to review` : 'You’re all caught up';
      const left = document.querySelectorAll('[data-store]:not(.leaving)').length;
      $('budgetReviewModeHint').textContent = `${B.review.count} transactions from ${left} store${left === 1 ? '' : 's'} left · one tap sorts every charge from a store and remembers it`;
      if (!B.review.count) renderReview();
      refreshSummary().catch(() => {});
      loadTransactions();
    } catch (err) {
      card.classList.remove('leaving');
      alert('Could not save: ' + err.message);
    }
  }

  function renderReview() {
    renderReviewBadge();
    const modes = $('budgetReviewModes');
    modes.hidden = B.review.count < 2;
    const mode = reviewMode();
    document.querySelectorAll('[data-review-mode]').forEach((b) => b.classList.toggle('on', b.dataset.reviewMode === mode));
    $('budgetReviewModeHint').textContent = '';
    if (mode === 'store' && B.review.count) {
      $('budgetReviewTitle').textContent = `${B.review.count} transactions to review`;
      $('budgetAcceptAllBtn').hidden = true;
      renderReviewByStore();
      return;
    }
    renderReviewOneByOne();
  }

  function renderReviewOneByOne() {
    const list = B.review.transactions;
    const accounts = Object.fromEntries(B.status.accounts.map((a) => [a.id, a]));
    $('budgetReviewTitle').textContent = list.length
      ? `${B.review.count} transaction${B.review.count === 1 ? '' : 's'} to review`
      : 'You’re all caught up';
    $('budgetAcceptAllBtn').hidden = list.length < 2;
    if (!list.length) {
      $('budgetReviewList').innerHTML = `<div class="budget-allclear"><div class="budget-allclear-icon">✓</div>
        <div>New bank transactions will show up here to confirm.</div></div>`;
      return;
    }
    $('budgetReviewList').innerHTML = list.map((t) => {
      const a = accounts[t.accountId];
      const isIn = t.amount < 0;
      const c = cat(t.category);
      return `<div class="budget-rcard" data-review-id="${t.id}">
        <div class="budget-rcard-main">
          <div class="budget-rcard-date">${shortDate(t.date)}</div>
          <div class="budget-rcard-desc">
            <div class="budget-desc-main">${esc(t.merchant || t.description)}</div>
            <div class="budget-desc-sub">${a ? esc(a.name) + (a.mask ? ` ••${esc(a.mask)}` : '') : ''}${t.merchant && t.description && t.merchant !== t.description ? ' · ' + esc(t.description) : ''}</div>
          </div>
          <div class="budget-rcard-amt ${isIn ? 'budget-in' : ''}">${isIn ? '+' : ''}${money(Math.abs(t.amount))}</div>
        </div>
        <div class="budget-rcard-actions">
          <select class="budget-cat-select" data-review-cat="${t.id}" aria-label="Category">${categoryOptions(t.category || 'uncategorized')}</select>
          <label class="budget-rcard-remember"><input type="checkbox" data-review-remember="${t.id}" /> Always for this store</label>
          <div class="budget-rcard-btns">
            ${c.kind === 'transfer'
              ? `<button class="btn budget-big" data-review-use="business" data-id="${t.id}">Confirm transfer</button>`
              : `<button class="btn budget-big biz" data-review-use="business" data-id="${t.id}">Business</button>
                 <button class="btn budget-big pers" data-review-use="personal" data-id="${t.id}">Personal</button>`}
          </div>
        </div>
      </div>`;
    }).join('') + (B.review.count > list.length ? `<p class="portal-hint">Showing the newest ${list.length} of ${B.review.count}.</p>` : '');
  }

  async function confirmReview(id, use) {
    const card = document.querySelector(`[data-review-id="${id}"]`);
    const category = document.querySelector(`[data-review-cat="${id}"]`).value;
    const remember = document.querySelector(`[data-review-remember="${id}"]`).checked;
    if (needsCategory(category, use, document.querySelector(`[data-review-cat="${id}"]`))) return;
    card.classList.add('leaving');
    try {
      const res = await api(`/api/budget/transactions/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ category, use, reviewed: true, remember }),
      });
      B.review.transactions = B.review.transactions.filter((t) => t.id !== id);
      B.review.count = Math.max(0, B.review.count - 1);
      if (remember && res.appliedToOthers) {
        const fresh = await api('/api/budget/review');
        B.review = fresh;
      }
      setTimeout(() => { renderReview(); }, 180);
      refreshSummary().catch(() => {});
      loadTransactions();
    } catch (err) {
      card.classList.remove('leaving');
      alert('Could not save: ' + err.message);
    }
  }

  // ---------- Taxes ----------

  function renderTaxes() {
    const t = B.tax.estimate;
    const st = B.tax.settings;
    const paid = (st.paidSoFar && st.paidSoFar[t.year]) || 0;
    $('budgetTaxes').innerHTML = `
      <div class="budget-dash-grid">
        <div class="budget-panel">
          <div class="budget-card-head"><h3 class="surface-subheading">Estimated tax for ${esc(t.year)}</h3></div>
          <div class="budget-taxmini-amt">${money(t.annualTotal)}<span>for the year</span></div>
          <div class="budget-taxmini-sub">Based on ${signed(t.ytdProfit)} business profit so far (${t.assumptions.monthsElapsed} month${t.assumptions.monthsElapsed === 1 ? '' : 's'}), projected to <b>${money(t.projectedProfit)}</b> for the full year.</div>
          <table class="budget-tax-table">
            <tr><td>Self-employment tax <small>Social Security &amp; Medicare</small></td><td>${money(t.selfEmploymentTax)}</td></tr>
            <tr><td>Federal income tax <small>from the business</small></td><td>${money(t.federalIncomeTax)}</td></tr>
            <tr><td>State income tax <small>${t.assumptions.stateRatePct ? `${t.assumptions.stateRatePct}% you entered` : 'add your rate below'}</small></td><td>${money(t.stateTax)}</td></tr>
            <tr class="total"><td>Total</td><td>${money(t.annualTotal)}</td></tr>
            <tr><td>Each quarterly payment</td><td><b>${money(t.quarterlyPayment)}</b></td></tr>
          </table>
        </div>
        <div class="budget-panel">
          <div class="budget-card-head"><h3 class="surface-subheading">Quarterly payments</h3></div>
          <ul class="budget-due-list">
            ${t.dueDates.map((d) => `<li class="${d.passed ? 'passed' : ''} ${t.nextDue && t.nextDue.quarter === d.quarter ? 'next' : ''}">
              <span class="q">Q${d.quarter}</span><span class="when">Due ${esc(longDate(d.due))}<small>covers ${esc(d.covers)}</small></span>
              <span class="amt">${money(t.quarterlyPayment)}</span></li>`).join('')}
          </ul>
          <div class="budget-taxmini-sub">Paid so far for ${esc(t.year)}: <b>${t.paidEntered ? money(t.paidSoFar) : 'not entered yet'}</b>${t.behindBy > 0 ? ` · <span class="budget-warn-text">about ${money(t.behindBy)} behind</span>` : ''}</div>
          <p class="portal-hint" style="margin:8px 0 0;">Pay federal estimates at <a href="https://www.irs.gov/payments" target="_blank" rel="noopener">irs.gov/payments</a>, then record what you paid below.</p>
        </div>
      </div>
      <div class="budget-panel">
        <div class="budget-card-head"><h3 class="surface-subheading">Your tax details</h3></div>
        <form id="budgetTaxForm" class="budget-tax-form">
          <label>Filing status
            <select name="filingStatus">
              <option value="single" ${st.filingStatus === 'single' ? 'selected' : ''}>Single</option>
              <option value="married" ${st.filingStatus === 'married' ? 'selected' : ''}>Married filing jointly</option>
              <option value="head" ${st.filingStatus === 'head' ? 'selected' : ''}>Head of household</option>
            </select>
          </label>
          <label>Other yearly income <small>e.g. a spouse’s or W-2 wages</small>
            <input type="number" name="otherIncome" min="0" step="any" inputmode="decimal" value="${st.otherIncome || ''}" placeholder="0" />
          </label>
          <label>State income tax rate <small>%, Oregon’s main bracket is 8.75%. Ask your accountant</small>
            <input type="number" name="stateRate" min="0" max="20" step="any" inputmode="decimal" value="${st.stateRate || ''}" placeholder="0" />
          </label>
          <label>Estimated tax paid for ${esc(t.year)} <small>federal + state so far</small>
            <input type="number" name="paidSoFar" min="0" step="any" inputmode="decimal" value="${t.paidEntered ? paid : ''}" placeholder="0" />
          </label>
          <div class="budget-tax-form-actions"><button class="btn primary" type="submit">Update estimate</button><span id="budgetTaxSaved" class="portal-hint" style="margin:0;"></span></div>
        </form>
        <p class="budget-disclaimer">This is a rough estimate to help you plan, not tax advice. It assumes a sole proprietor, the 2026 federal brackets and standard deduction, a 20% qualified-business-income deduction, and only the business transactions in this tab. Check the real numbers with your accountant.</p>
      </div>`;
    $('budgetTaxForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        B.tax = await api('/api/budget/tax', {
          method: 'PUT',
          body: JSON.stringify({
            year: B.tax.estimate.year,
            filingStatus: f.get('filingStatus'),
            otherIncome: Number(f.get('otherIncome') || 0),
            stateRate: Number(f.get('stateRate') || 0),
            paidSoFar: Number(f.get('paidSoFar') || 0),
          }),
        });
        renderTaxes();
        renderTaxMini();
        $('budgetTaxSaved').textContent = 'Saved.';
      } catch (err) {
        alert('Could not save: ' + err.message);
      }
    });
  }

  function renderBars() {
    const rows = B.summary.categories
      .filter((c) => c.budget > 0 || c.spent !== 0)
      .sort((a, b) => (b.budget > 0) - (a.budget > 0) || b.spent - a.spent);
    if (!rows.length) {
      $('budgetBars').innerHTML = `<div class="empty-state">No business spending in ${esc(monthLabel(B.month))} yet.${B.status.budgets.length ? '' : ' Click “Set budgets” to plan monthly limits.'}</div>`;
      return;
    }
    $('budgetBars').innerHTML = rows.map((c) => {
      const pct = c.budget > 0 ? Math.min(100, (Math.max(c.spent, 0) / c.budget) * 100) : 0;
      const over = c.budget > 0 && c.spent > c.budget;
      const near = !over && c.budget > 0 && c.spent >= c.budget * 0.85;
      return `<button class="budget-bar-row" data-budget-cat="${c.key}" title="Show these transactions">
        <div class="budget-bar-top">
          <span class="budget-bar-name">${esc(c.label)}</span>
          <span class="budget-bar-amt ${over ? 'over' : ''}">${money(c.spent)}${c.budget > 0 ? ` <span class="of">of ${money(c.budget)}</span>` : ''}</span>
        </div>
        ${c.budget > 0
          ? `<div class="budget-bar"><div class="budget-bar-fill ${over ? 'over' : near ? 'near' : ''}" style="width:${pct.toFixed(1)}%"></div></div>
             <div class="budget-bar-note ${over ? 'over' : ''}">${over ? `${money(c.spent - c.budget)} over` : `${money(c.budget - c.spent)} left`}</div>`
          : '<div class="budget-bar-note">No budget set</div>'}
      </button>`;
    }).join('');
  }

  function bizOnlyToggle(a) {
    const use = a.accountUse || (a.businessOnly ? 'business' : 'mixed');
    return `<label class="budget-bizonly" title="Is this account used for the business, personal spending, or both?">
      <select data-acct-use="${a.id}" aria-label="How ${esc(a.name)} is used">
        <option value="mixed" ${use === 'mixed' ? 'selected' : ''}>Mixed · ask me</option>
        <option value="business" ${use === 'business' ? 'selected' : ''}>All business</option>
        <option value="personal" ${use === 'personal' ? 'selected' : ''}>All personal</option>
      </select></label>`;
  }

  function renderAccounts() {
    const s = B.status;
    const byConn = {};
    s.accounts.forEach((a) => { (byConn[a.connectionId || 'none'] = byConn[a.connectionId || 'none'] || []).push(a); });
    let html = s.connections.map((c) => `
      <div class="budget-bank">
        <div class="budget-bank-head">
          <div><strong>${esc(c.institutionName)}</strong>
            <span class="budget-bank-sync ${c.status !== 'ok' ? 'bad' : ''}">${c.status === 'ok' ? `Synced ${timeAgo(c.lastSyncedAt)}` : c.status === 'needs_reconnect' ? 'Needs sign-in' : 'Sync error'}</span></div>
          <div>
            ${c.status !== 'ok' ? `<button class="btn small" data-budget-reconnect="${c.id}">Reconnect</button>` : ''}
            <button class="btn small danger" data-budget-disconnect="${c.id}">Disconnect</button>
          </div>
        </div>
        ${(byConn[c.id] || []).map((a) => `
          <div class="budget-acct">
            <span>${esc(a.name)}${a.mask ? ` <span class="mask">••${esc(a.mask)}</span>` : ''}${bizOnlyToggle(a)}</span>
            <span class="budget-acct-bal">${a.balance === null || a.balance === undefined ? '' : money(a.balance)}</span>
          </div>`).join('')}
      </div>`).join('');
    const loose = s.accounts.filter((a) => !a.connectionId);
    if (loose.length) {
      html += `<div class="budget-bank"><div class="budget-bank-head"><div><strong>Imported &amp; past accounts</strong></div></div>
        ${loose.map((a) => `<div class="budget-acct">
          <span>${esc(a.name)}${a.mask ? ` <span class="mask">••${esc(a.mask)}</span>` : ''} <span class="budget-acct-src">${a.source === 'csv' ? 'CSV' : 'disconnected'}</span>${bizOnlyToggle(a)}</span>
          <span><button class="btn small danger" data-budget-delete-acct="${a.id}">Remove</button></span>
        </div>`).join('')}</div>`;
    }
    $('budgetAccounts').innerHTML = html || `<div class="empty-state">No accounts yet. Connect your business bank or card, or import a CSV statement.</div>`;
  }

  function renderTransactions(total) {
    const accounts = Object.fromEntries(B.status.accounts.map((a) => [a.id, a]));
    const tbody = document.querySelector('#budgetTable tbody');
    if (!B.txns.length) {
      const filtered = $('budgetFilterUse').value || $('budgetFilterCategory').value || $('budgetSearch').value.trim();
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">${filtered ? 'No transactions match these filters.' : `No transactions in ${esc(monthLabel(B.month))}.`}</td></tr>`;
      $('budgetFootnote').textContent = '';
      return;
    }
    tbody.innerHTML = B.txns.map((t) => {
      const a = accounts[t.accountId];
      const isIn = t.amount < 0;
      const c = cat(t.category);
      return `<tr data-txn="${t.id}" class="${t.use === 'personal' ? 'is-personal' : ''} ${(t.category || 'uncategorized') === 'uncategorized' ? 'needs-review' : ''}">
        <td class="nowrap">${shortDate(t.date)}${t.pending ? ' <span class="badge draft">pending</span>' : ''}</td>
        <td class="budget-desc">
          <div class="budget-desc-main">${esc(t.merchant || t.description)}</div>
          ${t.merchant && t.description && t.merchant !== t.description ? `<div class="budget-desc-sub">${esc(t.description)}</div>` : ''}
          <div class="budget-remember" data-remember-for="${t.id}" hidden></div>
        </td>
        <td class="budget-acct-cell">${a ? esc(a.name) + (a.mask ? ` ••${esc(a.mask)}` : '') : ''}</td>
        <td><select class="budget-cat-select" data-txn-cat="${t.id}" aria-label="Category">${categoryOptions(t.category || 'uncategorized')}</select>
          ${t.categorySource === 'rule' ? '<div class="budget-auto">from your rule</div>' : ''}</td>
        <td><select class="budget-use-select" data-txn-use="${t.id}" aria-label="Business or personal" ${c.kind === 'transfer' ? 'disabled' : ''}>
          <option value="business" ${t.use !== 'personal' ? 'selected' : ''}>Business</option>
          <option value="personal" ${t.use === 'personal' ? 'selected' : ''}>Personal</option>
        </select></td>
        <td class="num ${isIn ? 'budget-in' : ''}">${isIn ? '+' : ''}${money(Math.abs(t.amount))}</td>
      </tr>`;
    }).join('');
    $('budgetFootnote').textContent = total > B.txns.length
      ? `Showing the newest ${B.txns.length} of ${total}. Use the filters to narrow it down.`
      : `${total} transaction${total === 1 ? '' : 's'}. Personal and transfer rows don’t count toward business totals.`;
  }

  // ---------- Editing transactions ----------

  async function saveTxn(id, changes, remember) {
    const res = await api(`/api/budget/transactions/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ ...changes, remember: !!remember }),
    });
    const idx = B.txns.findIndex((t) => t.id === id);
    if (idx >= 0) B.txns[idx] = res.transaction;
    return res;
  }

  function offerRemember(id) {
    const t = B.txns.find((x) => x.id === id);
    const box = document.querySelector(`[data-remember-for="${id}"]`);
    if (!t || !box) return;
    const name = t.merchant || t.description;
    box.hidden = false;
    box.innerHTML = `Always do this for “${esc(name.length > 40 ? name.slice(0, 40) + '…' : name)}”?
      <button class="btn small" data-remember-yes="${id}">Yes, remember</button>
      <button class="btn small" data-remember-no="${id}">No</button>`;
  }

  document.addEventListener('change', async (e) => {
    const acctSel = e.target.closest('[data-acct-use]');
    if (acctSel) {
      const use = acctSel.value;
      const a = B.status.accounts.find((x) => x.id === Number(acctSel.dataset.acctUse));
      const prev = (a && (a.accountUse || (a.businessOnly ? 'business' : 'mixed'))) || 'mixed';
      const name = a ? a.name : 'this account';
      const msg = use === 'business'
        ? `Treat “${name}” as a business account?\n\nEvery transaction from it (now and in future) will be Business, so you won’t be asked Business or Personal for it. You can still change any single transaction later.`
        : use === 'personal'
          ? `Treat “${name}” as a personal account?\n\nEvery transaction from it (now and in future) will be Personal: it won’t count toward business income, expenses, budgets or taxes, and won’t appear in Review. You can still change any single transaction later.`
          : `Set “${name}” back to Mixed?\n\nNew transactions from it will be asked Business or Personal again. Ones already sorted stay as they are.`;
      if (!confirm(msg)) { acctSel.value = prev; return; }
      acctSel.disabled = true;
      try {
        const res = await api(`/api/budget/accounts/${acctSel.dataset.acctUse}`, { method: 'PUT', body: JSON.stringify({ accountUse: use }) });
        await loadBudgetTab();
        if (use !== 'mixed') alert(`Done. ${res.marked} transaction${res.marked === 1 ? '' : 's'} marked ${use === 'business' ? 'Business' : 'Personal'}.` + (res.stillToCategorize ? `\n${res.stillToCategorize} still need a category and stay in Review.` : ''));
      } catch (err) {
        acctSel.value = prev;
        alert('Could not save: ' + err.message);
      } finally {
        acctSel.disabled = false;
      }
      return;
    }
    const reviewCat = e.target.closest('[data-review-cat]');
    if (reviewCat) {
      const id = Number(reviewCat.dataset.reviewCat);
      const t = B.review.transactions.find((x) => x.id === id);
      if (t) { t.category = reviewCat.value; }
      const btns = document.querySelector(`[data-review-id="${id}"] .budget-rcard-btns`);
      btns.innerHTML = cat(reviewCat.value).kind === 'transfer'
        ? `<button class="btn budget-big" data-review-use="business" data-id="${id}">Confirm transfer</button>`
        : `<button class="btn budget-big biz" data-review-use="business" data-id="${id}">Business</button>
           <button class="btn budget-big pers" data-review-use="personal" data-id="${id}">Personal</button>`;
      return;
    }
    const catSel = e.target.closest('[data-txn-cat]');
    const useSel = e.target.closest('[data-txn-use]');
    if (!catSel && !useSel) return;
    const id = Number((catSel || useSel).dataset[catSel ? 'txnCat' : 'txnUse']);
    const changes = catSel ? { category: catSel.value } : { use: useSel.value };
    if (catSel && cat(catSel.value).kind === 'transfer') changes.use = 'business';
    try {
      await saveTxn(id, changes, false);
      const row = document.querySelector(`tr[data-txn="${id}"]`);
      if (row) {
        const t = B.txns.find((x) => x.id === id);
        row.classList.toggle('is-personal', t.use === 'personal');
        row.classList.toggle('needs-review', (t.category || 'uncategorized') === 'uncategorized');
        const use = row.querySelector('[data-txn-use]');
        use.disabled = cat(t.category).kind === 'transfer';
        use.value = t.use;
        const auto = row.querySelector('.budget-auto');
        if (auto) auto.remove();
      }
      offerRemember(id);
      refreshSummary();
    } catch (err) {
      alert('Could not save: ' + err.message);
    }
  });

  document.addEventListener('click', async (e) => {
    const modeBtn = e.target.closest('[data-review-mode]');
    if (modeBtn) { B.reviewMode = modeBtn.dataset.reviewMode; renderReview(); return; }
    const storeBtn = e.target.closest('[data-store-use]');
    if (storeBtn) { applyStore(storeBtn.closest('[data-store]'), storeBtn.dataset.storeUse); return; }
    const viewBtn = e.target.closest('[data-budget-view]');
    if (viewBtn) { showView(viewBtn.dataset.budgetView); return; }
    const goto = e.target.closest('[data-goto-view]');
    if (goto) { showView(goto.dataset.gotoView); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    const monthBar = e.target.closest('#budgetTrendChart [data-month]');
    if (monthBar) {
      $('budgetMonth').value = monthBar.dataset.month;
      B.month = monthBar.dataset.month;
      loadBudgetTab();
      return;
    }
    const reviewBtn = e.target.closest('[data-review-use]');
    if (reviewBtn) { confirmReview(Number(reviewBtn.dataset.id), reviewBtn.dataset.reviewUse); return; }

    const yes = e.target.closest('[data-remember-yes]');
    const no = e.target.closest('[data-remember-no]');
    if (yes) {
      const id = Number(yes.dataset.rememberYes);
      const t = B.txns.find((x) => x.id === id);
      try {
        const res = await saveTxn(id, { category: t.category, use: t.use }, true);
        const box = document.querySelector(`[data-remember-for="${id}"]`);
        box.innerHTML = `Saved. ${res.appliedToOthers ? `Updated ${res.appliedToOthers} other transaction${res.appliedToOthers === 1 ? '' : 's'}, and` : 'Future'} transactions from here will be sorted the same way.`;
        if (res.appliedToOthers) { await loadTransactions(); refreshSummary(); }
      } catch (err) {
        alert('Could not save the rule: ' + err.message);
      }
    }
    if (no) {
      const box = document.querySelector(`[data-remember-for="${no.dataset.rememberNo}"]`);
      if (box) box.hidden = true;
    }

    const barRow = e.target.closest('[data-budget-cat]');
    if (barRow) {
      $('budgetFilterCategory').value = barRow.dataset.budgetCat;
      $('budgetFilterUse').value = 'business';
      showView('transactions');
      await loadTransactions();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    const reconnect = e.target.closest('[data-budget-reconnect]');
    if (reconnect) openPlaid(Number(reconnect.dataset.budgetReconnect));

    const disconnect = e.target.closest('[data-budget-disconnect]');
    if (disconnect) confirmDisconnect(Number(disconnect.dataset.budgetDisconnect));

    const delAcct = e.target.closest('[data-budget-delete-acct]');
    if (delAcct) {
      const a = B.status.accounts.find((x) => x.id === Number(delAcct.dataset.budgetDeleteAcct));
      if (a && confirm(`Remove “${a.name}” and all of its transactions? This can’t be undone.`)) {
        try {
          await api(`/api/budget/accounts/${a.id}`, { method: 'DELETE' });
          loadBudgetTab();
        } catch (err) {
          alert(err.message);
        }
      }
    }
  });

  // ---------- Plaid Link ----------

  let plaidScript = null;
  function loadPlaidScript() {
    if (window.Plaid) return Promise.resolve();
    if (!plaidScript) {
      plaidScript = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
        s.onload = resolve;
        s.onerror = () => { plaidScript = null; reject(new Error('Couldn’t load Plaid. Check your internet connection.')); };
        document.head.appendChild(s);
      });
    }
    return plaidScript;
  }

  async function openPlaid(reconnectId) {
    const btn = $('budgetConnectBtn');
    btn.disabled = true;
    try {
      const [{ linkToken }] = await Promise.all([
        api('/api/budget/link-token', { method: 'POST', body: JSON.stringify(reconnectId ? { connectionId: reconnectId } : {}) }),
        loadPlaidScript(),
      ]);
      const handler = window.Plaid.create({
        token: linkToken,
        onSuccess: async (publicToken, metadata) => {
          try {
            if (reconnectId) {
              await api(`/api/budget/connections/${reconnectId}/reconnected`, { method: 'POST' });
            } else {
              showWorking('Importing your transactions… this can take up to a minute the first time.');
              await api('/api/budget/connections', {
                method: 'POST',
                body: JSON.stringify({ publicToken, institutionName: metadata && metadata.institution ? metadata.institution.name : '' }),
              });
              closeModal();
            }
            loadBudgetTab();
          } catch (err) {
            closeModal();
            alert('The bank connected, but importing failed: ' + err.message);
            loadBudgetTab();
          }
        },
        onExit: (err) => {
          if (err && err.display_message) alert(err.display_message);
        },
      });
      handler.open();
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = !(B.status.plaidConfigured && B.status.tokenKeyConfigured);
    }
  }

  function showWorking(text) {
    openModal('Connecting your bank', `<p class="budget-working">${esc(text)}</p>`);
  }

  function confirmDisconnect(id) {
    const c = B.status.connections.find((x) => x.id === id);
    if (!c) return;
    openModal(`Disconnect ${c.institutionName}?`, `
      <p>The app will stop pulling new transactions from this bank.</p>
      <label class="budget-check"><input type="checkbox" id="budgetDelHistory" /> Also delete this bank’s transaction history from the Budget tab</label>
      <p class="portal-hint" style="margin:6px 0 14px;">Leave this unticked to keep the history for taxes.</p>
      <div class="modal-actions">
        <button class="btn" id="budgetDiscCancel">Cancel</button>
        <button class="btn danger" id="budgetDiscOk">Disconnect</button>
      </div>`);
    $('budgetDiscCancel').onclick = closeModal;
    $('budgetDiscOk').onclick = async () => {
      try {
        await api(`/api/budget/connections/${id}${$('budgetDelHistory').checked ? '?deleteTransactions=1' : ''}`, { method: 'DELETE' });
        closeModal();
        loadBudgetTab();
      } catch (err) {
        alert(err.message);
      }
    };
  }

  // ---------- Toolbar actions ----------

  $('budgetConnectBtn').addEventListener('click', () => openPlaid(null));

  $('budgetAcceptAllBtn').addEventListener('click', async () => {
    const ids = B.review.transactions.map((t) => t.id);
    if (!ids.length || !confirm(`Accept all ${ids.length} as shown (their current category and Business)?`)) return;
    try {
      await api('/api/budget/review/mark', { method: 'POST', body: JSON.stringify({ ids }) });
      B.review = await api('/api/budget/review');
      renderReview();
      refreshSummary().catch(() => {});
    } catch (err) {
      alert(err.message);
    }
  });

  $('budgetSyncBtn').addEventListener('click', async () => {
    const btn = $('budgetSyncBtn');
    btn.disabled = true;
    btn.textContent = 'Syncing…';
    try {
      const { results } = await api('/api/budget/sync', { method: 'POST' });
      const failed = results.filter((r) => !r.ok);
      if (failed.length) alert(failed.map((f) => f.error).join('\n'));
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sync banks';
      loadBudgetTab();
    }
  });

  $('budgetExportBtn').addEventListener('click', () => {
    const year = B.month.slice(0, 4);
    openModal('Tax export', `
      <p>Downloads every transaction for the year as a spreadsheet, with its category and the matching Schedule C line, for you or your accountant.</p>
      <label>Year <input type="number" id="budgetExportYear" value="${year}" min="2000" max="2100" /></label>
      <div class="modal-actions"><button class="btn primary" id="budgetExportGo">Download CSV</button></div>`);
    $('budgetExportGo').onclick = () => {
      window.location.href = '/api/budget/export.csv?year=' + encodeURIComponent($('budgetExportYear').value);
      closeModal();
    };
  });

  $('budgetEditBtn').addEventListener('click', () => {
    const current = Object.fromEntries(B.status.budgets.map((b) => [b.category, b.monthlyAmount]));
    const spent = Object.fromEntries(B.summary.categories.map((c) => [c.key, c.spent]));
    openModal('Monthly budgets', `
      <p class="portal-hint" style="margin:0 0 12px;">Set a monthly limit for the categories you want to watch. Leave others blank.</p>
      <div class="budget-edit-grid">
        ${B.status.categories.filter((c) => c.kind === 'expense').map((c) => `
          <label class="budget-edit-row"><span>${esc(c.label)}<small>${spent[c.key] ? `${money(spent[c.key])} this month` : ''}</small></span>
            <input type="number" min="0" step="any" inputmode="decimal" data-budget-input="${c.key}" value="${current[c.key] || ''}" placeholder="—" /></label>`).join('')}
      </div>
      <div class="modal-actions"><button class="btn" id="budgetEditCancel">Cancel</button><button class="btn primary" id="budgetEditSave">Save budgets</button></div>`, true);
    $('budgetEditCancel').onclick = closeModal;
    $('budgetEditSave').onclick = async () => {
      const budgets = [...document.querySelectorAll('[data-budget-input]')].map((i) => ({ category: i.dataset.budgetInput, monthlyAmount: Number(i.value || 0) }));
      try {
        await api('/api/budget/budgets', { method: 'PUT', body: JSON.stringify({ budgets }) });
        closeModal();
        loadBudgetTab();
      } catch (err) {
        alert(err.message);
      }
    };
  });

  $('budgetSetupNotice').addEventListener('click', (e) => {
    if (e.target.closest('[data-budget-open-import]')) $('budgetImportBtn').click();
  });

  $('budgetImportBtn').addEventListener('click', () => {
    openModal('Import a bank statement', `
      <p class="portal-hint" style="margin:0 0 12px;">In your bank’s website, download your transactions as a <strong>CSV</strong> file, then choose it here. Transactions that are already here, from an earlier import or from your connected bank, are skipped.</p>
      <label>CSV file <input type="file" id="budgetCsvFile" accept=".csv,text/csv" /></label>
      <label>Which account is this?
        <select id="budgetCsvAccount">
          <option value="">A new account…</option>
          ${B.status.accounts.map((a) => `<option value="${a.id}">${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ''}</option>`).join('')}
        </select>
      </label>
      <label id="budgetCsvNewWrap">Name it <input type="text" id="budgetCsvNewName" placeholder="e.g. Business checking" /></label>
      <label class="budget-check" id="budgetCsvCardWrap"><input type="checkbox" id="budgetCsvCard" /> This is a credit card</label>
      <label class="budget-check"><input type="checkbox" id="budgetCsvNeg" checked /> Purchases show as negative numbers in this file (most banks)</label>
      <div id="budgetCsvResult" class="portal-hint" style="margin:10px 0 0;"></div>
      <div class="modal-actions"><button class="btn" id="budgetCsvCancel">Cancel</button><button class="btn primary" id="budgetCsvGo">Import</button></div>`);
    $('budgetCsvAccount').onchange = () => { ['budgetCsvNewWrap', 'budgetCsvCardWrap'].forEach((id) => { $(id).style.display = $('budgetCsvAccount').value ? 'none' : ''; }); };
    $('budgetCsvCancel').onclick = closeModal;
    $('budgetCsvGo').onclick = async () => {
      const file = $('budgetCsvFile').files[0];
      if (!file) { $('budgetCsvResult').textContent = 'Choose a CSV file first.'; return; }
      if (file.size > 5 * 1024 * 1024) { $('budgetCsvResult').textContent = 'That file is too big (5 MB max).'; return; }
      const btn = $('budgetCsvGo');
      btn.disabled = true;
      try {
        const res = await api('/api/budget/import-csv', {
          method: 'POST',
          body: JSON.stringify({
            csvText: await file.text(),
            accountId: $('budgetCsvAccount').value || null,
            newAccountName: $('budgetCsvNewName').value,
            newAccountIsCard: $('budgetCsvCard').checked,
            moneyOutIsNegative: $('budgetCsvNeg').checked,
          }),
        });
        $('budgetCsvResult').textContent = `Imported ${res.added} transaction${res.added === 1 ? '' : 's'}`
          + (res.duplicates ? `, skipped ${res.duplicates} already here` : '')
          + (res.skipped ? `, ${res.skipped} row${res.skipped === 1 ? '' : 's'} couldn’t be read` : '') + '.'
          + (res.cardPayments ? ` ${res.cardPayments} card payment${res.cardPayments === 1 ? '' : 's'} left out of income and spending.` : '');
        btn.textContent = 'Done';
        btn.disabled = false;
        btn.onclick = () => { closeModal(); loadBudgetTab(); };
      } catch (err) {
        $('budgetCsvResult').textContent = err.message;
        btn.disabled = false;
      }
    };
  });

  $('budgetMonth').addEventListener('change', () => {
    B.month = $('budgetMonth').value || B.month;
    loadBudgetTab();
  });
  $('budgetFilterUse').addEventListener('change', loadTransactions);
  $('budgetFilterCategory').addEventListener('change', loadTransactions);
  let searchTimer = null;
  $('budgetSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadTransactions, 250);
  });
})();
