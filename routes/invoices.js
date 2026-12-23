const express = require('express');
const store = require('../lib/store');
const { sendEmail } = require('../lib/mailer');
const ai = require('../lib/ai');
const { invoiceDescription } = require('../lib/invoiceDescription');
const waveSync = require('../lib/waveSync');
const { ownerQualifiesForMonthly } = require('../lib/monthlyInvoice');
const { attemptAutopay, resolveOwnerForInvoice } = require('../lib/autopay');
const { resyncAllDraftInvoices } = require('../lib/autoInvoice');
const { sendPaymentReceipt, propertyReference } = require('../lib/receipt');
const { buildInvoicePdf, pdfDocToBuffer } = require('../lib/invoicePdf');
const stripe = require('../lib/stripeClient');
const { businessDate, businessDateDaysAgo } = require('../lib/timezone');
const { payLinkFor } = require('../lib/payToken');
const router = express.Router();

// The invoice's public pay link (random token — see lib/payToken.js), for "View" in the dashboard.
router.get('/:id/pay-link', (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  res.json({ url: payLinkFor(`${req.protocol}://${req.get('host')}`, invoice) });
});

function money(n) {
  return '$' + Number(n || 0).toFixed(2);
}

// A combined invoice is any invoice with bundled-in lineItems (see
// lib/monthlyInvoice.js) — that covers two different bundling scopes:
//   - owner-wide: every property an owner has, rolled into one bill. No single
//     customerId (it isn't any one property's invoice), so it's named after the owner
//     plus a property count.
//   - per-property: one property's jobs for the month, rolled into that property's own
//     bill. customerId IS set (it's this property's invoice, same as any normal
//     invoice) — an ownerId may also be set alongside it just so billing/autopay still
//     resolves to the owner, but display-wise this should read as "this property's
//     invoice," not "this owner's invoice."
// Who an invoice actually gets emailed to — the linked owner (if there is one) is
// preferred over the home's own email even for a single-home invoice, since owners
// are the billed party and a home often has no email on file at all (e.g. a vacation
// rental only the owner ever logs into). Falls back to the home's own email only
// when there's no linked owner account.
function resolveInvoiceRecipient(invoice) {
  if (invoice.ownerId) {
    const owner = store.getById('owners', invoice.ownerId);
    return owner && owner.email ? { email: owner.email, name: owner.name } : null;
  }
  const customer = store.getById('customers', invoice.customerId);
  if (!customer) return null;
  if (customer.ownerId) {
    const owner = store.getById('owners', customer.ownerId);
    if (owner && owner.email) return { email: owner.email, name: owner.name };
  }
  return customer.email ? { email: customer.email, name: customer.name } : null;
}

function enrich(inv) {
  const hasLineItems = Array.isArray(inv.lineItems) && inv.lineItems.length > 0;
  if (!inv.customerId && inv.ownerId) {
    const owner = store.getById('owners', inv.ownerId);
    const propertyCount = new Set((inv.lineItems || []).map((li) => li.customerId)).size;
    const combinedRecipient = resolveInvoiceRecipient(inv);
    return {
      ...inv,
      customerName: `${owner ? owner.name : 'Unknown owner'} — ${propertyCount} propert${propertyCount === 1 ? 'y' : 'ies'}`,
      // Used by the admin Invoices table to section invoices by owner instead of
      // listing every property flat — see public/app.js#renderInvoiceTable.
      ownerName: owner ? owner.name : null,
      isCombined: true,
      // A combined invoice IS the thing that needs sending/collecting — never deferred.
      isMonthlyDeferred: false,
      autopayReady: invoiceAutopayReady(inv),
      // Exactly who "Email invoice" will send to — computed the same way the actual
      // send does (see resolveInvoiceRecipient above), so the admin can see and
      // double-check the real recipient in the UI *before* clicking send, not just
      // after. Never derived from anything display-only (like customerName) so this
      // can't silently drift out of sync with where the email actually goes.
      recipientName: combinedRecipient ? combinedRecipient.name : null,
      recipientEmail: combinedRecipient ? combinedRecipient.email : null,
    };
  }
  const customer = store.getById('customers', inv.customerId);
  const owner = customer && customer.ownerId ? store.getById('owners', customer.ownerId) : null;
  // A per-job draft invoice for a monthly-billed (or vacation-rental) owner isn't
  // something that needs office action the moment a tech completes the job — it's
  // meant to just sit and accumulate until "Generate monthly invoice" rolls it into
  // a combined bill (see lib/monthlyInvoice.js and the Monthly tab). Flagged here,
  // in one place, so both the Money queue and the classic Invoices table can hide
  // these without each re-implementing the same owner-qualifies check.
  let isMonthlyDeferred = false;
  if (inv.status === 'draft' && !hasLineItems && owner) {
    const properties = store.getAll('customers');
    isMonthlyDeferred = ownerQualifiesForMonthly(owner, properties);
  }
  // The invoice's own issuedDate is a separate field from the linked appointment's
  // actual date — editing an invoice's date in the admin UI used to only ever touch
  // this billing record, leaving the real scheduled/completed job (what the tech was
  // dispatched for, what shows on the Daily Schedule) silently stuck on the old day.
  // Exposing the appointment's true date here lets the invoice edit form show and
  // correct it directly (see PUT /:id below, which pushes an issuedDate edit back
  // onto the appointment whenever one is linked).
  const linkedAppointment = inv.appointmentId ? store.getById('appointments', inv.appointmentId) : null;
  const recipient = resolveInvoiceRecipient(inv);
  return {
    ...inv,
    customerName: customer ? customer.name : 'Unknown customer',
    ownerName: owner ? owner.name : null,
    isCombined: hasLineItems,
    isMonthlyDeferred,
    autopayReady: invoiceAutopayReady(inv),
    appointmentDate: linkedAppointment ? linkedAppointment.date : null,
    // See the comment on the combined-invoice branch above — same guarantee applies
    // here: this is the actual computed recipient, not a display-only name.
    recipientName: recipient ? recipient.name : null,
    recipientEmail: recipient ? recipient.email : null,
  };
}

