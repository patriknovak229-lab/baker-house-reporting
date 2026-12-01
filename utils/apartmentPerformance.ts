/**
 * Apartment performance — what each PHYSICAL apartment earned, and what that is
 * as a return on the money put into it.
 *
 * WHY A SEPARATE VIEW FROM THE COMMISSION TABLE
 * ---------------------------------------------
 * The commission annual table is built for owner settlements: the three Urban
 * studios are pooled and split ÷3, so a K.102 figure there is a third of the
 * pool, not what K.102 did. This view runs the very same money path
 * (`roomsGrossProfit` in utils/commissionCalc.ts) one physical room at a time, so
 *   - a standalone apartment's Gross Profit equals the commission table's, and
 *   - the three Urban rooms sum exactly to the pool the statements are built on.
 *
 * THE TWO PROFIT LINES
 * --------------------
 *   Operational Profit = Net Sales − (cleaning + laundry + consumables
 *                                     + wear & tear + misc)
 *   Gross Profit       = Operational Profit − long-term contracts
 *                        (the cleaning app's subscriptions: Internet + TV,
 *                         Parking, property payments, …)
 *
 * Operational Profit is the comparable one: everything in it is caused by a stay,
 * so it does not depend on which apartment happens to carry a parking contract.
 * Gross Profit is the same figure the commission tab shows.
 *
 * RETURN ON INVESTMENT
 * --------------------
 * Yield is annualised: 12 × profit ÷ investment for one month, and for any set
 * of apartment-months  12 × Σ profit ÷ Σ (investment × months). For one apartment
 * that is just "average monthly profit × 12 ÷ investment"; for a room type or the
 * whole business it weights each apartment by the money in it, so a cheap studio
 * cannot drag the business yield as far as an expensive apartment would.
 *
 * Only RELIABLE months count — the same rule as the commission annual table (see
 * `isReliableMonth`). Yield additionally needs the apartment's investment to be
 * configured and the month to be on/after the month it started trading.
 *
 * Pure: no I/O. The loader is data-access/analytics/performance.ts.
 */
import type { GrossProfitTotals } from '@/utils/grossProfit';
import type { SubscriptionLine } from '@/utils/variableCostsShared';

// ── Groups ───────────────────────────────────────────────────────────────────

export interface PerformanceGroup {
  id: string;
  label: string;
  rooms: string[];
}

/**
 * Room types for subtotals. Urban and Deluxe studios are kept apart even though
 * both are 1KK: they are different products at different prices, and the
 * question this tab answers is "which kind of apartment returns more".
 */
export const PERFORMANCE_GROUPS: PerformanceGroup[] = [
  { id: 'urban-1kk', label: 'Urban 1KK', rooms: ['K.102', 'K.103', 'K.106'] },
  { id: 'deluxe-1kk', label: 'Deluxe 1KK', rooms: ['K.202', 'K.203'] },
  { id: '2kk', label: '2KK', rooms: ['K.201', 'O.308'] },
];

export const PERFORMANCE_ROOMS: string[] = PERFORMANCE_GROUPS.flatMap((g) => g.rooms);

/**
 * Which group a booking on a Beds24 virtual room belongs to. Such a booking was
 * sold as "an Urban studio" or "a Deluxe studio" but never placed in a unit, so
 * its money belongs to the room type, never to one apartment.
 */
export function groupOfVirtualRoom(label: string): string | null {
  if (/urban/i.test(label)) return 'urban-1kk';
  if (/deluxe/i.test(label)) return 'deluxe-1kk';
  return null;
}

// ── Figures ──────────────────────────────────────────────────────────────────

export interface PerformanceFigures {
  gbv: number;
  otaCommission: number;
  paymentFees: number;
  netSales: number;
  cleaning: number;
  laundry: number;
  consumables: number;
  wearTear: number;
  misc: number;
  operationalCosts: number;
  operationalProfit: number;
  /** Long-term contracts (the cleaning app's subscriptions), itemised below. */
  subscriptions: number;
  subscriptionBreakdown: SubscriptionLine[];
  grossProfit: number;
}

