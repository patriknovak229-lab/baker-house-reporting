'use client';
/**
 * Analytics → Apartment performance.
 *
 * What each physical apartment made — GBV, Net Sales, Operational Profit, Gross
 * Profit — month by month across the whole history, and what that is as an
 * annualised return on the money put into it (purchase + equipment, entered in
 * the Investments pill). Admin only.
 *
 * All figures arrive pre-computed per apartment-month from
 * /api/analytics/performance; this component only picks the period and builds
 * subtotals and yields through `buildPerformanceView` (pure, tested), so saving
 * new investment figures re-renders instantly without a refetch.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import FloatingPanel from '@/components/shared/FloatingPanel';
import {
  availablePeriodYears,
  buildPerformanceView,
  investmentTotal,
  type ApartmentInvestment,
  type InvestmentSettings,
  type PerformanceFigures,
  type PerformancePeriod,
  type PerformanceResponse,
  type ViewCell,
  type ViewRow,
} from '@/utils/apartmentPerformance';
import { AXIS_TICK, AXIS_TICK_DARK, Callout, Card, czk, GRID_STROKE, monthLabel, pct, Tile, TOOLTIP_STYLE } from './kit';

/** Operational Profit = sky, Gross Profit = the app's emerald. Validated as a
 *  pair for colour-blind separation (deutan ΔE 17); both always carry a label. */
const OP_COLOR = '#0EA5E9';
const GP_COLOR = '#10B981';

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthHeader(month: string, withYear: boolean): string {
  const [y, m] = month.split('-').map(Number);
  return withYear ? `${MONTH_ABBR[m - 1]} ’${String(y).slice(2)}` : MONTH_ABBR[m - 1];
}

const yieldText = (v: number | null): string => (v === null ? '—' : pct(v, 1));

type TableMetric = 'gbv' | 'netSales' | 'operationalProfit' | 'grossProfit';

const METRICS: { id: TableMetric; label: string }[] = [
  { id: 'gbv', label: 'Gross booking value' },
  { id: 'netSales', label: 'Net sales' },
  { id: 'operationalProfit', label: 'Operational profit' },
  { id: 'grossProfit', label: 'Gross profit' },
];

