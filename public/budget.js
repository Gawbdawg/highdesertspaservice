// Budget tab (Money → Budget): bank accounts via Plaid or CSV, transactions with
// tax categories, and monthly budgets. Server side: routes/budget.js + lib/budget.js.
// Relies on api(), money(), openModal() and closeModal() from app.js.
(function () {
  const B = {
    status: null,
    summary: null,
    txns: [],
    month: new Date().toISOString().slice(0, 7),
    loading: false,
  };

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

  async function loadBudgetTab() {
    const monthInput = $('budgetMonth');
    if (!monthInput.value) monthInput.value = B.month;
    B.month = monthInput.value || B.month;
    try {
      const [status, summary] = await Promise.all([
        api('/api/budget/status'),
        api('/api/budget/summary?month=' + encodeURIComponent(B.month)),
      ]);
      B.status = status;
      B.summary = summary;
    } catch (e) {
      $('budgetStats').innerHTML = `<div class="empty-state">Could not load the budget: ${esc(e.message)}</div>`;
      return;
    }
    fillCategoryFilter();
    renderSetupNotice();
    renderStats();
    renderBars();
    renderAccounts();
    await loadTransactions();
  }
  window.loadBudgetTab = loadBudgetTab;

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
    B.summary = await api('/api/budget/summary?month=' + encodeURIComponent(B.month));
    renderStats();
    renderBars();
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
    $('budgetSetupNotice').innerHTML = html;
    $('budgetConnectBtn').disabled = !(s.plaidConfigured && s.tokenKeyConfigured);
    $('budgetConnectBtn').title = $('budgetConnectBtn').disabled ? 'Bank connections need to be set up on the server first' : '';
    $('budgetSyncBtn').style.display = s.connections.length ? '' : 'none';
  }

  function renderStats() {
    const s = B.summary;
    const netClass = s.net < 0 ? 'stat-overdue' : '';
    $('budgetStats').innerHTML = `
      <div class="stat-card"><div class="stat-label">Money in · ${esc(monthLabel(s.month))}</div><div class="stat-value budget-in">${money(s.moneyIn)}</div></div>
      <div class="stat-card"><div class="stat-label">Business spending</div><div class="stat-value">${money(s.moneyOut)}</div>
        ${s.uncategorizedCount ? `<div class="budget-stat-sub">plus ${money(s.uncategorizedAmount)} not sorted yet</div>` : ''}</div>
      <div class="stat-card ${netClass}"><div class="stat-label">Profit</div><div class="stat-value">${s.net < 0 ? '−' : ''}${money(Math.abs(s.net))}</div></div>
      <div class="stat-card ${s.totalBudget && s.budgetLeft < 0 ? 'stat-overdue' : ''}"><div class="stat-label">Budget left</div><div class="stat-value">${s.totalBudget ? (s.budgetLeft < 0 ? '−' : '') + money(Math.abs(s.budgetLeft)) : '—'}</div>
        <div class="budget-stat-sub">${s.totalBudget ? `of ${money(s.totalBudget)}` : 'No budgets set'}</div></div>
      <button class="stat-card budget-review ${s.uncategorizedCount ? 'has-items' : ''}" id="budgetReviewCard">
        <div class="stat-label">To review</div><div class="stat-value">${s.uncategorizedCount}</div>
        <div class="budget-stat-sub">${s.uncategorizedCount ? 'uncategorized' : 'all sorted'}</div></button>
      <div class="stat-card"><div class="stat-label">Profit · ${esc(s.ytd.year)} so far</div><div class="stat-value">${s.ytd.net < 0 ? '−' : ''}${money(Math.abs(s.ytd.net))}</div>
        <div class="budget-stat-sub">${money(s.ytd.moneyIn)} in · ${money(s.ytd.moneyOut)} out</div></div>`;
    $('budgetReviewCard').addEventListener('click', () => {
      $('budgetFilterCategory').value = 'uncategorized';
      loadTransactions();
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
            <span>${esc(a.name)}${a.mask ? ` <span class="mask">••${esc(a.mask)}</span>` : ''}</span>
            <span class="budget-acct-bal">${a.balance === null || a.balance === undefined ? '' : money(a.balance)}</span>
          </div>`).join('')}
      </div>`).join('');
    const loose = s.accounts.filter((a) => !a.connectionId);
    if (loose.length) {
      html += `<div class="budget-bank"><div class="budget-bank-head"><div><strong>Imported &amp; past accounts</strong></div></div>
        ${loose.map((a) => `<div class="budget-acct">
          <span>${esc(a.name)}${a.mask ? ` <span class="mask">••${esc(a.mask)}</span>` : ''} <span class="budget-acct-src">${a.source === 'csv' ? 'CSV' : 'disconnected'}</span></span>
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
      await loadTransactions();
      $('budgetTable').scrollIntoView({ behavior: 'smooth', block: 'start' });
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
            <input type="number" min="0" step="10" inputmode="decimal" data-budget-input="${c.key}" value="${current[c.key] || ''}" placeholder="—" /></label>`).join('')}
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

  $('budgetImportBtn').addEventListener('click', () => {
    const csvAccounts = B.status.accounts.filter((a) => !a.connectionId);
    openModal('Import a bank statement', `
      <p class="portal-hint" style="margin:0 0 12px;">In your bank’s website, download your transactions as a <strong>CSV</strong> file, then choose it here. Transactions you’ve already imported are skipped.</p>
      <label>CSV file <input type="file" id="budgetCsvFile" accept=".csv,text/csv" /></label>
      <label>Which account is this?
        <select id="budgetCsvAccount">
          <option value="">A new account…</option>
          ${csvAccounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}
        </select>
      </label>
      <label id="budgetCsvNewWrap">Name it <input type="text" id="budgetCsvNewName" placeholder="e.g. Business checking" /></label>
      <label class="budget-check"><input type="checkbox" id="budgetCsvNeg" checked /> Purchases show as negative numbers in this file (most banks)</label>
      <div id="budgetCsvResult" class="portal-hint" style="margin:10px 0 0;"></div>
      <div class="modal-actions"><button class="btn" id="budgetCsvCancel">Cancel</button><button class="btn primary" id="budgetCsvGo">Import</button></div>`);
    $('budgetCsvAccount').onchange = () => { $('budgetCsvNewWrap').style.display = $('budgetCsvAccount').value ? 'none' : ''; };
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
            moneyOutIsNegative: $('budgetCsvNeg').checked,
          }),
        });
        $('budgetCsvResult').textContent = `Imported ${res.added} transaction${res.added === 1 ? '' : 's'}`
          + (res.duplicates ? `, skipped ${res.duplicates} already imported` : '')
          + (res.skipped ? `, ${res.skipped} row${res.skipped === 1 ? '' : 's'} couldn’t be read` : '') + '.';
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
