import { describe, it, expect } from 'vitest';
import { filingState, identifiedUntil, monthRegime, openObligations } from './regime';

// Identified person 31 Jan – 18 Dec 2026, VAT payer from 19 Dec 2026.
const cfg = { identifiedFrom: '2026-01-31', payerFrom: '2026-12-19' };

describe('monthRegime', () => {
  it('follows identified person → transition → payer', () => {
    expect(monthRegime('2025-12', cfg).regime).toBe('none');
    expect(monthRegime('2026-01', cfg)).toMatchObject({ regime: 'identified', khRequired: false, payerType: 'I' });
    expect(monthRegime('2026-11', cfg).regime).toBe('identified');
    expect(monthRegime('2026-12', cfg)).toMatchObject({ regime: 'transition', payerFromInMonth: '2026-12-19', khRequired: true, payerType: null });
    expect(monthRegime('2027-01', cfg)).toMatchObject({ regime: 'payer', khRequired: true, payerType: 'P' });
  });

  it('treats a mid-month registration without a prior identified status as a partial payer month', () => {
    expect(monthRegime('2026-12', { identifiedFrom: null, payerFrom: '2026-12-19' }))
      .toMatchObject({ regime: 'payer', payerFromInMonth: '2026-12-19', payerType: 'P' });
  });

  it('without registration dates nothing is due', () => {
    expect(monthRegime('2026-06', { identifiedFrom: null, payerFrom: null }).regime).toBe('none');
    expect(identifiedUntil(cfg)).toBe('2026-12-18');
  });
});

describe('filingState', () => {
  const io = monthRegime('2026-10', cfg);
  it('is closed only when filed and paid', () => {
    expect(filingState('2026-10', io, { status: 'filed', taxCzk: 5000, paidOn: '2026-12-18' }, '2026-12-18').state).toBe('closed');
    expect(filingState('2026-10', io, { status: 'filed', taxCzk: 5000 }, '2026-12-18').state).toBe('unpaid');
    expect(filingState('2026-10', io, { status: 'filed', taxCzk: 0 }, '2026-12-18').state).toBe('closed');
  });

  it('needs the control statement in payer months', () => {
    const payer = monthRegime('2027-01', cfg);
    expect(filingState('2027-01', payer, { status: 'filed', taxCzk: 100, paidOn: '2027-02-20' }, '2027-02-21').state).toBe('kh_missing');
    expect(filingState('2027-01', payer, { status: 'filed', taxCzk: 100, paidOn: '2027-02-20', khSubmission: '1' }, '2027-02-21').state).toBe('closed');
  });

  it('moves a Christmas deadline to the next working day and tracks overdue', () => {
    const nov = monthRegime('2026-11', cfg);
    // 25 Dec 2026 is a holiday (Fri), then the weekend → Mon 28 Dec.
    expect(filingState('2026-11', nov, { status: 'open', note: 'waiting' }, '2026-12-18')).toEqual({ state: 'open', deadline: '2026-12-28', daysLeft: 10 });
    expect(filingState('2026-11', nov, undefined, '2026-12-29').state).toBe('overdue');
    expect(filingState('2026-12', monthRegime('2026-12', cfg), undefined, '2026-12-18').state).toBe('in_progress');
    expect(filingState('2027-03', monthRegime('2027-03', cfg), undefined, '2027-02-10').state).toBe('upcoming');
  });
});

describe('openObligations', () => {
  it('lists unfiled months since registration, earliest deadline first', () => {
    const filings = Object.fromEntries(
      ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].map((m) => [`2026-${m}`, { status: 'filed' as const, taxCzk: 1, paidOn: '2026-12-18' }]),
    );
    const open = openObligations(cfg, filings, '2026-12-18');
    expect(open.map((o) => [o.month, o.state.state])).toEqual([['2026-11', 'open'], ['2026-12', 'in_progress']]);
  });
});
