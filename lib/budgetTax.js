// Rough estimated-tax calculator for the Budget tab's Taxes view, in the spirit of
// QuickBooks Self-Employed's quarterly estimate. It is an ESTIMATE for planning only:
// it assumes a sole proprietor (Schedule C), uses the business profit recorded in the
// Budget tab, and simplifies plenty (no credits, itemizing, other deductions, or
// state-specific rules beyond a flat rate the admin enters).
//
// Federal figures are for tax year 2026 (IRS Rev. Proc. 2025-32 brackets and standard
// deduction; Social Security wage base $184,500). Other years reuse the 2026 table.

const FED_2026 = {
  standardDeduction: { single: 16100, married: 32200, head: 24150 },
  brackets: {
    single: [[12400, 0.10], [50400, 0.12], [105700, 0.22], [201775, 0.24], [256225, 0.32], [640600, 0.35], [Infinity, 0.37]],
    married: [[24800, 0.10], [100800, 0.12], [211400, 0.22], [403550, 0.24], [512450, 0.32], [768700, 0.35], [Infinity, 0.37]],
    head: [[17700, 0.10], [67450, 0.12], [105700, 0.22], [201750, 0.24], [256200, 0.32], [640600, 0.35], [Infinity, 0.37]],
  },
  ssWageBase: 184500,
};

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function bracketTax(taxable, brackets) {
  let tax = 0;
  let prev = 0;
  for (const [top, rate] of brackets) {
    if (taxable <= prev) break;
    tax += (Math.min(taxable, top) - prev) * rate;
    prev = top;
  }
  return tax;
}

// Quarterly due dates for a tax year (the 4th payment falls in January of the next year).
function dueDates(year) {
  const y = Number(year);
  return [
    { quarter: 1, covers: 'Jan–Mar', due: `${y}-04-15` },
    { quarter: 2, covers: 'Apr–May', due: `${y}-06-15` },
    { quarter: 3, covers: 'Jun–Aug', due: `${y}-09-15` },
    { quarter: 4, covers: 'Sep–Dec', due: `${y + 1}-01-15` },
  ];
}

/**
 * @param {object} p
 * @param {number} p.ytdProfit       business profit so far this year (income − expenses)
 * @param {number} p.monthsElapsed   1–12, months of the year covered by ytdProfit
 * @param {object} p.settings        { filingStatus, otherIncome, stateRate, paidSoFar }
 * @param {string} p.year
 * @param {string} p.today           YYYY-MM-DD
 */
function estimate({ ytdProfit, monthsElapsed, settings, year, today }) {
  const s = settings || {};
  const status = ['single', 'married', 'head'].includes(s.filingStatus) ? s.filingStatus : 'single';
  const otherIncome = Math.max(0, Number(s.otherIncome) || 0);
  const stateRate = Math.min(20, Math.max(0, Number(s.stateRate) || 0)) / 100;
  const paidSoFar = Math.max(0, Number(s.paidSoFar) || 0);
  const months = Math.min(12, Math.max(1, monthsElapsed || 1));

  // Project the year from profit so far (QuickBooks SE does the same kind of
  // straight-line projection). A loss so far means no tax on the business.
  const projectedProfit = Math.max(0, (Number(ytdProfit) || 0) * (12 / months));

  // Self-employment tax: 15.3% on 92.35% of net earnings (12.4% Social Security part
  // capped at the wage base), not owed if net earnings are under $400.
  const seEarnings = projectedProfit * 0.9235;
  let seTax = 0;
  if (seEarnings >= 400) {
    seTax = Math.min(seEarnings, FED_2026.ssWageBase) * 0.124 + seEarnings * 0.029;
  }
  const halfSe = seTax / 2;

  // Federal income tax: profit − ½ SE tax + other income − standard deduction −
  // 20% qualified business income deduction (simplified: assumes the business
  // qualifies, which most small service businesses under the income limits do).
  const qbi = Math.max(0, (projectedProfit - halfSe) * 0.2);
  const agi = Math.max(0, projectedProfit - halfSe + otherIncome);
  const taxable = Math.max(0, agi - FED_2026.standardDeduction[status] - qbi);
  const incomeTaxTotal = bracketTax(taxable, FED_2026.brackets[status]);
  // Only the share of income tax caused by the business counts toward the estimate:
  // subtract what the other income alone would owe.
  const taxableOtherOnly = Math.max(0, otherIncome - FED_2026.standardDeduction[status]);
  const incomeTaxOther = bracketTax(taxableOtherOnly, FED_2026.brackets[status]);
  const federalIncomeTax = Math.max(0, incomeTaxTotal - incomeTaxOther);

  const stateTax = Math.max(0, projectedProfit - halfSe) * stateRate;
  const annualTotal = seTax + federalIncomeTax + stateTax;

  const dates = dueDates(year);
  const next = dates.find((d) => d.due >= today) || null;
  const quarterly = annualTotal / 4;
  // How much should have been paid by now, given which due dates have passed.
  const duePassed = dates.filter((d) => d.due < today).length;
  const shouldHavePaid = quarterly * duePassed;

  return {
    year: String(year),
    assumptions: {
      filingStatus: status,
      otherIncome,
      stateRatePct: round2(stateRate * 100),
      monthsElapsed: months,
      table: 'Federal 2026 brackets & standard deduction; 20% QBI deduction assumed',
    },
    ytdProfit: round2(ytdProfit),
    projectedProfit: round2(projectedProfit),
    selfEmploymentTax: round2(seTax),
    federalIncomeTax: round2(federalIncomeTax),
    stateTax: round2(stateTax),
    annualTotal: round2(annualTotal),
    quarterlyPayment: round2(quarterly),
    paidSoFar: round2(paidSoFar),
    shouldHavePaidByNow: round2(shouldHavePaid),
    behindBy: round2(Math.max(0, shouldHavePaid - paidSoFar)),
    effectiveRatePct: projectedProfit > 0 ? round2((annualTotal / projectedProfit) * 100) : 0,
    dueDates: dates.map((d) => ({ ...d, passed: d.due < today })),
    nextDue: next,
  };
}

module.exports = { estimate, dueDates, _internal: { bracketTax, FED_2026 } };
