import { describe, expect, it } from 'vitest';
import {
  buildInvoiceLines,
  corporateInvoiceNumber,
  corporatePaymentState,
  dayOfMonth,
  dueDateFor,
  invoiceCoverage,
  issueDateFor,
  lastDayOfMonth,
  missingBillingDetails,
  monthsWithNights,
  needsPaymentCheck,
  overlappingInvoice,
  paidByReservation,
  parseDueRule,
  perNightAmounts,
  priorInvoiceLines,
  shiftMonth,
  variableSymbol,
  type CorporateInvoice,
  type InvoiceSourceStay,
} from './corporateInvoice';

const stay = (over: Partial<InvoiceSourceStay>): InvoiceSourceStay => ({
  stayId: 'CS-x-001',
  seq: 1,
  reservationNumber: 'BH-1',
  roomId: 679714,
  guestName: '',
  arrival: '2026-12-09',
  departure: '2026-12-18',
  priceCzk: 16321,
  source: 'agreement',
  ...over,
});

// A long corporate stay with a room change: 9 nights in one room, then 73 in another.
const LONG_STAY = [
  stay({}),
  stay({ stayId: 'CS-x-002', seq: 2, reservationNumber: 'BH-2', roomId: 648816, arrival: '2026-12-18', departure: '2027-03-01', priceCzk: 143485 }),
];

describe('month helpers', () => {
  it('shifts across years both ways', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2026-11', 14)).toBe('2028-01');
  });
  it('knows month lengths', () => {
    expect(lastDayOfMonth('2027-02')).toBe('2027-02-28');
    expect(lastDayOfMonth('2028-02')).toBe('2028-02-29');
    expect(dayOfMonth('2027-02', 31)).toBe('2027-02-28');
    expect(dayOfMonth('2026-12', 15)).toBe('2026-12-15');
  });
  it('lists the months a set of stays sleeps in', () => {
    expect(monthsWithNights(LONG_STAY)).toEqual(['2026-12', '2027-01', '2027-02']);
    // Checkout on the 1st adds no night to that month.
    expect(monthsWithNights([{ arrival: '2026-12-30', departure: '2027-01-01' }])).toEqual(['2026-12']);
  });
});

describe('perNightAmounts', () => {
  it('spreads a price over nights in whole crowns, summing exactly', () => {
    const n = perNightAmounts(143485, 73);
    expect(n).toHaveLength(73);
    expect(n.reduce((a, b) => a + b, 0)).toBe(143485);
    expect(n.every((x) => Number.isInteger(x) && (x === 1965 || x === 1966))).toBe(true);
  });
  it('handles zero nights and zero price', () => {
    expect(perNightAmounts(1000, 0)).toEqual([]);
    expect(perNightAmounts(0, 3)).toEqual([0, 0, 0]);
  });
});

describe('buildInvoiceLines', () => {
  it('splits LONG_STAY into months that add back to the agreement total', () => {
    const dec = buildInvoiceLines(LONG_STAY, '2026-12-01', '2026-12-31');
    const jan = buildInvoiceLines(LONG_STAY, '2027-01-01', '2027-01-31');
    const feb = buildInvoiceLines(LONG_STAY, '2027-02-01', '2027-02-28');
    expect(dec.lines.map((l) => [l.seq, l.nights])).toEqual([[1, 9], [2, 14]]);
    expect(dec.lines[0].amountCzk).toBe(16321);
    expect(dec.lines[1].until).toBe('2027-01-01');
    expect(jan.nights).toBe(31);
    expect(feb.nights).toBe(28);
    expect(dec.totalCzk + jan.totalCzk + feb.totalCzk).toBe(16321 + 143485);
    expect(dec.lines[1].amountCzk + jan.totalCzk + feb.totalCzk).toBe(143485);
  });
  it('bills each month its proportional share, as quoted in the offer', () => {
    const totals = [
      ['2026-12-01', '2026-12-31'],
      ['2027-01-01', '2027-01-31'],
      ['2027-02-01', '2027-02-28'],
    ].map(([from, to]) => buildInvoiceLines(LONG_STAY, from, to).totalCzk);
    // 16 321 + 143 485 × 14/73 · 143 485 × 31/73 · 143 485 × 28/73, rounded.
    expect(totals).toEqual([43839, 60932, 55035]);
  });
  it('an ad hoc range over everything bills each stay in full', () => {
    const all = buildInvoiceLines(LONG_STAY, '2026-12-09', '2027-02-28');
    expect(all.lines.map((l) => l.amountCzk)).toEqual([16321, 143485]);
    expect(all.nights).toBe(82);
  });
  it('a range with no nights of a stay leaves it off', () => {
    expect(buildInvoiceLines(LONG_STAY, '2027-03-01', '2027-03-31').lines).toEqual([]);
  });
});