/** Every plain number in PerformanceFigures — the keys sums and averages walk. */
export const FIGURE_KEYS = [
  'gbv',
  'otaCommission',
  'paymentFees',
  'netSales',
  'cleaning',
  'laundry',
  'consumables',
  'wearTear',
  'misc',
  'operationalCosts',
  'operationalProfit',
  'subscriptions',
  'grossProfit',
] as const;

export type FigureKey = (typeof FIGURE_KEYS)[number];

export function emptyPerformanceFigures(): PerformanceFigures {
  const f = { subscriptionBreakdown: [] } as unknown as PerformanceFigures;
  for (const k of FIGURE_KEYS) f[k] = 0;
  return f;
}

/**
 * Re-cut the shared engine's totals into the two profit lines.
 *
 * Gross Profit is taken from the engine as-is (never recomputed here), so it can
 * only ever equal what the commission tab shows; Operational Profit is defined
 * as the step before it.
 */
export function figuresFromTotals(t: GrossProfitTotals): PerformanceFigures {
  const operationalCosts = t.cleaning + t.laundry + t.consumables + t.wearTear + t.misc;
  return {
    gbv: t.gbv,
    otaCommission: t.otaCommission,
    paymentFees: t.paymentFees,
    netSales: t.netSales,
    cleaning: t.cleaning,
    laundry: t.laundry,
    consumables: t.consumables,
    wearTear: t.wearTear,
    misc: t.misc,
    operationalCosts,
    operationalProfit: t.netSales - operationalCosts,
    subscriptions: t.subscriptions,
    subscriptionBreakdown: t.subscriptionBreakdown.map((l) => ({ ...l })),
    grossProfit: t.grossProfit,
  };
}

function addInto(target: PerformanceFigures, src: PerformanceFigures): void {
  for (const k of FIGURE_KEYS) target[k] += src[k];
  for (const line of src.subscriptionBreakdown) {
    const hit = target.subscriptionBreakdown.find((l) => l.id === line.id);
    if (hit) hit.amount += line.amount;
    else target.subscriptionBreakdown.push({ ...line });
  }
}

function scaled(f: PerformanceFigures, factor: number): PerformanceFigures {
  const out = emptyPerformanceFigures();
  for (const k of FIGURE_KEYS) out[k] = f[k] * factor;
  out.subscriptionBreakdown = f.subscriptionBreakdown.map((l) => ({ ...l, amount: l.amount * factor }));
  return out;
}

export function isEmptyPerformanceFigures(f: PerformanceFigures): boolean {
  return FIGURE_KEYS.every((k) => Math.abs(f[k]) < 0.005);
}

// ── API payload ──────────────────────────────────────────────────────────────

export interface PerformanceCell extends PerformanceFigures {
  month: string;
  /** Counts towards totals, averages and yield (see `isReliableMonth`). */
  reliable: boolean;
}

export interface PerformanceRoomData {
  room: string;
  typeLabel: string;
  groupId: string;
  /** BHA's own apartment (no external owner). Informational only. */
  bhaOwned: boolean;
  cells: PerformanceCell[];
}

export interface PerformanceUnallocatedData {
  groupId: string;
  /** The virtual room label(s) the bookings sit on. */
  label: string;
  cells: PerformanceCell[];
}

export interface PerformanceResponse {
  /** Every month from the first one with data to the current month, ascending. */
  months: string[];
  currentMonth: string;
  /** Last finished month — nothing later is ever reliable on a `from` rule. */
  throughMonth: string;
  rooms: PerformanceRoomData[];
  unallocated: PerformanceUnallocatedData[];
  investments: InvestmentSettings;
  notes: string[];
}

// ── Investments ──────────────────────────────────────────────────────────────

export interface ApartmentInvestment {
  /** What was paid for the apartment, Kč. */
  purchasePrice: number;
  /** Fit-out: furniture, appliances, equipment, Kč. */
  equipment: number;
  /** First month the apartment traded ('YYYY-MM'); earlier months never count towards yield. */
  startMonth: string | null;
}

export interface InvestmentSettings {
  rooms: Record<string, ApartmentInvestment>;
  updatedAt?: string;
  updatedBy?: string;
}

