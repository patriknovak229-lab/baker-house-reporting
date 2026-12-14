/**
 * Paid website extras (early check-in / late checkout, rental-site stay-extras.ts) travel the
 * same road as rate perks: Beds24 info items → Reservation.paidExtras → autoRatePerks → the
 * drawer / table / calendar / turnover clash, and the `baker:reservation-rate-perks` map the
 * cleaning app reads. A website booking is "Standard", which carries NO perk since 27 Nov, so
 * without this road the cleaner would never hear about an extra the guest paid for.
 */
import { describe, it, expect } from 'vitest';
import { mapToReservation, type Beds24Booking } from './beds24Reservations';
import { autoRatePerks, effectiveRatePerks, paidExtrasFromInfoItems, PAID_EXTRA_INFO_CODES } from './ratePerks';
import { buildRatePerksMaps } from './ratePerksPublish';
import { computeTurnoverClashes } from './turnoverClash';
import type { Reservation } from '@/types/reservation';

/** A Beds24 booking exactly as the website's buildBookingRow writes it (K.201 = 656437). */
function webBooking(over: Partial<Beds24Booking> & { infoItems?: Array<Record<string, unknown>> } = {}): Beds24Booking {
  return {
    id: 97100001,
    roomId: 656437,
    masterId: null,
    arrival: '2027-01-19',
    departure: '2027-01-21',
    numAdult: 2,
    numChild: 0,
    price: 6043.71,
    deposit: 6043.71,
    commission: 0,
    rateDescription: '',
    firstName: 'Eva',
    lastName: 'Malá',
    email: 'eva@example.com',
    phone: '+420777000222',
    country: 'cz',
    country2: null,
    apiSource: '',
    referer: 'DirectWeb',
    bookingTime: '2026-12-14T12:00:00Z',
    status: 'confirmed',
    comments: '',
    infoItems: [
      { id: 1, code: 'EXTRA_EARLY_CHECKIN', text: 'Placený doplněk z webu: Dřívější příjezd od 13:30 (250 Kč)' },
    ],
    ...over,
  } as Beds24Booking;
}

describe('reading paid extras from Beds24 info items', () => {
  it('maps each website code to its perk', () => {
    expect(paidExtrasFromInfoItems([{ code: 'EXTRA_EARLY_CHECKIN', text: '…' }])).toEqual({ earlyCheckIn: true, lateCheckout: false });
    expect(paidExtrasFromInfoItems([{ code: 'EXTRA_LATE_CHECKOUT', text: '…' }])).toEqual({ earlyCheckIn: false, lateCheckout: true });
    expect(
      paidExtrasFromInfoItems([
        { code: 'PAYLATER', text: 'Platba později' },
        { code: 'EXTRA_EARLY_CHECKIN', text: '…' },
        { code: 'EXTRA_LATE_CHECKOUT', text: '…' },
      ]),
    ).toEqual({ earlyCheckIn: true, lateCheckout: true });
  });

  it('nothing bought (or junk) → undefined, so the reservation carries no field', () => {
    expect(paidExtrasFromInfoItems(undefined)).toBeUndefined();
    expect(paidExtrasFromInfoItems([])).toBeUndefined();
    expect(paidExtrasFromInfoItems([{ code: 'PAYLATER' }, null, 'EXTRA_EARLY_CHECKIN', { text: 'EXTRA_LATE_CHECKOUT' }])).toBeUndefined();
  });

  it('the codes are the website\'s, letter for letter', () => {
    // rental-site src/lib/stay-extras.ts STAY_EXTRAS[*].infoCode — renaming either side breaks the road.
    expect(PAID_EXTRA_INFO_CODES).toEqual({ earlyCheckIn: 'EXTRA_EARLY_CHECKIN', lateCheckout: 'EXTRA_LATE_CHECKOUT' });
  });
});