describe('issueDateFor', () => {
  const today = '2026-11-25';
  it('places the issue date relative to the billed month, never in the past', () => {
    expect(issueDateFor({ kind: 'before_month', days: 14 }, '2027-01', today)).toBe('2026-12-18');
    expect(issueDateFor({ kind: 'before_month', days: 14 }, '2026-12', today)).toBe(today); // 17 Nov is past
    expect(issueDateFor({ kind: 'month_start' }, '2027-02', today)).toBe('2027-02-01');
    expect(issueDateFor({ kind: 'month_end' }, '2027-02', today)).toBe('2027-02-28');
    expect(issueDateFor({ kind: 'after_month' }, '2026-12', today)).toBe('2027-01-01');
  });
});

describe('dueDateFor', () => {
  it('days after issue', () => {
    expect(dueDateFor({ kind: 'days_after_issue', days: 14 }, '2026-12', '2026-11-25')).toBe('2026-12-09');
  });
  it('end of the previous month (paid in advance)', () => {
    expect(dueDateFor({ kind: 'day_of_month', day: 31, monthOffset: -1 }, '2026-12', '2026-11-25')).toBe('2026-11-30');
  });
  it('a fixed day of the billed month', () => {
    expect(dueDateFor({ kind: 'day_of_month', day: 15, monthOffset: 0 }, '2027-01', '2026-12-18')).toBe('2027-01-15');
  });
  it('the last day clamps to short months', () => {
    expect(dueDateFor({ kind: 'day_of_month', day: 31, monthOffset: 0 }, '2027-02', '2027-02-01')).toBe('2027-02-28');
  });
  it('the following month crosses the year', () => {
    expect(dueDateFor({ kind: 'day_of_month', day: 15, monthOffset: 1 }, '2026-12', '2027-01-01')).toBe('2027-01-15');
  });
  it('does not clamp a due date that falls before the issue date', () => {
    expect(dueDateFor({ kind: 'day_of_month', day: 31, monthOffset: -1 }, '2026-12', '2026-12-05')).toBe('2026-11-30');
  });
});

describe('parseDueRule', () => {
  it('accepts the two shapes and rejects junk', () => {
    expect(parseDueRule({ kind: 'days_after_issue', days: 14 })).toEqual({ kind: 'days_after_issue', days: 14 });
    expect(parseDueRule({ kind: 'day_of_month', day: 31, monthOffset: -1 })).toEqual({ kind: 'day_of_month', day: 31, monthOffset: -1 });
    expect(parseDueRule({ kind: 'day_of_month', day: 32, monthOffset: 0 })).toBeNull();
    expect(parseDueRule({ kind: 'day_of_month', day: 5, monthOffset: 2 })).toBeNull();
    expect(parseDueRule('14')).toBeNull();
  });
});

describe('numbering', () => {
  it('pads the yearly sequence and yields a 7-digit variable symbol', () => {
    expect(corporateInvoiceNumber(2026, 1)).toBe('INV-C2026-001');
    expect(variableSymbol('INV-C2026-001')).toBe('2026001');
    expect(variableSymbol(corporateInvoiceNumber(2026, 1)).length).toBeLessThan(8);
  });
});

