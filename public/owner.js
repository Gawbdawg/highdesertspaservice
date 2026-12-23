function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    throw new Error(err.error || 'Request failed');
  }
  if (res.status === 204) return null;
  return res.json();
}

const loginView = document.getElementById('loginView');
const signupView = document.getElementById('signupView');
const dashView = document.getElementById('dashView');
const termsView = document.getElementById('termsView');
const loginError = document.getElementById('loginError');
const logoutBtn = document.getElementById('logoutBtn');

let properties = [];
let selectedPropertyId = null;
let currentOwner = null;
// False when the business hasn't set up Stripe: autopay can't work, so its card is hidden.
let onlinePayments = true;
let addonsCatalog = [];
let selectedAddonIds = new Set();
// Set right before a checkSession()/showDash() refresh triggered by adding or editing a
// property, so the dashboard re-selects THAT property afterward instead of always
// falling back to properties[0] — see showDash below. Without this, adding a second
// property (or editing an existing one to type:'vacation') silently left whichever
// property was already selected in place, so the Booking calendar tab (and the iCal
// field on it) never appeared for the property the owner actually just changed.
let pendingSelectPropertyId = null;

function showError(msg) {
  loginError.textContent = msg;
  loginError.classList.remove('hidden');
}

function niceDate(dateStr) {
  return new Date(dateStr + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function selectedProperty() {
  return properties.find((p) => p.id === selectedPropertyId);
}

// If an owner requests a login code, then leaves the tab (most commonly: they switch
// to their Mail app to read it) and the browser reloads the page before they come
// back — very common on mobile, where backgrounding a tab for a bit can make it
// reload from scratch — the in-memory "show the code box" state is gone. Without
// this, they'd land back on the plain "enter your email" screen with a code already
// in hand and nowhere obvious to put it. This persists a small marker across
// reloads so the code-entry step can be restored. See PENDING_CODE_TTL_MS below,
// which mirrors the server's own code expiry (lib/emailLogin.js's CODE_TTL_MS) —
// no point restoring a box for a code that's already expired.
const PENDING_CODE_KEY = 'ownerPendingLoginCode';
const PENDING_CODE_TTL_MS = 10 * 60 * 1000;

function savePendingLoginCode(email) {
  try {
    localStorage.setItem(PENDING_CODE_KEY, JSON.stringify({ email, requestedAt: Date.now() }));
  } catch (e) {
    // localStorage unavailable (private browsing, etc.) — this is a convenience
    // restore only, safe to just skip it.
  }
}

function clearPendingLoginCode() {
  try {
    localStorage.removeItem(PENDING_CODE_KEY);
  } catch (e) {
    // ignore
  }
}

function restorePendingLoginCodeIfAny() {
  let pending;
  try {
    pending = JSON.parse(localStorage.getItem(PENDING_CODE_KEY) || 'null');
  } catch (e) {
    pending = null;
  }
  if (!pending || !pending.email || !pending.requestedAt) return false;
  if (Date.now() - pending.requestedAt > PENDING_CODE_TTL_MS) {
    clearPendingLoginCode();
    return false;
  }
  codeLoginEmail = pending.email;
  document.getElementById('codeSentTo').textContent = `We sent a code to ${pending.email}. Enter it below (check spam if it doesn't show up in a minute).`;
  // Username/password is the default view (see owner.html) — swing fully over to the
  // code-entry view instead of layering it on top of the still-visible password form.
  document.getElementById('passwordLoginFields').classList.add('hidden');
  document.getElementById('togglePasswordLoginBtn').textContent = 'Use username & password instead';
  document.getElementById('codeLoginStep1').classList.add('hidden');
  document.getElementById('codeLoginStep2').classList.remove('hidden');
  return true;
}

async function checkSession() {
  try {
    const owner = await api('/api/owner-auth/me');
    await enterPortal(owner);
  } catch (e) {
    loginView.classList.remove('hidden');
    signupView.classList.add('hidden');
    termsView.classList.add('hidden');
    dashView.classList.add('hidden');
    logoutBtn.style.display = 'none';
    // A signup-link arrival (see maybeOpenSignupFromLink) is a more explicit, more
    // recent signal of intent than a leftover pending-code marker, so it wins if
    // both are somehow present.
    const cameFromSignupLink = new URLSearchParams(window.location.search).get('signup') === '1';
    if (cameFromSignupLink) {
      maybeOpenSignupFromLink();
    } else {
      restorePendingLoginCodeIfAny();
    }
  }
}

// Lands someone straight on the sign-up form (with their email prefilled) when they
// arrive via the "no account found" email's link — i.e. /owner.html?signup=1&email=...
// See routes/ownerAuth.js's /request-code handler, which builds that link.
function maybeOpenSignupFromLink() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('signup') !== '1') return;
  document.getElementById('showSignupBtn').click();
  const email = params.get('email');
  if (email) document.getElementById('signupEmail').value = email;
}

// Routes a just-logged-in (or session-restored) owner to the Terms of Service gate if
// they haven't clicked through it yet, or straight to the dashboard if they have.
async function enterPortal(owner) {
  logoutBtn.style.display = '';
  if (!owner.agreedToTerms && !owner.viaAdminView) {
    showTermsGate(owner);
    return;
  }
  await showDash(owner);
}

