// Simple file-based JSON data store — no native dependencies, works anywhere Node runs.
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
// Last known-good copy of data.json, refreshed just before every save. If data.json is ever
// found damaged on startup, the app recovers from this instead of starting blank.
const BACKUP_FILE = path.join(DATA_DIR, 'data.json.bak');
// Saves are written here first and then renamed over data.json in one step, so a restart or
// crash in the middle of a save can never leave data.json half-written.
const TMP_FILE = path.join(DATA_DIR, 'data.json.tmp');
// Deliberately kept OUTSIDE of DATA_DIR: on hosts with a persistent disk mounted at the
// data/ folder (e.g. Render), the disk's contents replace whatever was checked into git
// at that path — including this seed file — so it has to live somewhere the disk mount
// never touches, or a fresh/empty disk boots with zero customers instead of falling back
// to the seed roster.
const SEED_CUSTOMERS_FILE = path.join(__dirname, '..', 'seed', 'seed-customers.json');

const COLLECTIONS = ['customers', 'owners', 'technicians', 'appointments', 'invoices', 'bookings', 'serviceRequests', 'admins', 'services', 'addons', 'techTimeOff', 'timeEntries', 'payouts', 'bankConnections', 'bankAccounts', 'bankTransactions', 'budgets', 'budgetRules'];

function buildDefaultData() {
  const data = {
    customers: [],
    owners: [],
    technicians: [],
    appointments: [],
    invoices: [],
    bookings: [],
    serviceRequests: [],
    admins: [],
    services: [],
    addons: [],
    // One row per blocked day, e.g. { id, technicianId, date: 'YYYY-MM-DD', note }.
    // A multi-day request from the tech portal explodes into one row per date rather
    // than a start/end range, so every other calendar in the app (which already knows
    // how to render single-day chips) can show it without any extra range-spanning logic.
    techTimeOff: [],
    // One row per clock-in "session", e.g. { id, technicianId, date: 'YYYY-MM-DD',
    // clockInAt: ISO string, clockOutAt: ISO string|null, gasStipendAdded: bool }.
    // A tech can clock in/out more than once in the same day (e.g. a lunch break); the
    // $10 gas stipend is only ever added on the FIRST entry created for a given
    // tech+date so it never doubles up. See routes/techPortal.js clock-in/out.
    timeEntries: [],
    // One row per payment actually made to a technician outside this app (cash,
    // Venmo, a paper check, whatever) — e.g. { id, technicianId, amount, date,
    // note }. This is deliberately separate from timeEntries' computed "Pay"
    // figure (hours × rate): that's what's OWED for a given day; a payout is a
    // record that money actually changed hands, which the office needs to track
    // by hand since payment doesn't happen inside this app. See routes/payouts.js.
    payouts: [],
    settings: {
      depotAddress: '',
      depotLat: null,
      depotLng: null,
      googleReviewUrl: '',
      // Where to email the admin when a new account is created without the admin
      // doing it themselves (currently just owner self-signups — see
      // lib/notifications.js). Blank means notifications are skipped (still logged
      // to the server console either way).
      notificationEmail: '',
    },
    nextId: { customers: 1, owners: 1, technicians: 1, appointments: 1, invoices: 1, bookings: 1, serviceRequests: 1, admins: 1, services: 1, addons: 1, techTimeOff: 1, timeEntries: 1, payouts: 1 },
  };

  // On a brand-new data file, pre-load the customer roster from data/seed-customers.json
  // if one exists. This also means that on hosts without persistent disk (e.g. Render's
  // free tier), the customer list will always come back after a restart even though
  // appointments/invoices added since won't — see README for upgrading to a paid plan
  // with a disk for full persistence.
  if (fs.existsSync(SEED_CUSTOMERS_FILE)) {
    try {
      const seed = JSON.parse(fs.readFileSync(SEED_CUSTOMERS_FILE, 'utf-8'));
      let id = 1;
      data.customers = seed.map((c) => ({
        id: id++,
        name: c.name || '',
        email: c.email || '',
        phone: c.phone || '',
        address: c.address || '',
        type: c.type || 'residential',
        notes: c.notes || '',
        createdAt: new Date().toISOString(),
      }));
      data.nextId.customers = id;
    } catch (e) {
      // ignore malformed seed file, fall back to empty customer list
    }
  }

  return data;
}