describe('overlap + payment checks', () => {
  const existing = [
    { status: 'sent' as const, periodFrom: '2026-12-01', periodTo: '2026-12-31' },
    { status: 'void' as const, periodFrom: '2027-01-01', periodTo: '2027-01-31' },
  ];
  it('finds a live invoice that already bills a night, ignoring void ones', () => {
    expect(overlappingInvoice(existing, '2026-12-31', '2027-01-05')?.periodFrom).toBe('2026-12-01');
    expect(overlappingInvoice(existing, '2027-01-01', '2027-01-31')).toBeNull();
  });
  it('shows a payment check from the day after the due date', () => {
    const inv = { status: 'sent' as const, dueDate: '2026-12-09', paymentCheckSnoozedUntil: null };
    expect(needsPaymentCheck(inv, '2026-12-09')).toBe(false);
    expect(needsPaymentCheck(inv, '2026-12-10')).toBe(true);
    expect(needsPaymentCheck({ ...inv, status: 'paid' }, '2026-12-20')).toBe(false);
    expect(needsPaymentCheck({ ...inv, paymentCheckSnoozedUntil: '2026-12-13' }, '2026-12-11')).toBe(false);
    expect(needsPaymentCheck({ ...inv, paymentCheckSnoozedUntil: '2026-12-13' }, '2026-12-13')).toBe(true);
  });
});

describe('missingBillingDetails', () => {
  it('needs name, address, an identifier and a valid email', () => {
    expect(
      missingBillingDetails({ companyName: 'Acme s.r.o.', companyAddress: 'Praha 1', ico: '12345678', vatNumber: null, billingEmail: 'billing@example.com' }),
    ).toEqual([]);
    expect(missingBillingDetails({ companyName: 'X', companyAddress: '', ico: '', vatNumber: '', billingEmail: 'nope' })).toEqual([
      'address',
      'IČO or DIČ',
      'invoice email',
    ]);
  });
});

describe('booking payment state from paid invoices', () => {
  const month = (from: string, to: string) => buildInvoiceLines(LONG_STAY, from, to).lines;
  const dec = month('2026-12-01', '2026-12-31');
  const jan = month('2027-01-01', '2027-01-31');
  const feb = month('2027-02-01', '2027-02-28');
  const unpaid = { paymentStatus: 'Unpaid' as const, amountPaid: 0 };

  it('adds up each booking\'s lines on paid invoices only', () => {
    const paid = paidByReservation([
      { status: 'paid', lines: dec },
      { status: 'sent', lines: jan },
      { status: 'void', lines: feb },
      { status: 'scheduled', lines: null },
    ]);
    expect(paid.get('BH-1')).toBe(16321);
    expect(paid.get('BH-2')).toBe(27518);
    expect(paidByReservation([{ status: 'paid', lines: dec }, { status: 'paid', lines: jan }]).get('BH-2')).toBe(27518 + 60932);
  });

  it('skips lines of stays not booked yet', () => {
    const lines = dec.map((l) => ({ ...l, reservationNumber: null }));
    expect(paidByReservation([{ status: 'paid', lines }]).size).toBe(0);
  });

  it('December paid: the short stay is Paid, the long one Partially Paid', () => {
    const paid = paidByReservation([{ status: 'paid', lines: dec }]);
    expect(corporatePaymentState(16321, paid.get('BH-1')!, unpaid)).toEqual({ paymentStatus: 'Paid', amountPaid: 16321 });
    expect(corporatePaymentState(143485, paid.get('BH-2')!, unpaid)).toEqual({ paymentStatus: 'Partially Paid', amountPaid: 27518 });
  });

  it('every month paid: the long stay is Paid, to the crown', () => {
    const paid = paidByReservation([dec, jan, feb].map((lines) => ({ status: 'paid' as const, lines })));
    expect(corporatePaymentState(143485, paid.get('BH-2')!, unpaid).paymentStatus).toBe('Paid');
  });

  it('a Beds24 price with haléře still reads Paid when the whole crowns are in', () => {
    expect(corporatePaymentState(143485.4, 143485, unpaid).paymentStatus).toBe('Paid');
    expect(corporatePaymentState(143485.6, 143485, unpaid).paymentStatus).toBe('Partially Paid');
  });

  it('nothing paid on invoices leaves Beds24\'s status alone', () => {
    const fromBeds24 = { paymentStatus: 'Partially Paid' as const, amountPaid: 5000 };
    expect(corporatePaymentState(143485, 0, fromBeds24)).toBe(fromBeds24);
  });

  it('takes the larger of Beds24 deposit and invoices, never their sum', () => {
    expect(corporatePaymentState(143485, 27518, { paymentStatus: 'Partially Paid', amountPaid: 27518 })).toEqual({
      paymentStatus: 'Partially Paid',
      amountPaid: 27518,
    });
    expect(corporatePaymentState(143485, 27518, { paymentStatus: 'Paid', amountPaid: 143485 }).paymentStatus).toBe('Paid');
  });
});

