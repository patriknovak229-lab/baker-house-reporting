import { describe, expect, it } from 'vitest';
import {
  GMAIL_SENDER_RULES,
  excludeRuleSendersQuery,
  gmailAfterQuery,
  groupLog,
  isIsoDate,
  isMessageSettled,
  openAttachments,
  senderQuery,
  summaryOutcome,
} from './gmailScanPlan';

describe('queries', () => {
  it('starts 1 Oct 2026 at Prague midnight (summer time) as epoch seconds', () => {
    // 2026-09-30T22:00:00Z
    expect(gmailAfterQuery('2026-10-01')).toBe('after:1790805600');
  });
  it('builds sender include / exclude fragments from the rules', () => {
    expect(senderQuery(['alza.cz'])).toBe('{from:alza.cz}');
    expect(excludeRuleSendersQuery()).toBe('-from:booking.com -from:airbnb.com -from:alza.cz');
    expect(GMAIL_SENDER_RULES.find((r) => r.id === 'alza')?.outcome).toBe('manual_download');
  });
  it('accepts only real ISO dates', () => {
    expect(isIsoDate('2026-10-01')).toBe(true);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('1.10.2026')).toBe(false);
    expect(isIsoDate(undefined)).toBe(false);
  });
});

describe('isMessageSettled', () => {
  const logged = groupLog([
    { messageId: 'm1', itemKey: '*', outcome: 'dismissed' },
    { messageId: 'm2', itemKey: 'a.pdf', outcome: 'imported' },
  ]);
  it('settles emails with a whole-email outcome', () => {
    expect(isMessageSettled('m1', logged, new Set())).toBe(true);
  });
  it('settles pre-log emails whose invoice was saved from Gmail', () => {
    expect(isMessageSettled('old', logged, new Set(['old']))).toBe(true);
  });
  it('keeps emails with only some attachments logged open', () => {
    expect(isMessageSettled('m2', logged, new Set(['m2']))).toBe(false);
  });
  it('keeps unknown emails open', () => {
    expect(isMessageSettled('new', logged, new Set())).toBe(false);
  });
});

describe('openAttachments / summaryOutcome', () => {
  const logged = groupLog([
    { messageId: 'm', itemKey: 'faktura.pdf', outcome: 'imported' },
    { messageId: 'm', itemKey: 'VOP.pdf', outcome: 'dismissed' },
  ]);
  it('offers only attachments without an outcome (second PDF of an email is no longer lost)', () => {
    const atts = [{ fileName: 'faktura.pdf' }, { fileName: 'dodaci-list.pdf' }];
    expect(openAttachments('m', atts, logged)).toEqual([{ fileName: 'dodaci-list.pdf' }]);
    expect(openAttachments('other', atts, logged)).toEqual(atts);
  });
  it('summarises a fully handled email with its strongest outcome', () => {
    expect(summaryOutcome('m', logged)).toBe('imported');
    expect(summaryOutcome('none', logged)).toBeNull();
  });
});
