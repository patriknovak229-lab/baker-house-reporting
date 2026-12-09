import { describe, expect, it } from 'vitest';
import { decideStatus, nextOverrideAction } from './paymentReconcile';

describe('decideStatus', () => {
  it('web booking paid in full + paid extra link stays default (BH-96721428)', () => {
    // 2 100 Kč web checkout recorded in Beds24, 250 Kč early check-in link
    expect(decideStatus(250, 2100, 2100)).toBeNull();
  });

  it('phone booking paid only via link → Paid', () => {
    expect(decideStatus(2100, 2100, 0)).toBe('Paid');
  });

  it('partial Beds24 deposit + link covering the rest → Paid', () => {
    expect(decideStatus(1100, 2100, 1000)).toBe('Paid');
  });

  it('link below the price with nothing in Beds24 → Partially Paid', () => {
    expect(decideStatus(500, 2100, 0)).toBe('Partially Paid');
  });

  it('no paid links → no override', () => {
    expect(decideStatus(0, 2100, 0)).toBeNull();
  });

  it('1 Kč rounding tolerance', () => {
    expect(decideStatus(2099.5, 2100, 0)).toBe('Paid');
  });
});

describe('nextOverrideAction', () => {
  it('writes when nothing is stored', () => {
    expect(nextOverrideAction(null, false, 'Paid')).toBe('write');
  });
  it('does nothing when nothing is stored and nothing is needed', () => {
    expect(nextOverrideAction(null, false, null)).toBe('keep');
  });
  it("never touches a person's override", () => {
    expect(nextOverrideAction('Partially Paid', false, 'Paid')).toBe('keep');
    expect(nextOverrideAction('Refunded', false, null)).toBe('keep');
  });
  it('replaces a stale manual Unpaid', () => {
    expect(nextOverrideAction('Unpaid', false, 'Paid')).toBe('write');
  });
  it('corrects its own earlier status', () => {
    expect(nextOverrideAction('Partially Paid', true, 'Paid')).toBe('write');
  });
  it('clears its own status once the Beds24 default is right again', () => {
    expect(nextOverrideAction('Partially Paid', true, null)).toBe('clear');
  });
  it('own status already in sync → nothing to do', () => {
    expect(nextOverrideAction('Paid', true, 'Paid')).toBe('keep');
  });
});
