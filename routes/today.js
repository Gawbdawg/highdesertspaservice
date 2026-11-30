const express = require('express');
const store = require('../lib/store');
const ai = require('../lib/ai');
const { businessDate, businessDateDaysAgo } = require('../lib/timezone');
const router = express.Router();

function todayStr() {
  return businessDate();
}

function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
}

// Days until a filter is "due" based on its interval — negative means overdue. Mirrors
// public/app.js's filterDaysRemaining exactly (kept here too since this is a server-side
// aggregation the old function never needed to be).
function filterDaysRemaining(equipment) {
  if (!equipment || !equipment.filterLastChanged || !equipment.filterIntervalDays) return null;
  const changed = new Date(equipment.filterLastChanged + 'T00:00:00');
  const due = new Date(changed.getTime() + Number(equipment.filterIntervalDays) * 24 * 60 * 60 * 1000);
  return Math.ceil((due - new Date()) / (24 * 60 * 60 * 1000));
}

// Everything office staff might need to act on today, collapsed into one payload:
// today's job count, an AI (or template) briefing sentence, and a flat, priority-sorted
// list of "attention cards" — overdue jobs, unpaid invoices, equipment due for a filter
// change, new self-signups, and pending service requests. Every card carries enough IDs
// for the frontend to jump straight to the record or resolve it in one click.
router.get('/', async (req, res) => {
  const today = todayStr();
  const customers = store.getAll('customers');
  const technicians = store.getAll('technicians');
  const owners = store.getAll('owners');
  const appointments = store.getAll('appointments');
  const invoices = store.getAll('invoices');
  const serviceRequests = store.getAll('serviceRequests');
  const timeEntries = store.getAll('timeEntries');

  const customerName = (id) => (customers.find((c) => c.id === id) || {}).name || 'Unknown';
  const techName = (id) => (technicians.find((t) => t.id === id) || {}).name || 'Unassigned';

  const todaysJobs = appointments.filter((a) => a.date === today);

  // Same "uncompleted tasks" definition as Reports: still-scheduled with a date that's
  // already passed. Oldest first — that's the one worth naming in the briefing.
  const overdueJobs = appointments
    .filter((a) => a.status === 'scheduled' && a.date < today)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((a) => ({ ...a, customerName: customerName(a.customerId), daysOverdue: daysBetween(a.date, today) }));

  const unpaidInvoices = invoices
    .filter((i) => i.status === 'sent' && i.dueDate && i.dueDate < today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
    .map((i) => {
      const invCustomerName = i.ownerId
        ? (owners.find((o) => o.id === i.ownerId) || {}).name || 'Unknown owner'
        : customerName(i.customerId);
      return { ...i, customerName: invCustomerName, daysOverdue: daysBetween(i.dueDate, today) };
    });

  // Filter-change reminders double as this app's "predictive maintenance" signal — real
  // sensor-driven failure prediction isn't in scope for a spa route business, but a
  // filter that's overdue for a change is a genuine, data-backed early-warning sign
  // (reduced flow, strained pump) worth surfacing the same way.
  const filterFlags = customers
    .filter((c) => c.equipment && c.equipment.filterLastChanged && c.equipment.filterIntervalDays)
    .map((c) => ({ customer: c, daysRemaining: filterDaysRemaining(c.equipment) }))
    .filter((f) => f.daysRemaining !== null && f.daysRemaining <= 14)
    .sort((a, b) => a.daysRemaining - b.daysRemaining);

  const newSignups = owners.filter((o) => {
    if (o.signupSource !== 'self' || !o.createdAt) return false;
    return daysBetween(businessDate(new Date(o.createdAt)), today) <= 7;
  });

  const pendingRequests = serviceRequests
    .filter((r) => r.status === 'pending')
    .sort((a, b) => (a.requestedDate || '').localeCompare(b.requestedDate || ''));

  const attention = [];

  overdueJobs.forEach((a) => attention.push({
    id: `overdue_job_${a.id}`,
    kind: 'overdue_job',
    title: `${a.customerName} — overdue`,
    subtitle: `${a.serviceType || 'Service'} was due ${a.date} (${a.daysOverdue} day${a.daysOverdue === 1 ? '' : 's'} ago)`,
    appointmentId: a.id,
    customerId: a.customerId,
    actionLabel: 'Mark complete',
  }));

  unpaidInvoices.forEach((i) => attention.push({
    id: `unpaid_invoice_${i.id}`,
    kind: 'unpaid_invoice',
    title: `${i.customerName} — $${Number(i.amount || 0).toFixed(0)} overdue`,
    subtitle: `Invoice was due ${i.dueDate} (${i.daysOverdue} day${i.daysOverdue === 1 ? '' : 's'} ago)`,
    invoiceId: i.id,
    actionLabel: 'Send reminder',
  }));

  filterFlags.forEach((f) => attention.push({
    id: `filter_${f.customer.id}`,
    kind: 'filter_due',
    title: `${f.customer.name} — filter ${f.daysRemaining < 0 ? 'overdue' : 'due soon'}`,
    subtitle: f.daysRemaining < 0
      ? `Filter change was due ${Math.abs(f.daysRemaining)} day${Math.abs(f.daysRemaining) === 1 ? '' : 's'} ago`
      : `Filter change due in ${f.daysRemaining} day${f.daysRemaining === 1 ? '' : 's'}`,
    customerId: f.customer.id,
    actionLabel: 'View home',
  }));

  newSignups.forEach((o) => attention.push({
    id: `signup_${o.id}`,
    kind: 'new_signup',
    title: `${o.name} — new owner sign-up`,
    subtitle: `Created their own account ${businessDate(new Date(o.createdAt))}`,
    ownerId: o.id,
    actionLabel: 'View owner',
  }));

  pendingRequests.forEach((r) => attention.push({
    id: `request_${r.id}`,
    kind: 'service_request',
    title: `${customerName(r.customerId)} — service request`,
    subtitle: `Requested ${r.requestedDate}`,
    customerId: r.customerId,
    serviceRequestId: r.id,
    actionLabel: 'Review',
  }));

  const teamStatus = technicians.map((t) => {
    const todaysEntries = timeEntries.filter((e) => e.technicianId === t.id && e.date === today);
    const clockedIn = todaysEntries.some((e) => e.clockInAt && !e.clockOutAt);
    const jobsToday = todaysJobs.filter((a) => a.technicianId === t.id);
    return {
      technicianId: t.id,
      name: t.name,
      clockedIn,
      jobsToday: jobsToday.length,
      jobsCompletedToday: jobsToday.filter((a) => a.status === 'completed').length,
    };
  });

  const briefing = await ai.generateDailyBriefing({
    jobCount: todaysJobs.length,
    overdueJobs: overdueJobs.slice(0, 5).map((a) => ({ customerName: a.customerName, daysOverdue: a.daysOverdue })),
    unpaidInvoices: unpaidInvoices.map((i) => ({ customerName: i.customerName, amount: i.amount })),
    predictiveFlags: filterFlags.slice(0, 3).map((f) => ({
      customerName: f.customer.name,
      reason: f.daysRemaining < 0 ? 'has an overdue filter change' : 'has a filter change due soon',
    })),
    newSignups: newSignups.map((o) => ({ name: o.name })),
  });

  // ---- Numbers + dispatch queue for the Command center Today screen ----
  const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  const days14 = [];
  for (let i = 13; i >= 0; i--) days14.push(businessDateDaysAgo(i));
  const paidOn = (inv) => (inv.paidAt ? businessDate(new Date(inv.paidAt)) : null);
  const monthPrefix = today.slice(0, 7);
  const paid = invoices.filter((i) => i.status === 'paid' && i.paidAt);
  const revenueMtd = round2(paid.filter((i) => (paidOn(i) || '').startsWith(monthPrefix)).reduce((s, i) => s + Number(i.amount || 0), 0));
  const openInvoices = invoices.filter((i) => i.status === 'sent');
  const kpis = {
    jobsToday: todaysJobs.length,
    jobsDoneToday: todaysJobs.filter((a) => a.status === 'completed').length,
    revenueMtd,
    unpaidTotal: round2(openInvoices.reduce((s, i) => s + Number(i.amount || 0), 0)),
    unpaidCount: openInvoices.length,
    overdueJobs: overdueJobs.length,
    // last 14 days, oldest first — little trend lines on each number card
    series: {
      jobs: days14.map((d) => appointments.filter((a) => a.date === d && a.status !== 'cancelled').length),
      revenue: days14.map((d) => round2(paid.filter((i) => paidOn(i) === d).reduce((s, i) => s + Number(i.amount || 0), 0))),
    },
  };

  // Today's jobs in time order. A clocked-in tech's first unfinished job is "next up".
  const techById = Object.fromEntries(technicians.map((t) => [t.id, t]));
  const clockedIn = new Set(timeEntries.filter((e) => !e.clockOutAt).map((e) => e.technicianId));
  // Sort by actual time of day ("9:00" must come before "10:00"); jobs with no time go last.
  const minutes = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : 24 * 60; };
  const sortedToday = todaysJobs.slice().sort((a, b) => minutes(a.startTime) - minutes(b.startTime));
  const nextUpIds = new Set();
  technicians.forEach((t) => {
    if (!clockedIn.has(t.id)) return;
    const next = sortedToday.find((a) => a.technicianId === t.id && a.status === 'scheduled');
    if (next) nextUpIds.add(next.id);
  });
  const dispatch = sortedToday.map((a) => ({
    id: a.id,
    time: a.startTime || '',
    customerName: customerName(a.customerId),
    technicianName: a.technicianId && techById[a.technicianId] ? techById[a.technicianId].name : 'Unassigned',
    serviceType: a.serviceType || '',
    status: a.status === 'completed' ? 'complete' : a.status === 'cancelled' ? 'cancelled' : nextUpIds.has(a.id) ? 'next' : 'scheduled',
  }));

  res.json({
    date: today,
    jobCount: todaysJobs.length,
    briefing,
    attention,
    teamStatus,
    kpis,
    dispatch,
    aiConfigured: ai.isConfigured(),
  });
});

module.exports = router;