describe('perks', () => {
  it('Standard booked after 27 Nov has no perk of its own; a paid extra adds exactly that one', () => {
    expect(autoRatePerks('Standard', '2026-12-14', 'Direct-Web')).toEqual({ earlyCheckIn: false, lateCheckout: false, specialTreatment: null });
    expect(autoRatePerks('Standard', '2026-12-14', 'Direct-Web', { earlyCheckIn: true, lateCheckout: false })).toEqual({
      earlyCheckIn: true,
      lateCheckout: false,
      specialTreatment: null,
    });
  });

  it('a paid extra never removes what the rate gives (Weekly keeps its wine and both times)', () => {
    expect(autoRatePerks('Weekly', '2026-12-14', 'Booking.com', { earlyCheckIn: true, lateCheckout: false })).toEqual({
      earlyCheckIn: true,
      lateCheckout: true,
      specialTreatment: 'Bottle of wine, weekly stay',
    });
  });

  it('the operator can still switch a paid extra off (e.g. after refunding it)', () => {
    const auto = autoRatePerks('Standard', '2026-12-14', 'Direct-Web', { earlyCheckIn: true, lateCheckout: true });
    expect(effectiveRatePerks(auto, { earlyCheckIn: false })).toEqual({ earlyCheckIn: false, lateCheckout: true, specialTreatment: null });
  });
});

describe('a website booking end to end inside reporting', () => {
  it('Beds24 stores website bookings with referer "API" — still Direct-Web, still read', () => {
    const r = mapToReservation(webBooking({ referer: 'API' }));
    expect(r.channel).toBe('Direct-Web');
    expect(r.paidExtras).toEqual({ earlyCheckIn: true, lateCheckout: false });
  });

  it('sync → Reservation carries the paid extra, rate stays Standard', () => {
    const r = mapToReservation(webBooking());
    expect(r.channel).toBe('Direct-Web');
    expect(r.rateType).toBe('Standard');
    expect(r.paidExtras).toEqual({ earlyCheckIn: true, lateCheckout: false });
  });

  it('cleaning feed: the booking appears in baker:reservation-rate-perks with early check-in', () => {
    const r = mapToReservation(webBooking());
    const { perkMap, rateMap } = buildRatePerksMaps([r], {});
    expect(rateMap['BH-97100001']).toBe('Standard');
    expect(perkMap['BH-97100001']).toEqual({ earlyCheckIn: true, lateCheckout: false, specialTreatment: null });
  });

  it('cleaning feed: no extra → no entry (same as every other perk-less booking)', () => {
    const r = mapToReservation(webBooking({ infoItems: [] }));
    expect(buildRatePerksMaps([r], {}).perkMap).toEqual({});
  });

  it('cleaning feed: an operator override off, or a cancelled booking, removes it', () => {
    const r = mapToReservation(webBooking());
    expect(buildRatePerksMaps([r], { 'BH-97100001': { perkOverrides: { earlyCheckIn: false } } }).perkMap).toEqual({});
    const cancelled = mapToReservation(webBooking({ status: 'cancelled' }));
    expect(buildRatePerksMaps([cancelled], {}).perkMap).toEqual({});
  });

  it('a pay-later booking (PAYLATER + extras on one booking) keeps both', () => {
    const r = mapToReservation(
      webBooking({
        deposit: 0,
        infoItems: [
          { code: 'PAYLATER', text: 'Platba kartou naplánována' },
          { code: 'PAYLATER_REF', text: 'Stripe cus_1' },
          { code: 'EXTRA_LATE_CHECKOUT', text: '…' },
        ],
      }),
    );
    expect(r.paidExtras).toEqual({ earlyCheckIn: false, lateCheckout: true });
    expect(buildRatePerksMaps([r], {}).perkMap['BH-97100001']?.lateCheckout).toBe(true);
  });

  it('turnover clash: a paid late checkout followed by a paid early check-in in the same room is flagged', () => {
    const out = {
      ...mapToReservation(webBooking({ id: 1, arrival: '2027-01-17', departure: '2027-01-19', infoItems: [{ code: 'EXTRA_LATE_CHECKOUT' }] })),
    } as Reservation;
    const inc = mapToReservation(webBooking({ id: 2 }));
    const clashes = computeTurnoverClashes([out, inc], '2027-01-01');
    expect(clashes).toHaveLength(1);
    expect(clashes[0]).toMatchObject({ date: '2027-01-19', room: 'K.201' });
  });
});
