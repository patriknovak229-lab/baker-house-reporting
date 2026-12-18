import { describe, it, expect } from 'vitest';
import { sanitizeVatSettings } from '@/data-access/vatSettings';

describe('vat settings sanitiser', () => {
  it('fills defaults and keeps valid values', () => {
    const s = sanitizeVatSettings({ config: { payerFrom: '2026-09-20', signerLastName: '  Novák  ' } });
    expect(s.config.payerFrom).toBe('2026-09-20');
    expect(s.config.signerLastName).toBe('Novák');
    expect(s.config.dic).toBe('19876106');
    expect(s.otaDocuments).toEqual({});
  });

  it('rejects invalid registration dates and OTA documents', () => {
    expect(() => sanitizeVatSettings({ config: { payerFrom: '2026-13-01' } })).toThrow();
    expect(() => sanitizeVatSettings({ otaDocuments: { g1: [{ number: '1000-1', date: '2026-07-31', amountHal: 12.5 }] } })).toThrow();
    expect(() => sanitizeVatSettings({ otaDocuments: { g1: [{ number: 'X'.repeat(61), date: '2026-07-31', amountHal: 1 }] } })).toThrow();
  });

  it('keeps the registration timeline and a clean filing register', () => {
    const s = sanitizeVatSettings({
      config: { identifiedFrom: '2026-01-31', payerFrom: '2026-12-19', payerDecisionRef: ' 1234/26 ' },
      filings: {
        '2026-10': { status: 'filed', payerType: 'I', dpSubmission: ' 500000001 ', taxCzk: 5000, filedOn: '2026-12-18', paidOn: '2026-12-18', bogus: 1 },
        '2026-11': { status: 'weird', note: '  waiting for Booking  ' },
        'not-a-month': { status: 'filed' },
      },
    });
    expect(s.config.identifiedFrom).toBe('2026-01-31');
    expect(s.config.payerDecisionRef).toBe('1234/26');
    expect(s.filings).toEqual({
      '2026-10': { status: 'filed', payerType: 'I', dpSubmission: '500000001', taxCzk: 5000, filedOn: '2026-12-18', paidOn: '2026-12-18' },
      '2026-11': { status: 'open', note: 'waiting for Booking' },
    });
  });

  it('rejects an impossible timeline and fractional tax', () => {
    expect(() => sanitizeVatSettings({ config: { identifiedFrom: '2026-12-19', payerFrom: '2026-12-19' } })).toThrow();
    expect(() => sanitizeVatSettings({ filings: { '2026-10': { status: 'filed', taxCzk: 10.5 } } })).toThrow();
    expect(() => sanitizeVatSettings({ filings: { '2026-10': { status: 'filed', paidOn: '18.12.2026' } } })).toThrow();
  });

  it('drops empty documents and unknown decisions', () => {
    const s = sanitizeVatSettings({
      otaDocuments: { g1: [{ number: ' ', date: '2026-07-31', amountHal: 1 }], g2: [{ number: '1000-2', date: '2026-07-31', amountHal: 6331229 }] },
      decisions: { 'dup:a': 'merge', 'dup:b': 'whatever' },
    });
    expect(Object.keys(s.otaDocuments)).toEqual(['g2']);
    expect(s.decisions).toEqual({ 'dup:a': 'merge' });
  });
});
