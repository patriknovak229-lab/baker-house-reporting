/**
 * "Change schedule" (Patrik, 22 Dec 2026): an admin moves the next charge to any
 * future date. Modelled on BH-97553924 — 1st charge declined, the guest asked to
 * be charged after free cancellation ends.
 *
 * Timeline (same fixture as engine.test.ts): arrival 10 Dec, 3 nights → free
 * cancellation until 3 Dec, 1st charge 1 Dec 08:00, 2nd 2 Dec 16:00 (Prague).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { applyAdminAction, chargeSchedule, registerSchedule, runWebPaymentsJob, type RegistrationInput } from './engine';
import { parsePragueDateTime } from './dates';
import { reschedulePlan } from './rules';
import { beds24Row, harness } from './testkit';

const ATTEMPT1 = '2026-12-01T07:05:00Z';
const ATTEMPT2 = '2026-12-02T15:05:00Z';
const ADMIN = 'patrik@example.com';

function input(over: Partial<RegistrationInput> = {}): RegistrationInput {
  return {
    checkoutSessionId: 'cs_live_setup_1',
    setupIntentId: 'seti_1',
    customerId: 'cus_1',
    paymentMethodId: 'pm_1',
    livemode: true,
    bookingIds: [95000001],
    arrival: '2026-12-10',
    departure: '2026-12-13',
    amountMinor: 1234500,
    currency: 'czk',
    guest: { name: 'Jan Novák', email: 'jan@example.com', phone: '+420777000111', lang: 'cs' },
    roomLabel: 'Deluxe studio',
    voucherCode: null,
    termsVersion: '2026-11-13.1',
    attempt1At: '2026-12-01T07:00:00.000Z',
    deadlineDate: '2026-12-03',
    ...over,
  };
}

let h: ReturnType<typeof harness>;

async function registered() {
  h.savedCard();
  h.beds24.rows.set(95000001, beds24Row(95000001));
  const r = await registerSchedule(h.io, input(), 'website', 'website');
  if (!r.ok) throw new Error(r.error);
  return r.scheduleId;
}
const run = () => runWebPaymentsJob(h.io, { recoveryDue: false });
const row = async (id: string) => (await h.repo.get(id))!;
const reschedule = (id: string, date: string, time = '08:00', note?: string) =>
  applyAdminAction(h.io, id, { action: 'reschedule', date, time, ...(note ? { note } : {}) }, ADMIN);
const cancelled = () => h.beds24.calls.some((c) => c.op === 'cancel');

beforeEach(() => {
  h = harness();
});

describe('Change schedule after the 1st decline (BH-97553924)', () => {
  async function declinedOnce() {
    const id = await registered();
    h.stripe.script.push({ decline: 'insufficient_funds' });
    h.setNow(ATTEMPT1);
    await run();
    expect((await row(id)).status).toBe('failed');
    return id;
  }

  it('moves the 2nd charge past free cancellation: no charge or cancellation at the old time, charged on the new date', async () => {
    const id = await declinedOnce();
    h.setNow('2026-12-01T10:00:00Z');
    const r = await reschedule(id, '2026-12-05', '08:00', 'guest asked to pay on 5 Dec');
    expect(r).toEqual({ ok: true, detail: { step: 'attempt2', chargeAt: '2026-12-05T07:00:00.000Z' } });
    const s = await row(id);
    expect(s.attempt2At).toBe('2026-12-05T07:00:00.000Z');
    expect(s.status).toBe('failed');

    // The old 2nd-charge time passes: nothing happens.
    h.setNow(ATTEMPT2);
    await run();
    expect(h.stripe.createCalls).toHaveLength(1);
    expect(cancelled()).toBe(false);

    // The new date: charged.
    h.setNow('2026-12-05T07:05:00Z');
    await run();
    expect(h.stripe.createCalls).toHaveLength(2);
    expect((await row(id)).status).toBe('paid');

    const ev = (await h.repo.listEvents(id)).find((e) => e.type === 'rescheduled')!;
    expect(ev.actor).toBe(ADMIN);
    expect(ev.data).toMatchObject({ step: 'attempt2', from: '2026-12-02T15:00:00.000Z', to: '2026-12-05T07:00:00.000Z', note: 'guest asked to pay on 5 Dec' });
  });

  it('a decline on a date after free cancellation is never cancelled automatically — an admin decides, and can move it again', async () => {
    const id = await declinedOnce();
    h.setNow('2026-12-01T10:00:00Z');
    await reschedule(id, '2026-12-05');
    h.stripe.script.push({ decline: 'insufficient_funds' }, { decline: 'insufficient_funds' });
    h.setNow('2026-12-05T07:05:00Z');
    const first = await run();
    expect(first.waitingForAdmin).toBe(1);
    expect(cancelled()).toBe(false);
    expect(h.alerts.filter((a) => a.includes('NOT cancelled'))).toHaveLength(1);
    expect(h.tasks.get('BH-95000001')!.find((t) => t.id === 'paylater-decide-2')?.resolved).toBe(false);

    // One more attempt on 7 Dec: the old tasks are resolved, the counter is back to one decline.
    const r = await reschedule(id, '2026-12-07', '12:30');
    expect(r.ok).toBe(true);
    expect((await row(id)).autoDeclines).toBe(1);
    expect(h.tasks.get('BH-95000001')!.filter((t) => !t.resolved).map((t) => t.id)).toEqual([]);
    h.setNow('2026-12-06T12:00:00Z');
    await run();
    expect(h.stripe.createCalls).toHaveLength(2); // nothing before the new time

    // Declined again: a fresh alert and task (keyed by the attempt), still not cancelled.
    h.setNow('2026-12-07T11:35:00Z');
    await run();
    expect(h.stripe.createCalls).toHaveLength(3);
    expect(cancelled()).toBe(false);
    expect(h.alerts.filter((a) => a.includes('NOT cancelled'))).toHaveLength(2);
    expect(h.tasks.get('BH-95000001')!.find((t) => t.id === 'paylater-decide-3')?.resolved).toBe(false);
  });

  it('a new date inside free cancellation keeps the usual rule: a 2nd decline cancels (auto mode)', async () => {
    const id = await declinedOnce();
    h.setNow('2026-12-01T10:00:00Z');
    await reschedule(id, '2026-12-03', '09:00');
    h.stripe.script.push({ decline: 'card_declined' });
    h.setNow('2026-12-03T08:05:00Z');
    await run();
    expect(cancelled()).toBe(true);
    expect((await row(id)).status).toBe('cancelled_unpaid');
  });

  it('the guest keeps 20 h after being told: an earlier pick runs at that floor', async () => {
    const id = await declinedOnce();
    h.setNow('2026-12-01T10:00:00Z');
    const r = await reschedule(id, '2026-12-01', '18:00');
    expect(r.ok && (r.detail as { chargeAt: string }).chargeAt).toBe('2026-12-02T03:05:00.000Z');
  });

  it('a job run that read the old plan before the change stops after taking the claim — nothing charged', async () => {
    const id = await declinedOnce();
    h.setNow('2026-12-02T15:04:00Z');
    await reschedule(id, '2026-12-05');
    h.setNow(ATTEMPT2);
    expect(await chargeSchedule(h.io, id, 'auto2', 'job')).toEqual({ outcome: 'not_due' });
    expect(h.stripe.createCalls).toHaveLength(1);
    // Charge now still works whenever the admin wants.
    expect((await chargeSchedule(h.io, id, 'manual', ADMIN)).outcome).toBe('paid');
  });
});

describe('Change schedule before any charge', () => {
  it('moves the 1st charge; the 2nd follows the next day 16:00 and the reminder is planned again', async () => {
    const id = await registered();
    h.setNow('2026-11-20T10:00:00Z');
    const r = await reschedule(id, '2026-12-03', '10:00');
    expect(r).toEqual({ ok: true, detail: { step: 'attempt1', chargeAt: '2026-12-03T09:00:00.000Z' } });
    const s = await row(id);
    expect(s.attempt1At).toBe('2026-12-03T09:00:00.000Z');
    expect(s.attempt2At).toBe('2026-12-04T15:00:00.000Z');
    expect(s.reminderAt).toBe('2026-11-30T08:00:00.000Z');

    h.setNow(ATTEMPT1);
    await run();
    expect(h.stripe.createCalls).toHaveLength(0);
    h.setNow('2026-11-30T08:05:00Z');
    await run();
    expect(h.emails.some((e) => e.subject.startsWith('Připomínka') && e.subject.includes('3. 12. 2026'))).toBe(true);
    h.setNow('2026-12-03T09:05:00Z');
    await run();
    expect((await row(id)).status).toBe('paid');
  });

  it('manual mode: the "charge is due" alert comes again at the new time', async () => {
    h.setMode('manual');
    const id = await registered();
    h.setNow(ATTEMPT1);
    await run();
    const due = () => h.alerts.filter((a) => a.toLowerCase().includes('due')).length;
    expect(due()).toBe(1);
    await reschedule(id, '2026-12-02', '08:00');
    h.setNow('2026-12-02T07:05:00Z');
    await run();
    expect(due()).toBe(2);
  });
});

describe('Change schedule refuses', () => {
  it('times in the past, impossible dates, more than a year ahead, and junk', async () => {
    const id = await registered();
    h.setNow('2026-11-20T10:00:00Z');
    expect(await reschedule(id, '2026-11-20', '10:02')).toMatchObject({ ok: false, status: 400 });
    expect(await reschedule(id, '2026-11-31')).toMatchObject({ ok: false, status: 400 });
    expect(await reschedule(id, '2028-01-01')).toMatchObject({ ok: false, status: 400 });
    expect(await reschedule(id, '1.12.2026')).toMatchObject({ ok: false, status: 400 });
    expect(await reschedule(id, '2026-12-05', '25:00')).toMatchObject({ ok: false, status: 400 });
    expect((await row(id)).attempt1At).toBe('2026-12-01T07:00:00.000Z');
  });

  it('a paid booking, and a schedule whose charge is running', async () => {
    const id = await registered();
    h.setNow('2026-11-20T10:00:00Z');
    await h.repo.claim(id, 'held', new Date(h.io.now().getTime() - 600_000), ['scheduled', 'failed']);
    expect(await reschedule(id, '2026-12-05')).toMatchObject({ ok: false, status: 409 });
    await h.repo.release(id, 'held');
    expect((await chargeSchedule(h.io, id, 'manual', ADMIN)).outcome).toBe('paid');
    expect(await reschedule(id, '2026-12-05')).toMatchObject({ ok: false, status: 409 });
  });
});

describe('pure helpers', () => {
  it('parsePragueDateTime: Prague wall time through winter and summer', () => {
    expect(parsePragueDateTime('2026-12-25', '08:00')?.toISOString()).toBe('2026-12-25T07:00:00.000Z');
    expect(parsePragueDateTime('2027-07-01', '08:00')?.toISOString()).toBe('2027-07-01T06:00:00.000Z');
    expect(parsePragueDateTime('2026-02-29', '08:00')).toBeNull();
    expect(parsePragueDateTime('2026-12-25', '8:00')).toBeNull();
  });

  it('reschedulePlan: nothing to move on a closed schedule', () => {
    const base = {
      reminderAt: null,
      attempt1At: '2026-12-01T07:00:00.000Z',
      attempt2At: '2026-12-02T15:00:00.000Z',
      firstDeclineAt: null,
      autoDeclines: 0,
      emails: {},
      deadlineDate: '2026-12-03',
      noAutoCancel: false,
      retryNotBefore: null,
    };
    const at = new Date('2026-12-05T07:00:00Z');
    const now = new Date('2026-11-20T10:00:00Z');
    for (const status of ['paid', 'paid_other', 'cancelled_unpaid', 'cancelled', 'closed'] as const) {
      expect(reschedulePlan({ ...base, status }, at, now)).toBeNull();
    }
  });
});
