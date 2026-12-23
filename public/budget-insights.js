// Budget → Forecast / Recurring / Trends / Job profit views.
// Server side: lib/budgetInsights.js via routes/budget.js. Uses api() from app.js.
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const usd = (n, cents = false) => {
    const v = Number(n || 0);
    const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
    return (v < 0 ? '−$' : '$') + s;
  };
  const short = (n) => {
    const a = Math.abs(n);
    const t = a >= 1000 ? '$' + (a / 1000).toFixed(a >= 10000 ? 0 : 1) + 'k' : '$' + Math.round(a);
    return (n < 0 ? '−' : '') + t;
  };
  const pct = (p) => (p === null || p === undefined ? '—' : `${p > 0 ? '+' : ''}${Math.round(p)}%`);
  const dateLabel = (d, opts = { month: 'short', day: 'numeric' }) => {
    const [y, m, dd] = d.split('-').map(Number);
    return new Date(y, m - 1, dd).toLocaleDateString(undefined, opts);
  };
  const monthLabel = (m, opts = { month: 'short' }) => {
    const [y, mo] = m.split('-').map(Number);
    return new Date(y, mo - 1, 1).toLocaleDateString(undefined, opts);
  };
  const niceStep = (max) => {
    const raw = Math.max(1, max) / 4;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  };
  const kpi = (label, value, sub, cls = '') => `
    <div class="bi-kpi ${cls}"><div class="stat-label">${label}</div><div class="bi-kpi-v">${value}</div>${sub ? `<div class="bi-kpi-s">${sub}</div>` : ''}</div>`;
  const loading = (el) => { $(el).innerHTML = '<div class="empty-state">Crunching the numbers…</div>'; };
  const failed = (el, e) => { $(el).innerHTML = `<div class="empty-state">Couldn’t load this view: ${esc(e.message)}</div>`; };

  const state = { forecastDays: 60, profitPeriod: 'month', cache: {} };

  window.loadBudgetInsight = function (view, month) {
    if (view === 'forecast') loadForecast();
    if (view === 'recurring') loadRecurring();
    if (view === 'trends') loadTrends(month);
    if (view === 'profit') loadProfit();
  };

  // =================== FORECAST ===================
  async function loadForecast() {
    loading('biForecast');
    try {
      const f = await api('/api/budget/forecast?days=' + state.forecastDays);
      renderForecast(f);
    } catch (e) { failed('biForecast', e); }
  }

  function forecastChart(f) {
    const W = 760, H = 240, pl = 54, pr = 10, pt = 12, pb = 26;
    const vals = f.series.map((p) => p.balance).concat([f.threshold, 0]);
    let min = Math.min(...vals), max = Math.max(...vals);
    const step = niceStep(max - min || 1);
    min = Math.floor(min / step) * step; max = Math.ceil(max / step) * step;
    const x = (i) => pl + (i / (f.series.length - 1)) * (W - pl - pr);
    const y = (v) => pt + (1 - (v - min) / (max - min || 1)) * (H - pt - pb);
    let grid = '';
    for (let v = min; v <= max + 0.001; v += step) {
      grid += `<line class="g" x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${short(v)}</text>`;
    }
    const pts = f.series.map((p, i) => `${x(i)},${y(p.balance)}`).join(' ');
    const area = `M${x(0)},${y(Math.max(min, 0))} L${pts.split(' ').join(' L')} L${x(f.series.length - 1)},${y(Math.max(min, 0))}Z`;
    const lowIdx = f.series.findIndex((p) => p.date === f.lowPoint.date);
    const ticks = f.series.map((p, i) => ({ p, i })).filter(({ i }) => i % Math.ceil(f.series.length / 6) === 0)
      .map(({ p, i }) => `<text class="ax" x="${x(i)}" y="${H - 6}" text-anchor="middle">${dateLabel(p.date)}</text>`).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="bi-chart" role="img" aria-label="Projected bank balance">
      <defs><linearGradient id="biFg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--cc-glow, #38bdf8)" stop-opacity=".35"/><stop offset="1" stop-color="var(--cc-glow, #38bdf8)" stop-opacity="0"/></linearGradient></defs>
      ${grid}
      <rect class="danger" x="${pl}" y="${y(f.threshold)}" width="${W - pl - pr}" height="${Math.max(0, y(min) - y(f.threshold))}"/>
      <line class="thr" x1="${pl}" x2="${W - pr}" y1="${y(f.threshold)}" y2="${y(f.threshold)}"/>
      <text class="ax thr-l" x="${W - pr}" y="${y(f.threshold) - 5}" text-anchor="end">alert ${short(f.threshold)}</text>
      <path d="${area}" fill="url(#biFg)"/>
      <polyline class="ln" points="${pts}"/>
      ${lowIdx >= 0 ? `<circle class="lowpt" cx="${x(lowIdx)}" cy="${y(f.lowPoint.balance)}" r="4.5"><title>Lowest: ${usd(f.lowPoint.balance)} on ${dateLabel(f.lowPoint.date)}</title></circle>` : ''}
      <circle class="nowpt" cx="${x(0)}" cy="${y(f.series[0].balance)}" r="4"/>
      ${ticks}
    </svg>`;
  }

  function renderForecast(f) {
    const alert = !f.hasBalance ? '' : f.alert
      ? `<div class="bi-alert bad"><b>Heads up:</b> the balance is projected to drop below your ${usd(f.threshold)} alert around <b>${dateLabel(f.alert.date, { weekday: 'short', month: 'short', day: 'numeric' })}</b> (${usd(f.alert.balance)}).${f.parts.transfers ? ` This assumes you keep moving about ${usd(-f.parts.transfers / f.days * 30)} a month to other accounts.` : ''}</div>`
      : `<div class="bi-alert ok">Cash looks healthy: the balance stays above your ${usd(f.threshold)} alert for the next ${f.days} days.</div>`;
    $('biForecast').innerHTML = `
      ${!f.hasBalance ? '<div class="bi-alert">No connected checking or savings balance yet, so this starts from $0 and shows the <b>change</b> in cash. Connect the business bank for a real balance.</div>' : ''}
      ${alert}
      <div class="bi-kpis">
        ${kpi('Cash now', usd(f.startingCash), f.cardsOwed ? `${usd(f.cardsOwed)} owed on cards` : 'Checking + savings')}
        ${kpi(`In ${f.days} days`, usd(f.endingCash), `${f.endingCash >= f.startingCash ? '▲' : '▼'} ${usd(Math.abs(f.endingCash - f.startingCash))}`, f.endingCash >= f.startingCash ? 'up' : 'down')}
        ${kpi('Lowest point', usd(f.lowPoint.balance), dateLabel(f.lowPoint.date, { weekday: 'short', month: 'short', day: 'numeric' }), f.lowPoint.balance < f.threshold ? 'down' : '')}
        ${kpi('Expected in / out', `${short(f.expectedIn)} <span class="bi-dim">/</span> ${short(f.expectedOut)}`, `${usd(f.dailyVariable + (f.dailyLabor || 0) + (f.dailyMissingCard || 0))}/day everyday costs`)}
      </div>
      <div class="bi-panel">
        <div class="bi-head"><h3 class="surface-subheading">Projected bank balance</h3>
          <div class="bi-seg">${[30, 60, 90].map((d) => `<button class="${d === f.days ? 'on' : ''}" data-bi-days="${d}">${d} days</button>`).join('')}</div></div>
        ${forecastChart(f)}
        <p class="bi-note">Based on your last 90 days plus what’s booked and billed. A forecast, not a promise.</p>
      </div>
      <div class="bi-grid">
        <div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">Next 3 weeks</h3></div>
          ${f.upcoming.length ? `<div class="bi-list">${f.upcoming.map((e) => `<div class="bi-row"><span class="bi-date">${dateLabel(e.date)}</span><span class="bi-name">${esc(e.label)}<small>${e.kind === 'bill' ? 'Recurring bill' : e.kind === 'invoice' ? (e.late ? 'Overdue invoice, date is a guess' : 'Invoice due') : e.kind === 'tax' ? 'Tax estimate' : 'Booked job'}</small></span><span class="bi-amt ${e.amount < 0 ? 'out' : 'in'}">${e.amount < 0 ? '' : '+'}${usd(e.amount, true)}</span></div>`).join('')}</div>` : '<div class="empty-state">Nothing scheduled in the next 3 weeks.</div>'}
        </div>
        <div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">What’s included</h3></div>
          <div class="bi-list">${[
            ['Invoices already sent', f.parts.billed], ['Booked jobs', f.parts.booked], ['Other customer payments, at your usual pace', f.parts.otherIncome],
            ['Everyday costs', f.parts.everyday], ['Card spending without recorded purchases', f.parts.missingCard], ['Recurring bills', f.parts.bills],
            ['Transfers to your other accounts', f.parts.transfers], ['Estimated taxes', f.parts.taxes],
          ].filter(([, v]) => v).map(([label, v]) => `<div class="bi-row"><span class="bi-name">${label}</span><span class="bi-amt ${v < 0 ? 'out' : 'in'}">${v < 0 ? '' : '+'}${usd(v)}</span></div>`).join('')}</div>
          ${f.notCounted.count ? `<p class="bi-note">Not counted: ${f.notCounted.count} invoice${f.notCounted.count === 1 ? '' : 's'} more than 90 days late (${usd(f.notCounted.total)}).</p>` : ''}
          <label class="budget-check"><input type="checkbox" data-bi-include="includeTransfers" ${f.includeTransfers ? 'checked' : ''} /> Include transfers to other accounts</label>
          <label class="budget-check"><input type="checkbox" data-bi-include="includeTaxes" ${f.includeTaxes ? 'checked' : ''} /> Include estimated taxes (uncheck if you pay them from another account)</label>
          <div class="bi-head" style="margin-top:16px"><h3 class="surface-subheading">Low-balance alert</h3></div>
          <p class="bi-note" style="margin-top:0">Warn me when cash is projected to drop below:</p>
          <form class="bi-inline" id="biAlertForm"><input type="number" min="0" step="any" name="v" value="${f.threshold}" inputmode="decimal" /><button class="btn primary" type="submit">Save</button></form>
        </div>
      </div>`;
    $('biForecast').querySelectorAll('[data-bi-days]').forEach((b) => b.addEventListener('click', () => { state.forecastDays = Number(b.dataset.biDays); loadForecast(); }));
    $('biForecast').querySelectorAll('[data-bi-include]').forEach((c) => c.addEventListener('change', async () => {
      try {
        renderForecast(await api('/api/budget/forecast-settings?days=' + state.forecastDays, { method: 'PUT', body: JSON.stringify({ [c.dataset.biInclude]: c.checked }) }));
      } catch (err) { alert(err.message); }
    }));
    $('biAlertForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const nf = await api('/api/budget/forecast-settings?days=' + state.forecastDays, { method: 'PUT', body: JSON.stringify({ lowBalanceAlert: Number(e.target.v.value || 0) }) });
        renderForecast(nf);
      } catch (err) { alert(err.message); }
    });
  }

  // =================== RECURRING ===================
  async function loadRecurring() {
    loading('biRecurring');
    try { renderRecurring(await api('/api/budget/recurring')); } catch (e) { failed('biRecurring', e); }
  }

  function bars(hist) {
    if (!hist || !hist.length) return '';
    const max = Math.max(...hist.map((h) => h.amount), 1);
    return `<span class="bi-bars">${hist.map((h) => `<i style="height:${Math.max(12, (h.amount / max) * 100)}%" title="${dateLabel(h.date)} · ${usd(h.amount, true)}"></i>`).join('')}</span>`;
  }

  function renderRecurring(r) {
    const badge = $('budgetRecurringBadge');
    if (badge) { badge.hidden = !r.increases; badge.textContent = r.increases ? `${r.increases}↑` : ''; }
    const active = r.bills.filter((b) => !b.dismissed && !b.possiblyStopped);
    const stopped = r.bills.filter((b) => !b.dismissed && b.possiblyStopped);
    const dismissed = r.bills.filter((b) => b.dismissed);
    const row = (b, action) => `
      <div class="bi-bill ${b.priceIncrease ? 'is-up' : ''}">
        <div class="bi-bill-main"><b>${esc(b.name)}</b><small>${esc(b.categoryLabel)} · ${esc(b.cadenceLabel)} · ${b.count} charges</small></div>
        ${bars(b.history)}
        <div class="bi-bill-amt"><b>${usd(b.lastAmount, true)}</b>${b.priceIncrease ? `<span class="bi-up">▲ ${pct(b.priceChangePct)} from ${usd(b.typicalAmount, true)}</span>` : `<small>${usd(b.monthlyCost, true)}/mo</small>`}</div>
        <div class="bi-bill-next"><small>Next</small><b>${dateLabel(b.nextDate)}</b></div>
        <button class="btn small" data-bi-dismiss="${esc(b.key)}" data-to="${action === 'restore' ? '0' : '1'}">${action === 'restore' ? 'Restore' : 'Not a bill'}</button>
      </div>`;
    $('biRecurring').innerHTML = `
      <div class="bi-kpis">
        ${kpi('Bills per month', usd(r.monthlyTotal), `${active.length} recurring charges`)}
        ${kpi('Per year', usd(r.yearlyTotal), 'At today’s prices')}
        ${kpi('Price increases', String(r.increases), r.increases ? 'Charged more than usual' : 'None spotted', r.increases ? 'down' : 'up')}
        ${kpi('Due in 7 days', String(r.dueNext7), 'Upcoming charges')}
      </div>
      <div class="bi-panel">
        <div class="bi-head"><h3 class="surface-subheading">Recurring bills &amp; subscriptions</h3><small class="bi-dim">Found automatically from repeat charges</small></div>
        ${active.length ? `<div class="bi-bills">${active.map((b) => row(b)).join('')}</div>` : '<div class="empty-state">No recurring bills found yet. They show up after the same charge appears a few times.</div>'}
      </div>
      ${stopped.length ? `<div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">Possibly cancelled</h3><small class="bi-dim">No charge when one was expected</small></div><div class="bi-bills">${stopped.map((b) => row(b)).join('')}</div></div>` : ''}
      ${dismissed.length ? `<details class="bi-panel bi-details"><summary class="surface-subheading">Marked “not a bill” (${dismissed.length})</summary><div class="bi-bills">${dismissed.map((b) => row(b, 'restore')).join('')}</div></details>` : ''}`;
    $('biRecurring').querySelectorAll('[data-bi-dismiss]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api('/api/budget/recurring/' + encodeURIComponent(btn.dataset.biDismiss), { method: 'PUT', body: JSON.stringify({ dismissed: btn.dataset.to === '1' }) });
        loadRecurring();
      } catch (err) { alert(err.message); }
    }));
  }

  // =================== TRENDS ===================
  async function loadTrends(month) {
    loading('biTrends');
    try { renderTrends(await api('/api/budget/trends-detail' + (month ? '?month=' + encodeURIComponent(month) : ''))); } catch (e) { failed('biTrends', e); }
  }

  function trendChart(series) {
    const W = 760, H = 250, pl = 50, pr = 44, pt = 12, pb = 26;
    const max = Math.max(1, ...series.map((s) => Math.max(s.income, s.expenses)));
    const step = niceStep(max); const top = Math.ceil(max / step) * step;
    const slot = (W - pl - pr) / series.length, bw = Math.max(4, Math.min(13, slot * 0.3));
    const y = (v) => pt + (1 - Math.max(0, v) / top) * (H - pt - pb);
    const ym = (p) => pt + (1 - (Math.max(-20, Math.min(100, p)) + 20) / 120) * (H - pt - pb);
    let g = '';
    for (let v = 0; v <= top + 0.001; v += step) g += `<line class="g" x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}"/><text class="ax" x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${short(v)}</text>`;
    [0, 50, 100].forEach((p) => { g += `<text class="ax mg" x="${W - pr + 6}" y="${ym(p) + 4}">${p}%</text>`; });
    const marginPts = series.map((s, i) => s.marginPct === null ? null : `${pl + slot * i + slot / 2},${ym(s.marginPct)}`).filter(Boolean).join(' ');
    const b = series.map((s, i) => {
      const cx = pl + slot * i + slot / 2;
      return `<g><title>${monthLabel(s.month, { month: 'long', year: 'numeric' })}: ${usd(s.income)} in, ${usd(s.expenses)} out, ${usd(s.profit)} profit${s.marginPct !== null ? ` (${Math.round(s.marginPct)}% margin)` : ''}</title>
        <rect class="bin" x="${cx - bw - 1}" y="${y(s.income)}" width="${bw}" height="${H - pb - y(s.income)}" rx="2"/>
        <rect class="bout" x="${cx + 1}" y="${y(s.expenses)}" width="${bw}" height="${H - pb - y(s.expenses)}" rx="2"/>
        <text class="ax" x="${cx}" y="${H - 7}" text-anchor="middle">${monthLabel(s.month)}</text></g>`;
    }).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="bi-chart" role="img" aria-label="Income, expenses and profit margin by month">${g}${b}
      ${marginPts ? `<polyline class="mgl" points="${marginPts}"/>` : ''}</svg>`;
  }

  function spark(hist) {
    const w = 90, h = 24, max = Math.max(1, ...hist);
    const pts = hist.map((v, i) => `${(i / (hist.length - 1 || 1)) * w},${h - 2 - (v / max) * (h - 4)}`).join(' ');
    return `<svg width="${w}" height="${h}" class="bi-spark"><polyline points="${pts}"/></svg>`;
  }

  function cmpCard(title, cur, other) {
    if (!other) return `<div class="bi-panel bi-cmp"><h3 class="surface-subheading">${title}</h3><div class="empty-state">Not enough history yet.</div></div>`;
    const line = (label, a, b, p, good) => `<div class="bi-cmp-row"><span>${label}</span><b>${usd(a)}</b><small>vs ${usd(b)}</small><em class="${p === null ? '' : (good ? p >= 0 : p <= 0) ? 'up' : 'down'}">${pct(p)}</em></div>`;
    return `<div class="bi-panel bi-cmp"><h3 class="surface-subheading">${title} <span class="bi-dim">· ${monthLabel(other.month, { month: 'short', year: 'numeric' })}</span></h3>
      ${line('Income', cur.income, other.income, other.incomeChangePct, true)}
      ${line('Expenses', cur.expenses, other.expenses, other.expensesChangePct, false)}
      ${line('Profit', cur.profit, other.profit, other.profitChangePct, true)}</div>`;
  }

  function renderTrends(t) {
    const ytdChange = t.lastYtd && t.lastYtd.profit ? ((t.ytd.profit - t.lastYtd.profit) / Math.abs(t.lastYtd.profit)) * 100 : null;
    $('biTrends').innerHTML = `
      <div class="bi-kpis">
        ${kpi(`Profit · ${monthLabel(t.month, { month: 'short', year: 'numeric' })}`, usd(t.current.profit), `${t.current.marginPct === null ? '—' : Math.round(t.current.marginPct) + '% margin'}`, t.current.profit < 0 ? 'down' : '')}
        ${kpi('vs last month', pct(t.vsLastMonth && t.vsLastMonth.profitChangePct), 'Profit change', t.vsLastMonth && t.vsLastMonth.profitChangePct < 0 ? 'down' : 'up')}
        ${kpi('vs same month last year', pct(t.vsLastYear && t.vsLastYear.profitChangePct), t.vsLastYear ? 'Profit change' : 'Not enough history', t.vsLastYear && t.vsLastYear.profitChangePct < 0 ? 'down' : 'up')}
        ${kpi(`Year to date · ${t.month.slice(0, 4)}`, usd(t.ytd.profit), t.lastYtd ? `${pct(ytdChange)} vs last year` : `${usd(t.ytd.income)} in · ${usd(t.ytd.expenses)} out`)}
      </div>
      <div class="bi-panel">
        <div class="bi-head"><h3 class="surface-subheading">13 months · income, expenses &amp; margin</h3>
          <span class="bi-legend"><i class="in"></i>Income <i class="out"></i>Expenses <i class="mg"></i>Margin</span></div>
        ${trendChart(t.series)}
      </div>
      <div class="bi-grid">
        ${cmpCard('vs last month', t.current, t.vsLastMonth)}
        ${cmpCard('vs same month last year', t.current, t.vsLastYear)}
      </div>
      <div class="bi-panel">
        <div class="bi-head"><h3 class="surface-subheading">Spending by category</h3><small class="bi-dim">This month vs. the 3 months before</small></div>
        ${t.categories.length ? `<div class="table-wrap"><table class="data-table bi-table"><thead><tr><th>Category</th><th class="num">This month</th><th class="num">3-mo avg</th><th class="num">Change</th><th>6 months</th></tr></thead><tbody>
          ${t.categories.map((c) => `<tr><td>${esc(c.label)}</td><td class="num">${usd(c.thisMonth)}</td><td class="num">${usd(c.avg3)}</td>
            <td class="num"><span class="bi-chg ${c.changePct === null ? '' : c.changePct > 15 ? 'down' : c.changePct < -15 ? 'up' : ''}">${pct(c.changePct)}</span></td><td>${spark(c.history)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty-state">No categorized business spending yet.</div>'}
      </div>`;
  }

  // =================== JOB PROFIT ===================
  async function loadProfit() {
    loading('biProfit');
    try { renderProfit(await api('/api/budget/profitability?period=' + state.profitPeriod)); } catch (e) { failed('biProfit', e); }
  }

  function marginBar(p) {
    if (p === null) return '<span class="bi-dim">—</span>';
    const w = Math.max(0, Math.min(100, p));
    return `<span class="bi-mbar ${p < 20 ? 'low' : p < 40 ? 'mid' : ''}"><i style="width:${w}%"></i></span><span class="bi-mval">${Math.round(p)}%</span>`;
  }

  function table(rows, label) {
    if (!rows.length) return '<div class="empty-state">No completed jobs in this period.</div>';
    return `<div class="table-wrap"><table class="data-table bi-table"><thead><tr><th>${label}</th><th class="num">Jobs</th><th class="num">Revenue</th><th class="num">Labor</th><th class="num">Supplies</th><th class="num">Profit</th><th class="num">Per job</th><th>Margin</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.jobs}</td><td class="num">${usd(r.revenue)}</td><td class="num">${usd(r.labor)}</td><td class="num">${usd(r.supplies)}</td>
        <td class="num ${r.profit < 0 ? 'bi-neg' : ''}">${usd(r.profit)}</td><td class="num">${usd(r.perJob)}</td><td class="bi-mcell">${marginBar(r.marginPct)}</td></tr>`).join('')}
    </tbody></table></div>`;
  }

  function renderProfit(p) {
    const t = p.totals;
    const periods = [['month', 'This month'], ['90', 'Last 90 days'], ['ytd', 'Year to date']];
    const worst = p.byHome.filter((h) => h.jobs >= 2).slice().sort((a, b) => (a.marginPct ?? 999) - (b.marginPct ?? 999)).slice(0, 5);
    $('biProfit').innerHTML = `
      <div class="bi-head bi-toolbar"><div class="bi-seg">${periods.map(([k, l]) => `<button class="${k === state.profitPeriod ? 'on' : ''}" data-bi-period="${k}">${l}</button>`).join('')}</div>
        <small class="bi-dim">${dateLabel(p.from, { month: 'short', day: 'numeric', year: 'numeric' })} – ${dateLabel(p.to, { month: 'short', day: 'numeric', year: 'numeric' })}</small></div>
      <div class="bi-kpis">
        ${kpi('Jobs completed', String(p.jobs), p.estimatedRevenueJobs ? `${p.estimatedRevenueJobs} priced from the catalog` : 'All from invoices')}
        ${kpi('Revenue', usd(t.revenue), `${usd(t.labor)} labor · ${usd(t.supplies)} supplies`)}
        ${kpi('Profit', usd(t.profit), t.marginPct === null ? '—' : `${Math.round(t.marginPct)}% margin`, t.profit < 0 ? 'down' : 'up')}
        ${kpi('Profit per job', usd(t.perJob), 'After labor & supplies')}
      </div>
      <div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">By technician</h3></div>${table(p.byTech, 'Technician')}</div>
      <div class="bi-grid">
        <div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">Most profitable homes</h3></div>${table(p.byHome.slice(0, 8), 'Home')}</div>
        <div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">Lowest margin homes</h3><small class="bi-dim">2+ jobs · worth a price check</small></div>${table(worst, 'Home')}</div>
      </div>
      ${p.byOwner.length ? `<div class="bi-panel"><div class="bi-head"><h3 class="surface-subheading">By owner</h3></div>${table(p.byOwner, 'Owner')}</div>` : ''}
      <p class="bi-note">Revenue is each job’s invoice (or its line on a monthly invoice). Labor is the technician’s timesheet pay for that day, split across the jobs they finished that day. Supplies, chemicals, equipment and fuel from the bank (${usd(p.directTotal)} in this period) are shared evenly across jobs. An estimate to compare homes and technicians, not an accounting report.</p>`;
    $('biProfit').querySelectorAll('[data-bi-period]').forEach((b) => b.addEventListener('click', () => { state.profitPeriod = b.dataset.biPeriod; loadProfit(); }));
  }
})();