// Whether this draft invoice can be charged on the spot with the "Process payment"
// button instead of needing "Email invoice" — true only when the owner it bills has
// autopay turned on AND already has a card on file (see routes/ownerPortal.js's
// autopay enable/disable endpoints and routes/stripeWebhook.js for how that card gets
// saved). Anything else — no owner, autopay off, no saved card, already
// sent/paid/bundled — falls back to the normal manual email flow.
function invoiceAutopayReady(inv) {
  if (inv.status !== 'draft' && inv.status !== 'sent') return false;
  if (!stripe.isConfigured()) return false;
  const owner = resolveOwnerForInvoice(inv);
  return !!(owner && owner.autopayEnabled && owner.stripeCustomerId && owner.stripePaymentMethodId);
}

router.get('/', (req, res) => {
  let invoices = store.getAll('invoices');
  if (req.query.status) invoices = invoices.filter((i) => i.status === req.query.status);
  // Number(...) both sides — customerId is normally stored as a number, but an
  // invoice edited before the PUT /:id fix below could have it saved as a string,
  // and a strict === would silently drop it from these filters.
  if (req.query.customerId) invoices = invoices.filter((i) => Number(i.customerId) === Number(req.query.customerId));
  // Used by the Monthly tab's drill-down to show exactly which jobs are sitting
  // unbilled for one owner across every one of their properties (a plain
  // customerId filter only covers a single property at a time).
  if (req.query.ownerId) {
    const ownerPropertyIds = new Set(
      store.getAll('customers').filter((c) => c.ownerId === Number(req.query.ownerId)).map((c) => c.id)
    );
    invoices = invoices.filter((i) => i.customerId && ownerPropertyIds.has(Number(i.customerId)));
  }
  invoices = invoices.sort((a, b) => (b.issuedDate || '').localeCompare(a.issuedDate || ''));
  res.json(invoices.map(enrich));
});

router.post('/', (req, res) => {
  const { customerId, appointmentId, amount, issuedDate, dueDate, notes, status } = req.body;
  if (!customerId || amount === undefined) {
    return res.status(400).json({ error: 'customerId and amount are required' });
  }
  const invoice = store.create('invoices', {
    customerId: Number(customerId),
    appointmentId: appointmentId ? Number(appointmentId) : null,
    amount: Number(amount),
    issuedDate: issuedDate || businessDate(),
    dueDate: dueDate || '',
    status: status || 'draft',
    notes: notes || '',
  });
  res.status(201).json(enrich(invoice));
});

