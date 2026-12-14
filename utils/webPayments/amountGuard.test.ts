/**
 * The pay-later money rule (Patrik, 14 Dec 2026): Beds24 either confirms the amount, to the
 * haléř, or the app raises an alert — a different amount is NEVER charged. Every way money can
 * be taken is covered: the scheduled charge, Charge now, a replayed attempt and the pay link.
 * Also the website's paid extras (early check-in / late checkout), whose price is inside both
 * the Beds24 price and the agreed amount.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { applyAdminAction, chargeSchedule, openPayLink, registerSchedule, runWebPaymentsJob, type RegistrationInput } from './engine';
import { beds24Row, harness } from './testkit';

const ATTEMPT1 = '2026-12-01T07:05:00Z';
const BOOKING = 95000001;

function input(over: Partial<RegistrationInput> = {}): RegistrationInput {
  return {
    checkoutSessionId: 'cs_live_setup_1',
    setupIntentId: 'seti_1',
    customerId: 'cus_1',
    paymentMethodId: 'pm_1',
    livemode: true,
    bookingIds: [BOOKING],
    arrival: '2026-12-10',
    departure: '2026-12-13',
    amountMinor: 1234500,
    currency: 'czk',
    guest: { name: 'Jan Novák', email: 'jan@example.com', phone: '+420777000111', lang: 'cs' },
    roomLabel: 'Deluxe studio',
    voucherCode: null,
    termsVersion: '2026-12-14.1',
    attempt1At: '2026-12-01T07:00:00.000Z',
    deadlineDate: '2026-12-03',
    ...over,
  };
}

let h: ReturnType<typeof harness>;
const run = () => runWebPaymentsJob(h.io, { recoveryDue: false });
const row = async (id: string) => (await h.repo.get(id))!;
/** The difference alert (once per Beds24 amount) — not the daily "charge NOT taken today" one. */
const mismatchAlerts = () => h.alerts.filter((a) => a.includes('agreed amount — charging blocked'));
const skipAlerts = () => h.alerts.filter((a) => a.includes('charge NOT taken today'));
const amountTask = () => h.tasks.get(`BH-${BOOKING}`)?.find((t) => t.id.startsWith('paylater-amount'));

/** Register with Beds24 rows at the given prices (CZK, one per booking id). */
async function registered(prices: number[] = [12345], over: Partial<RegistrationInput> = {}) {
  h.savedCard();
  const ids = over.bookingIds ?? prices.map((_, i) => BOOKING + i);
  ids.forEach((id, i) => h.beds24.rows.set(id, beds24Row(id, { price: prices[i] })));
  const r = await registerSchedule(h.io, input({ bookingIds: ids, ...over }), 'website', 'website');
  if (!r.ok) throw new Error(r.error);
  return r.scheduleId;
}

beforeEach(() => {
  h = harness();
});

describe('Beds24 confirms the amount → charged exactly that', () => {
  it('a website booking with paid extras: Beds24 price includes them, the same amount is charged', async () => {
    // Urban 2 nights 2 843,71 Kč + early check-in 250 + late checkout 250 (rental-site stay-extras).
    const id = await registered([3343.71], { amountMinor: 334371 });
    expect((await row(id)).attention).toBeNull();
    h.setNow(ATTEMPT1);
    await run();
    expect((await row(id)).status).toBe('paid');
    expect([...h.stripe.intents.values()].map((p) => p.amount)).toEqual([334371]);
  });

  it('two studios with extras: each row its half + its own extras; the rows add up to the haléř', async () => {
    // unit 3 025,76 + early check-in 250 on each row = 3 275,76 ×2.
    const id = await registered([3275.76, 3275.76], { amountMinor: 655152 });
    h.setNow(ATTEMPT1);
    await run();
    expect((await row(id)).status).toBe('paid');
    expect([...h.stripe.intents.values()].map((p) => p.amount)).toEqual([655152]);
  });

  it('float noise in Beds24 prices never blocks a correct amount (rows rounded one by one)', async () => {
    const id = await registered([0.1 + 0.2, 1000.005 - 0.005], { amountMinor: 30 + 100000 });
    h.setNow(ATTEMPT1);
    await run();
    expect((await row(id)).status).toBe('paid');
  });
});