export function investmentTotal(inv: ApartmentInvestment | undefined): number {
  return inv ? inv.purchasePrice + inv.equipment : 0;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function money(value: unknown, what: string): number {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) throw new Error(`${what} must be a positive amount in Kč`);
  if (n > 1_000_000_000) throw new Error(`${what} looks wrong (over 1 bn Kč)`);
  return Math.round(n);
}

/**
 * Coerce a stored or posted value into well-formed settings. Throws on a value
 * that cannot be meant (negative, not a number, a malformed month) rather than
 * quietly storing a 0 that would read as "free apartment". Unknown rooms are
 * dropped; an apartment with nothing entered is left out entirely.
 */
export function sanitizeInvestments(raw: unknown, knownRooms: string[] = PERFORMANCE_ROOMS): InvestmentSettings {
  const src = (raw ?? {}) as Partial<InvestmentSettings>;
  const roomsIn = (src.rooms ?? {}) as Record<string, Partial<ApartmentInvestment> | null>;
  const rooms: Record<string, ApartmentInvestment> = {};
  for (const room of knownRooms) {
    const r = roomsIn[room];
    if (!r) continue;
    const purchasePrice = money(r.purchasePrice, `${room} purchase price`);
    const equipment = money(r.equipment, `${room} equipment`);
    const startRaw = typeof r.startMonth === 'string' ? r.startMonth.trim() : '';
    if (startRaw && !MONTH_RE.test(startRaw)) throw new Error(`${room} start month must be YYYY-MM`);
    const startMonth = startRaw || null;
    if (purchasePrice === 0 && equipment === 0 && !startMonth) continue;
    rooms[room] = { purchasePrice, equipment, startMonth };
  }
  return {
    rooms,
    ...(typeof src.updatedAt === 'string' ? { updatedAt: src.updatedAt } : {}),
    ...(typeof src.updatedBy === 'string' ? { updatedBy: src.updatedBy } : {}),
  };
}

// ── The view ─────────────────────────────────────────────────────────────────

export type PerformancePeriod = { kind: 'year'; year: number } | { kind: 'all' };

export function periodMonths(months: string[], period: PerformancePeriod): string[] {
  return period.kind === 'all' ? [...months] : months.filter((m) => m.startsWith(`${period.year}-`));
}

export function availablePeriodYears(months: string[]): number[] {
  return [...new Set(months.map((m) => Number(m.slice(0, 4))))].sort((a, b) => b - a);
}

export interface ViewCell extends PerformanceFigures {
  month: string;
  /** At least one contributing apartment-month is reliable (always the cell's own flag for a room). */
  reliable: boolean;
  /** The month has not finished yet. */
  partial: boolean;
  /** Annualised yields for this month; null when it does not count towards yield. */
  opYield: number | null;
  gpYield: number | null;
}

export type ViewRowKind = 'room' | 'group' | 'business';

export interface ViewRow {
  key: string;
  label: string;
  sublabel: string;
  kind: ViewRowKind;
  cells: (ViewCell | null)[];
  /** Σ reliable months. */
  total: PerformanceFigures;
  /** Months that contributed to `total`. */
  reliableCount: number;
  /** `total` ÷ reliableCount. */
  average: PerformanceFigures;
  /** Configured investment (Σ for a group); null when none is configured. */
  investment: number | null;
  /** Period yields (annualised); null when no month counts towards yield. */
  opYield: number | null;
  gpYield: number | null;
  /** Months that counted towards the period yield. */
  yieldMonths: number;
  /** Rooms in this row with no investment entered (drives the "set investment" hint). */
  missingInvestment: string[];
  /** Gross booking value of unallocated bookings folded into a group/business total. */
  unallocatedGbv: number;
}

export interface PerformanceView {
  months: string[];
  groups: { group: ViewRow; rooms: ViewRow[] }[];
  business: ViewRow;
}

/** One apartment-month's contribution to a yield ratio. */
interface YieldPart {
  op: number;
  gp: number;
  /** Investment × 1 month, or 0 when this month does not count. */
  invested: number;
}

function countsForYield(cell: PerformanceCell, inv: ApartmentInvestment | undefined): boolean {
  if (!cell.reliable) return false;
  if (investmentTotal(inv) <= 0) return false;
  return !inv?.startMonth || cell.month >= inv.startMonth;
}