// Manual "refresh" action for the Invoices tab — sweeps every draft invoice and
// re-resolves its price against whatever's currently set at the home/owner/catalog
// level (see lib/autoInvoice.js#resyncAllDraftInvoices). Sent/paid/bundled invoices
// are untouched — this only ever corrects invoices that haven't gone out yet.
router.post('/resync-all-prices', (req, res) => {
  const updatedCount = resyncAllDraftInvoices();
  res.json({ updatedCount });
});

// One-time relabel: older appointments/invoices created before the "Hot Tub Service"
// default was introduced still say "General service" or "Turnover cleaning" (the
// old fallback labels — see routes/appointments.js, lib/scheduleFromFrequency.js,
// lib/turnoverSchedule.js). New appointments already get the new label; this sweeps
// existing data so old jobs and their invoices read the same way. Updates the
// appointment itself, an invoice's freeform notes text (which has the old label
// baked into a sentence like "Auto-generated from completed appointment (General
// service, home price)."), and — for an already-generated combined/monthly invoice —
// each bundled line item's own serviceType, which was snapshotted at bundle time and
// won't pick up a fix to the source appointment on its own.
const OLD_DEFAULT_SERVICE_LABELS = ['General service', 'Turnover cleaning'];
const NEW_DEFAULT_SERVICE_LABEL = 'Hot Tub Service';

router.post('/relabel-default-services', (req, res) => {
  let appointmentsUpdated = 0;
  let invoicesUpdated = 0;

  store.getAll('appointments').forEach((a) => {
    if (OLD_DEFAULT_SERVICE_LABELS.includes(a.serviceType)) {
      store.update('appointments', a.id, { serviceType: NEW_DEFAULT_SERVICE_LABEL });
      appointmentsUpdated += 1;
    }
  });

  store.getAll('invoices').forEach((inv) => {
    let changed = false;
    let notes = inv.notes;
    if (notes) {
      OLD_DEFAULT_SERVICE_LABELS.forEach((label) => {
        if (notes.includes(label)) {
          notes = notes.split(label).join(NEW_DEFAULT_SERVICE_LABEL);
          changed = true;
        }
      });
    }
    let lineItems = inv.lineItems;
    if (Array.isArray(lineItems) && lineItems.some((li) => OLD_DEFAULT_SERVICE_LABELS.includes(li.serviceType))) {
      lineItems = lineItems.map((li) => (
        OLD_DEFAULT_SERVICE_LABELS.includes(li.serviceType) ? { ...li, serviceType: NEW_DEFAULT_SERVICE_LABEL } : li
      ));
      changed = true;
    }
    if (changed) {
      store.update('invoices', inv.id, { notes, lineItems });
      invoicesUpdated += 1;
    }
  });

  res.json({ appointmentsUpdated, invoicesUpdated });
});

router.put('/:id', (req, res) => {
  const before = store.getById('invoices', req.params.id);
  const updates = { ...req.body };
  if (updates.amount !== undefined) updates.amount = Number(updates.amount);
  if (updates.status === 'paid' && !updates.paidAt && (!before || before.status !== 'paid')) {
    updates.paidAt = new Date().toISOString();
  }
  // Without this, saving the edit form (whose <select> always yields a string) leaves
  // customerId as e.g. "107" instead of 107. That still resolves fine anywhere using
  // store.getById (it coerces), but GET /?ownerId=... matches against a Set of numeric
  // customer ids with strict .has() — so a string id silently fails to match and the
  // invoice vanishes from the Monthly tab's pending-jobs list even though it's still
  // very much there (see routes/invoices.js's ownerId filter above).
  if (updates.customerId !== undefined && updates.customerId !== null && updates.customerId !== '') {
    updates.customerId = Number(updates.customerId);
  }
  const updated = store.update('invoices', req.params.id, updates);
  if (!updated) return res.status(404).json({ error: 'Invoice not found' });
  // An invoice's issuedDate isn't just a billing-record date when it's linked to a
  // real appointment (appointmentId) — in the admin UI (Edit Invoice, and the Monthly
  // tab's "View jobs" pending-jobs list), it's shown and edited as though it IS the
  // service's date. Before this, correcting a wrong date here only ever touched the
  // invoice; the actual scheduled/completed appointment — what shows on the Daily
  // Schedule and what the tech was dispatched for — silently stayed on the old day.
  // Push the correction through to the linked appointment too, so fixing the date one
  // place actually moves the job.
  if (updates.issuedDate !== undefined && updated.appointmentId) {
    const linkedAppt = store.getById('appointments', updated.appointmentId);
    if (linkedAppt && linkedAppt.date !== updates.issuedDate) {
      store.update('appointments', linkedAppt.id, { date: updates.issuedDate });
    }
  }
  // Push to Wave (if configured — see lib/waveSync.js) the moment this invoice is
  // actually billed or paid, not on every edit. Fire-and-forget: a Wave hiccup
  // should never block saving the invoice itself.
  if (before && before.status !== 'sent' && updated.status === 'sent') {
    waveSync.pushInvoiceToWave(updated.id).catch(() => {});
  }
  if (before && before.status !== 'paid' && updated.status === 'paid') {
    waveSync.recordWavePayment(updated.id).catch(() => {});
    sendPaymentReceipt(updated).catch(() => {});
  }
  res.json(enrich(updated));
});