describe('Beds24 says something else → nothing is charged, ops is alerted', () => {
  it('flagged at registration already, with one alert and one task', async () => {
    const id = await registered([12095]); // the website forgot the extras in Beds24
    const s = await row(id);
    expect(s.attention).toBe('amount_mismatch');
    expect(mismatchAlerts()).toHaveLength(1);
    expect(mismatchAlerts()[0]).toContain('charging blocked');
    expect(amountTask()?.text).toContain('Charging is blocked');
  });

  it('one haléř off is still a mismatch', async () => {
    const id = await registered([12345.01]);
    h.setNow(ATTEMPT1);
    await run();
    expect(h.stripe.createCalls).toHaveLength(0);
    expect((await row(id)).attention).toBe('amount_mismatch');
  });

  it('the scheduled charge is skipped: no Stripe call, no decline, no guest email, no cancellation', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.price = 12595; // ops added a late checkout in Beds24 only
    const emailsBefore = h.emails.length;
    h.setNow(ATTEMPT1);
    await run();
    h.setNow('2026-12-02T15:05:00Z');
    await run();
    h.setNow('2026-12-03T20:00:00Z');
    await run();
    const s = await row(id);
    expect(h.stripe.createCalls).toHaveLength(0);
    expect(s.status).toBe('scheduled');
    expect(s.autoDeclines).toBe(0);
    expect(h.emails.slice(emailsBefore).some((e) => /nezdařila|failed/i.test(e.subject))).toBe(false);
    expect(h.beds24.calls.some((c) => c.op === 'cancel')).toBe(false);
    expect(mismatchAlerts()).toHaveLength(1); // the same difference is reported once, not every run
    expect(skipAlerts()).toHaveLength(3); // …but every day a due charge is held back (1, 2, 3 Dec)
  });

  it('Charge now is refused too, with the reason', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.price = 9999;
    const r = await applyAdminAction(h.io, id, { action: 'charge_now' }, 'admin@example.com');
    expect(r).toMatchObject({ ok: true, detail: { outcome: 'blocked' } });
    expect(h.stripe.createCalls).toHaveLength(0);
    expect((await row(id)).attentionDetail).toContain('nothing is charged until they match');
  });

  it('a replay of an unanswered attempt is refused once Beds24 changed in between', async () => {
    const id = await registered();
    h.stripe.script.push('lost_before_stripe');
    h.setNow(ATTEMPT1);
    await run();
    expect((await row(id)).pendingAttempt).not.toBeNull();
    h.beds24.rows.get(BOOKING)!.price = 9999;
    h.advance(60_000);
    expect(await chargeSchedule(h.io, id, 'manual', 'admin')).toMatchObject({ outcome: 'blocked' });
    expect(h.stripe.intents.size).toBe(0);
  });

  it('a partly cancelled two-studio order is never charged the full price', async () => {
    const id = await registered([12345, 12345], { amountMinor: 2469000 });
    h.beds24.rows.get(BOOKING + 1)!.status = 'cancelled';
    h.setNow(ATTEMPT1);
    await run();
    expect(h.stripe.createCalls).toHaveLength(0);
    expect((await row(id)).attention).toBe('amount_mismatch');
  });
});

describe('resolving a mismatch', () => {
  it('ops fixes Beds24 → the flag clears and the due charge runs in the same job run', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.price = 9999;
    h.setNow(ATTEMPT1);
    await run();
    expect(h.stripe.createCalls).toHaveLength(0);
    h.beds24.rows.get(BOOKING)!.price = 12345;
    h.advance(60_000); // well inside the 6 h a blocked charge normally waits
    await run();
    const s = await row(id);
    expect(s.attention).toBeNull();
    expect(s.status).toBe('paid');
    expect([...h.stripe.intents.values()].map((p) => p.amount)).toEqual([1234500]);
  });

  it('the admin changes the agreed amount to Beds24\'s → flag cleared, Charge now takes the new amount', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.price = 12595;
    h.setNow('2026-11-20T10:00:00Z');
    await run(); // snapshot + flag
    expect((await row(id)).attention).toBe('amount_mismatch');
    await applyAdminAction(h.io, id, { action: 'set_amount', amountCzk: 12595, reason: 'late checkout added by phone' }, 'a');
    expect((await row(id)).attention).toBeNull();
    expect(await chargeSchedule(h.io, id, 'manual', 'a')).toMatchObject({ outcome: 'paid' });
    expect([...h.stripe.intents.values()].map((p) => p.amount)).toEqual([1259500]);
  });

  it('an agreed amount changed to something Beds24 doesn\'t say → flagged at once and refused', async () => {
    const id = await registered();
    h.setNow('2026-11-20T10:00:00Z');
    await run(); // snapshot 12 345 Kč, no flag
    await applyAdminAction(h.io, id, { action: 'set_amount', amountCzk: 10000, reason: 'typo test' }, 'a');
    expect((await row(id)).attention).toBe('amount_mismatch');
    expect(await chargeSchedule(h.io, id, 'manual', 'a')).toMatchObject({ outcome: 'blocked' });
    expect(h.stripe.createCalls).toHaveLength(0);
  });
});