const annualised = (profit: number, invested: number): number | null =>
  invested > 0 ? (12 * profit) / invested : null;

function finishRow(
  base: Omit<ViewRow, 'total' | 'reliableCount' | 'average' | 'opYield' | 'gpYield' | 'yieldMonths'>,
  yieldParts: YieldPart[][],
): ViewRow {
  const total = emptyPerformanceFigures();
  let reliableCount = 0;
  for (const c of base.cells) {
    if (!c || !c.reliable) continue;
    addInto(total, c);
    reliableCount += 1;
  }
  let op = 0;
  let gp = 0;
  let invested = 0;
  let yieldMonths = 0;
  for (const parts of yieldParts) {
    const monthInvested = parts.reduce((s, p) => s + p.invested, 0);
    if (monthInvested <= 0) continue;
    yieldMonths += 1;
    for (const p of parts) {
      op += p.op;
      gp += p.gp;
      invested += p.invested;
    }
  }
  return {
    ...base,
    total,
    reliableCount,
    average: reliableCount > 0 ? scaled(total, 1 / reliableCount) : emptyPerformanceFigures(),
    opYield: annualised(op, invested),
    gpYield: annualised(gp, invested),
    yieldMonths,
  };
}

/**
 * Build what the tab renders for one period: a row per apartment, a subtotal per
 * room type and one for the whole business.
 *
 * Aggregate cells sum only RELIABLE member cells (falling back to the greyed sum
 * of all members when none is reliable, so the figure is still visible). That
 * keeps every Total column equal to the sum of the Totals beneath it.
 *
 * Unallocated bookings (still on a virtual room) are folded into their room
 * type's subtotal and the business row — never into an apartment. Their profit
 * counts towards the group's yield only in a month where some apartment of the
 * group does, since they carry no investment of their own.
 */
