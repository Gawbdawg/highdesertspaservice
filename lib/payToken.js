// Unguessable links for the public, no-login /pay page.
//
// Invoice ids are sequential numbers, so a /pay/<id> link let anyone walk /pay/1,
// /pay/2, ... and read every customer's name, amounts and line items. Pay links now
// use a random per-invoice token instead (/pay/<token>), created the first time a
// link is handed out (emailed, opened from the dashboard, Stripe return URL).
//
// Links already emailed before this change still say /pay/<number>. Those keep
// working ONLY for invoices that have never been given a token, so nothing that
// customers already have in their inbox breaks — set PAY_LINKS_ALLOW_NUMERIC=false
// on the host to turn numeric links off completely once those old invoices are paid.
const crypto = require('crypto');
const store = require('./store');

const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

function ensurePayToken(invoiceOrId) {
  const invoice = typeof invoiceOrId === 'object' ? invoiceOrId : store.getById('invoices', invoiceOrId);
  if (!invoice) return null;
  if (invoice.payToken) return invoice.payToken;
  const payToken = crypto.randomBytes(18).toString('base64url');
  store.update('invoices', invoice.id, { payToken });
  return payToken;
}

function payLinkFor(origin, invoice) {
  return `${origin}/pay/${ensurePayToken(invoice)}`;
}

function numericLinksAllowed() {
  return String(process.env.PAY_LINKS_ALLOW_NUMERIC || '').toLowerCase() !== 'false';
}

// Resolves the :ref in /pay/:ref to an invoice, or null.
function findInvoiceByPayRef(ref) {
  const s = String(ref || '');
  if (TOKEN_RE.test(s) && !/^\d+$/.test(s)) {
    return store.getAll('invoices').find((inv) => inv.payToken && inv.payToken === s) || null;
  }
  if (/^\d{1,9}$/.test(s) && numericLinksAllowed()) {
    const inv = store.getById('invoices', s);
    // Once an invoice has a token, its numeric link is closed for good.
    return inv && !inv.payToken ? inv : null;
  }
  return null;
}

module.exports = { ensurePayToken, payLinkFor, findInvoiceByPayRef };