describe('the pay link takes no money Beds24 doesn\'t confirm', () => {
  it('mismatch → the guest sees "try again", no Stripe page is created, ops is alerted', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.price = 9999;
    const r = await openPayLink(h.io, (await row(id)).payToken, {});
    expect(r).toMatchObject({ kind: 'page', page: 'error' });
    expect(h.stripe.sessions.size).toBe(0);
    expect((await row(id)).attention).toBe('amount_mismatch');
    expect(mismatchAlerts().length).toBeGreaterThan(0);
  });

  it('a page opened before Beds24 changed is closed instead of reused', async () => {
    const id = await registered();
    const token = (await row(id)).payToken;
    expect(await openPayLink(h.io, token, {})).toMatchObject({ kind: 'redirect' });
    const pageId = (await row(id)).openLinkSessionId!;
    h.beds24.rows.get(BOOKING)!.price = 9999;
    expect(await openPayLink(h.io, token, {})).toMatchObject({ page: 'error' });
    expect(h.stripe.sessions.get(pageId)!.status).toBe('expired');
    expect((await row(id)).openLinkSessionId).toBeNull();
  });

  it('the job closes an open page as soon as it sees the price change', async () => {
    const id = await registered();
    await openPayLink(h.io, (await row(id)).payToken, {});
    const pageId = (await row(id)).openLinkSessionId!;
    h.beds24.rows.get(BOOKING)!.price = 9999;
    h.advance(10 * 60_000);
    await run();
    expect(h.stripe.sessions.get(pageId)!.status).toBe('expired');
  });

  it('Beds24 unreadable → no page (it used to let the guest pay), ops is told', async () => {
    const id = await registered();
    h.beds24.setDown(true);
    const r = await openPayLink(h.io, (await row(id)).payToken, {});
    expect(r).toMatchObject({ page: 'error' });
    expect(h.stripe.sessions.size).toBe(0);
    expect(h.alerts.some((a) => a.includes('pay link not opened'))).toBe(true);
  });

  it('Beds24 shows it paid → no page', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.deposit = 12345;
    expect(await openPayLink(h.io, (await row(id)).payToken, {})).toMatchObject({ page: 'error' });
    expect(h.stripe.sessions.size).toBe(0);
  });

  it('amounts agree → the link opens as before', async () => {
    const id = await registered([3343.71], { amountMinor: 334371 });
    expect(await openPayLink(h.io, (await row(id)).payToken, {})).toMatchObject({ kind: 'redirect' });
    expect([...h.stripe.sessions.values()][0]).toBeDefined();
  });
});

describe('review fixes (14 Dec)', () => {
  it('a charge held back on its due date is reported that day, even after the difference was alerted and its task ticked off', async () => {
    const id = await registered();
    h.beds24.rows.get(BOOKING)!.price = 9999;
    h.setNow('2026-11-20T10:00:00Z');
    await run(); // difference alert + task
    for (const t of h.tasks.get(`BH-${BOOKING}`) ?? []) t.resolved = true; // ops ticked it off
    h.setNow(ATTEMPT1);
    await run();
    expect(h.stripe.createCalls).toHaveLength(0);
    expect(skipAlerts()).toHaveLength(1);
    expect((await row(id)).status).toBe('scheduled');
    // Next day, still not fixed: told again.
    h.setNow('2026-12-02T07:05:00Z');
    await run();
    expect(skipAlerts()).toHaveLength(2);
  });

  it('a NEW Beds24 amount gets a fresh task even when the old one was ticked off', async () => {
    await registered();
    h.beds24.rows.get(BOOKING)!.price = 9999;
    h.setNow('2026-11-20T10:00:00Z');
    await run();
    for (const t of h.tasks.get(`BH-${BOOKING}`) ?? []) t.resolved = true;
    h.beds24.rows.get(BOOKING)!.price = 12595;
    h.advance(3600_000);
    await run();
    const open = (h.tasks.get(`BH-${BOOKING}`) ?? []).filter((t) => t.id.startsWith('paylater-amount') && !t.resolved);
    expect(open).toHaveLength(1);
    expect(open[0].text).toContain('12');
  });

  it('changing the amount right after registration keeps a mismatch that is still true (Beds24 read live)', async () => {
    const id = await registered([12845]);
    expect((await row(id)).attention).toBe('amount_mismatch');
    await applyAdminAction(h.io, id, { action: 'set_amount', amountCzk: 12000, reason: 'test' }, 'a');
    expect((await row(id)).attention).toBe('amount_mismatch');
    await applyAdminAction(h.io, id, { action: 'set_amount', amountCzk: 12845, reason: 'agreed' }, 'a');
    expect((await row(id)).attention).toBeNull();
  });

  it('a blocked Charge now also closes a pay-link page opened for the old amount', async () => {
    const id = await registered();
    await openPayLink(h.io, (await row(id)).payToken, {});
    const pageId = (await row(id)).openLinkSessionId!;
    h.beds24.rows.get(BOOKING)!.price = 9999;
    expect(await chargeSchedule(h.io, id, 'manual', 'admin')).toMatchObject({ outcome: 'blocked' });
    expect(h.stripe.sessions.get(pageId)!.status).toBe('expired');
  });

  it('registration stores the Beds24 snapshot it compared against', async () => {
    const id = await registered([3343.71], { amountMinor: 334371 });
    expect((await row(id)).beds24?.priceCzk).toBe(3343.71);
  });
});