describe('invoiceCoverage (reservation added after invoices were set up)', () => {
  // MITEA-shaped: December issued + paid, January and February scheduled.
  const inv = (id: string, status: 'scheduled' | 'paid' | 'void', month: string, from: string, to: string, number: string | null = null) => ({
    id,
    kind: 'monthly' as const,
    status,
    invoiceNumber: number,
    billedMonth: month,
    issueDate: '2026-12-18',
    periodFrom: from,
    periodTo: to,
  });
  const invoices = [
    inv('dec', 'paid', '2026-12', '2026-12-01', '2026-12-31', 'INV-C2026-001'),
    inv('jan', 'scheduled', '2027-01', '2027-01-01', '2027-01-31'),
    inv('feb', 'scheduled', '2027-02', '2027-02-01', '2027-02-28'),
  ];

  it('puts nights in a scheduled month on that month’s invoice', () => {
    expect(invoiceCoverage({ arrival: '2027-01-11', departure: '2027-01-14' }, invoices)).toEqual([
      { from: '2027-01-11', to: '2027-01-13', nights: 3, state: 'scheduled', invoice: invoices[1] },
    ]);
  });

  it('flags nights inside an already issued invoice, and splits at month ends', () => {
    const c = invoiceCoverage({ arrival: '2026-12-30', departure: '2027-01-02' }, invoices);
    expect(c.map((x) => [x.from, x.to, x.nights, x.state])).toEqual([
      ['2026-12-30', '2026-12-31', 2, 'invoiced'],
      ['2027-01-01', '2027-01-01', 1, 'scheduled'],
    ]);
  });

  it('groups uncovered nights per month and ignores void invoices', () => {
    const withVoid = [...invoices, inv('mar-void', 'void', '2027-03', '2027-03-01', '2027-03-31', 'INV-C2027-009')];
    const c = invoiceCoverage({ arrival: '2027-02-27', departure: '2027-04-03' }, withVoid);
    expect(c.map((x) => [x.from, x.to, x.nights, x.state])).toEqual([
      ['2027-02-27', '2027-02-28', 2, 'scheduled'],
      ['2027-03-01', '2027-03-31', 31, 'none'],
      ['2027-04-01', '2027-04-02', 2, 'none'],
    ]);
  });

  it('returns nothing for an empty stay', () => {
    expect(invoiceCoverage({ arrival: '2027-01-11', departure: '2027-01-11' }, invoices)).toEqual([]);
  });
});

