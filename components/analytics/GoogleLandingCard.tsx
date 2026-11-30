'use client';
/**
 * Google Hotels → Beds24 booking page, step by step: our own landing counts
 * (script in the Beds24 page, utils/googleLanding.ts) and the Google Ads bookings
 * Beds24 wrote. Lives in the admin-only Web funnel tab.
 */
import type { GoogleLandingResponse } from '@/utils/googleLanding';
import { Callout, Card, Empty, num, Table, Td, Tile } from './kit';

const nightsOf = (a: string, d: string) =>
  Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const leadOf = (day: string, a: string) =>
  Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);

export default function GoogleLandingCard({ data }: { data: GoogleLandingResponse | undefined }) {
  if (!data) return null;
  const sum = (k: 'land' | 'details' | 'noPrice' | 'topNoPrice' | 'written' | 'kept') =>
    data.days.reduce((s, d) => s + d[k], 0);
  const land = sum('land');
  const details = sum('details');
  const written = sum('written');
  const kept = sum('kept');
  const noPrice = sum('noPrice');
  const topNoPrice = sum('topNoPrice');
  const active = data.days.filter((d) => d.land || d.details || d.written).reverse();
  const pctOf = (x: number, of: number) => (of > 0 ? `${Math.round((x / of) * 100)} %` : '—');

  return (
    <Card
      title="Google Hotels → Beds24 booking page"
      subtitle={`Guests who clicked our “Official site” price on Google land on the Beds24 page, not on the website. Landings and guest-form visits are counted by a script on that page (once per browser tab, no cookies, no IDs), from ${data.since}. Confirm pressed = every Google Ads booking Beds24 wrote; kept = not cancelled (unpaid checkouts are written as cancelled).`}
    >
      {!data.configured ? (
        <Empty message="Redis is not configured, so the landing counts can’t be read." />
      ) : land === 0 && written === 0 ? (
        <Empty message="No Google landings counted in this period yet. Counting starts once the script is in the Beds24 page’s BODY bottom field." />
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-5">
            <Tile label="Landings" value={num(land)} tone="indigo" hint="opened the Beds24 page from Google" />
            <Tile label="Guest form" value={num(details)} tone="sky" hint={`${pctOf(details, land)} of landings clicked Book`} />
            <Tile label="Confirm pressed" value={num(written)} tone="amber" hint="booking written by Beds24" />
            <Tile label="Kept" value={num(kept)} tone="emerald" hint={`${pctOf(kept, land)} of landings`} />
          </div>
          {(noPrice > 0 || topNoPrice > 0) && (
            <div className="mb-5">
              <Callout tone="amber" title="Landed without a price">
                {num(noPrice)} landing{noPrice === 1 ? '' : 's'} showed no bookable room at all, and {num(topNoPrice)} didn’t
                show a price for the room Google advertised. Google showed a price that the page then couldn’t sell.
              </Callout>
            </div>
          )}
          <Table columns={['Day', 'Landings', 'Guest form', 'Confirm pressed', 'Kept', 'No price']}>
            {active.map((d) => (
              <tr key={d.day}>
                <Td align="left">{d.day}</Td>
                <Td>{num(d.land)}</Td>
                <Td>{num(d.details)}</Td>
                <Td>{num(d.written)}</Td>
                <Td bold>{num(d.kept)}</Td>
                <Td muted={!d.noPrice}>{num(d.noPrice)}</Td>
              </tr>
            ))}
          </Table>
          {data.recent.length > 0 && (
            <>
              <h3 className="text-xs font-semibold text-gray-600 uppercase tracking-wide mt-6 mb-2">What Google guests looked at (latest 50)</h3>
              <Table columns={['Landed', 'Check-in', 'Nights', 'Days ahead', 'Adults', 'Rooms priced', 'Lang']}>
                {data.recent.map((r, i) => (
                  <tr key={`${r.day}-${i}`}>
                    <Td align="left">{r.day}</Td>
                    <Td>{r.a}</Td>
                    <Td>{nightsOf(r.a, r.d)}</Td>
                    <Td>{leadOf(r.day, r.a)}</Td>
                    <Td>{r.ad || '—'}</Td>
                    <Td muted={r.o > 0}>{r.o}</Td>
                    <Td muted>{r.l ?? '—'}</Td>
                  </tr>
                ))}
              </Table>
            </>
          )}
        </>
      )}
    </Card>
  );
}