export default function PerformanceSection({
  data,
  onInvestmentsSaved,
}: {
  data: PerformanceResponse;
  onInvestmentsSaved: (next: InvestmentSettings) => void;
}) {
  const years = useMemo(() => availablePeriodYears(data.months), [data.months]);
  const [period, setPeriod] = useState<PerformancePeriod>(() =>
    years.length > 0 ? { kind: 'year', year: years[0] } : { kind: 'all' },
  );
  const [panelOpen, setPanelOpen] = useState(false);

  const view = useMemo(() => buildPerformanceView(data, data.investments, period), [data, period]);
  const configured = Object.values(data.investments.rooms).filter((i) => investmentTotal(i) > 0).length;
  const periodLabel = period.kind === 'all' ? 'all history' : String(period.year);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {years.map((y) => (
            <PeriodChip
              key={y}
              active={period.kind === 'year' && period.year === y}
              onClick={() => setPeriod({ kind: 'year', year: y })}
            >
              {y}
            </PeriodChip>
          ))}
          <PeriodChip active={period.kind === 'all'} onClick={() => setPeriod({ kind: 'all' })}>
            All history
          </PeriodChip>
          <span className="text-[11px] text-gray-400 ml-2">
            The date, room and channel filters above don’t apply to this tab.
          </span>
        </div>
        <button
          onClick={() => setPanelOpen(true)}
          className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full border border-sky-200 bg-sky-50 text-sm font-medium text-sky-800 hover:bg-sky-100 transition-colors shadow-sm print:hidden"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
          </svg>
          Investments
          <span className={`text-[11px] rounded-full px-1.5 py-0.5 ${configured === data.rooms.length ? 'bg-sky-100 text-sky-700' : 'bg-amber-100 text-amber-700'}`}>
            {configured}/{data.rooms.length} set
          </span>
        </button>
      </div>

      {configured === 0 && (
        <Callout tone="amber" title="No investments entered yet">
          Profit figures below are complete; the return-on-investment figures need each apartment’s purchase price,
          equipment investment and first trading month. Open <strong>Investments</strong> to enter them.
        </Callout>
      )}

      <SummaryTiles business={view.business} periodLabel={periodLabel} />
      <YieldByApartment view={view} periodLabel={periodLabel} />
      <MonthlyYield view={view} />
      <PerformanceTable view={view} withYear={period.kind === 'all'} currentMonth={data.currentMonth} />

      <Card title="How these figures are built">
        <ul className="text-xs text-gray-600 space-y-1.5 leading-relaxed list-disc pl-4">
          <li>
            <strong>Operational profit</strong> = net sales − cleaning, laundry, consumables, wear &amp; tear and misc:
            only costs a stay causes, so it compares apartments and room types like for like.
            <strong> Gross profit</strong> = operational profit − long-term contracts (Internet + TV, parking, property
            payments… from the cleaning app’s subscriptions) — the same figure as the Commission tab.
          </li>
          <li>
            Every apartment stands alone: the Urban studios are <em>not</em> pooled ÷3 here; K.102 + K.103 + K.106 sum
            to the Urban pool the owner statements use. Revenue is spread over the nights of each stay; costs land on
            the checkout / cleaning date, as on the Commission tab.
          </li>
          <li>
            Greyed months are shown but left out of totals, averages and returns — the same reliable-month rule as the
            Commission annual table (Urban and O.308: months with an issued settlement; K.202/K.203 from March 2026;
            K.201 from April 2026; never the month in progress).
          </li>
          <li>
            Return p.a. = 12 × profit ÷ investment, counted from each apartment’s first trading month. For a room type
            or the whole business it is 12 × Σ profit ÷ Σ (investment × months), so each apartment weighs by the money
            in it. Bookings never placed in a unit count in their room type and the business total, not in any
            apartment.
          </li>
          {data.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </Card>

      {panelOpen && (
        <InvestmentsPanel
          rooms={data.rooms.map((r) => ({ room: r.room, typeLabel: r.typeLabel }))}
          value={data.investments}
          onClose={() => setPanelOpen(false)}
          onSaved={(next) => {
            onInvestmentsSaved(next);
            setPanelOpen(false);
          }}
        />
      )}
    </div>
  );
}

function PeriodChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1.5 rounded-full text-sm font-medium border transition-colors ${
        active
          ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
          : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
      }`}
    >
      {children}
    </button>
  );
}

// ── Tiles ────────────────────────────────────────────────────────────────────

function SummaryTiles({ business, periodLabel }: { business: ViewRow; periodLabel: string }) {
  const months = `${business.reliableCount} reliable month${business.reliableCount === 1 ? '' : 's'}`;
  const invested = business.investment ? `on ${czk(business.investment)} invested` : 'set investments to see return';
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <Tile tone="sky" label={`Operational profit · ${periodLabel}`} value={czk(business.total.operationalProfit)} hint={months} />
      <Tile tone="emerald" label={`Gross profit · ${periodLabel}`} value={czk(business.total.grossProfit)} hint={months} />
      <Tile tone="sky" label="Operational return p.a." value={yieldText(business.opYield)} hint={invested} />
      <Tile tone="emerald" label="Gross return p.a." value={yieldText(business.gpYield)} hint={invested} />
    </div>
  );
}

// ── Return by apartment (bar list) ───────────────────────────────────────────

function YieldByApartment({ view, periodLabel }: { view: ReturnType<typeof buildPerformanceView>; periodLabel: string }) {
  const rows: ViewRow[] = [...view.groups.flatMap((g) => [g.group, ...g.rooms]), view.business];
  const max = Math.max(0.0001, ...rows.flatMap((r) => [r.opYield ?? 0, r.gpYield ?? 0]));

  return (
    <Card
      title="Return on investment by apartment"
      subtitle={`Annualised operational and gross profit as a % of purchase price + equipment, ${periodLabel}, reliable months from each apartment’s first trading month.`}
      actions={<SeriesLegend />}
    >
      <div className="space-y-1">
        {rows.map((r) => {
          const aggregate = r.kind !== 'room';
          return (
            <div
              key={r.key}
              className={`group relative grid grid-cols-[9rem_1fr] items-center gap-3 rounded-md px-2 py-1.5 hover:bg-gray-50 ${
                r.kind === 'business' ? 'border-t border-gray-100 mt-2 pt-2.5' : ''
              }`}
            >
              <div className={aggregate ? '' : 'pl-3'}>
                <p className={`text-sm leading-tight ${aggregate ? 'font-semibold text-gray-900' : 'text-gray-700'}`}>{r.label}</p>
                {!aggregate && <p className="text-[10px] text-gray-400 leading-tight">{r.sublabel}</p>}
              </div>
              {r.opYield === null && r.gpYield === null ? (
                <p className="text-xs text-gray-400 italic">
                  {r.investment === null ? 'No investment entered' : 'No reliable month in this period'}
                </p>
              ) : (
                <div className="space-y-1">
                  <YieldBar value={r.opYield} max={max} color={OP_COLOR} />
                  <YieldBar value={r.gpYield} max={max} color={GP_COLOR} />
                </div>
              )}
              <RowTooltip row={r} />
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function YieldBar({ value, max, color }: { value: number | null; max: number; color: string }) {
  const width = value === null ? 0 : Math.max(0, value / max) * 100;
  return (
    <div className="flex items-center gap-2 h-3">
      <div className="flex-1 max-w-[calc(100%-4rem)]">
        <div className="h-2 rounded-r-[4px]" style={{ width: `${width}%`, background: color, minWidth: value && value > 0 ? 2 : 0 }} />
      </div>
      <span className={`text-xs tabular-nums w-14 ${value !== null && value < 0 ? 'text-rose-600' : 'text-gray-700'}`}>
        {yieldText(value)}
      </span>
    </div>
  );
}

function RowTooltip({ row }: { row: ViewRow }) {
  return (
    <div className="pointer-events-none absolute left-40 top-full z-20 mt-1 hidden w-72 rounded-lg border border-gray-200 bg-white p-3 text-xs shadow-lg group-hover:block">
      <p className="font-semibold text-gray-900 mb-1.5">{row.label}</p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-gray-600">
        <dt>Operational profit</dt>
        <dd className="text-right tabular-nums">{czk(row.total.operationalProfit)}</dd>
        <dt>Gross profit</dt>
        <dd className="text-right tabular-nums">{czk(row.total.grossProfit)}</dd>
        <dt>Investment</dt>
        <dd className="text-right tabular-nums">{row.investment === null ? '—' : czk(row.investment)}</dd>
        <dt>Months in the return</dt>
        <dd className="text-right tabular-nums">{row.yieldMonths}</dd>
        <dt>Operational return p.a.</dt>
        <dd className="text-right tabular-nums">{yieldText(row.opYield)}</dd>
        <dt>Gross return p.a.</dt>
        <dd className="text-right tabular-nums">{yieldText(row.gpYield)}</dd>
      </dl>
      {row.kind !== 'room' && row.missingInvestment.length > 0 && (
        <p className="mt-1.5 text-amber-600">No investment entered for {row.missingInvestment.join(', ')} — left out of the return.</p>
      )}
    </div>
  );
}

function SeriesLegend() {
  return (
    <div className="flex items-center gap-4 text-xs text-gray-600">
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: OP_COLOR }} />
        Operational
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: GP_COLOR }} />
        Gross
      </span>
    </div>
  );
}

// ── Monthly return (line chart) ──────────────────────────────────────────────

function MonthlyYield({ view }: { view: ReturnType<typeof buildPerformanceView> }) {
  const choices: ViewRow[] = [view.business, ...view.groups.flatMap((g) => [g.group, ...g.rooms])];
  const [key, setKey] = useState<string>('business');
  const row = choices.find((r) => r.key === key) ?? view.business;
  const withYear = new Set(view.months.map((m) => m.slice(0, 4))).size > 1;

  const points = view.months.map((m, i) => {
    const c = row.cells[i];
    return {
      month: m,
      label: monthHeader(m, withYear),
      op: c?.opYield != null ? c.opYield * 100 : null,
      gp: c?.gpYield != null ? c.gpYield * 100 : null,
      opKc: c?.operationalProfit ?? null,
      gpKc: c?.grossProfit ?? null,
    };
  });
  const hasAny = points.some((p) => p.op !== null || p.gp !== null);

  return (
    <Card
      title="Monthly return"
      subtitle="Each month’s profit annualised (× 12) against the investment. Gaps are months that don’t count: greyed in the table, before the first trading month, or no investment entered."
      actions={<SeriesLegend />}
    >
      <div className="flex flex-wrap gap-1.5 mb-4 print:hidden">
        {choices.map((r) => (
          <button
            key={r.key}
            onClick={() => setKey(r.key)}
            className={`px-2.5 py-1 rounded-md text-xs border transition-colors ${
              r.key === row.key
                ? 'bg-gray-900 border-gray-900 text-white'
                : `bg-white border-gray-200 hover:bg-gray-50 ${r.kind === 'room' ? 'text-gray-500' : 'text-gray-800 font-medium'}`
            }`}
          >
            {r.label}
          </button>
        ))}
      </div>
      {hasAny ? (
        <div style={{ height: 280 }}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={points} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis dataKey="label" tick={AXIS_TICK_DARK} axisLine={false} tickLine={false} />
              <YAxis
                tickFormatter={(v: number) => `${Math.round(v)} %`}
                tick={AXIS_TICK}
                axisLine={false}
                tickLine={false}
                width={44}
              />
              <Tooltip
                contentStyle={TOOLTIP_STYLE}
                itemSorter={(item) => (item.dataKey === 'op' ? 0 : 1)}
                labelFormatter={(_, payload) => {
                  const month = payload?.[0]?.payload?.month as string | undefined;
                  return month ? monthLabel(month) : '';
                }}
                formatter={(value, name, item) => {
                  const p = item?.payload as (typeof points)[number] | undefined;
                  const kc = name === 'Operational' ? p?.opKc : p?.gpKc;
                  const v = Number(value);
                  return [`${v.toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} % p.a.${kc != null ? ` · ${czk(kc)}` : ''}`, name];
                }}
              />
              {/* Straight segments: monthly points, nothing happens "between" them. */}
              <Line type="linear" dataKey="op" name="Operational" stroke={OP_COLOR} strokeWidth={2} dot={{ r: 4, fill: OP_COLOR, stroke: '#fff', strokeWidth: 2 }} activeDot={{ r: 5, fill: OP_COLOR, stroke: '#fff', strokeWidth: 2 }} connectNulls={false} />
              <Line type="linear" dataKey="gp" name="Gross" stroke={GP_COLOR} strokeWidth={2} dot={{ r: 4, fill: GP_COLOR, stroke: '#fff', strokeWidth: 2 }} activeDot={{ r: 5, fill: GP_COLOR, stroke: '#fff', strokeWidth: 2 }} connectNulls={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <p className="text-sm text-gray-400 py-10 text-center">
          {row.investment === null ? `No investment entered for ${row.label}.` : 'No month in this period counts towards the return.'}
        </p>
      )}
      <p className="text-xs text-gray-500 mt-3">
        {row.label}, period return: operational <strong>{yieldText(row.opYield)}</strong> · gross{' '}
        <strong>{yieldText(row.gpYield)}</strong> p.a. over {row.yieldMonths} month{row.yieldMonths === 1 ? '' : 's'}.
      </p>
    </Card>
  );
}

// ── The table ────────────────────────────────────────────────────────────────

type LineKind = 'revenue' | 'cost' | 'op' | 'gp' | 'yield';

interface LineSpec {
  key: string;
  label: string;
  kind: LineKind;
  indent?: boolean;
  /** Money from a figures bag (cells, total, average). */
  money?: (f: PerformanceFigures) => number;
  /** Yield lines read the cell / row yield instead. */
  yieldOf?: 'op' | 'gp';
}

function lineSpecs(row: ViewRow): LineSpec[] {
  // Every contract that appears in any month of the row, in first-seen order.
  const subs = new Map<string, string>();
  for (const c of row.cells) for (const l of c?.subscriptionBreakdown ?? []) if (!subs.has(l.id)) subs.set(l.id, l.label);
  const sub = (id: string) => (f: PerformanceFigures) => f.subscriptionBreakdown.find((l) => l.id === id)?.amount ?? 0;
  return [
    { key: 'gbv', label: 'Gross booking value', kind: 'revenue', money: (f) => f.gbv },
    { key: 'ota', label: 'OTA commission', kind: 'cost', indent: true, money: (f) => f.otaCommission },
    { key: 'fees', label: 'Payment fees', kind: 'cost', indent: true, money: (f) => f.paymentFees },
    { key: 'net', label: 'Net sales', kind: 'revenue', money: (f) => f.netSales },
    { key: 'cleaning', label: 'Cleaning', kind: 'cost', indent: true, money: (f) => f.cleaning },
    { key: 'laundry', label: 'Laundry', kind: 'cost', indent: true, money: (f) => f.laundry },
    { key: 'consumables', label: 'Consumables', kind: 'cost', indent: true, money: (f) => f.consumables },
    { key: 'wear', label: 'Wear & tear', kind: 'cost', indent: true, money: (f) => f.wearTear },
    { key: 'misc', label: 'Misc', kind: 'cost', indent: true, money: (f) => f.misc },
    { key: 'op', label: 'Operational profit', kind: 'op', money: (f) => f.operationalProfit },
    ...[...subs].map(([id, label]): LineSpec => ({ key: `sub:${id}`, label, kind: 'cost', indent: true, money: sub(id) })),
    { key: 'gp', label: 'Gross profit', kind: 'gp', money: (f) => f.grossProfit },
    { key: 'opYield', label: 'Operational return p.a.', kind: 'yield', yieldOf: 'op' },
    { key: 'gpYield', label: 'Gross return p.a.', kind: 'yield', yieldOf: 'gp' },
  ];
}

const KIND_CLASS: Record<LineKind, string> = {
  revenue: 'text-indigo-700',
  cost: 'text-rose-600',
  op: 'text-sky-700 font-semibold',
  gp: 'text-emerald-700 font-semibold',
  yield: 'text-gray-600',
};

function PerformanceTable({
  view,
  withYear,
  currentMonth,
}: {
  view: ReturnType<typeof buildPerformanceView>;
  withYear: boolean;
  currentMonth: string;
}) {
  const [metric, setMetric] = useState<TableMetric>('operationalProfit');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const allRows: ViewRow[] = [...view.groups.flatMap((g) => [g.group, ...g.rooms]), view.business];
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const metricYield = metric === 'operationalProfit' ? 'op' : metric === 'grossProfit' ? 'gp' : null;

  return (
    <Card
      title="Apartment performance by month"
      subtitle="Click an apartment or room type to see the full waterfall. Greyed months are shown but not counted in Total, Avg / mo or the return."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-gray-200 bg-gray-50 p-0.5">
            {METRICS.map((m) => (
              <button
                key={m.id}
                onClick={() => setMetric(m.id)}
                className={`px-2.5 py-1 text-xs rounded transition-colors ${
                  metric === m.id ? 'bg-white shadow-sm text-gray-900 font-medium' : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
          <button
            onClick={() => setOpen(open.size > 0 ? new Set() : new Set(allRows.map((r) => r.key)))}
            className="text-xs text-indigo-600 hover:text-indigo-800"
          >
            {open.size > 0 ? 'Collapse all' : 'Expand all'}
          </button>
        </div>
      }
    >
      <div className="overflow-x-auto -mx-6 px-6">
        <table className="text-sm border-separate border-spacing-0 min-w-full">
          <thead>
            <tr>
              <th className="sticky left-0 z-10 bg-white py-2 pr-4 text-left text-[11px] font-medium text-gray-500 uppercase tracking-wide whitespace-nowrap border-b border-gray-100">
                Apartment
              </th>
              {view.months.map((m) => (
                <th key={m} className="py-2 px-2 text-right text-[11px] font-medium text-gray-500 uppercase tracking-wide whitespace-nowrap border-b border-gray-100">
                  {monthHeader(m, withYear)}
                  {m >= currentMonth && <span className="block text-[9px] normal-case text-amber-600">partial</span>}
                </th>
              ))}
              <th className="py-2 px-2 text-right text-[11px] font-semibold text-gray-700 uppercase tracking-wide whitespace-nowrap border-b border-gray-100 border-l">Total ✓</th>
              <th className="py-2 px-2 text-right text-[11px] font-medium text-gray-500 uppercase tracking-wide whitespace-nowrap border-b border-gray-100">Avg / mo</th>
              <th className="py-2 pl-2 text-right text-[11px] font-medium text-gray-500 uppercase tracking-wide whitespace-nowrap border-b border-gray-100">Return p.a.</th>
            </tr>
          </thead>
          <tbody>
            {allRows.map((row) => (
              <TableRowGroup
                key={row.key}
                row={row}
                metric={metric}
                metricYield={metricYield}
                expanded={open.has(row.key)}
                onToggle={() => toggle(row.key)}
              />
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function money(v: number): string {
  if (Math.abs(v) < 0.5) return '0';
  return Math.round(v).toLocaleString('cs-CZ');
}

function TableRowGroup({
  row,
  metric,
  metricYield,
  expanded,
  onToggle,
}: {
  row: ViewRow;
  metric: TableMetric;
  metricYield: 'op' | 'gp' | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  const aggregate = row.kind !== 'room';
  const rowBg = row.kind === 'business' ? 'bg-gray-100' : aggregate ? 'bg-gray-50' : 'bg-white';
  const present = row.cells.filter(Boolean).length;
  const rowYield = metricYield === 'op' ? row.opYield : metricYield === 'gp' ? row.gpYield : null;

  return (
    <>
      <tr className={`${rowBg} cursor-pointer hover:bg-indigo-50/40`} onClick={onToggle}>
        <td className={`sticky left-0 z-10 ${rowBg} py-2 pr-4 whitespace-nowrap border-b border-gray-100 ${aggregate ? '' : 'pl-4'}`}>
          <div className="flex items-center gap-1.5">
            <span className={`text-gray-400 text-[10px] transition-transform ${expanded ? 'rotate-90' : ''}`}>▶</span>
            <span className={aggregate ? 'font-semibold text-gray-900' : 'font-medium text-gray-800'}>{row.label}</span>
            <span className="text-[10px] text-gray-400 tabular-nums">
              {row.reliableCount}/{present} ✓
            </span>
          </div>
          <p className="text-[10px] text-gray-400 pl-4 leading-tight">
            {row.sublabel}
            {row.unallocatedGbv > 0 && ` · incl. ${czk(row.unallocatedGbv)} unallocated`}
          </p>
        </td>
        {row.cells.map((c, i) => (
          <MoneyCell key={i} cell={c} value={c ? c[metric] : null} strong />
        ))}
        <td className="py-2 px-2 text-right tabular-nums whitespace-nowrap border-b border-gray-100 border-l font-semibold text-gray-900">
          {money(row.total[metric])}
        </td>
        <td className="py-2 px-2 text-right tabular-nums whitespace-nowrap border-b border-gray-100 text-gray-600">
          {row.reliableCount > 0 ? money(row.average[metric]) : '—'}
        </td>
        <td className="py-2 pl-2 text-right tabular-nums whitespace-nowrap border-b border-gray-100 text-gray-700">
          {metricYield ? yieldText(rowYield) : ''}
        </td>
      </tr>
      {expanded &&
        lineSpecs(row).map((spec) => (
          <tr key={spec.key} className="bg-white">
            <td className={`sticky left-0 z-10 bg-white py-1 pr-4 whitespace-nowrap border-b border-gray-50 text-xs ${spec.indent ? 'pl-12 text-gray-500' : `pl-8 ${KIND_CLASS[spec.kind]}`}`}>
              {spec.label}
            </td>
            {row.cells.map((c, i) =>
              spec.yieldOf ? (
                <td key={i} className="py-1 px-2 text-right tabular-nums whitespace-nowrap border-b border-gray-50 text-xs text-gray-600">
                  {c ? yieldText(spec.yieldOf === 'op' ? c.opYield : c.gpYield) : ''}
                </td>
              ) : (
                <MoneyCell key={i} cell={c} value={c && spec.money ? spec.money(c) : null} kind={spec.kind} small />
              ),
            )}
            <td className={`py-1 px-2 text-right tabular-nums whitespace-nowrap border-b border-gray-50 border-l text-xs ${KIND_CLASS[spec.kind]}`}>
              {spec.yieldOf ? yieldText(spec.yieldOf === 'op' ? row.opYield : row.gpYield) : money(spec.money!(row.total))}
            </td>
            <td className="py-1 px-2 text-right tabular-nums whitespace-nowrap border-b border-gray-50 text-xs text-gray-500">
              {spec.money && row.reliableCount > 0 ? money(spec.money(row.average)) : ''}
            </td>
            <td className="border-b border-gray-50" />
          </tr>
        ))}
    </>
  );
}

function MoneyCell({
  cell,
  value,
  kind,
  strong = false,
  small = false,
}: {
  cell: ViewCell | null;
  value: number | null;
  kind?: LineKind;
  strong?: boolean;
  small?: boolean;
}) {
  if (!cell || value === null) {
    return <td className={`py-1 px-2 text-right text-gray-300 border-b ${small ? 'border-gray-50 text-xs' : 'border-gray-100'}`}>—</td>;
  }
  const tone = !cell.reliable
    ? 'text-gray-300'
    : kind
      ? kind === 'gp' && value < 0
        ? 'text-amber-600 font-semibold'
        : KIND_CLASS[kind]
      : value < 0
        ? 'text-amber-600'
        : strong
          ? 'text-gray-900'
          : 'text-gray-700';
  return (
    <td
      className={`${small ? 'py-1 text-xs border-gray-50' : 'py-2 border-gray-100'} px-2 text-right tabular-nums whitespace-nowrap border-b ${tone}`}
      title={cell.reliable ? undefined : 'Not counted: outside this apartment’s reliable months'}
    >
      {money(value)}
    </td>
  );
}

// ── Investments pill → panel ─────────────────────────────────────────────────

interface DraftRow {
  purchasePrice: string;
  equipment: string;
  startMonth: string;
}

const toDraft = (inv: ApartmentInvestment | undefined): DraftRow => ({
  purchasePrice: inv?.purchasePrice ? String(inv.purchasePrice) : '',
  equipment: inv?.equipment ? String(inv.equipment) : '',
  startMonth: inv?.startMonth ?? '',
});

const parseKc = (s: string): number => {
  const n = Number(s.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};

function InvestmentsPanel({
  rooms,
  value,
  onClose,
  onSaved,
}: {
  rooms: { room: string; typeLabel: string }[];
  value: InvestmentSettings;
  onClose: () => void;
  onSaved: (next: InvestmentSettings) => void;
}) {
  const [draft, setDraft] = useState<Record<string, DraftRow>>(() =>
    Object.fromEntries(rooms.map((r) => [r.room, toDraft(value.rooms[r.room])])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (room: string, field: keyof DraftRow, v: string) =>
    setDraft((prev) => ({ ...prev, [room]: { ...prev[room], [field]: v } }));

  const total = rooms.reduce((s, r) => s + parseKc(draft[r.room].purchasePrice) + parseKc(draft[r.room].equipment), 0);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/analytics/performance/investments', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rooms: Object.fromEntries(
            rooms.map((r) => [
              r.room,
              {
                purchasePrice: draft[r.room].purchasePrice,
                equipment: draft[r.room].equipment,
                startMonth: draft[r.room].startMonth || null,
              },
            ]),
          ),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      onSaved(body as InvestmentSettings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  const input =
    'w-full rounded-md border border-gray-200 px-2 py-1.5 text-sm text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-sky-300';

  return (
    <FloatingPanel
      id="apartment-investments"
      title="Apartment investments"
      subtitle="What went into each apartment. Used only for the return figures on the Apartment performance tab; admins only."
      headerClassName="bg-sky-50"
      width={680}
      onClose={onClose}
    >
      <div className="px-6 py-5 space-y-4">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-gray-500 uppercase tracking-wide">
                <th className="text-left font-medium pb-2">Apartment</th>
                <th className="text-right font-medium pb-2 px-1">Purchase price, Kč</th>
                <th className="text-right font-medium pb-2 px-1">Equipment, Kč</th>
                <th className="text-right font-medium pb-2 px-1">Total</th>
                <th className="text-left font-medium pb-2 pl-2">Trading since</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rooms.map((r) => {
                const d = draft[r.room];
                const rowTotal = parseKc(d.purchasePrice) + parseKc(d.equipment);
                return (
                  <tr key={r.room}>
                    <td className="py-1.5 pr-2 whitespace-nowrap">
                      <p className="font-medium text-gray-800">{r.room}</p>
                      <p className="text-[10px] text-gray-400">{r.typeLabel}</p>
                    </td>
                    <td className="py-1.5 px-1">
                      <input
                        inputMode="numeric"
                        className={input}
                        value={d.purchasePrice}
                        placeholder="0"
                        onChange={(e) => set(r.room, 'purchasePrice', e.target.value)}
                        aria-label={`${r.room} purchase price`}
                      />
                    </td>
                    <td className="py-1.5 px-1">
                      <input
                        inputMode="numeric"
                        className={input}
                        value={d.equipment}
                        placeholder="0"
                        onChange={(e) => set(r.room, 'equipment', e.target.value)}
                        aria-label={`${r.room} equipment`}
                      />
                    </td>
                    <td className="py-1.5 px-1 text-right tabular-nums text-gray-600 whitespace-nowrap">
                      {rowTotal > 0 ? czk(rowTotal) : '—'}
                    </td>
                    <td className="py-1.5 pl-2">
                      <input
                        type="month"
                        className="rounded-md border border-gray-200 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-sky-300"
                        value={d.startMonth}
                        onChange={(e) => set(r.room, 'startMonth', e.target.value)}
                        aria-label={`${r.room} first trading month`}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-gray-200">
                <td className="pt-2 font-semibold text-gray-800">All apartments</td>
                <td colSpan={2} />
                <td className="pt-2 text-right tabular-nums font-semibold text-gray-900 whitespace-nowrap">{czk(total)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        <p className="text-xs text-gray-500 leading-relaxed">
          “Trading since” is the first month that counts towards the return — leave empty to count every reliable
          month. Amounts as actually paid. The current market value of the apartments is not used.
        </p>
        {value.updatedAt && (
          <p className="text-[11px] text-gray-400">
            Last saved {new Date(value.updatedAt).toLocaleString('cs-CZ')}
            {value.updatedBy ? ` by ${value.updatedBy}` : ''}.
          </p>
        )}
        {error && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onClose} className="px-3 py-2 rounded-md text-sm text-gray-600 hover:bg-gray-100">
            Cancel
          </button>
          <button
            onClick={() => void save()}
            disabled={saving}
            className="px-4 py-2 rounded-md text-sm font-medium bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save investments'}
          </button>
        </div>
      </div>
    </FloatingPanel>
  );
}