// Admin-triggered charge against the owner's saved card — the "Process payment"
// button that replaces "Email invoice" for any owner with autopay + a card on file
// (see invoiceAutopayReady above). Autopay used to fire this automatically the
// moment a job's invoice was created; now every invoice always lands as a normal
// draft first so the admin can review it, and this is the one place that actually
// charges anything. Reuses lib/autopay.js#attemptAutopay — the exact same Stripe
// off-session charge logic autopay always used — just called on purpose instead of
// automatically.
router.post('/:id/process-payment', async (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (invoice.status !== 'draft' && invoice.status !== 'sent') {
    return res.status(400).json({ error: 'This invoice is already paid or bundled into another invoice — nothing to charge.' });
  }
  if (!stripe.isConfigured()) {
    return res.status(400).json({ error: "Stripe isn't configured yet — see Settings/README." });
  }
  const owner = resolveOwnerForInvoice(invoice);
  if (!owner || !owner.autopayEnabled || !owner.stripeCustomerId || !owner.stripePaymentMethodId) {
    return res.status(400).json({ error: "This owner doesn't have autopay set up with a card on file — email the invoice instead, or have them turn on autopay from their portal." });
  }

  if (!(invoice.lineItems && invoice.lineItems.length)
      && ownerQualifiesForMonthly(owner, store.getAll('customers'))) {
    return res.status(400).json({ error: 'This owner is billed monthly — generate the combined monthly invoice and charge that instead of this single visit.' });
  }

  await attemptAutopay(invoice);
  const fresh = store.getById('invoices', req.params.id);
  if (fresh.status === 'paid') {
    waveSync.recordWavePayment(fresh.id).catch(() => {});
    return res.json({ processed: true, invoice: enrich(fresh) });
  }
  return res.status(400).json({ error: fresh.autopayLastError || 'The charge did not go through — see the server log for details.' });
});

// Pulls one job's charge back out of an already-generated combined monthly invoice —
// e.g. a cancellation fee that got swept in for a visit the admin ended up cancelling
// outright, and shouldn't actually be billed. Reverts that job's own original invoice
// back to a normal 'draft' (same as fully deleting a combined invoice does for every
// line item at once — see DELETE /:id below) so it's immediately visible/collectible
// again on its own, then recomputes the combined invoice's total from what's left. If
// that was the last line item, the now-empty combined invoice is removed outright
// rather than leaving a $0 invoice sitting in the list.
router.delete('/:id/line-items/:sourceInvoiceId', (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice || !(invoice.lineItems || []).length) {
    return res.status(404).json({ error: 'Combined invoice not found' });
  }
  const sourceInvoiceId = Number(req.params.sourceInvoiceId);
  const lineItem = invoice.lineItems.find((li) => li.sourceInvoiceId === sourceInvoiceId);
  if (!lineItem) return res.status(404).json({ error: 'That job is not on this invoice' });

  const source = store.getById('invoices', sourceInvoiceId);
  if (source && source.bundledIntoInvoiceId === invoice.id) {
    store.update('invoices', source.id, { status: 'draft', bundledIntoInvoiceId: null });
  }

  const remainingLineItems = invoice.lineItems.filter((li) => li.sourceInvoiceId !== sourceInvoiceId);
  if (remainingLineItems.length === 0) {
    store.remove('invoices', invoice.id);
    return res.json({ removed: true, invoiceDeleted: true });
  }
  const newTotal = remainingLineItems.reduce((sum, li) => sum + Number(li.amount), 0);
  const updated = store.update('invoices', invoice.id, { lineItems: remainingLineItems, amount: newTotal });
  res.json({ removed: true, invoiceDeleted: false, invoice: enrich(updated) });
});

