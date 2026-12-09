'use client';

/**
 * Corporate capacity overview — what agencies see behind the shared link
 * (/share/capacity/[token]) and what the operator previews on /capacity.
 *
 * Renders only the PII-free CapacitySnapshot: room types, guests per
 * apartment, free apartments per night, and a "free for the whole stay"
 * check. No prices (those are per deal). Czech by default, English on ?lang=en.
 */
import { useMemo, useState } from 'react';
import type { CapacitySnapshot } from '@/types/capacity';
import { addDays, freeGuestsPerNight, stayCapacity, totalGuests, totalUnits } from '@/utils/capacityBoard';

export type CapacityLang = 'cs' | 'en';

/** Czech plural: 1 / 2–4 / 5+ (and 0). */
function pl(n: number, one: string, few: string, many: string): string {
  if (n === 1) return one;
  return n >= 2 && n <= 4 ? few : many;
}

const COPY = {
  cs: {
    title: 'Volná kapacita',
    subtitle: (n: number) => `Přehled volných apartmánů na ${n} ${pl(n, 'noc', 'noci', 'nocí')} dopředu`,
    updated: 'Aktualizováno',
    apartments: (n: number) => `${n} ${pl(n, 'apartmán', 'apartmány', 'apartmánů')}`,
    upToGuests: (n: number) => `až ${n} ${pl(n, 'osoba', 'osoby', 'osob')}`,
    perApartment: 'v apartmánu',
    total: 'Celkem',
    checkTitle: 'Ověřit termín',
    checkHint: 'Kolik apartmánů je volných po celý pobyt, bez stěhování mezi apartmány.',
    arrival: 'Příjezd',
    departure: 'Odjezd',
    nights: (n: number) => `${n} ${pl(n, 'noc', 'noci', 'nocí')}`,
    colType: 'Typ',
    colFree: 'Volné po celý pobyt',
    colGuests: 'Kapacita',
    freeOf: (f: number, u: number) => `${f} z ${u} ${pl(u, 'apartmánu', 'apartmánů', 'apartmánů')}`,
    totalStay: (g: number) =>
      g > 0
        ? `Po celý pobyt lze ubytovat až ${g} ${pl(g, 'osobu', 'osoby', 'osob')}.`
        : 'V tomto termínu není žádný apartmán volný po celý pobyt.',
    withMove: (g: number) => `Se změnou apartmánu během pobytu až ${g} ${pl(g, 'osoba', 'osoby', 'osob')}.`,
    invalidRange: 'Odjezd musí být po příjezdu.',
    calendarTitle: 'Volné apartmány po nocích',
    calendarNote: 'Číslo udává počet volných apartmánů na noc začínající daným dnem.',
    guestsRow: 'Volná kapacita (osob)',
    legendAll: 'vše volné',
    legendSome: 'částečně volné',
    legendNone: 'obsazeno',
    pricing: 'Ceny podle individuální dohody. Poptávky a rezervace:',
    indicative: 'Dostupnost je orientační a potvrdíme ji při rezervaci.',
    weekdays: ['Ne', 'Po', 'Út', 'St', 'Čt', 'Pá', 'So'],
    months: ['Leden', 'Únor', 'Březen', 'Duben', 'Květen', 'Červen', 'Červenec', 'Srpen', 'Září', 'Říjen', 'Listopad', 'Prosinec'],
  },
  en: {
    title: 'Available capacity',
    subtitle: (n: number) => `Free apartments over the next ${n} ${n === 1 ? 'night' : 'nights'}`,
    updated: 'Updated',
    apartments: (n: number) => `${n} ${n === 1 ? 'apartment' : 'apartments'}`,
    upToGuests: (n: number) => `up to ${n} ${n === 1 ? 'guest' : 'guests'}`,
    perApartment: 'per apartment',
    total: 'Total',
    checkTitle: 'Check a period',
    checkHint: 'How many apartments are free for the whole stay, without moving between apartments.',
    arrival: 'Arrival',
    departure: 'Departure',
    nights: (n: number) => `${n} ${n === 1 ? 'night' : 'nights'}`,
    colType: 'Type',
    colFree: 'Free for the whole stay',
    colGuests: 'Capacity',
    freeOf: (f: number, u: number) => `${f} of ${u} ${u === 1 ? 'apartment' : 'apartments'}`,
    totalStay: (g: number) =>
      g > 0
        ? `Up to ${g} ${g === 1 ? 'guest' : 'guests'} can stay for the whole period.`
        : 'No apartment is free for the whole period.',
    withMove: (g: number) => `With a change of apartment during the stay: up to ${g} ${g === 1 ? 'guest' : 'guests'}.`,
    invalidRange: 'Departure must be after arrival.',
    calendarTitle: 'Free apartments per night',
    calendarNote: 'Each number is the count of free apartments for the night starting that day.',
    guestsRow: 'Free capacity (guests)',
    legendAll: 'all free',
    legendSome: 'partly free',
    legendNone: 'fully booked',
    pricing: 'Pricing by individual agreement. Enquiries and bookings:',
    indicative: 'Availability is indicative and confirmed at booking.',
    weekdays: ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'],
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  },
} as const;