function showTermsGate(owner) {
  loginView.classList.add('hidden');
  signupView.classList.add('hidden');
  dashView.classList.add('hidden');
  termsView.classList.remove('hidden');
  document.getElementById('agreeTermsCheckbox').checked = false;
  document.getElementById('termsError').classList.add('hidden');
  document.getElementById('continueAfterTermsBtn').onclick = async () => {
    const errEl = document.getElementById('termsError');
    errEl.classList.add('hidden');
    if (!document.getElementById('agreeTermsCheckbox').checked) {
      errEl.textContent = 'Please check the box to confirm you agree before continuing.';
      errEl.classList.remove('hidden');
      return;
    }
    const btn = document.getElementById('continueAfterTermsBtn');
    btn.disabled = true;
    try {
      const result = await api('/api/owner/agree-to-terms', { method: 'POST' });
      // Agreeing also opts them into the newsletter (the agreement is the consent) —
      // reflect that on the local owner object so the toggle on Overview shows correctly
      // without a re-fetch.
      owner.agreedToTerms = result.agreedToTerms;
      owner.newsletterSubscribed = result.newsletterSubscribed;
      termsView.classList.add('hidden');
      await showDash(owner);
    } catch (e) {
      errEl.textContent = e.message || 'Could not save your agreement — please try again.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  };
}

async function showDash(owner) {
  loginView.classList.add('hidden');
  signupView.classList.add('hidden');
  termsView.classList.add('hidden');
  dashView.classList.remove('hidden');
  logoutBtn.style.display = '';
  document.getElementById('welcomeMsg').textContent = `Hi ${owner.name}`;
  document.getElementById('newsletterToggle').checked = owner.newsletterSubscribed !== false;
  document.getElementById('jobCompletionEmailToggle').checked = !!owner.jobCompletionEmailsEnabled;
  document.getElementById('adminViewingBanner').classList.toggle('hidden', !owner.viaAdminView);
  if (owner.viaAdminView) document.getElementById('adminViewingOwnerName').textContent = owner.name;

  currentOwner = owner;
  onlinePayments = owner.onlinePayments !== false;
  renderAutopayCard();
  renderAccountSettings();
  handleAutopayRedirect();

  properties = await api('/api/owner/properties');
  try {
    addonsCatalog = await api('/api/owner/addons');
  } catch (e) {
    addonsCatalog = [];
  }
  renderRequestAddonOptions();

  if (properties.length === 0) {
    document.getElementById('introText').textContent = "Let's get your property set up so we can start scheduling service.";
    document.getElementById('propertySwitcherRow').classList.add('hidden');
    document.getElementById('ownerTabs').classList.add('hidden');
    document.getElementById('tab-overview').classList.add('hidden');
    document.getElementById('requestPropertyRow').classList.add('hidden');
    document.getElementById('requestsList').innerHTML = '';
    document.getElementById('addPropertyRow').classList.add('hidden');
    document.getElementById('cancelAddPropertyBtn').classList.add('hidden');
    document.getElementById('addPropertyForm').classList.remove('hidden');
    return;
  }

  document.getElementById('introText').textContent = 'Everything about your service and bookings, in one place.';
  document.getElementById('addPropertyRow').classList.remove('hidden');
  document.getElementById('addPropertyForm').classList.add('hidden');
  document.getElementById('cancelAddPropertyBtn').classList.remove('hidden');
  document.getElementById('ownerTabs').classList.remove('hidden');
  switchTab(window.location.hash === '#bills' ? 'bills' : 'overview');

  const hasMultiple = properties.length > 1;
  const switcherRow = document.getElementById('propertySwitcherRow');
  switcherRow.classList.toggle('hidden', !hasMultiple);
  if (hasMultiple) {
    const select = document.getElementById('propertySelect');
    select.innerHTML = properties.map((p) => `<option value="${p.id}">${esc(p.name)}${p.address ? ' — ' + esc(p.address) : ''}</option>`).join('');
    select.onchange = () => { selectedPropertyId = Number(select.value); onPropertyChange(); };
  }

  const reqPropRow = document.getElementById('requestPropertyRow');
  reqPropRow.classList.toggle('hidden', !hasMultiple);
  const reqSelect = document.getElementById('requestPropertySelect');
  reqSelect.innerHTML = properties.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');

  if (pendingSelectPropertyId && properties.some((p) => p.id === pendingSelectPropertyId)) {
    selectedPropertyId = pendingSelectPropertyId;
  } else if (!properties.some((p) => p.id === selectedPropertyId)) {
    selectedPropertyId = properties[0].id;
  }
  pendingSelectPropertyId = null;
  const switcherSelect = document.getElementById('propertySelect');
  if (switcherSelect) switcherSelect.value = String(selectedPropertyId);
  onPropertyChange();
  loadVisits();
  loadRequests();
  loadOverview();
  loadBriefing();
  loadBills();
}

// ---- Bills ----
// Unpaid invoices with a Pay button (the same /pay page the emailed invoices use), then
// recently paid ones.
function billText(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function billMoney(n) {
  return Number(n || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

// Bills just paid in this browser tab. The bank's confirmation can take a moment to reach
// us, and a Pay button showing in the meantime could get someone to pay twice.
function justPaid(id) {
  try {
    const at = JSON.parse(sessionStorage.getItem('paidInvoices') || '{}')[id];
    return !!at && Date.now() - at < 60 * 60 * 1000;
  } catch (e) {
    return false;
  }
}

function billCard(b, today) {
  const paid = b.status === 'paid';
  const processing = !paid && justPaid(b.id);
  const overdue = !paid && !processing && b.dueDate && b.dueDate < today;
  const due = b.amount - (paid ? 0 : b.amountPaid);
  let when = '';
  if (paid) when = b.paidDate ? `Paid ${niceDateShort(b.paidDate)}` : 'Paid';
  else if (b.dueDate) when = overdue ? `Was due ${niceDateShort(b.dueDate)}` : `Due ${niceDateShort(b.dueDate)}`;
  let action = '';
  if (processing) action = '<span class="badge sent">Payment processing</span>';
  else if (!paid && b.payUrl) action = `<a class="btn primary bill-pay" href="${billText(b.payUrl)}">Pay ${billMoney(due)}</a>`;
  else if (!paid) action = '<span class="portal-sub" style="margin:0;">Contact us to pay this one</span>';
  return `
    <div class="bill-card">
      <div class="bill-main">
        <div class="bill-title">${billText(b.propertyName || 'All properties')}</div>
        <div class="portal-sub" style="margin:2px 0 0;">Invoice #${b.id} · ${billText(b.description)}</div>
        <div class="bill-when${overdue ? ' overdue' : ''}">${when}${!paid && b.amountPaid > 0 ? ` · ${billMoney(b.amountPaid)} already paid` : ''}</div>
      </div>
      <div class="bill-side">
        <div class="bill-amount">${billMoney(paid ? b.amount : due)}</div>
        ${action}
      </div>
    </div>`;
}

async function loadBills() {
  const unpaidEl = document.getElementById('billsUnpaid');
  const totalEl = document.getElementById('billsTotal');
  const badge = document.getElementById('unpaidBillsBadge');
  try {
    const { today, unpaid, paid } = await api('/api/owner/bills');
    const open = unpaid.filter((b) => !justPaid(b.id));
    badge.textContent = open.length;
    badge.classList.toggle('hidden', open.length === 0);
    const total = open.reduce((sum, b) => sum + b.amount - b.amountPaid, 0);
    totalEl.textContent = open.length
      ? `You owe ${billMoney(total)} on ${open.length} bill${open.length === 1 ? '' : 's'}.`
      : "You're all paid up. Thank you!";
    unpaidEl.innerHTML = unpaid.map((b) => billCard(b, today)).join('');
    document.getElementById('billsPaidWrap').classList.toggle('hidden', paid.length === 0);
    document.getElementById('billsPaid').innerHTML = paid.map((b) => billCard(b, today)).join('');
  } catch (e) {
    totalEl.textContent = 'Your bills could not be loaded. Please refresh the page to try again.';
  }
}

// Opening the pay page from here: remember to offer a way back afterward.
document.getElementById('billsUnpaid').addEventListener('click', (e) => {
  if (!e.target.closest('.bill-pay')) return;
  try { sessionStorage.setItem('payFromPortal', '1'); } catch (err) { /* private browsing */ }
});

// Coming back with the browser's Back button can show an old copy of the page.
window.addEventListener('pageshow', (e) => {
  if (e.persisted && currentOwner) loadBills();
});

// ---- Home briefing (Ripple) ----
// One short, warm status line (real AI if the office has set it up, a plain template
// otherwise — see lib/ai.js) plus, if there's a completed visit on file, an AI/template
// summary of the most recent one. Never blocks the rest of the dashboard from loading.
async function loadBriefing() {
  const textEl = document.getElementById('ownerBriefingText');
  const lastVisitEl = document.getElementById('ownerLastVisitSummary');
  try {
    const data = await api('/api/owner/briefing');
    textEl.textContent = data.briefing.text;
    if (data.lastVisitSummary) {
      const v = data.lastVisitSummary;
      lastVisitEl.innerHTML = `<strong>Last visit</strong> (${niceDateShort(v.date)}${properties.length > 1 && v.propertyName ? ' — ' + esc(v.propertyName) : ''}): ${esc(v.text)}`
        + (v.note ? `<div class="tech-note-callout"><strong>Note from your technician:</strong> ${esc(v.note)}</div>` : '');
      lastVisitEl.classList.remove('hidden');
    } else {
      lastVisitEl.classList.add('hidden');
    }
  } catch (e) {
    textEl.textContent = 'Everything about your service, all in one place.';
  }
}

function onPropertyChange() {
  const p = selectedProperty();
  const isVacation = p.type === 'vacation';
  document.getElementById('calendarTabBtn').classList.toggle('hidden', !isVacation);
  if (!isVacation && activeTab === 'calendar') switchTab('overview');
  document.getElementById('bookingSectionPropertyName').textContent = properties.length > 1 ? `— ${p.name}` : '';
  if (isVacation) {
    renderIcalRows(p);
    updateSyncStatus(p);
    const now = new Date();
    bookingCalMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    loadBookings();
  }
  renderPropertyDetails(p);
  const reqSelect = document.getElementById('requestPropertySelect');
  if (reqSelect) reqSelect.value = String(selectedPropertyId);
  loadServiceSetup();
  loadOwnerCalendar();
}

function propertyTypeLabel(type) {
  if (type === 'vacation') return 'Vacation rental';
  if (type === 'repair') return 'Repair';
  return 'Residential';
}

// ---- Edit property (name/address/type) ----
// The type field matters beyond labeling: the Booking calendar tab (and the iCal link
// field on it — see saveIcalBtn below) only shows up for type:'vacation' properties, so
// this is also how an owner switches a property's type after the fact. The maintenance
// opt-out toggle only shows for type:'repair' — see maintenanceOptOutToggle below.
function renderPropertyDetails(p) {
  document.getElementById('propertyDetailsName').textContent = p.name;
  document.getElementById('propertyDetailsMeta').textContent =
    `${propertyTypeLabel(p.type)}${p.address ? ' · ' + p.address : ''}`;
  document.getElementById('editPropertyForm').classList.add('hidden');
  document.getElementById('propertyDetailsView').classList.remove('hidden');
  document.getElementById('editPropertyError').classList.add('hidden');

  const optOutCard = document.getElementById('maintenanceOptOutCard');
  optOutCard.classList.toggle('hidden', p.type !== 'repair');
  if (p.type === 'repair') {
    document.getElementById('maintenanceOptOutToggle').checked = !!p.maintenanceOptOut;
  }
}

document.getElementById('editPropertyBtn').addEventListener('click', () => {
  const p = selectedProperty();
  document.getElementById('epName').value = p.name || '';
  document.getElementById('epAddress').value = p.address || '';
  document.getElementById('epType').value = ['vacation', 'repair'].includes(p.type) ? p.type : 'residential';
  document.getElementById('editPropertyError').classList.add('hidden');
  // Already-located property: show its existing pin right away and don't force a
  // needless re-check unless the owner actually edits the address field.
  manualPins.epAddress = null;
  if (p.lat != null && p.lng != null) {
    const locatedLabel = p.addressManuallyPinned ? '📍 Manually placed on the map' : '✓ Located';
    document.getElementById('epAddressVerifyStatus').innerHTML = `<span style="color:#256b32;">${locatedLabel}: ${esc(p.geocodedAddress || p.address)}</span>`;
    lastVerifiedPropertyAddress.epAddress = p.address || null;
    showAddressMap('epAddressMap', p.lat, p.lng, p.geocodedAddress || p.address);
  } else {
    document.getElementById('epAddressVerifyStatus').textContent = '';
    lastVerifiedPropertyAddress.epAddress = null;
    hideAddressMap('epAddressMap');
  }
  document.getElementById('propertyDetailsView').classList.add('hidden');
  document.getElementById('editPropertyForm').classList.remove('hidden');
});

document.getElementById('cancelEditPropertyBtn').addEventListener('click', () => {
  renderPropertyDetails(selectedProperty());
});

document.getElementById('deletePropertyBtn').addEventListener('click', async () => {
  const p = selectedProperty();
  const lastOne = properties.length === 1;
  const warning = lastOne
    ? `Delete ${p.name}? This is your only property — once it's gone you'll need to add a new one to keep using the portal.`
    : `Delete ${p.name}? This can't be undone.`;
  if (!confirm(warning)) return;
  const btn = document.getElementById('deletePropertyBtn');
  btn.disabled = true;
  try {
    await api(`/api/owner/properties/${selectedPropertyId}`, { method: 'DELETE' });
    selectedPropertyId = null;
    pendingSelectPropertyId = null;
    await checkSession();
  } catch (e) {
    const errEl = document.getElementById('editPropertyError');
    errEl.textContent = e.message || 'Could not delete that property.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('saveEditPropertyBtn').addEventListener('click', async () => {
  const errEl = document.getElementById('editPropertyError');
  errEl.classList.add('hidden');
  const name = document.getElementById('epName').value.trim();
  if (!name) {
    errEl.textContent = 'Please enter a property name.';
    errEl.classList.remove('hidden');
    return;
  }
  const address = document.getElementById('epAddress').value.trim();
  if (!address) {
    errEl.textContent = 'An address is required so we can find your property on the map.';
    errEl.classList.remove('hidden');
    return;
  }
  const type = document.getElementById('epType').value;
  const btn = document.getElementById('saveEditPropertyBtn');
  btn.disabled = true;
  try {
    const body = { name, address, type };
    const pin = manualPins.epAddress;
    if (pin && pin.forAddress === address) { body.manualLat = pin.lat; body.manualLng = pin.lng; }
    await api(`/api/owner/properties/${selectedPropertyId}`, { method: 'PUT', body: JSON.stringify(body) });
    manualPins.epAddress = null;
    pendingSelectPropertyId = selectedPropertyId;
    await checkSession();
  } catch (e) {
    errEl.textContent = e.message || 'Could not save that property.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// ---- Set up regular service (frequency + price + start date) ----
let serviceSetupData = null;

const FREQUENCY_LABELS = { weekly: 'Weekly', biweekly: 'Every 2 weeks', every4weeks: 'Every 4 weeks' };

async function loadServiceSetup() {
  const card = document.getElementById('serviceSetupCard');
  editingServiceFrequency = false;
  try {
    serviceSetupData = await api(`/api/owner/properties/${selectedPropertyId}/service-setup`);
  } catch (e) {
    card.classList.add('hidden');
    return;
  }
  if (!serviceSetupData.available) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  renderServiceSetup();
}

let editingServiceFrequency = false;

function renderServiceSetup() {
  const d = serviceSetupData;
  const content = document.getElementById('serviceSetupContent');
  const priceFor = (freq) => (d.isCustom ? Number(d.customPrice) : Number(d[freq]));

  if (d.currentFrequency && !editingServiceFrequency) {
    const priceLine = d.isCustom
      ? `$${Number(d.customPrice).toFixed(2)} per service`
      : `$${Number(d[d.currentFrequency]).toFixed(2)} per service`;
    content.innerHTML = `
      <h2 style="margin:0 0 4px; font-size:16px;">Your regular service</h2>
      <p class="portal-sub" style="margin:0;">${esc(FREQUENCY_LABELS[d.currentFrequency] || d.currentFrequency)} — ${priceLine}</p>
      <button class="btn small" id="ssEditBtn" style="margin-top:8px;">Change frequency</button>
    `;
    document.getElementById('ssEditBtn').addEventListener('click', () => {
      editingServiceFrequency = true;
      renderServiceSetup();
    });
    return;
  }

  const isEdit = !!d.currentFrequency;
  content.innerHTML = `
    <h2 style="margin:0 0 4px; font-size:16px;">${isEdit ? 'Change your regular service' : 'Set up your regular service'}</h2>
    <p class="portal-sub" style="margin:0 0 12px;">${isEdit
      ? "Picking a new frequency and start date replaces any upcoming visits that haven't happened yet with the new schedule. Anything already completed stays on your history untouched."
      : "Pick how often you'd like service and when to start — we'll put the services right on the calendar."}</p>
    <div id="ssError" class="portal-error hidden"></div>
    <label>Frequency
      <select id="ssFrequency">
        <option value="weekly" ${d.currentFrequency === 'weekly' ? 'selected' : ''}>Weekly — $${priceFor('weekly').toFixed(2)}/service</option>
        <option value="biweekly" ${d.currentFrequency === 'biweekly' ? 'selected' : ''}>Every 2 weeks — $${priceFor('biweekly').toFixed(2)}/service</option>
        <option value="every4weeks" ${d.currentFrequency === 'every4weeks' ? 'selected' : ''}>Every 4 weeks — $${priceFor('every4weeks').toFixed(2)}/service</option>
      </select>
    </label>
    <label>Start date<input type="date" id="ssStartDate" value="${todayStr()}" /></label>
    <div style="display:flex; gap:8px;">
      <button class="btn primary" id="ssSubmitBtn">${isEdit ? 'Save new schedule' : 'Set up service'}</button>
      ${isEdit ? '<button class="btn small" id="ssCancelEditBtn">Never mind</button>' : ''}
    </div>
  `;
  document.getElementById('ssSubmitBtn').addEventListener('click', saveServiceSetup);
  if (isEdit) {
    document.getElementById('ssCancelEditBtn').addEventListener('click', () => {
      editingServiceFrequency = false;
      renderServiceSetup();
    });
  }
}

function todayStr() {
  // Oregon date — toISOString() is UTC and flips to tomorrow at 4-5 PM Pacific.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function saveServiceSetup() {
  const errEl = document.getElementById('ssError');
  errEl.classList.add('hidden');
  const frequency = document.getElementById('ssFrequency').value;
  const startDate = document.getElementById('ssStartDate').value;
  if (!startDate) {
    errEl.textContent = 'Please pick a start date.';
    errEl.classList.remove('hidden');
    return;
  }
  const isEdit = editingServiceFrequency;
  const btn = document.getElementById('ssSubmitBtn');
  btn.disabled = true;
  try {
    if (isEdit) {
      await api(`/api/owner/properties/${selectedPropertyId}/service-frequency`, {
        method: 'PUT',
        body: JSON.stringify({ frequency, startDate }),
      });
    } else {
      await api(`/api/owner/properties/${selectedPropertyId}/schedule-service`, {
        method: 'POST',
        body: JSON.stringify({ frequency, startDate }),
      });
    }
    editingServiceFrequency = false;
    await loadServiceSetup();
    loadVisits();
    loadOverview();
    loadOwnerCalendar();
  } catch (e) {
    errEl.textContent = e.message || 'Could not save your schedule.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

// ---- Tabs ----
let activeTab = 'overview';

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.owner-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  document.querySelectorAll('.owner-tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `tab-${tab}`);
  });
}

document.getElementById('ownerTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.owner-tab-btn');
  if (btn && !btn.classList.contains('hidden')) switchTab(btn.dataset.tab);
});

// ---- Overview ----
async function loadOverview() {
  const [visits, requests, bookings] = await Promise.all([
    api('/api/owner/appointments'),
    api('/api/owner/service-requests'),
    api('/api/owner/bookings'),
  ]);
  const today = todayStr();

  const nextVisit = visits.find((v) => v.date >= today && v.status === 'scheduled');
  const pendingCount = requests.filter((r) => r.status === 'pending').length;
  const hasVacation = properties.some((p) => p.type === 'vacation');
  const upcomingBookings = bookings.filter((b) => b.endDate >= today).length;

  document.getElementById('pendingRequestsBadge').textContent = pendingCount || '';
  document.getElementById('pendingRequestsBadge').classList.toggle('hidden', pendingCount === 0);

  const cards = [
    {
      value: nextVisit ? niceDateShort(nextVisit.date) : '—',
      label: 'Next scheduled service',
      detail: nextVisit ? (properties.length > 1 ? nextVisit.propertyName : (nextVisit.serviceType || '')) : 'Nothing scheduled yet',
    },
    {
      value: String(pendingCount),
      label: pendingCount === 1 ? 'Pending request' : 'Pending requests',
      detail: pendingCount ? 'Awaiting confirmation' : 'All caught up',
    },
    {
      value: String(properties.length),
      label: properties.length === 1 ? 'Property' : 'Properties',
      detail: properties.map((p) => p.name).join(', '),
    },
  ];
  if (hasVacation) {
    cards.push({
      value: String(upcomingBookings),
      label: upcomingBookings === 1 ? 'Upcoming guest booking' : 'Upcoming guest bookings',
      detail: 'Across all vacation properties',
    });
  }

  document.getElementById('overviewSummary').innerHTML = cards.map((c) => `
    <div class="owner-summary-card">
      <div class="value">${esc(c.value)}</div>
      <div class="label">${esc(c.label)}</div>
      ${c.detail ? `<div class="detail">${esc(c.detail)}</div>` : ''}
    </div>
  `).join('');
}

function niceDateShort(dateStr) {
  return new Date(dateStr + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function updateSyncStatus(p) {
  const el = document.getElementById('icalSyncStatus');
  const hasAnyLink = (Array.isArray(p.icalUrls) && p.icalUrls.length) || p.icalUrl;
  el.textContent = p.icalLastSyncedAt
    ? `Last synced ${new Date(p.icalLastSyncedAt).toLocaleString()}`
    : (hasAnyLink ? 'Not synced yet — click "Save & sync now."' : '');
}

// ---- Calendar link rows (a property can have more than one — e.g. Airbnb + VRBO,
// since those platforms don't sync with each other) ----

let icalRowSeq = 0;

// Renders one row per existing calendar link for the selected property. Falls back
// to a single row seeded from the old single-URL field (customer.icalUrl) for
// properties that predate multi-calendar support and haven't been touched since —
// nothing is lost, it just shows up as their one existing link.
function renderIcalRows(p) {
  const rows = (Array.isArray(p.icalUrls) && p.icalUrls.length)
    ? p.icalUrls
    : (p.icalUrl ? [{ label: '', url: p.icalUrl }] : []);
  const container = document.getElementById('icalUrlRows');
  container.innerHTML = '';
  if (rows.length === 0) {
    addIcalRow('', '');
  } else {
    rows.forEach((r) => addIcalRow(r.label || '', r.url || ''));
  }
}

function addIcalRow(label, url) {
  const rowId = 'icalRow' + (icalRowSeq++);
  const container = document.getElementById('icalUrlRows');
  const row = document.createElement('div');
  row.className = 'calendar-form-row';
  row.id = rowId;
  row.style.marginBottom = '8px';
  row.innerHTML = `
    <label style="max-width:160px;">Platform<input type="text" class="ical-label-input" placeholder="e.g. Airbnb" value="${esc(label || '')}" /></label>
    <label style="flex:1; min-width:220px;">Calendar link (iCal URL)<input type="text" class="ical-url-input" placeholder="https://www.airbnb.com/calendar/ical/....ics" value="${esc(url || '')}" /></label>
    <button class="btn small danger" type="button" onclick="removeIcalRow('${rowId}')">Remove</button>
  `;
  container.appendChild(row);
}

window.removeIcalRow = (rowId) => {
  const row = document.getElementById(rowId);
  if (row) row.remove();
  // Always leave at least one (possibly empty) row so there's somewhere to type —
  // saving with an all-empty row just clears that link, same as before.
  if (!document.getElementById('icalUrlRows').children.length) addIcalRow('', '');
};

document.getElementById('addIcalRowBtn').addEventListener('click', () => addIcalRow('', ''));

let editingBookingId = null;

async function loadBookings() {
  const bookings = await api('/api/owner/bookings?propertyId=' + selectedPropertyId);
  currentBookings = bookings;
  renderBookingGanttGrid();
  const el = document.getElementById('bookingsList');
  if (bookings.length === 0) {
    el.innerHTML = '<div class="empty-state">No guest dates added yet.</div>';
    return;
  }
  el.innerHTML = bookings.map((b) => {
    if (b.id === editingBookingId) {
      return `
        <div class="owner-list-item" id="booking-row-${b.id}">
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
            <label>Start <input type="date" id="editBookingStart-${b.id}" value="${esc(b.startDate)}" /></label>
            <label>End <input type="date" id="editBookingEnd-${b.id}" value="${esc(b.endDate)}" /></label>
            <label style="flex:1; min-width:160px;">Notes <input type="text" id="editBookingNotes-${b.id}" value="${esc(b.notes || '')}" /></label>
          </div>
          <div style="display:flex; gap:8px;">
            <button class="btn small primary" onclick="saveEditBooking(${b.id})">Save</button>
            <button class="btn small" onclick="cancelEditBooking()">Cancel</button>
          </div>
        </div>
      `;
    }
    return `
    <div class="owner-list-item" id="booking-row-${b.id}">
      <div>
        <strong>${niceDate(b.startDate)} – ${niceDate(b.endDate)}</strong>
        ${b.type === 'block'
          ? '<span class="badge cancelled">Blocked — no service</span>'
          : (b.source === 'ical'
            ? `<span class="badge sent">Auto-synced${b.icalSourceLabel ? ' — ' + esc(b.icalSourceLabel) : ''}</span>`
            : '<span class="badge completed">Manual</span>')}
        ${b.conflict ? '<span class="badge cancelled">⚠ Overlaps another calendar</span>' : ''}
        ${b.notes ? `<div class="job-meta">${esc(b.notes)}</div>` : ''}
      </div>
      <div style="display:flex; gap:8px;">
        <button class="btn small" onclick="startEditBooking(${b.id})">Edit</button>
        <button class="btn small danger" onclick="deleteBooking(${b.id})">Remove</button>
      </div>
    </div>
  `;
  }).join('');
}

// ---- Booking calendar (Gantt-style month grid — continuous bars from check-in to
// check-out, so occupancy/turnover reads at a glance instead of as a flat date list) ----
let bookingCalMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
let currentBookings = [];

function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function daysBetween(fromStr, toStr) {
  return Math.round((new Date(toStr + 'T00:00:00') - new Date(fromStr + 'T00:00:00')) / 86400000);
}

// Each distinct stay gets its own color (picked deterministically from the booking's
// id, so the same stay is always the same color across every week row it spans and
// across re-renders) instead of coloring by sync source — makes back-to-back or
// overlapping stays easy to tell apart at a glance.
const GANTT_COLORS = ['#a0522d', '#2f9e44', '#c98a00', '#8e44ad', '#c0392b', '#1f6feb', '#0e7c86', '#b5651d'];
function bookingColor(id) {
  const n = Math.abs(Number(id)) || 0;
  return GANTT_COLORS[n % GANTT_COLORS.length];
}

function renderBookingGanttGrid() {
  const year = bookingCalMonth.getFullYear();
  const month = bookingCalMonth.getMonth();
  document.getElementById('bookingCalMonthLabel').textContent =
    bookingCalMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  const firstDayOfWeek = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const gridStart = new Date(year, month, 1 - firstDayOfWeek);
  const numWeeks = Math.ceil((firstDayOfWeek + daysInMonth) / 7);
  const today = todayStr();
  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  let bodyHtml = '';
  for (let w = 0; w < numWeeks; w++) {
    const weekDates = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(gridStart);
      d.setDate(gridStart.getDate() + w * 7 + i);
      weekDates.push(d);
    }
    const weekStartStr = fmtDate(weekDates[0]);
    const weekEndStr = fmtDate(weekDates[6]);

    // Bookings that touch this week — clipped to the week's date range, so a long
    // stay becomes one bar segment per row instead of one bar that would have to
    // visually cross a line-wrap (which CSS can't do for us here).
    const segs = currentBookings
      .filter((b) => b.startDate <= weekEndStr && b.endDate >= weekStartStr)
      .map((b) => {
        const segStart = b.startDate < weekStartStr ? weekStartStr : b.startDate;
        const segEnd = b.endDate > weekEndStr ? weekEndStr : b.endDate;
        return {
          booking: b,
          startCol: daysBetween(weekStartStr, segStart),
          endCol: daysBetween(weekStartStr, segEnd),
          isActualStart: segStart === b.startDate,
          isActualEnd: segEnd === b.endDate,
        };
      })
      .sort((a, b2) => a.startCol - b2.startCol || a.endCol - b2.endCol);

    // Greedy interval-graph lane assignment so overlapping bookings (e.g. a
    // same-day turnover) stack instead of colliding.
    const laneEndCol = [];
    segs.forEach((seg) => {
      let lane = laneEndCol.findIndex((endCol) => endCol < seg.startCol);
      if (lane === -1) { lane = laneEndCol.length; laneEndCol.push(seg.endCol); }
      else { laneEndCol[lane] = seg.endCol; }
      seg.lane = lane;
    });

    const barTopBase = 34;
    const laneHeight = 22;
    const rowMinHeight = Math.max(50, barTopBase + laneEndCol.length * laneHeight + 6);

    const dayCellsHtml = weekDates.map((d) => {
      const dateStr = fmtDate(d);
      const inMonth = d.getMonth() === month;
      return `<div class="gantt-daycell ${inMonth ? '' : 'other-month'}" style="min-height:${rowMinHeight}px;">
        <span class="gantt-daynum ${dateStr === today ? 'is-today' : ''}">${d.getDate()}</span>
      </div>`;
    }).join('');

    // A booking's endDate is the checkout date, and by iCal/stay convention it's
    // exclusive — the guest's last occupied NIGHT is endDate minus one day; they leave
    // that morning. Filling the checkout day's cell edge-to-edge made the bar look
    // like the guest was there the whole day, which read as inaccurate — especially
    // since a turnover cleaning is often scheduled that same morning. So the bar now
    // stops partway through the checkout day's cell instead of filling it — but only
    // when this row segment actually IS the real checkout (seg.isActualEnd); a segment
    // that just wraps to next week because the stay continues past this row still
    // fills its last visible cell fully, since the guest genuinely is there that whole
    // day and beyond.
    // A guest booking's checkout day is only partially "occupied" (see comment above)
    // since a same-day turnover cleaning is expected — but a block has no such
    // exception, the property is off-limits for its full stated range, so its bars
    // always fill the day edge-to-edge on both ends.
    const CHECKOUT_DAY_FRACTION = 0.4;
    const barsHtml = segs.map((seg) => {
      const b = seg.booking;
      const isBlock = b.type === 'block';
      const label = isBlock ? (b.notes ? `Blocked: ${b.notes}` : 'Blocked') : (b.notes ? b.notes : 'Booked');
      const left = (seg.startCol / 7) * 100;
      const endFraction = (seg.isActualEnd && !isBlock) ? CHECKOUT_DAY_FRACTION : 1;
      const width = ((seg.endCol - seg.startCol) + endFraction) / 7 * 100;
      const top = barTopBase + seg.lane * laneHeight;
      const roundClass = `${seg.isActualStart ? 'round-start' : ''} ${seg.isActualEnd ? 'round-end' : ''}`;
      const manualClass = b.source === 'ical' ? '' : 'gantt-bar-manual';
      const conflictClass = b.conflict ? 'gantt-bar-conflict' : '';
      const blockClass = isBlock ? 'gantt-bar-block' : '';
      const bg = isBlock ? undefined : bookingColor(b.id);
      const sourceNote = b.icalSourceLabel ? ` (${b.icalSourceLabel})` : '';
      const conflictNote = b.conflict ? ' — ⚠ overlaps another calendar, possible double-booking' : '';
      const title = `${label}${sourceNote} — ${niceDate(b.startDate)} to ${niceDate(b.endDate)}${conflictNote}`;
      const bgStyle = bg ? `background:${bg};` : '';
      return `<div class="gantt-bar ${manualClass} ${conflictClass} ${blockClass} ${roundClass}" style="left:${left}%; width:${width}%; top:${top}px; ${bgStyle}" title="${esc(title)}" onclick="highlightBookingRow(${b.id})">
        <span class="gantt-bar-label">${b.conflict ? '⚠ ' : ''}${esc(label)}</span>
      </div>`;
    }).join('');

    bodyHtml += `<div class="gantt-week" style="min-height:${rowMinHeight}px;">${dayCellsHtml}${barsHtml}</div>`;
  }

  const labelsHtml = dayLabels.map((d) => `<div class="cal-daylabel">${d}</div>`).join('');
  document.getElementById('bookingGanttCal').innerHTML =
    `<div class="gantt-daylabels">${labelsHtml}</div><div class="gantt-cal-body">${bodyHtml}</div>`;
}

window.highlightBookingRow = (id) => {
  const row = document.getElementById('booking-row-' + id);
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash-highlight');
  setTimeout(() => row.classList.remove('flash-highlight'), 1200);
};

document.getElementById('bookingCalPrevBtn').addEventListener('click', () => {
  bookingCalMonth = new Date(bookingCalMonth.getFullYear(), bookingCalMonth.getMonth() - 1, 1);
  renderBookingGanttGrid();
});
document.getElementById('bookingCalNextBtn').addEventListener('click', () => {
  bookingCalMonth = new Date(bookingCalMonth.getFullYear(), bookingCalMonth.getMonth() + 1, 1);
  renderBookingGanttGrid();
});
document.getElementById('bookingCalTodayBtn').addEventListener('click', () => {
  const d = new Date();
  bookingCalMonth = new Date(d.getFullYear(), d.getMonth(), 1);
  renderBookingGanttGrid();
});

async function loadVisits() {
  const visits = await api('/api/owner/appointments');
  const el = document.getElementById('visitsList');
  if (visits.length === 0) {
    el.innerHTML = '<div class="empty-state">No services on the calendar yet.</div>';
    return;
  }
  const today = todayStr();
  el.innerHTML = visits.map((v) => `
    <div class="owner-list-item" style="align-items:flex-start; flex-direction:column;">
      <div style="width:100%;">
        <strong>${niceDate(v.date)}</strong>
        ${properties.length > 1 ? `<span class="job-meta">${esc(v.propertyName)}</span>` : ''}
        <span class="badge ${v.status === 'completed' ? 'completed' : v.date < today ? 'draft' : 'scheduled'}">${v.status}</span>
        ${v.serviceType ? `<div class="job-meta">${esc(v.serviceType)}</div>` : ''}
      </div>
      ${v.status === 'scheduled' ? renderVisitAddons(v) : (v.addons && v.addons.length ? `<div class="job-meta">Extras: ${v.addons.map((a) => `${esc(a.name)} ($${Number(a.price).toFixed(2)})`).join(', ')}</div>` : '')}
      ${v.note ? `<div class="tech-note-callout"><strong>Note from your technician:</strong> ${esc(v.note)}</div>` : ''}
      ${renderVisitPhotos(v)}
      ${v.status === 'scheduled' ? `
        <div style="display:flex; gap:8px; margin-top:8px;">
          <button class="btn small" onclick="moveVisit(${v.id}, ${esc(JSON.stringify(v.date))}, ${esc(JSON.stringify(v.startTime || ''))})">Move</button>
          <button class="btn small danger" onclick="cancelVisit(${v.id}, ${esc(JSON.stringify(v.date))}, ${esc(JSON.stringify(v.startTime || ''))})">Cancel service</button>
        </div>
      ` : ''}
    </div>
  `).join('');
}

// Pins a date+time string to the shop's own timezone (Pacific) rather than whatever
// timezone this code happens to be running in — matches lib/timezone.js's
// businessTimeToUtc exactly, so the browser's confirm-dialog wording below always
// agrees with the server's actual fee decision instead of drifting apart when the
// owner isn't in the same timezone as the server (or the shop).
const BUSINESS_TIMEZONE = 'America/Los_Angeles';

function businessTimeToUtc(dateStr, timeStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, min] = (timeStr || '09:00').split(':').map(Number);
  const utcGuess = new Date(Date.UTC(y, m - 1, d, h, min || 0, 0));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: BUSINESS_TIMEZONE,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(utcGuess).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = Number(p.value);
    return acc;
  }, {});
  const asIfUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const offsetMinutes = (asIfUtc - utcGuess.getTime()) / 60000;
  return new Date(utcGuess.getTime() - offsetMinutes * 60000);
}

// Cancellation policy: 24+ hours' notice is free; less than 24 hours bills half the
// service price. The actual charge/no-charge decision is made server-side (this is
// just for the confirm-dialog wording) — see routes/ownerPortal.js#/appointments/:id/cancel.
window.cancelVisit = async (apptId, dateStr, startTime) => {
  const visitDateTime = businessTimeToUtc(dateStr, startTime);
  const hoursUntil = (visitDateTime.getTime() - Date.now()) / (1000 * 60 * 60);
  const warning = hoursUntil < 24
    ? "This service is less than 24 hours away. Our cancellation policy charges half the service price as a fee for cancellations this close to the appointment. Cancel anyway?"
    : 'Cancel this service?';
  if (!confirm(warning)) return;
  try {
    const result = await api(`/api/owner/appointments/${apptId}/cancel`, { method: 'POST' });
    if (result.feeCharged) {
      alert(`Service cancelled. A $${Number(result.feeAmount).toFixed(2)} cancellation fee applies since this was within 24 hours.`);
    } else {
      alert('Service cancelled — no fee.');
    }
    loadVisits();
    loadOverview();
  } catch (e) {
    alert(e.message || 'Could not cancel this service.');
  }
};

// Rescheduling policy mirrors cancellation (see routes/ownerPortal.js#/appointments/:id/move):
// 24+ hours' notice is free, less than 24 hours bills the same half-price fee a
// cancellation would. moveVisitApptId tracks which visit the open modal applies to.
let moveVisitApptId = null;

window.moveVisit = (apptId, dateStr, startTime) => {
  moveVisitApptId = apptId;
  const visitDateTime = businessTimeToUtc(dateStr, startTime);
  const hoursUntil = (visitDateTime.getTime() - Date.now()) / (1000 * 60 * 60);
  document.getElementById('moveVisitHint').textContent = hoursUntil < 24
    ? 'This service is less than 24 hours away. Our cancellation policy also applies to last-minute moves — a fee of half the service price will be charged.'
    : "Pick a new date for this service — it's more than 24 hours away, so there's no fee.";
  const dateInput = document.getElementById('moveVisitDate');
  dateInput.min = todayStr();
  dateInput.value = '';
  document.getElementById('moveVisitOverlay').classList.remove('hidden');
};

function closeMoveVisitModal() {
  document.getElementById('moveVisitOverlay').classList.add('hidden');
  moveVisitApptId = null;
}
document.getElementById('moveVisitCloseBtn').addEventListener('click', closeMoveVisitModal);
document.getElementById('moveVisitCancelBtn').addEventListener('click', closeMoveVisitModal);

document.getElementById('moveVisitConfirmBtn').addEventListener('click', async () => {
  const date = document.getElementById('moveVisitDate').value;
  if (!date) { alert('Pick a date first.'); return; }
  const apptId = moveVisitApptId;
  try {
    const result = await api(`/api/owner/appointments/${apptId}/move`, {
      method: 'POST',
      body: JSON.stringify({ date }),
    });
    closeMoveVisitModal();
    if (result.feeCharged) {
      alert(`Service moved to ${niceDate(result.newDate)}. A $${Number(result.feeAmount).toFixed(2)} fee applies since this was within 24 hours.`);
    } else {
      alert(`Service moved to ${niceDate(result.newDate)} — no fee.`);
    }
    loadVisits();
    loadOverview();
    if (typeof loadOwnerCalendar === 'function' && document.getElementById('svcCalGrid')) loadOwnerCalendar();
  } catch (e) {
    alert(e.message || 'Could not move this service.');
  }
});

function renderVisitPhotos(v) {
  const photos = v.photos || [];
  if (photos.length === 0) return '';
  return `
    <div class="job-photos" style="margin-top:8px;">
      ${photos.map((p) => `
        <a class="job-photo" href="${esc(p.url)}" target="_blank" rel="noopener">
          <img src="${esc(p.url)}" alt="${esc(p.type)} photo" />
          <div class="job-photo-label">${esc(p.type)}</div>
        </a>
      `).join('')}
    </div>
  `;
}

function renderVisitAddons(v) {
  const attached = v.addons || [];
  const attachedIds = attached.map((a) => a.id);
  const total = attached.reduce((sum, a) => sum + (Number(a.price) || 0), 0);
  if (addonsCatalog.length === 0) return '';
  return `
    <div class="job-addons" style="width:100%; margin-top:8px;">
      <div class="job-meta" style="margin-bottom:4px;">Add extras to this service${total ? ` — +$${total.toFixed(2)} added` : ''}</div>
      <div class="job-addon-chips">
        ${addonsCatalog.map((a) => `
          <button type="button" class="addon-chip ${attachedIds.includes(a.id) ? 'added' : ''}" onclick="toggleVisitAddon(${v.id}, ${a.id}, ${attachedIds.includes(a.id)})">
            ${attachedIds.includes(a.id) ? '✓ ' : '+ '}${esc(a.name)} ($${Number(a.price).toFixed(2)})
          </button>
        `).join('')}
      </div>
    </div>
  `;
}

window.toggleVisitAddon = async (apptId, addonId, currentlyAttached) => {
  try {
    if (currentlyAttached) {
      await api(`/api/owner/appointments/${apptId}/addons/${addonId}`, { method: 'DELETE' });
    } else {
      await api(`/api/owner/appointments/${apptId}/addons`, { method: 'POST', body: JSON.stringify({ addonId }) });
    }
    await loadVisits();
  } catch (e) {
    alert(e.message || 'Could not update extras');
  }
};

async function loadRequests() {
  const requests = await api('/api/owner/service-requests');
  const el = document.getElementById('requestsList');
  if (requests.length === 0) {
    el.innerHTML = '<div class="empty-state">No service requests yet.</div>';
    return;
  }
  el.innerHTML = requests.map((r) => `
    <div class="owner-list-item">
      <div>
        <strong>${niceDate(r.requestedDate)}</strong>
        ${properties.length > 1 ? `<span class="job-meta">${esc(r.propertyName)}</span>` : ''}
        <span class="badge ${r.status === 'pending' ? 'draft' : r.status === 'scheduled' ? 'completed' : 'cancelled'}">${r.status}</span>
        ${r.notes ? `<div class="job-meta">${esc(r.notes)}</div>` : ''}
        ${r.addons && r.addons.length ? `<div class="job-meta">Extras: ${r.addons.map((a) => `${esc(a.name)} ($${Number(a.price).toFixed(2)})`).join(', ')}</div>` : ''}
      </div>
      ${r.status === 'pending' ? `<button class="btn small danger" onclick="deleteRequest(${r.id})">Cancel</button>` : ''}
    </div>
  `).join('');
}

function renderRequestAddonOptions() {
  const row = document.getElementById('requestAddonsRow');
  const list = document.getElementById('requestAddonsList');
  if (addonsCatalog.length === 0) {
    row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  list.innerHTML = addonsCatalog.map((a) => `
    <button type="button" class="addon-chip ${selectedAddonIds.has(a.id) ? 'added' : ''}" onclick="toggleRequestAddon(${a.id})">
      ${selectedAddonIds.has(a.id) ? '✓ ' : '+ '}${esc(a.name)} ($${Number(a.price).toFixed(2)})
    </button>
  `).join('');
}

window.toggleRequestAddon = (addonId) => {
  if (selectedAddonIds.has(addonId)) selectedAddonIds.delete(addonId);
  else selectedAddonIds.add(addonId);
  renderRequestAddonOptions();
};

window.deleteBooking = async (id) => {
  await api('/api/owner/bookings/' + id, { method: 'DELETE' });
  loadBookings();
};

window.startEditBooking = (id) => {
  editingBookingId = id;
  loadBookings();
};

window.cancelEditBooking = () => {
  editingBookingId = null;
  loadBookings();
};

// Editing an iCal-synced booking's dates is how an owner corrects a calendar that's
// wrong or stale (the source platform hasn't caught up yet) — the backend converts it
// to a manual booking on save specifically so it survives the next automatic sync
// instead of getting silently overwritten again a few hours later.
window.saveEditBooking = async (id) => {
  const startDate = document.getElementById(`editBookingStart-${id}`).value;
  const endDate = document.getElementById(`editBookingEnd-${id}`).value;
  const notes = document.getElementById(`editBookingNotes-${id}`).value;
  if (!startDate || !endDate) { alert('Please pick both a start and end date.'); return; }
  try {
    await api('/api/owner/bookings/' + id, { method: 'PUT', body: JSON.stringify({ startDate, endDate, notes }) });
    editingBookingId = null;
    loadBookings();
    loadVisits();
  } catch (e) {
    alert('Could not save changes: ' + e.message);
  }
};

window.deleteRequest = async (id) => {
  await api('/api/owner/service-requests/' + id, { method: 'DELETE' });
  loadRequests();
};

document.getElementById('saveIcalBtn').addEventListener('click', async () => {
  const rows = Array.from(document.querySelectorAll('#icalUrlRows .calendar-form-row'))
    .map((row) => ({
      label: row.querySelector('.ical-label-input').value.trim(),
      url: row.querySelector('.ical-url-input').value.trim(),
    }))
    .filter((r) => r.url);

  const statusEl = document.getElementById('icalSyncStatus');
  const btn = document.getElementById('saveIcalBtn');
  btn.disabled = true;
  statusEl.textContent = 'Saving and syncing…';
  try {
    const saved = await api(`/api/owner/properties/${selectedPropertyId}/ical-urls`, {
      method: 'PUT',
      body: JSON.stringify({ icalUrls: rows }),
    });
    const p = selectedProperty();
    p.icalUrls = saved.icalUrls;
    if (rows.length) {
      const result = await api(`/api/owner/properties/${selectedPropertyId}/sync-calendar`, { method: 'POST' });
      const bySourceText = result.sources.map((s) => `${s.label}: ${s.count}`).join(', ');
      let msg = `Synced — found ${result.count} booked date range${result.count === 1 ? '' : 's'} (${bySourceText}).`;
      if (result.failedSources && result.failedSources.length) {
        msg += ` Couldn't reach: ${result.failedSources.map((f) => f.label).join(', ')}.`;
      }
      if (result.conflictCount) {
        msg += ` ⚠ ${result.conflictCount} date${result.conflictCount === 1 ? '' : 's'} overlap between two calendars — check for a double-booking below.`;
      }
      if (result.cancelledConflictingCleanings) {
        msg += ` ${result.cancelledConflictingCleanings} already-scheduled cleaning${result.cancelledConflictingCleanings === 1 ? ' was' : 's were'} cancelled because a guest turned out to still be there that day.`;
      }
      statusEl.textContent = msg;
      p.icalLastSyncedAt = new Date().toISOString();
    } else {
      statusEl.textContent = 'Calendar links removed.';
    }
    renderIcalRows(p);
    loadBookings();
  } catch (e) {
    statusEl.textContent = `Couldn't sync: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('addBookingBtn').addEventListener('click', async () => {
  const type = document.getElementById('bookingType').value;
  const startDate = document.getElementById('bookingStart').value;
  const endDate = document.getElementById('bookingEnd').value;
  const notes = document.getElementById('bookingNotes').value;
  if (!startDate || !endDate) { alert('Please pick both a start and end date.'); return; }
  const btn = document.getElementById('addBookingBtn');
  btn.disabled = true;
  try {
    await api('/api/owner/bookings', { method: 'POST', body: JSON.stringify({ propertyId: selectedPropertyId, startDate, endDate, notes, type }) });
    document.getElementById('bookingStart').value = '';
    document.getElementById('bookingEnd').value = '';
    document.getElementById('bookingNotes').value = '';
    loadBookings();
    // A block may have just cancelled a visit shown on the Visits tab — refresh it in
    // the background so the owner doesn't go looking for it and hit a stale row.
    loadVisits();
  } catch (e) {
    alert('Could not add booking: ' + e.message);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('addRequestBtn').addEventListener('click', async () => {
  const reqSelect = document.getElementById('requestPropertySelect');
  const propertyId = reqSelect && !reqSelect.closest('.hidden') ? Number(reqSelect.value) : selectedPropertyId;
  const requestedDate = document.getElementById('requestDate').value;
  const notes = document.getElementById('requestNotes').value;
  if (!requestedDate) { alert('Please pick a date.'); return; }
  const btn = document.getElementById('addRequestBtn');
  btn.disabled = true;
  try {
    const addonIds = Array.from(selectedAddonIds);
    await api('/api/owner/service-requests', { method: 'POST', body: JSON.stringify({ propertyId, requestedDate, notes, addonIds }) });
    document.getElementById('requestDate').value = '';
    document.getElementById('requestNotes').value = '';
    selectedAddonIds = new Set();
    renderRequestAddonOptions();
    loadRequests();
  } catch (e) {
    alert('Could not submit request: ' + e.message);
  } finally {
    btn.disabled = false;
  }
});

// ---- Service calendar (month grid of scheduled/completed visits and pending
// requests, filterable by property or "All properties" — click an open day to
// request service directly, instead of typing a date into a plain field) ----
let svcCalMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
let svcCalAppts = [];
let svcCalRequests = [];
let svcCalPropertyId = 'all';
let svcCalSelectedDate = null;
let svcCalRequestAddonIds = new Set();
let svcCalRequestPropertyId = null;

function svcCalPropertyName(propertyId) {
  const p = properties.find((x) => x.id === propertyId);
  return p ? p.name : '';
}

async function loadOwnerCalendar() {
  const filterRow = document.getElementById('svcCalPropertyFilterRow');
  const filterSelect = document.getElementById('svcCalPropertyFilter');
  filterRow.classList.toggle('hidden', properties.length <= 1);
  if (properties.length > 1) {
    const prevValue = filterSelect.value || 'all';
    filterSelect.innerHTML = '<option value="all">All properties</option>'
      + properties.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    filterSelect.value = [...filterSelect.options].some((o) => o.value === prevValue) ? prevValue : 'all';
    svcCalPropertyId = filterSelect.value === 'all' ? 'all' : Number(filterSelect.value);
  } else {
    svcCalPropertyId = 'all';
  }

  const [appts, requests] = await Promise.all([
    api('/api/owner/appointments?all=1'),
    api('/api/owner/service-requests'),
  ]);
  svcCalAppts = svcCalPropertyId === 'all' ? appts : appts.filter((a) => a.propertyId === svcCalPropertyId);
  svcCalRequests = (svcCalPropertyId === 'all' ? requests : requests.filter((r) => r.customerId === svcCalPropertyId))
    .filter((r) => r.status === 'pending');
  svcCalSelectedDate = null;
  document.getElementById('svcCalDayPanel').classList.add('hidden');
  renderOwnerCalendarGrid();
}

function renderOwnerCalendarGrid() {
  const year = svcCalMonth.getFullYear();
  const month = svcCalMonth.getMonth();
  document.getElementById('svcCalMonthLabel').textContent =
    svcCalMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  const firstDayOfWeek = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const gridStart = new Date(year, month, 1 - firstDayOfWeek);

  const showPropertyLabel = svcCalPropertyId === 'all' && properties.length > 1;
  const apptsByDate = {};
  svcCalAppts.forEach((a) => { (apptsByDate[a.date] = apptsByDate[a.date] || []).push(a); });
  const requestsByDate = {};
  svcCalRequests.forEach((r) => { (requestsByDate[r.requestedDate] = requestsByDate[r.requestedDate] || []).push(r); });

  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const today = todayStr();
  let html = dayLabels.map((d) => `<div class="cal-daylabel">${d}</div>`).join('');

  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(gridStart);
    cellDate.setDate(gridStart.getDate() + i);
    const y = cellDate.getFullYear();
    const m = String(cellDate.getMonth() + 1).padStart(2, '0');
    const d = String(cellDate.getDate()).padStart(2, '0');
    const dateStr = `${y}-${m}-${d}`;
    const inMonth = cellDate.getMonth() === month;
    const dayAppts = apptsByDate[dateStr] || [];
    const dayRequests = requestsByDate[dateStr] || [];
    const apptChips = dayAppts.slice(0, 2).map((a) =>
      `<div class="cal-appt-chip ${a.status}">${esc(a.serviceType || 'Service')}${showPropertyLabel ? ' · ' + esc(a.propertyName) : ''}</div>`
    ).join('');
    const requestChips = dayAppts.length === 0 ? dayRequests.slice(0, 2).map((r) =>
      `<div class="cal-appt-chip" style="background:#fdf3e0; color:#8a5b00; border-left-color:#c98a00;">Requested${showPropertyLabel ? ' · ' + esc(svcCalPropertyName(r.customerId)) : ''}</div>`
    ).join('') : '';
    const isSelected = svcCalSelectedDate === dateStr;
    html += `
      <div class="cal-cell ${inMonth ? '' : 'other-month'} ${dateStr === today ? 'is-today' : ''}" style="${isSelected ? 'background:#e3f1fb; border-color:#a0522d;' : ''}" onclick="onSvcCalDayClick('${dateStr}')">
        <div class="cal-daynum">${cellDate.getDate()}</div>
        ${apptChips}${requestChips}
      </div>
    `;
    if (i >= firstDayOfWeek + daysInMonth - 1 && (i + 1) % 7 === 0) break;
  }
  document.getElementById('svcCalGrid').innerHTML = html;
}

document.getElementById('svcCalPropertyFilter').addEventListener('change', (e) => {
  svcCalPropertyId = e.target.value === 'all' ? 'all' : Number(e.target.value);
  loadOwnerCalendar();
});

window.onSvcCalDayClick = (dateStr) => {
  svcCalSelectedDate = dateStr;
  renderOwnerCalendarGrid();
  const panel = document.getElementById('svcCalDayPanel');
  panel.classList.remove('hidden');
  if (typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const showPropertyLabel = svcCalPropertyId === 'all' && properties.length > 1;
  const dayAppts = svcCalAppts.filter((a) => a.date === dateStr);
  const dayRequests = svcCalRequests.filter((r) => r.requestedDate === dateStr);
  const isPast = dateStr < todayStr();

  // Existing visits/requests on this day (if any) are always shown first — but unlike
  // before, having something already on the calendar no longer blocks requesting more.
  // An owner with two properties (or a repeat/extra visit at one property) needs to be
  // able to add a second request on a day that already has a scheduled job.
  let existingHtml = '';
  if (dayAppts.length) {
    existingHtml += dayAppts.map((a) => `
      <div style="margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; gap:8px; align-items:center;">
          <strong>${niceDate(a.date)}</strong>
          <span class="badge ${a.status}">${a.status}</span>
        </div>
        ${showPropertyLabel ? `<div class="job-meta">${esc(a.propertyName)}</div>` : ''}
        ${a.serviceType ? `<div class="job-meta">${esc(a.serviceType)}</div>` : ''}
        ${a.addons && a.addons.length ? `<div class="job-meta">Extras: ${a.addons.map((x) => esc(x.name)).join(', ')}</div>` : ''}
        ${a.status === 'scheduled' ? `
          <div style="display:flex; gap:8px; margin-top:6px;">
            <button class="btn small" onclick="moveVisit(${a.id}, ${esc(JSON.stringify(a.date))}, ${esc(JSON.stringify(a.startTime || ''))})">Move</button>
            <button class="btn small danger" onclick="cancelVisit(${a.id}, ${esc(JSON.stringify(a.date))}, ${esc(JSON.stringify(a.startTime || ''))})">Cancel service</button>
          </div>
        ` : ''}
      </div>
    `).join('');
  }
  if (dayRequests.length) {
    existingHtml += dayRequests.map((r) => `
      <div style="margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; gap:8px; align-items:center;">
          <strong>${niceDate(r.requestedDate)}</strong>
          <span class="badge draft">Requested — pending confirmation</span>
        </div>
        ${showPropertyLabel ? `<div class="job-meta">${esc(svcCalPropertyName(r.customerId))}</div>` : ''}
        ${r.notes ? `<div class="job-meta">${esc(r.notes)}</div>` : ''}
        <button class="btn small danger" style="margin-top:6px;" onclick="cancelSvcCalRequest(${r.id})">Cancel request</button>
      </div>
    `).join('');
  }

  if (isPast) {
    panel.innerHTML = existingHtml || `<div class="portal-hint" style="margin:0;">${niceDate(dateStr)} has already passed.</div>`;
    return;
  }

  svcCalRequestAddonIds = new Set();
  svcCalRequestPropertyId = svcCalPropertyId === 'all' ? properties[0].id : svcCalPropertyId;

  if (existingHtml) {
    panel.innerHTML = `
      ${existingHtml}
      <button class="btn small" id="svcCalShowRequestFormBtn" style="margin-top:4px;">+ Request another service this day</button>
    `;
    document.getElementById('svcCalShowRequestFormBtn').addEventListener('click', () => renderSvcCalRequestPanel(dateStr));
    return;
  }

  renderSvcCalRequestPanel(dateStr);
};

window.cancelSvcCalRequest = async (requestId) => {
  await deleteRequest(requestId);
  document.getElementById('svcCalDayPanel').classList.add('hidden');
  svcCalSelectedDate = null;
  loadOwnerCalendar();
};

function renderSvcCalRequestPanel(dateStr) {
  const panel = document.getElementById('svcCalDayPanel');
  const propertyPickerHtml = (svcCalPropertyId === 'all' && properties.length > 1) ? `
    <label>Property
      <select id="svcCalRequestPropertySelect">
        ${properties.map((p) => `<option value="${p.id}" ${p.id === svcCalRequestPropertyId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
      </select>
    </label>
  ` : '';
  const addonsHtml = addonsCatalog.length ? `
    <div class="job-addon-chips" style="margin:6px 0;">
      ${addonsCatalog.map((a) => `
        <button type="button" class="addon-chip ${svcCalRequestAddonIds.has(a.id) ? 'added' : ''}" onclick="toggleSvcCalRequestAddon(${a.id})">
          ${svcCalRequestAddonIds.has(a.id) ? '✓ ' : '+ '}${esc(a.name)} ($${Number(a.price).toFixed(2)})
        </button>
      `).join('')}
    </div>
  ` : '';
  panel.innerHTML = `
    <h3 style="margin:0 0 4px; font-size:15px;">Request service for ${niceDate(dateStr)}</h3>
    ${propertyPickerHtml}
    <label>Notes <span style="font-weight:400; color:#7a8f97;">(optional)</span><input type="text" id="svcCalRequestNotes" placeholder="e.g. extra clean, repair" /></label>
    ${addonsHtml}
    <div id="svcCalRequestError" class="portal-error hidden"></div>
    <div style="display:flex; gap:8px; margin-top:6px;">
      <button class="btn primary" id="svcCalSubmitRequestBtn">Request this day</button>
      <button class="btn small" id="svcCalCancelRequestFormBtn">Never mind</button>
    </div>
  `;
  const propSelect = document.getElementById('svcCalRequestPropertySelect');
  if (propSelect) propSelect.addEventListener('change', () => { svcCalRequestPropertyId = Number(propSelect.value); });
  document.getElementById('svcCalCancelRequestFormBtn').addEventListener('click', () => {
    document.getElementById('svcCalDayPanel').classList.add('hidden');
    svcCalSelectedDate = null;
    renderOwnerCalendarGrid();
  });
  document.getElementById('svcCalSubmitRequestBtn').addEventListener('click', async () => {
    const btn = document.getElementById('svcCalSubmitRequestBtn');
    btn.disabled = true;
    try {
      const notes = document.getElementById('svcCalRequestNotes').value;
      await api('/api/owner/service-requests', {
        method: 'POST',
        body: JSON.stringify({ propertyId: svcCalRequestPropertyId, requestedDate: dateStr, notes, addonIds: Array.from(svcCalRequestAddonIds) }),
      });
      document.getElementById('svcCalDayPanel').classList.add('hidden');
      svcCalSelectedDate = null;
      await loadOwnerCalendar();
      loadRequests();
    } catch (e) {
      const errEl = document.getElementById('svcCalRequestError');
      errEl.textContent = e.message || 'Could not submit request.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });
}

window.toggleSvcCalRequestAddon = (addonId) => {
  if (svcCalRequestAddonIds.has(addonId)) svcCalRequestAddonIds.delete(addonId);
  else svcCalRequestAddonIds.add(addonId);
  renderSvcCalRequestPanel(svcCalSelectedDate);
};

document.getElementById('svcCalPrevBtn').addEventListener('click', () => {
  svcCalMonth = new Date(svcCalMonth.getFullYear(), svcCalMonth.getMonth() - 1, 1);
  renderOwnerCalendarGrid();
});
document.getElementById('svcCalNextBtn').addEventListener('click', () => {
  svcCalMonth = new Date(svcCalMonth.getFullYear(), svcCalMonth.getMonth() + 1, 1);
  renderOwnerCalendarGrid();
});
document.getElementById('svcCalTodayBtn').addEventListener('click', () => {
  const d = new Date();
  svcCalMonth = new Date(d.getFullYear(), d.getMonth(), 1);
  renderOwnerCalendarGrid();
});

// A real form submit (rather than a plain button click) is what makes the browser's
// password manager offer to save these credentials and autofill them next visit.
document.getElementById('passwordLoginFields').addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.classList.add('hidden');
  const username = document.getElementById('loginUsername').value;
  const password = document.getElementById('loginPassword').value;
  try {
    const owner = await api('/api/owner-auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    await enterPortal(owner);
  } catch (e) {
    showError(e.message);
  }
});

document.getElementById('togglePasswordLoginBtn').addEventListener('click', () => {
  const fields = document.getElementById('passwordLoginFields');
  const showingPassword = !fields.classList.contains('hidden');
  fields.classList.toggle('hidden', showingPassword);
  document.getElementById('togglePasswordLoginBtn').textContent = showingPassword
    ? 'Use username & password instead'
    : 'Use email code instead';
  document.getElementById('codeLoginStep1').classList.toggle('hidden', !showingPassword);
  document.getElementById('codeLoginStep2').classList.add('hidden');
  if (!showingPassword) clearPendingLoginCode();
});

// ---- Forgot password (only reachable from the username/password fallback above —
// the default email+code login already doubles as "I forgot my password") ----
let resetPasswordEmail = '';

function hideForgotPasswordViews() {
  document.getElementById('forgotPasswordStep1').classList.add('hidden');
  document.getElementById('forgotPasswordStep2').classList.add('hidden');
}

document.getElementById('showForgotPasswordBtn').addEventListener('click', () => {
  loginError.classList.add('hidden');
  document.getElementById('passwordLoginFields').classList.add('hidden');
  document.getElementById('forgotPasswordEmail').value = document.getElementById('loginUsername').value.includes('@')
    ? document.getElementById('loginUsername').value
    : '';
  document.getElementById('forgotPasswordStep2').classList.add('hidden');
  document.getElementById('forgotPasswordStep1').classList.remove('hidden');
});

document.getElementById('cancelForgotPasswordBtn').addEventListener('click', () => {
  hideForgotPasswordViews();
  document.getElementById('passwordLoginFields').classList.remove('hidden');
});

document.getElementById('forgotPasswordStep1').addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.classList.add('hidden');
  const email = document.getElementById('forgotPasswordEmail').value.trim();
  if (!email) { showError('Please enter your email.'); return; }
  const btn = document.getElementById('sendResetCodeBtn');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    await api('/api/owner-auth/request-password-reset', { method: 'POST', body: JSON.stringify({ email }) });
    resetPasswordEmail = email;
    document.getElementById('resetCodeSentTo').textContent =
      `If ${email} is on file, we've sent it a reset code. Enter it below along with your new password.`;
    document.getElementById('forgotPasswordStep1').classList.add('hidden');
    document.getElementById('forgotPasswordStep2').classList.remove('hidden');
    document.getElementById('resetCodeInput').focus();
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send reset code';
  }
});

document.getElementById('resendResetCodeBtn').addEventListener('click', () => {
  document.getElementById('forgotPasswordEmail').value = resetPasswordEmail;
  document.getElementById('forgotPasswordStep2').classList.add('hidden');
  document.getElementById('forgotPasswordStep1').classList.remove('hidden');
});

document.getElementById('forgotPasswordStep2').addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.classList.add('hidden');
  const code = document.getElementById('resetCodeInput').value.trim();
  const newPassword = document.getElementById('resetNewPassword').value;
  if (!code) { showError('Please enter the code from your email.'); return; }
  if (!newPassword || newPassword.length < 6) { showError('Choose a password with at least 6 characters.'); return; }
  const btn = document.getElementById('submitResetPasswordBtn');
  btn.disabled = true;
  try {
    const owner = await api('/api/owner-auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email: resetPasswordEmail, code, newPassword }),
    });
    hideForgotPasswordViews();
    await enterPortal(owner);
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
  }
});

let codeLoginEmail = '';

async function sendLoginCode() {
  loginError.classList.add('hidden');
  const email = document.getElementById('codeEmail').value.trim();
  if (!email) { showError('Please enter your email.'); return; }
  const btn = document.getElementById('sendCodeBtn');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    await api('/api/owner-auth/request-code', { method: 'POST', body: JSON.stringify({ email }) });
    codeLoginEmail = email;
    savePendingLoginCode(email);
    document.getElementById('codeSentTo').textContent = `We sent a code to ${email}. Enter it below (check spam if it doesn't show up in a minute).`;
    document.getElementById('codeLoginStep1').classList.add('hidden');
    document.getElementById('codeLoginStep2').classList.remove('hidden');
    document.getElementById('codeInput').focus();
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send me a code';
  }
}

document.getElementById('codeLoginStep1').addEventListener('submit', (e) => {
  e.preventDefault();
  sendLoginCode();
});

document.getElementById('resendCodeBtn').addEventListener('click', async () => {
  document.getElementById('codeEmail').value = codeLoginEmail;
  document.getElementById('codeLoginStep2').classList.add('hidden');
  document.getElementById('codeLoginStep1').classList.remove('hidden');
});

async function verifyLoginCode() {
  loginError.classList.add('hidden');
  const code = document.getElementById('codeInput').value.trim();
  if (!code) { showError('Please enter the code from your email.'); return; }
  const btn = document.getElementById('verifyCodeBtn');
  btn.disabled = true;
  try {
    const owner = await api('/api/owner-auth/verify-code', { method: 'POST', body: JSON.stringify({ email: codeLoginEmail, code }) });
    clearPendingLoginCode();
    await enterPortal(owner);
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('codeLoginStep2').addEventListener('submit', (e) => {
  e.preventDefault();
  verifyLoginCode();
});

logoutBtn.addEventListener('click', async () => {
  await api('/api/owner-auth/logout', { method: 'POST' });
  checkSession();
});

// ---- Self sign-up (brand-new owners with no admin-provisioned account yet) ----

document.getElementById('showSignupBtn').addEventListener('click', () => {
  loginError.classList.add('hidden');
  loginView.classList.add('hidden');
  document.getElementById('signupError').classList.add('hidden');
  signupView.classList.remove('hidden');
});

document.getElementById('backToLoginBtn').addEventListener('click', () => {
  signupView.classList.add('hidden');
  loginView.classList.remove('hidden');
});

document.getElementById('signupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('signupError');
  errEl.classList.add('hidden');
  const name = document.getElementById('signupName').value.trim();
  const email = document.getElementById('signupEmail').value.trim();
  const phone = document.getElementById('signupPhone').value.trim();
  const username = document.getElementById('signupUsername').value.trim();
  const password = document.getElementById('signupPassword').value;
  if (!name || !email || !password) {
    errEl.textContent = 'Name, email, and a password are required.';
    errEl.classList.remove('hidden');
    return;
  }
  const btn = document.getElementById('createAccountBtn');
  btn.disabled = true;
  try {
    await api('/api/owner-auth/signup', {
      method: 'POST',
      body: JSON.stringify({ name, email, phone, username, password }),
    });
    // Signup already logged them in (see routes/ownerAuth.js — it sets
    // req.session.ownerId before responding), so this session cookie is still valid
    // when they come back. Sending them to the marketing site's confirmation page
    // here — instead of straight into the Terms of Service gate / dashboard — is
    // deliberate: "your account has been created" is true at this exact moment, and
    // that page's own "Go to my account" button is what brings them back into the
    // portal (still logged in) to actually agree to terms and get started.
    window.location.href = 'https://highdesertspaservice.com/account-created';
  } catch (e) {
    errEl.textContent = e.message;
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// ---- Newsletter opt in/out ----
document.getElementById('newsletterToggle').addEventListener('change', async (e) => {
  const statusEl = document.getElementById('newsletterToggleStatus');
  const subscribed = e.target.checked;
  e.target.disabled = true;
  try {
    await api('/api/owner/newsletter-subscription', { method: 'PUT', body: JSON.stringify({ subscribed }) });
    statusEl.textContent = subscribed ? 'Saved — you\'re on the list.' : "Saved — you're unsubscribed.";
  } catch (err) {
    e.target.checked = !subscribed;
    statusEl.textContent = 'Could not save that — please try again.';
  } finally {
    e.target.disabled = false;
  }
});

// ---- Job-completion email opt in/out (off by default, unlike the newsletter) ----
document.getElementById('jobCompletionEmailToggle').addEventListener('change', async (e) => {
  const statusEl = document.getElementById('jobCompletionEmailToggleStatus');
  const enabled = e.target.checked;
  e.target.disabled = true;
  try {
    await api('/api/owner/job-completion-emails', { method: 'PUT', body: JSON.stringify({ enabled }) });
    statusEl.textContent = enabled ? "Saved — you'll get an email each time a visit is completed." : 'Saved — turned off.';
  } catch (err) {
    e.target.checked = !enabled;
    statusEl.textContent = 'Could not save that — please try again.';
  } finally {
    e.target.disabled = false;
  }
});

// ---- Autopay: save a card, get new invoices charged automatically instead of having
// to pay each one by hand. Owner-wide, not per-property — set up once, applies to
// every property's invoices. The actual charging happens server-side (lib/autopay.js)
// whenever a new invoice is created; this is just the on/off switch + card display.
function renderAutopayCard() {
  const statusEl = document.getElementById('autopayStatus');
  const enableBtn = document.getElementById('enableAutopayBtn');
  const disableBtn = document.getElementById('disableAutopayBtn');
  const card = document.getElementById('autopayCard');
  if (card) card.classList.toggle('hidden', !onlinePayments && !currentOwner.autopayEnabled);
  if (currentOwner.autopayEnabled) {
    const brand = currentOwner.autopayCardBrand
      ? currentOwner.autopayCardBrand.charAt(0).toUpperCase() + currentOwner.autopayCardBrand.slice(1)
      : 'Card';
    const cardDesc = currentOwner.autopayCardLast4 ? `${brand} ending in ${currentOwner.autopayCardLast4}` : 'a card on file';
    statusEl.innerHTML = `<span style="color:#256b32;">✓ Autopay is on</span> — new invoices are automatically charged to ${esc(cardDesc)}. No need to pay them by hand.`;
    enableBtn.classList.add('hidden');
    disableBtn.classList.remove('hidden');
  } else {
    statusEl.textContent = "Save a card and we'll automatically charge each new invoice — no more remembering to pay manually.";
    enableBtn.classList.remove('hidden');
    disableBtn.classList.add('hidden');
  }
}

document.getElementById('enableAutopayBtn').addEventListener('click', async () => {
  const btn = document.getElementById('enableAutopayBtn');
  btn.disabled = true;
  try {
    const result = await api('/api/owner/autopay/start', { method: 'POST' });
    window.location.href = result.url;
  } catch (e) {
    alert(e.message || 'Could not start autopay setup.');
    btn.disabled = false;
  }
});

document.getElementById('disableAutopayBtn').addEventListener('click', async () => {
  if (!confirm('Turn off autopay? Future invoices will go back to needing to be paid manually.')) return;
  const btn = document.getElementById('disableAutopayBtn');
  btn.disabled = true;
  try {
    await api('/api/owner/autopay/cancel', { method: 'POST' });
    currentOwner.autopayEnabled = false;
    currentOwner.autopayCardBrand = null;
    currentOwner.autopayCardLast4 = null;
    renderAutopayCard();
  } catch (e) {
    alert(e.message || 'Could not turn off autopay.');
  } finally {
    btn.disabled = false;
  }
});

// ---- Account settings: let the owner correct their own name/email/phone/username,
// or set/change their password. A current password is only demanded when one is
// already set (owner.hasPassword) — many owners never set one and log in with an
// emailed code instead (see codeLoginStep1/2 above), so requiring a "current"
// password that doesn't exist would make it impossible to ever set a first one.
function renderAccountSettings() {
  const metaEl = document.getElementById('accountSettingsMeta');
  metaEl.textContent = `${currentOwner.username || 'no username set'} · ${currentOwner.email || 'no email on file'}`;
}

document.getElementById('editAccountBtn').addEventListener('click', () => {
  document.getElementById('acctName').value = currentOwner.name || '';
  document.getElementById('acctEmail').value = currentOwner.email || '';
  document.getElementById('acctPhone').value = currentOwner.phone || '';
  document.getElementById('acctUsername').value = currentOwner.username || '';
  document.getElementById('acctNewPassword').value = '';
  document.getElementById('acctCurrentPassword').value = '';
  document.getElementById('acctCurrentPasswordRow').classList.toggle('hidden', !currentOwner.hasPassword);
  document.getElementById('editAccountError').classList.add('hidden');
  document.getElementById('editAccountForm').classList.remove('hidden');
});

document.getElementById('cancelEditAccountBtn').addEventListener('click', () => {
  document.getElementById('editAccountForm').classList.add('hidden');
});

document.getElementById('saveAccountBtn').addEventListener('click', async () => {
  const errEl = document.getElementById('editAccountError');
  errEl.classList.add('hidden');
  const body = {
    name: document.getElementById('acctName').value.trim(),
    email: document.getElementById('acctEmail').value.trim(),
    phone: document.getElementById('acctPhone').value.trim(),
    username: document.getElementById('acctUsername').value.trim(),
  };
  const newPassword = document.getElementById('acctNewPassword').value;
  if (newPassword) {
    body.password = newPassword;
    body.currentPassword = document.getElementById('acctCurrentPassword').value;
  }
  const btn = document.getElementById('saveAccountBtn');
  btn.disabled = true;
  try {
    const updated = await api('/api/owner/account', { method: 'PUT', body: JSON.stringify(body) });
    currentOwner = updated;
    document.getElementById('welcomeMsg').textContent = `Hi ${updated.name}`;
    renderAccountSettings();
    document.getElementById('editAccountForm').classList.add('hidden');
  } catch (e) {
    errEl.textContent = e.message || 'Could not save your changes.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// Stripe's hosted "save a card" page redirects back here with ?autopay=success or
// ?autopay=cancelled. On success, the webhook that actually flips autopayEnabled to
// true (routes/stripeWebhook.js) may not have landed yet by the time the owner's
// browser gets back here — so this polls /api/owner-auth/me a few times rather than
// just trusting the redirect happened, which would show "off" for a few seconds even
// though it's about to turn on.
function handleAutopayRedirect() {
  const params = new URLSearchParams(window.location.search);
  const result = params.get('autopay');
  if (!result) return;
  window.history.replaceState({}, '', window.location.pathname);
  if (result === 'success') {
    document.getElementById('autopayStatus').textContent = 'Finishing setup — this can take a few seconds…';
    pollForAutopayCompletion(6);
  }
}

async function pollForAutopayCompletion(attemptsLeft) {
  if (attemptsLeft <= 0) return;
  try {
    const owner = await api('/api/owner-auth/me');
    currentOwner.autopayEnabled = owner.autopayEnabled;
    currentOwner.autopayCardBrand = owner.autopayCardBrand;
    currentOwner.autopayCardLast4 = owner.autopayCardLast4;
    renderAutopayCard();
    if (owner.autopayEnabled) return;
  } catch (e) {
    // keep polling — a transient failure here shouldn't give up on showing the final state
  }
  setTimeout(() => pollForAutopayCompletion(attemptsLeft - 1), 1500);
}

// ---- Repair properties: opt out of routine maintenance service ----
document.getElementById('maintenanceOptOutToggle').addEventListener('change', async (e) => {
  const statusEl = document.getElementById('maintenanceOptOutStatus');
  const optOut = e.target.checked;
  e.target.disabled = true;
  try {
    const result = await api(`/api/owner/properties/${selectedPropertyId}/maintenance-opt-out`, {
      method: 'PUT',
      body: JSON.stringify({ optOut }),
    });
    const p = properties.find((x) => x.id === selectedPropertyId);
    if (p) p.maintenanceOptOut = result.maintenanceOptOut;
    statusEl.textContent = optOut
      ? "Saved — you're opted out. We won't offer this property a recurring maintenance schedule."
      : "Saved — you're opted back in. Set up a schedule above any time.";
    await loadServiceSetup();
  } catch (err) {
    e.target.checked = !optOut;
    statusEl.textContent = 'Could not save that — please try again.';
  } finally {
    e.target.disabled = false;
  }
});

// ---- Live address check for the add/edit property forms ----
// Same purpose as verifyAddressField in the admin's app.js: a heads-up as the owner
// types, before they hit Save. The actual save is what really enforces this
// (see POST/PUT /api/owner/properties in routes/ownerPortal.js) — an address is
// required, and one the map can't find is rejected there regardless of whether this
// check ran at all.
const lastVerifiedPropertyAddress = {};

// A manually-placed pin, keyed by input id ('apAddress' / 'epAddress'). Tagged with
// forAddress so a save only actually uses it if the address text hasn't changed since
// the pin was placed — editing the address after pinning invalidates the old pin
// rather than silently attaching it to different text.
const manualPins = {};

// One Leaflet map instance per container, reused across checks instead of recreated
// each time (Leaflet doesn't like being initialized twice on the same element) — just
// re-centered and the marker moved when the address changes.
const propertyAddressMaps = {};

const OSM_TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';

// Used as the starting view for the manual-pin picker when we have no coordinates at
// all to center on yet (a brand-new property, address not found) — centered on this
// business's own service area — update this once you know Michael's shop location, it only affects where the manual-pin map first opens before an address is typed — so the first click
// already lands roughly in the right place instead of some random default.
const DEFAULT_MAP_CENTER = { lat: 44.0582, lng: -121.3153 }; // placeholder: Bend, OR

// Shows (or updates) a small map with a pin at the given coordinates so the owner can
// visually confirm "yes, that's my property" before saving — not just trust a text
// match. Not click-to-move; see enableManualPinPicker below for the fallback flow
// where the owner sets the location themselves. The container starts hidden
// (class="hidden" in owner.html) since Leaflet can't size itself correctly inside a
// display:none element; invalidateSize() after un-hiding fixes the "gray tiles" issue
// that otherwise happens.
function showAddressMap(containerId, lat, lng, label) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.classList.remove('hidden');
  let map = propertyAddressMaps[containerId];
  if (!map) {
    map = L.map(containerId).setView([lat, lng], 16);
    L.tileLayer(OSM_TILE_URL, { maxZoom: 19, attribution: OSM_ATTRIBUTION }).addTo(map);
    map.__marker = L.marker([lat, lng]).addTo(map);
    propertyAddressMaps[containerId] = map;
  } else {
    map.off('click'); // in case this map was previously in manual-pin-picker mode
    map.setView([lat, lng], 16);
    if (!map.__marker) map.__marker = L.marker([lat, lng]).addTo(map);
    else map.__marker.setLatLng([lat, lng]);
  }
  if (label) map.__marker.bindPopup(esc(label));
  setTimeout(() => map.invalidateSize(), 0);
}

// Fallback for when the text search can't find a real address (misspelling, a street
// too new or obscure for the free geocoder to have indexed, etc.) — shows a map the
// owner can click on to mark the actual spot themselves. onPick(lat, lng) fires on
// every click, so clicking again just moves the pin rather than dropping a new one.
function enableManualPinPicker(containerId, center, onPick) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.classList.remove('hidden');
  let map = propertyAddressMaps[containerId];
  if (!map) {
    map = L.map(containerId).setView([center.lat, center.lng], 13);
    L.tileLayer(OSM_TILE_URL, { maxZoom: 19, attribution: OSM_ATTRIBUTION }).addTo(map);
    propertyAddressMaps[containerId] = map;
  } else {
    map.setView([center.lat, center.lng], 13);
    if (map.__marker) { map.removeLayer(map.__marker); map.__marker = null; }
  }
  map.off('click');
  map.on('click', (e) => {
    if (map.__marker) map.__marker.setLatLng(e.latlng);
    else map.__marker = L.marker(e.latlng).addTo(map);
    onPick(e.latlng.lat, e.latlng.lng);
  });
  setTimeout(() => map.invalidateSize(), 0);
}

function hideAddressMap(containerId) {
  const map = propertyAddressMaps[containerId];
  if (map) map.off('click');
  const container = document.getElementById(containerId);
  if (container) container.classList.add('hidden');
}

async function checkPropertyAddressField(inputId, statusId) {
  const input = document.getElementById(inputId);
  const statusEl = document.getElementById(statusId);
  const mapId = inputId === 'apAddress' ? 'apAddressMap' : 'epAddressMap';
  const address = input.value.trim();
  if (!address) {
    statusEl.textContent = '';
    lastVerifiedPropertyAddress[inputId] = null;
    manualPins[inputId] = null;
    hideAddressMap(mapId);
    return;
  }
  if (address === lastVerifiedPropertyAddress[inputId]) return;
  manualPins[inputId] = null; // address text changed — any earlier manual pin no longer applies
  statusEl.textContent = 'Checking address…';
  try {
    const result = await api('/api/owner/verify-address', { method: 'POST', body: JSON.stringify({ address }) });
    lastVerifiedPropertyAddress[inputId] = address;
    if (result.found) {
      statusEl.innerHTML = `<span style="color:#256b32;">✓ Found: ${esc(result.displayName)}</span>`;
      showAddressMap(mapId, result.lat, result.lng, result.displayName);
    } else {
      statusEl.innerHTML = `<span style="color:#a3382f;">⚠ Couldn't find this address automatically — click the map below to mark the exact spot, and we'll save that location instead.</span>`;
      enableManualPinPicker(mapId, DEFAULT_MAP_CENTER, (lat, lng) => {
        manualPins[inputId] = { lat, lng, forAddress: address };
        statusEl.innerHTML = `<span style="color:#256b32;">📍 Location set manually — ready to save.</span>`;
      });
    }
  } catch (e) {
    statusEl.textContent = '';
    hideAddressMap(mapId);
  }
}

document.getElementById('apAddress').addEventListener('blur', () => checkPropertyAddressField('apAddress', 'apAddressVerifyStatus'));
document.getElementById('epAddress').addEventListener('blur', () => checkPropertyAddressField('epAddress', 'epAddressVerifyStatus'));

// ---- Owner self-service: add a property ----
document.getElementById('showAddPropertyBtn').addEventListener('click', () => {
  document.getElementById('addPropertyRow').classList.add('hidden');
  document.getElementById('addPropertyForm').classList.remove('hidden');
  document.getElementById('apAddressVerifyStatus').textContent = '';
  lastVerifiedPropertyAddress.apAddress = null;
  manualPins.apAddress = null;
  hideAddressMap('apAddressMap');
});

document.getElementById('cancelAddPropertyBtn').addEventListener('click', () => {
  document.getElementById('addPropertyForm').classList.add('hidden');
  document.getElementById('addPropertyRow').classList.remove('hidden');
  document.getElementById('addPropertyError').classList.add('hidden');
});

document.getElementById('saveNewPropertyBtn').addEventListener('click', async () => {
  const errEl = document.getElementById('addPropertyError');
  errEl.classList.add('hidden');
  const name = document.getElementById('apName').value.trim();
  const address = document.getElementById('apAddress').value.trim();
  const type = document.getElementById('apType').value;
  if (!name) {
    errEl.textContent = 'Please enter a property name.';
    errEl.classList.remove('hidden');
    return;
  }
  if (!address) {
    errEl.textContent = 'An address is required so we can find your property on the map.';
    errEl.classList.remove('hidden');
    return;
  }
  const btn = document.getElementById('saveNewPropertyBtn');
  btn.disabled = true;
  try {
    const body = { name, address, type };
    const pin = manualPins.apAddress;
    if (pin && pin.forAddress === address) { body.manualLat = pin.lat; body.manualLng = pin.lng; }
    const created = await api('/api/owner/properties', { method: 'POST', body: JSON.stringify(body) });
    document.getElementById('apName').value = '';
    document.getElementById('apAddress').value = '';
    document.getElementById('apType').value = 'residential';
    manualPins.apAddress = null;
    hideAddressMap('apAddressMap');
    // Select the property just created (rather than always defaulting to properties[0])
    // so a newly-added vacation property's Booking calendar tab — and the iCal field on
    // it — shows up immediately, with no extra manual switch required.
    pendingSelectPropertyId = created.id;
    await checkSession();
  } catch (e) {
    errEl.textContent = e.message || 'Could not save that property.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

checkSession();