// Friendly description of what an invoice is billing for — used only in the "Email
// invoice" note below, distinct from the raw line-item breakdown the admin sees in
// Edits one job's label and/or price on an already-generated combined/monthly invoice
// (e.g. one line says "Vacation Rental Spa Cleaning" while the rest say "Hot Tub
// Service"). Only allowed while the combined invoice is still draft/sent — a paid
// invoice's lines are a record of what was charged. Changing a price recomputes the
// combined total from the lines.
router.put('/:id/line-items/:sourceInvoiceId', (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice || !(invoice.lineItems || []).length) {
    return res.status(404).json({ error: 'Combined invoice not found' });
  }
  if (invoice.status === 'paid') {
    return res.status(400).json({ error: 'This invoice is already paid, so its lines can no longer be edited.' });
  }
  const sourceInvoiceId = Number(req.params.sourceInvoiceId);
  if (!invoice.lineItems.some((li) => li.sourceInvoiceId === sourceInvoiceId)) {
    return res.status(404).json({ error: 'That job is not on this invoice' });
  }
  const { serviceType, amount } = req.body;
  if (serviceType !== undefined && !String(serviceType).trim()) {
    return res.status(400).json({ error: 'Service name cannot be blank' });
  }
  if (amount !== undefined && (!Number.isFinite(Number(amount)) || Number(amount) < 0)) {
    return res.status(400).json({ error: 'Amount must be a number' });
  }
  const lineItems = invoice.lineItems.map((li) => {
    if (li.sourceInvoiceId !== sourceInvoiceId) return li;
    const next = { ...li };
    if (serviceType !== undefined) next.serviceType = String(serviceType).trim();
    if (amount !== undefined) next.amount = Number(amount);
    return next;
  });
  const newTotal = lineItems.reduce((sum, li) => sum + Number(li.amount), 0);
  const updated = store.update('invoices', invoice.id, { lineItems, amount: newTotal });
  res.json({ invoice: enrich(updated) });
});