const CONTACT_EMAIL = 'info@bakerhouseapartments.cz';
const PRESET_NIGHTS = [7, 14, 30, 60, 90];

function nightsBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}

function cellClass(value: number, max: number): string {
  if (value <= 0) return 'bg-gray-100 text-gray-400';
  if (value >= max) return 'bg-emerald-500 text-white';
  return 'bg-emerald-100 text-emerald-800';
}

export default function CapacityView({
  snapshot,
  lang,
  updatedLabel,
  langHref,
}: {
  snapshot: CapacitySnapshot;
  lang: CapacityLang;
  updatedLabel: string;
  langHref: Record<CapacityLang, string>;
}) {
  const t = COPY[lang];
  const { nights, types } = snapshot;
  const first = nights[0];
  const lastDeparture = addDays(nights[nights.length - 1], 1);

  const [arrival, setArrival] = useState(first);
  const [departure, setDeparture] = useState(() => {
    const d = addDays(first, 30);
    return d < lastDeparture ? d : lastDeparture;
  });

  const unitsTotal = totalUnits(snapshot);
  const guestsTotal = totalGuests(snapshot);
  const guestsPerNight = useMemo(() => freeGuestsPerNight(snapshot), [snapshot]);

  const validRange = departure > arrival && arrival >= first && departure <= lastDeparture;
  const stay = useMemo(
    () => (validRange ? stayCapacity(snapshot, arrival, departure) : []),
    [snapshot, arrival, departure, validRange],
  );
  const stayGuests = stay.reduce((n, c) => n + c.wholeStayUnits * (types.find((x) => x.key === c.key)?.sleeps ?? 0), 0);
  const moveGuests = stay.reduce((n, c) => n + c.minNightlyUnits * (types.find((x) => x.key === c.key)?.sleeps ?? 0), 0);

  const setPreset = (n: number) => {
    const d = addDays(arrival, n);
    setDeparture(d < lastDeparture ? d : lastDeparture);
  };

  const onArrival = (value: string) => {
    if (!value) return;
    setArrival(value);
    if (departure <= value) {
      const d = addDays(value, 1);
      setDeparture(d < lastDeparture ? d : lastDeparture);
    }
  };

  // Group night indexes by calendar month for one table per month.
  const months = useMemo(() => {
    const out: { key: string; idx: number[] }[] = [];
    nights.forEach((n, i) => {
      const key = n.slice(0, 7);
      if (out.length === 0 || out[out.length - 1].key !== key) out.push({ key, idx: [] });
      out[out.length - 1].idx.push(i);
    });
    return out;
  }, [nights]);

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b border-gray-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 flex items-start justify-between gap-4">
          <div>
            <p className="text-2xl text-gray-900" style={{ fontFamily: '"Great Vibes", cursive' }}>
              Baker House Apartments
            </p>
            <h1 className="text-xl font-bold text-gray-900 mt-1">{t.title}</h1>
            <p className="text-sm text-gray-600 mt-1">{t.subtitle(nights.length)} · Brno</p>
            <p className="text-xs text-gray-400 mt-0.5">
              {t.updated} {updatedLabel}
            </p>
          </div>
          <nav className="flex items-center rounded-lg border border-gray-200 overflow-hidden text-xs font-semibold shrink-0">
            {(['cs', 'en'] as const).map((l) => (
              <a
                key={l}
                href={langHref[l]}
                aria-current={l === lang ? 'page' : undefined}
                className={`px-3 py-1.5 ${l === lang ? 'bg-gray-900 text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
              >
                {l.toUpperCase()}
              </a>
            ))}
          </nav>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        {/* Room types */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {types.map((type) => (
            <div key={type.key} className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
              <p className="text-base font-bold text-gray-900">{type.label}</p>
              <p className="text-sm text-gray-600 mt-1">
                {t.upToGuests(type.sleeps)} {t.perApartment}
              </p>
              <p className="text-xs text-gray-400 mt-0.5">{t.apartments(type.units)}</p>
            </div>
          ))}
          <div className="bg-gray-900 rounded-xl shadow-sm p-4 text-white">
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">{t.total}</p>
            <p className="text-base font-bold mt-1">{t.apartments(unitsTotal)}</p>
            <p className="text-sm text-gray-300 mt-0.5">{t.upToGuests(guestsTotal)}</p>
          </div>
        </section>

        {/* Whole-stay check */}
        <section className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
          <h2 className="text-base font-bold text-gray-900">{t.checkTitle}</h2>
          <p className="text-sm text-gray-500 mt-0.5">{t.checkHint}</p>

          <div className="mt-4 flex flex-wrap items-end gap-3">
            <label className="text-xs font-semibold text-gray-500">
              {t.arrival}
              <input
                type="date"
                value={arrival}
                min={first}
                max={nights[nights.length - 1]}
                onChange={(e) => onArrival(e.target.value)}
                className="mt-1 block rounded-md border border-gray-300 px-2.5 py-1.5 text-sm text-gray-900"
              />
            </label>
            <label className="text-xs font-semibold text-gray-500">
              {t.departure}
              <input
                type="date"
                value={departure}
                min={addDays(arrival, 1)}
                max={lastDeparture}
                onChange={(e) => e.target.value && setDeparture(e.target.value)}
                className="mt-1 block rounded-md border border-gray-300 px-2.5 py-1.5 text-sm text-gray-900"
              />
            </label>
            <div className="flex flex-wrap gap-1.5 pb-0.5">
              {PRESET_NIGHTS.map((n) => {
                const active = validRange && nightsBetween(arrival, departure) === n;
                const fits = addDays(arrival, n) <= lastDeparture;
                return (
                  <button
                    key={n}
                    type="button"
                    disabled={!fits}
                    onClick={() => setPreset(n)}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-medium border ${
                      active
                        ? 'bg-gray-900 border-gray-900 text-white'
                        : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:hover:bg-white'
                    }`}
                  >
                    {t.nights(n)}
                  </button>
                );
              })}
            </div>
          </div>

          {!validRange ? (
            <p className="mt-4 text-sm text-amber-700">{t.invalidRange}</p>
          ) : (
            <div className="mt-4">
              <p className="text-xs text-gray-400 mb-2">{t.nights(nightsBetween(arrival, departure))}</p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-gray-400 border-b border-gray-100">
                      <th className="py-2 pr-4 font-semibold">{t.colType}</th>
                      <th className="py-2 pr-4 font-semibold">{t.colFree}</th>
                      <th className="py-2 font-semibold">{t.colGuests}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {types.map((type) => {
                      const c = stay.find((s) => s.key === type.key);
                      const free = c?.wholeStayUnits ?? 0;
                      return (
                        <tr key={type.key} className="border-b border-gray-50 last:border-0">
                          <td className="py-2 pr-4 font-medium text-gray-900 whitespace-nowrap">{type.label}</td>
                          <td className={`py-2 pr-4 whitespace-nowrap ${free > 0 ? 'text-emerald-700 font-semibold' : 'text-gray-400'}`}>
                            {t.freeOf(free, type.units)}
                          </td>
                          <td className={`py-2 whitespace-nowrap ${free > 0 ? 'text-gray-900' : 'text-gray-400'}`}>
                            {free > 0 ? t.upToGuests(free * type.sleeps) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className={`mt-3 text-sm font-semibold ${stayGuests > 0 ? 'text-gray-900' : 'text-gray-500'}`}>
                {t.totalStay(stayGuests)}
              </p>
              {moveGuests > stayGuests && <p className="mt-1 text-sm text-gray-500">{t.withMove(moveGuests)}</p>}
            </div>
          )}
        </section>

        {/* Per-night calendar, one block per month */}
        <section className="bg-white rounded-xl border border-gray-200 shadow-sm p-5">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div>
              <h2 className="text-base font-bold text-gray-900">{t.calendarTitle}</h2>
              <p className="text-sm text-gray-500 mt-0.5">{t.calendarNote}</p>
            </div>
            <div className="flex items-center gap-3 text-xs text-gray-500">
              <span className="flex items-center gap-1.5">
                <span className="w-3 h-3 rounded-sm bg-emerald-500" /> {t.legendAll}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-3 h-3 rounded-sm bg-emerald-100 border border-emerald-200" /> {t.legendSome}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-3 h-3 rounded-sm bg-gray-100 border border-gray-200" /> {t.legendNone}
              </span>
            </div>
          </div>

          <div className="mt-5 space-y-6">
            {months.map((m) => {
              const monthIdx = Number(m.key.slice(5, 7)) - 1;
              return (
                <div key={m.key}>
                  <p className="text-sm font-semibold text-gray-700 mb-1.5">
                    {t.months[monthIdx]} {m.key.slice(0, 4)}
                  </p>
                  <div className="overflow-x-auto">
                    <table className="border-separate border-spacing-[2px] text-xs">
                      <thead>
                        <tr>
                          <th className="sticky left-0 bg-white z-10" />
                          {m.idx.map((i) => {
                            const d = new Date(nights[i] + 'T00:00:00Z');
                            const wd = d.getUTCDay();
                            const weekend = wd === 0 || wd === 6;
                            return (
                              <th key={i} className={`w-7 min-w-7 font-normal leading-tight ${weekend ? 'text-gray-900' : 'text-gray-400'}`}>
                                <span className="block text-[10px]">{t.weekdays[wd]}</span>
                                <span className={`block ${weekend ? 'font-semibold' : ''}`}>{d.getUTCDate()}</span>
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {types.map((type) => (
                          <tr key={type.key}>
                            <th className="sticky left-0 bg-white z-10 pr-3 text-left font-medium text-gray-700 whitespace-nowrap">
                              {type.label}
                              <span className="text-gray-400 font-normal"> / {type.units}</span>
                            </th>
                            {m.idx.map((i) => (
                              <td key={i} className={`h-7 w-7 min-w-7 rounded text-center font-semibold ${cellClass(type.free[i], type.units)}`}>
                                {type.free[i]}
                              </td>
                            ))}
                          </tr>
                        ))}
                        <tr>
                          <th className="sticky left-0 bg-white z-10 pr-3 pt-1 text-left font-semibold text-gray-900 whitespace-nowrap">
                            {t.guestsRow}
                          </th>
                          {m.idx.map((i) => (
                            <td
                              key={i}
                              className={`h-7 w-7 min-w-7 rounded text-center font-bold ring-1 ring-inset ring-black/5 ${cellClass(guestsPerNight[i], guestsTotal)}`}
                            >
                              {guestsPerNight[i]}
                            </td>
                          ))}
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <footer className="text-sm text-gray-500 space-y-1 pb-4">
          <p>
            {t.pricing}{' '}
            <a href={`mailto:${CONTACT_EMAIL}`} className="text-gray-900 underline hover:text-gray-600">
              {CONTACT_EMAIL}
            </a>
          </p>
          <p className="text-xs text-gray-400">{t.indicative}</p>
          <p className="text-xs text-gray-400">
            Baker House Apartments ·{' '}
            <a href="https://www.bakerhouseapartments.cz" className="underline hover:text-gray-600">
              bakerhouseapartments.cz
            </a>
          </p>
        </footer>
      </main>
    </div>
  );
}