describe('buildInvoiceLines — true-up after a booking changes', () => {
  // MITEA: December issued while BH-2 was 73 nights / 143 485 Kč.
  const decIssued = {
    id: 'CI-dec',
    status: 'paid' as const,
    invoiceNumber: 'INV-C2026-001',
    lines: buildInvoiceLines(LONG_STAY, '2026-12-01', '2026-12-31').lines,
  };
  // Then shortened in Beds24 to 12 Jan at 55 000 Kč.
  const shortened = [LONG_STAY[0], { ...LONG_STAY[1], departure: '2027-01-12', priceCzk: 55000 }];

  it('December billed 27 518 for BH-2 at the old price', () => {
    expect(decIssued.lines.find((l) => l.stayId === 'CS-x-002')?.amountCzk).toBe(27518);
  });

  it('January settles the difference: 24 200 + (30 800 − 27 518) = 27 482', () => {
    const jan = buildInvoiceLines(shortened, '2027-01-01', '2027-01-31', priorInvoiceLines([decIssued]));
    expect(jan.totalCzk).toBe(27482);
    expect(jan.lines[0]).toMatchObject({
      nights: 11,
      amountCzk: 27482,
      adjustment: { priorInvoicedCzk: 27518, priorDueCzk: 30800, amountCzk: 3282, priorInvoiceNumbers: ['INV-C2026-001'] },
    });
    // The stay now adds up to its Beds24 price.
    expect(27518 + jan.totalCzk).toBe(55000);
  });

  it('without earlier invoices it is the plain spread (what INV-C2026-002 billed)', () => {
    expect(buildInvoiceLines(shortened, '2027-01-01', '2027-01-31').totalCzk).toBe(24200);
  });

  it('changes nothing when the booking did not change', () => {
    const plain = buildInvoiceLines(LONG_STAY, '2027-01-01', '2027-01-31');
    const trued = buildInvoiceLines(LONG_STAY, '2027-01-01', '2027-01-31', priorInvoiceLines([decIssued]));
    expect(trued.totalCzk).toBe(plain.totalCzk);
    expect(trued.lines.every((l) => l.adjustment === undefined)).toBe(true);
  });

  it('settles once: the month after a trued-up one is the plain spread', () => {
    const longer = [LONG_STAY[0], { ...LONG_STAY[1], priceCzk: 150000 }];
    const jan = { id: 'CI-jan', status: 'sent' as const, invoiceNumber: 'INV-C2026-002', lines: buildInvoiceLines(longer, '2027-01-01', '2027-01-31', priorInvoiceLines([decIssued])).lines };
    expect(jan.lines.find((l) => l.stayId === 'CS-x-002')?.adjustment).toBeDefined();
    const feb = buildInvoiceLines(longer, '2027-02-01', '2027-02-28', priorInvoiceLines([decIssued, jan]));
    expect(feb.lines.find((l) => l.stayId === 'CS-x-002')?.adjustment).toBeUndefined();
    const total = [decIssued, jan].flatMap((i) => i.lines).filter((l) => l.stayId === 'CS-x-002').reduce((a, l) => a + l.amountCzk, 0) + feb.lines.find((l) => l.stayId === 'CS-x-002')!.amountCzk;
    expect(total).toBe(150000);
  });

  it('leaves the settling to the invoice that continues the stay, not a later one', () => {
    // January still scheduled → February must not settle December's difference.
    const feb = buildInvoiceLines([LONG_STAY[0], { ...LONG_STAY[1], priceCzk: 150000 }], '2027-02-01', '2027-02-28', priorInvoiceLines([decIssued]));
    expect(feb.lines.every((l) => l.adjustment === undefined)).toBe(true);
  });

  it('deducts when the price went down, never below 0 on the line', () => {
    const cheaper = [LONG_STAY[0], { ...LONG_STAY[1], departure: '2027-01-02', priceCzk: 10000 }];
    const jan = buildInvoiceLines(cheaper, '2027-01-01', '2027-01-31', priorInvoiceLines([decIssued]));
    expect(jan.lines[0].adjustment?.amountCzk).toBeLessThan(0);
    expect(jan.lines[0].amountCzk).toBe(0);
  });

  it('ignores void invoices and the excluded one', () => {
    const voided = { ...decIssued, status: 'void' as const };
    expect(priorInvoiceLines([voided])).toEqual([]);
    expect(priorInvoiceLines([decIssued], ['CI-dec'])).toEqual([]);
    expect(priorInvoiceLines([{ ...decIssued, invoiceNumber: null }] as Pick<CorporateInvoice, 'id' | 'status' | 'invoiceNumber' | 'lines'>[])).toEqual([]);
  });
});