export function buildPerformanceView(
  data: Pick<PerformanceResponse, 'months' | 'rooms' | 'unallocated' | 'currentMonth'>,
  investments: InvestmentSettings,
  period: PerformancePeriod,
): PerformanceView {
  const months = periodMonths(data.months, period);
  const monthIndex = new Map(data.months.map((m, i) => [m, i] as const));
  const partial = (m: string) => m >= data.currentMonth;

  // An unallocated booking only counts in a month where an apartment of its
  // room type does. Otherwise a month of nothing but pre-Beds24 virtual-room
  // stays (Jan–Feb 2026) would read as a reliable month for the room type and
  // the business while every apartment in it is still greyed.
  const groupRooms = new Map(PERFORMANCE_GROUPS.map((g) => [g.id, new Set(g.rooms)] as const));
  const unallocatedData: PerformanceUnallocatedData[] = data.unallocated.map((u) => {
    const members = data.rooms.filter((r) => groupRooms.get(u.groupId)?.has(r.room) ?? true);
    return {
      ...u,
      cells: u.cells.map((c, i) => ({ ...c, reliable: c.reliable && members.some((r) => r.cells[i]?.reliable) })),
    };
  });

  const roomRow = (r: PerformanceRoomData): { row: ViewRow; parts: YieldPart[][] } => {
    const inv = investments.rooms[r.room];
    const invest = investmentTotal(inv);
    const parts: YieldPart[][] = [];
    const cells = months.map((m): ViewCell | null => {
      const i = monthIndex.get(m);
      const cell = i === undefined ? undefined : r.cells[i];
      if (!cell) {
        parts.push([]);
        return null;
      }
      const counts = countsForYield(cell, inv);
      parts.push(counts ? [{ op: cell.operationalProfit, gp: cell.grossProfit, invested: invest }] : []);
      return {
        ...cell,
        subscriptionBreakdown: cell.subscriptionBreakdown.map((l) => ({ ...l })),
        partial: partial(m),
        opYield: counts ? annualised(cell.operationalProfit, invest) : null,
        gpYield: counts ? annualised(cell.grossProfit, invest) : null,
      };
    });
    const row = finishRow(
      {
        key: r.room,
        label: r.room,
        sublabel: r.typeLabel,
        kind: 'room',
        cells,
        investment: invest > 0 ? invest : null,
        missingInvestment: invest > 0 ? [] : [r.room],
        unallocatedGbv: 0,
      },
      parts,
    );
    return { row, parts };
  };

  /** Sum member rows (+ optional unallocated cells) into one aggregate row. */
  const aggregate = (
    key: string,
    label: string,
    sublabel: string,
    kind: ViewRowKind,
    members: { row: ViewRow; parts: YieldPart[][] }[],
    extra: PerformanceUnallocatedData[],
  ): { row: ViewRow; parts: YieldPart[][] } => {
    const parts: YieldPart[][] = [];
    let unallocatedGbv = 0;
    const cells = months.map((m, mi): ViewCell | null => {
      const memberCells = members.map((x) => x.row.cells[mi]).filter((c): c is ViewCell => c !== null);
      const extraCells = extra
        .map((u) => {
          const i = monthIndex.get(m);
          return i === undefined ? undefined : u.cells[i];
        })
        .filter((c): c is PerformanceCell => !!c && !isEmptyPerformanceFigures(c));
      const present: PerformanceFigures[] = [...memberCells, ...extraCells];
      const monthParts = members.flatMap((x) => x.parts[mi] ?? []);
      if (present.length === 0) {
        parts.push(monthParts);
        return null;
      }
      const reliableFigures = [
        ...memberCells.filter((c) => c.reliable),
        ...extraCells.filter((c) => c.reliable),
      ];
      const figures = emptyPerformanceFigures();
      for (const f of reliableFigures.length > 0 ? reliableFigures : present) addInto(figures, f);
      for (const c of extraCells) if (c.reliable) unallocatedGbv += c.gbv;

      // Unallocated profit joins the yield only when the group has invested
      // apartment-months in this month to set it against.
      const invested = monthParts.reduce((s, p) => s + p.invested, 0);
      if (invested > 0) {
        for (const c of extraCells.filter((x) => x.reliable)) {
          monthParts.push({ op: c.operationalProfit, gp: c.grossProfit, invested: 0 });
        }
      }
      parts.push(monthParts);
      const op = monthParts.reduce((s, p) => s + p.op, 0);
      const gp = monthParts.reduce((s, p) => s + p.gp, 0);
      return {
        ...figures,
        month: m,
        reliable: reliableFigures.length > 0,
        partial: partial(m),
        opYield: annualised(op, invested),
        gpYield: annualised(gp, invested),
      };
    });
    const investment = members.reduce((s, x) => s + (x.row.investment ?? 0), 0);
    const row = finishRow(
      {
        key,
        label,
        sublabel,
        kind,
        cells,
        investment: investment > 0 ? investment : null,
        missingInvestment: members.flatMap((x) => x.row.missingInvestment),
        unallocatedGbv,
      },
      parts,
    );
    return { row, parts };
  };

  const roomsByName = new Map(data.rooms.map((r) => [r.room, r] as const));
  const builtGroups = PERFORMANCE_GROUPS.map((g) => {
    const members = g.rooms.flatMap((room) => {
      const r = roomsByName.get(room);
      return r ? [roomRow(r)] : [];
    });
    const extra = unallocatedData.filter((u) => u.groupId === g.id);
    const group = aggregate(
      `group:${g.id}`,
      g.label,
      g.rooms.join(' · '),
      'group',
      members,
      extra,
    );
    return { group, members, extra };
  });

  // Unallocated bookings whose room type we could not tell still count in the
  // business row, so the whole-business total never loses revenue.
  const knownGroups = new Set(PERFORMANCE_GROUPS.map((g) => g.id));
  const orphanExtra = unallocatedData.filter((u) => !knownGroups.has(u.groupId));
  const business = aggregate(
    'business',
    'All apartments',
    'Whole business',
    'business',
    builtGroups.flatMap((g) => g.members),
    [...builtGroups.flatMap((g) => g.extra), ...orphanExtra],
  );

  return {
    months,
    groups: builtGroups.map((g) => ({ group: g.group.row, rooms: g.members.map((m) => m.row) })),
    business: business.row,
  };
}