// Emails the invoice straight to whoever's billed for it, with a short thank-you note
// and a link to view/pay it online (the same public /pay/:id page "Copy pay link"
// used to point at) — replaces the old copy-the-link-and-text-it-yourself workflow.
// Marks a still-draft invoice as sent, since emailing it IS sending it; never
// downgrades an invoice that's already sent or paid.
router.post('/:id/email', async (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  const recipient = resolveInvoiceRecipient(invoice);
  if (!recipient) {
    return res.status(400).json({ error: 'No email on file to send this invoice to yet — add one on the home or owner account first.' });
  }

  const origin = `${req.protocol}://${req.get('host')}`;
  const payLink = payLinkFor(origin, invoice);
  const description = invoiceDescription(invoice);
  const dueLine = invoice.dueDate ? ` It's due ${invoice.dueDate}.` : '';

  const text = `Hi ${recipient.name},

Thank you for continuing to trust High Desert Spa Service with your hot tub care — we really appreciate the partnership.

Here's your invoice for ${description}: ${money(invoice.amount)}.${dueLine}

A PDF copy is attached, and you can view it and pay online any time here:
${payLink}

If you have any questions about this invoice, just reply to this email.

Thanks again for being a valued customer!
High Desert Spa Service`;

  // A plain-text email is enough for most owners, but several bill the vacation-
  // rental homeowners THEY work for and need a real invoice document to attach to
  // their own bills, not just a summary sentence — same reasoning as the payment
  // receipt PDF (lib/receiptPdf.js), just for the bill itself instead of the
  // after-payment confirmation.
  let attachments;
  try {
    const pdfDoc = buildInvoicePdf({
      invoice, recipient, property: propertyReference(invoice), payLink, businessName: 'High Desert Spa Service',
    });
    const pdfBuffer = await pdfDocToBuffer(pdfDoc);
    attachments = [{ filename: `invoice-${invoice.id}.pdf`, content: pdfBuffer, contentType: 'application/pdf' }];
  } catch (pdfErr) {
    // Never let a PDF-generation hiccup block the invoice email itself — the
    // plain-text body already has everything a customer needs, the PDF is a bonus.
    console.error(`Could not build invoice PDF for invoice #${invoice.id}:`, pdfErr.message);
  }

  try {
    const result = await sendEmail({
      to: recipient.email,
      subject: `Your High Desert Spa Service invoice — ${money(invoice.amount)}`,
      text,
      attachments,
    });
    if (invoice.status === 'draft') {
      store.update('invoices', invoice.id, { status: 'sent' });
      waveSync.pushInvoiceToWave(invoice.id).catch(() => {});
    }
    res.json({ sent: true, dryRun: !!result.dryRun, to: recipient.email });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// AI (Ripple)-drafted payment reminder — same delivery mechanism as /:id/email (still
// marks a draft invoice as sent, still points at the same /pay/:id link) but the body
// text is generated per-invoice from lib/ai.js instead of the fixed template, tuned by
// how many days overdue this specific invoice is. Falls back to a template automatically
// if no ANTHROPIC_API_KEY is set — see lib/ai.js.
router.post('/:id/send-nudge', async (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  const recipient = resolveInvoiceRecipient(invoice);
  if (!recipient) {
    return res.status(400).json({ error: 'No email on file to send this invoice to yet — add one on the home or owner account first.' });
  }

  const daysOverdue = invoice.dueDate
    ? Math.max(0, Math.round((Date.now() - new Date(invoice.dueDate + 'T00:00:00').getTime()) / 86400000))
    : 0;

  const nudge = await ai.generatePaymentNudge({
    customerName: recipient.name,
    amount: money(invoice.amount).replace('$', ''),
    daysOverdue,
  });

  const origin = `${req.protocol}://${req.get('host')}`;
  const payLink = payLinkFor(origin, invoice);
  const text = `${nudge.text}\n\nA PDF copy of the invoice is attached. View and pay online any time here: ${payLink}\n\nHigh Desert Spa Service`;

  // Same attached-invoice-PDF treatment as the plain /:id/email send above — a
  // reminder is still the same bill, so it should carry the same document.
  let attachments;
  try {
    const pdfDoc = buildInvoicePdf({
      invoice, recipient, property: propertyReference(invoice), payLink, businessName: 'High Desert Spa Service',
    });
    const pdfBuffer = await pdfDocToBuffer(pdfDoc);
    attachments = [{ filename: `invoice-${invoice.id}.pdf`, content: pdfBuffer, contentType: 'application/pdf' }];
  } catch (pdfErr) {
    console.error(`Could not build invoice PDF for invoice #${invoice.id}:`, pdfErr.message);
  }

  try {
    const result = await sendEmail({
      to: recipient.email,
      subject: `Payment reminder — ${money(invoice.amount)} due, High Desert Spa Service`,
      text,
      attachments,
    });
    if (invoice.status === 'draft') {
      store.update('invoices', invoice.id, { status: 'sent' });
    }
    res.json({ sent: true, dryRun: !!result.dryRun, to: recipient.email, aiGenerated: nudge.aiGenerated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Manual retry for an invoice that previously failed to sync to Wave (see
// waveBadge()/waveSyncError in the admin UI) — e.g. after fixing a config issue
// like a wrong WAVE_BUSINESS_ID, there'd otherwise be no way to re-trigger the
// sync short of bouncing the invoice's status back and forth. Safe to call on
// any invoice; a no-op if Wave isn't configured or the invoice already synced.
router.post('/:id/retry-wave-sync', async (req, res) => {
  const invoice = store.getById('invoices', req.params.id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  await waveSync.pushInvoiceToWave(invoice.id);
  if (invoice.status === 'paid') await waveSync.recordWavePayment(invoice.id);
  const updated = store.getById('invoices', invoice.id);
  res.json(enrich(updated));
});

router.delete('/:id', (req, res) => {
  // Deleting a combined monthly invoice shouldn't strand the individual invoices it
  // bundled — un-bundle them back to 'draft' so they're immediately visible and
  // collectible again in the main Invoices list, instead of sitting permanently stuck at
  // status:'bundled' pointing at an invoice that no longer exists.
  const invoice = store.getById('invoices', req.params.id);
  if (invoice && (invoice.lineItems || []).length) {
    invoice.lineItems.forEach((li) => {
      if (li.sourceInvoiceId) {
        const source = store.getById('invoices', li.sourceInvoiceId);
        if (source && source.bundledIntoInvoiceId === invoice.id) {
          store.update('invoices', source.id, { status: 'draft', bundledIntoInvoiceId: null });
        }
      }
    });
  }
  const ok = store.remove('invoices', req.params.id);
  if (!ok) return res.status(404).json({ error: 'Invoice not found' });
  res.status(204).end();
});

module.exports = router;
