import { describe, it, expect } from 'vitest';
import { allocateDeluxeStudios, type StudioStay } from './legacyReservations';

const stay = (rn: string, checkIn: string, checkOut: string, bookedAt: string, cancelled = false): StudioStay => ({
  reservationNumber: rn,
  checkIn,
  checkOut,
  bookedAt,
  cancelled,
});

describe('allocateDeluxeStudios — first booked goes to K.203, an overlapping one to K.202', () => {
  it('puts a lone stay in K.203', () => {
    const a = allocateDeluxeStudios([stay('A', '2025-12-09', '2025-12-11', '2025-12-09')], []);
    expect(a.get('A')).toEqual({ room: 'K.203', preferred: 'K.203' });
  });

  it('gives K.203 to the one booked first, K.202 to the overlapping one', () => {
    const a = allocateDeluxeStudios(
      [stay('LATE', '2025-12-19', '2025-12-21', '2025-12-12'), stay('EARLY', '2025-12-19', '2025-12-21', '2025-12-09')],
      [],
    );
    expect(a.get('EARLY')?.room).toBe('K.203');
    expect(a.get('LATE')?.room).toBe('K.202');
  });

  it('treats checkout day as free (back-to-back stays share a studio)', () => {
    const a = allocateDeluxeStudios(
      [stay('A', '2025-12-26', '2025-12-28', '2025-12-01'), stay('B', '2025-12-28', '2025-12-30', '2025-12-02')],
      [],
    );
    expect(a.get('A')?.room).toBe('K.203');
    expect(a.get('B')?.room).toBe('K.203');
  });

  it('goes to K.202 when a fixed stay holds K.203', () => {
    const a = allocateDeluxeStudios([stay('A', '2026-01-23', '2026-01-25', '2026-01-15')], [
      { room: 'K.203', checkIn: '2026-01-23', checkOut: '2026-01-25' },
    ]);
    expect(a.get('A')?.room).toBe('K.202');
  });

  it('moves the earliest decision that can change when the plain rule would double-book (Jan 2026 pattern)', () => {
    // A (booked first, 8–10) → K.203 by the rule; C (9–11) then needs K.202,
    // but a fixed Airbnb stay holds K.202 from the 10th. Only fit: A→K.202,
    // C→K.203, and B (8–9) slots into K.203 before C arrives.
    const a = allocateDeluxeStudios(
      [
        stay('A', '2026-01-08', '2026-01-10', '2026-01-01T10:44:00Z'),
        stay('C', '2026-01-09', '2026-01-11', '2026-01-02T21:58:00Z'),
        stay('B', '2026-01-08', '2026-01-09', '2026-01-08T08:09:00Z'),
      ],
      [{ room: 'K.202', checkIn: '2026-01-10', checkOut: '2026-01-12' }],
    );
    expect(a.get('A')).toEqual({ room: 'K.202', preferred: 'K.203' });
    expect(a.get('C')?.room).toBe('K.203');
    expect(a.get('B')?.room).toBe('K.203');
  });

  it('lets cancelled stays occupy nothing', () => {
    const a = allocateDeluxeStudios(
      [stay('X', '2025-12-25', '2025-12-28', '2025-12-01', true), stay('A', '2025-12-26', '2025-12-28', '2025-12-02')],
      [],
    );
    expect(a.get('A')?.room).toBe('K.203');
    expect(a.get('X')?.room).toBe('K.203');
  });

  it('refuses when nothing fits', () => {
    expect(() =>
      allocateDeluxeStudios([stay('A', '2026-01-01', '2026-01-02', '2025-12-01')], [
        { room: 'K.203', checkIn: '2026-01-01', checkOut: '2026-01-02' },
        { room: 'K.202', checkIn: '2026-01-01', checkOut: '2026-01-02' },
      ]),
    ).toThrow(/No placement/);
  });
});