function loadSeedCustomers() {
  if (!fs.existsSync(SEED_CUSTOMERS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(SEED_CUSTOMERS_FILE, 'utf-8'));
  } catch (e) {
    return [];
  }
}

// Safety net for when a host's persistent disk got created/reset and wiped the live
// customer list back to zero (see SEED_CUSTOMERS_FILE comment above). Only ever adds
// the backup roster on top of an EMPTY customer list — never touches/duplicates data
// if any customers already exist, so it's safe to trigger more than once.
function restoreSeedCustomersIfEmpty() {
  const data = readData();
  if (data.customers.length > 0) {
    return { restored: false, count: data.customers.length };
  }
  const seed = loadSeedCustomers();
  let id = data.nextId.customers || 1;
  data.customers = seed.map((c) => ({
    id: id++,
    name: c.name || '',
    email: c.email || '',
    phone: c.phone || '',
    address: c.address || '',
    type: c.type || 'residential',
    notes: c.notes || '',
    createdAt: new Date().toISOString(),
  }));
  data.nextId.customers = id;
  writeData(data);
  return { restored: true, count: data.customers.length };
}

// One-time (but safe-to-repeat) setup for two catalog entries the repair-account
// feature depends on existing out of the box, rather than making the admin add them
// by hand in Settings before repair accounts and the emergency-service option work:
//   - "Diagnostic Visit" service, flat $125 — the standard charge for a repair-type
//     property's first/only visit; the admin still picks it manually on the
//     appointment like any other service, this just makes sure it's there to pick.
//   - "Emergency Service (within 24 hrs)" addon, $75 — shows up automatically in the
//     owner portal's existing "Request service" addon picker (see renderRequestAddon
//     Options in public/owner.js) for every property type, since that UI already
//     lists every addon in the catalog with no per-type filtering.
// Matches by name (case-insensitive) so it never creates a duplicate if the admin
// already has one, or if this runs again on every server restart.
function ensureDefaultCatalogEntries() {
  const data = readData();
  let changed = false;

  const hasDiagnostic = data.services.some(
    (s) => (s.name || '').trim().toLowerCase() === 'diagnostic visit'
  );
  if (!hasDiagnostic) {
    const id = data.nextId.services || 1;
    data.nextId.services = id + 1;
    data.services.push({
      id,
      name: 'Diagnostic Visit',
      pricingMode: 'flat',
      defaultPrice: 125,
      frequencyPrices: {},
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }

  const hasEmergency = data.addons.some(
    (a) => (a.name || '').trim().toLowerCase() === 'emergency service (within 24 hrs)'
  );
  if (!hasEmergency) {
    const id = data.nextId.addons || 1;
    data.nextId.addons = id + 1;
    data.addons.push({
      id,
      name: 'Emergency Service (within 24 hrs)',
      price: 75,
      createdAt: new Date().toISOString(),
    });
    changed = true;
  }

  if (changed) writeData(data);
  return { diagnosticServiceAdded: !hasDiagnostic, emergencyAddonAdded: !hasEmergency };
}

// Write a whole file safely: write to a temp file, flush it to disk, then rename it into place.
// The rename is atomic, so readers only ever see the old file or the complete new one.
function writeFileAtomic(file, contents) {
  const fd = fs.openSync(TMP_FILE, 'w');
  try {
    fs.writeSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(TMP_FILE, file);
}

// Returns the parsed JSON in `file`, or null if it's missing, empty or not valid JSON.
function readJsonOrNull(file) {
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function ensureFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DATA_FILE)) return;
  // data.json is missing. If a backup exists this is NOT a first run, so restore it rather
  // than starting with a blank database.
  const backup = readJsonOrNull(BACKUP_FILE);
  if (backup) {
    console.error('[store] data.json was missing — restored it from data.json.bak.');
    writeFileAtomic(DATA_FILE, JSON.stringify(backup, null, 2));
    return;
  }
  // Genuine first run: no data and no backup.
  writeFileAtomic(DATA_FILE, JSON.stringify(buildDefaultData(), null, 2));
}

// Fill in any collections/nextId counters missing from an older data.json
// (e.g. one written before bookings/serviceRequests existed) so reads/writes never crash.
function migrate(data) {
  if (!data.nextId) data.nextId = {};
  COLLECTIONS.forEach((c) => {
    if (!Array.isArray(data[c])) data[c] = [];
    if (typeof data.nextId[c] !== 'number') {
      data.nextId[c] = data[c].reduce((max, item) => Math.max(max, item.id || 0), 0) + 1;
    }
  });
  if (!data.settings || typeof data.settings !== 'object') {
    data.settings = { depotAddress: '', depotLat: null, depotLng: null, notificationEmail: '' };
  }
  return data;
}

function getSettings() {
  return readData().settings;
}

function updateSettings(updates) {
  const data = readData();
  data.settings = { ...data.settings, ...updates };
  writeData(data);
  return data.settings;
}

// In-memory cache of the parsed data.json, so getAll/getById (called constantly —
// e.g. once per line item every time an appointments/invoices/etc. list is enriched
// with related records) don't do a synchronous full-file read + JSON.parse from disk
// on every single call. This was the actual cause of "the schedule loads slowly":
// loading the Calendar view fetches every appointment ever created (no date filter),
// and each one was separately triggering two more full data.json reads from disk
// (once for its customer, once for its technician) just to fill in names/addresses —
// so the response time scaled with both the appointment count AND the file's total
// size, and kept getting worse as more history piled up.
// Safe to cache for the life of the process because this is a single Node process
// with no clustering, and store.js is the only code anywhere that ever touches
// data.json — every write goes through writeData() below, which updates this same
// cache, so nothing can silently drift out of sync with what's on disk.
let cache = null;

function readData() {
  if (cache) return cache;
  ensureFile();
  let parsed = readJsonOrNull(DATA_FILE);
  if (parsed) {
    // Good file on startup: refresh the backup now, so there's always one even before the
    // first save.
    try { fs.copyFileSync(DATA_FILE, BACKUP_FILE); } catch (e) { /* not fatal */ }
  } else {
    // NEVER fall back to a blank database here: that silently overwrote every customer,
    // owner and technician account once already. Recover from the backup, or stop.
    const damagedCopy = `${DATA_FILE}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try { fs.copyFileSync(DATA_FILE, damagedCopy); } catch (e) { /* keep going */ }
    const backup = readJsonOrNull(BACKUP_FILE);
    if (!backup) {
      throw new Error(
        `[store] data.json is damaged and there is no usable data.json.bak. Refusing to start with ` +
        `blank data so nothing gets overwritten. The damaged file was kept as ${path.basename(damagedCopy)}. ` +
        `Restore the data disk from a snapshot, then restart.`
      );
    }
    console.error(`[store] data.json was damaged — recovered from data.json.bak (damaged copy kept as ${path.basename(damagedCopy)}).`);
    writeFileAtomic(DATA_FILE, JSON.stringify(backup, null, 2));
    parsed = backup;
  }
  cache = migrate(parsed);
  return cache;
}

function writeData(data) {
  // Keep the previous good version as a backup before replacing it. data.json is only ever
  // produced by writeFileAtomic, so the copy being backed up is always complete.
  if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, BACKUP_FILE);
  writeFileAtomic(DATA_FILE, JSON.stringify(data, null, 2));
  cache = data;
}

function nextId(collection) {
  const data = readData();
  const id = data.nextId[collection] || 1;
  data.nextId[collection] = id + 1;
  writeData(data);
  return id;
}

// Generic CRUD helpers
function getAll(collection) {
  return readData()[collection] || [];
}

function getById(collection, id) {
  return getAll(collection).find((item) => item.id === Number(id));
}

function create(collection, item) {
  const data = readData();
  const id = data.nextId[collection] || 1;
  data.nextId[collection] = id + 1;
  const newItem = { id, ...item, createdAt: new Date().toISOString() };
  data[collection].push(newItem);
  writeData(data);
  return newItem;
}

function update(collection, id, updates) {
  const data = readData();
  const idx = data[collection].findIndex((item) => item.id === Number(id));
  if (idx === -1) return null;
  data[collection][idx] = {
    ...data[collection][idx],
    ...updates,
    id: Number(id),
    updatedAt: new Date().toISOString(),
  };
  writeData(data);
  return data[collection][idx];
}

function remove(collection, id) {
  const data = readData();
  const before = data[collection].length;
  data[collection] = data[collection].filter((item) => item.id !== Number(id));
  writeData(data);
  return data[collection].length < before;
}

module.exports = { readData, writeData, getAll, getById, create, update, remove, nextId, getSettings, updateSettings, restoreSeedCustomersIfEmpty, ensureDefaultCatalogEntries };
