'use client';
import { useState, type ReactNode } from 'react';
import type { VatA2Row, VatFiling, VatMonthResult } from '@/types/vat';
import { formatHal } from '@/utils/vat/money';
import { toCzechDate } from '@/utils/vat/czechCalendar';
import type { MonthFilingState, MonthRegime } from '@/utils/vat/regime';
import { DueText, Pill, REGIME_META, SectionCard, btnGhost, btnPrimary, czDate, kc, tbl, td, tdNum, th } from './vatUi';

type Tab = 'a2' | 'sales' | 'b2' | 'b3' | 'excluded';

interface Props {
  id: string;
  step: number;
  r: VatMonthResult;
  regime: MonthRegime;
  filing: VatFiling | undefined;
  state: MonthFilingState;
  canEdit: boolean;
  xmlHref: string;
  onEditOta: (row: VatA2Row) => void;
  onEditFiling: () => void;
}

/**
 * Kontrolní hlášení (DPHKH1) — the operational view of the month's control
 * statement: is it due, is it filed, what goes in each section, and does
 * section C agree with the VAT return.
 */
export default function VatControlStatement({ id, step, r, regime, filing, state, canEdit, xmlHref, onEditOta, onEditFiling }: Props) {
  const [tab, setTab] = useState<Tab>('a2');
  const required = regime.khRequired;
  const live = r.mode === 'live';

  const a2Vat = r.a2.reduce((s, a) => s + a.vatHal, 0);
  const a2Base = r.a2.reduce((s, a) => s + a.baseHal, 0);
  const a2MissingDoc = r.a2.filter((a) => !a.documentNumber).length;
  const salesVat = r.a5.vat12Hal + r.a5.vat21Hal;
  const salesBase = r.a5.base12Hal + r.a5.base21Hal;
  const b2Vat = r.b2.reduce((s, d) => s + d.vat21Hal + d.vat12Hal, 0);
  const b2MissingDic = r.b2.filter((d) => !d.ico).length;
  const b3Vat = r.b3.totals.vat21Hal + r.b3.totals.vat12Hal;

  const tiles: Array<{ key: Tab; code: string; title: string; count: string; amount?: string; amountTone?: string; foot?: string; alert?: string }> = [
    { key: 'a2', code: 'A.2', title: 'Reverse charge', count: `${r.a2.length} document${r.a2.length === 1 ? '' : 's'}`, amount: kc(a2Vat), amountTone: 'text-rose-700', foot: 'deducted again → nets to 0', alert: a2MissingDoc ? `${a2MissingDoc} without document no.` : undefined },
    { key: 'sales', code: 'A.4 / A.5', title: 'Sales', count: `${r.revenue.lines.length} sale${r.revenue.lines.length === 1 ? '' : 's'}`, amount: kc(salesVat), amountTone: 'text-rose-700', foot: `base ${kc(salesBase)}` },
    { key: 'b2', code: 'B.2', title: 'Czech purchases > 10 000 Kč', count: `${r.b2.length} document${r.b2.length === 1 ? '' : 's'}`, amount: kc(b2Vat), amountTone: 'text-emerald-700', foot: 'itemised', alert: b2MissingDic ? `${b2MissingDic} without DIČ` : undefined },
    { key: 'b3', code: 'B.3', title: 'Czech purchases ≤ 10 000 Kč', count: `${r.b3.docs.length} document${r.b3.docs.length === 1 ? '' : 's'}`, amount: kc(b3Vat), amountTone: 'text-emerald-700', foot: 'one total per rate' },
    { key: 'excluded', code: '—', title: 'Not in the return', count: `${r.excluded.length} document${r.excluded.length === 1 ? '' : 's'}`, foot: 'no deductible Czech VAT' },
  ];

  const badge = required
    ? <Pill className="bg-indigo-100 text-indigo-800">Required{regime.payerFromInMonth ? ` from ${czDate(regime.payerFromInMonth)}` : ''}</Pill>
    : regime.regime === 'identified'
      ? <Pill className="bg-gray-100 text-gray-600">Not filed · identified person</Pill>
      : <Pill className="bg-amber-100 text-amber-800">Simulation</Pill>;

  return (
    <SectionCard id={id} step={step} title="Kontrolní hlášení" badge={badge}
      subtitle={<>Control statement · DPHKH1 · {r.mode === 'live' && r.periodStart !== `${r.month}-01` ? `${czDate(r.periodStart)} – ${czDate(r.periodEnd)}` : 'whole month'}</>}
      right={(
        <>
          {required && <DueText deadline={state.deadline} daysLeft={state.daysLeft} closed={!!filing?.khSubmission} />}
          <a href={xmlHref} className={required && live ? btnPrimary : btnGhost} title="Kontrolní hlášení — EPO XML">
            ⬇ KH XML{required && live ? '' : ' (simulation)'}
          </a>
        </>
      )}>

      {/* Filing status */}
      <StatusStrip regime={regime} filing={filing} canEdit={canEdit} onEditFiling={onEditFiling} />
      <BooksThrough r={r} empty={r.a2.length + r.revenue.lines.length + r.b2.length + r.b3.docs.length + r.excluded.length === 0} />

      {/* Section tiles = tabs */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mt-4">
        {tiles.map((t) => {
          const active = tab === t.key;
          return (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`text-left rounded-xl border p-3 transition-colors ${active ? 'border-indigo-400 bg-indigo-50/60 ring-1 ring-indigo-400' : 'border-gray-200 bg-white hover:border-indigo-200 hover:bg-gray-50'}`}>
              <div className="flex items-center justify-between gap-1">
                <span className={`text-[10px] font-bold tracking-wide ${active ? 'text-indigo-700' : 'text-gray-400'}`}>{t.code}</span>
                {t.alert && <span className="w-2 h-2 rounded-full bg-amber-500" title={t.alert} />}
              </div>
              <p className="text-sm font-medium text-gray-900 leading-tight mt-0.5">{t.title}</p>
              <p className="text-[11px] text-gray-500">{t.count}</p>
              {t.amount && <p className={`mt-1.5 text-sm font-semibold tabular-nums ${t.amountTone}`}>{t.amount}</p>}
              {t.alert
                ? <p className="text-[11px] text-amber-700">{t.alert}</p>
                : t.foot && <p className="text-[11px] text-gray-400">{t.foot}</p>}
            </button>
          );
        })}
      </div>

      {/* The selected section */}
      <div className="mt-3 rounded-xl border border-gray-100 bg-gray-50/40 p-3 overflow-x-auto">
        {tab === 'a2' && <A2Table r={r} canEdit={canEdit} onEditOta={onEditOta} base={a2Base} vat={a2Vat} />}
        {tab === 'sales' && <SalesTable r={r} />}
        {tab === 'b2' && <B2Table r={r} />}
        {tab === 'b3' && <B3Table r={r} />}
        {tab === 'excluded' && <ExcludedTable r={r} />}
      </div>

      {/* Section C */}
      <SectionC r={r} />
    </SectionCard>
  );
}

/** How far each source reaches — tells an empty period apart from a missing import. */
function BooksThrough({ r, empty }: { r: VatMonthResult; empty: boolean }) {
  const b = r.booksThrough;
  if (!b) return null;
  const items: Array<[string, string | null]> = [
    ['supplier invoices', b.purchases], ['sales', b.sales], ['Booking / Airbnb statements', b.otaSettlements],
  ];
  const behind = (d: string | null) => !d || d < r.periodEnd;
  return (
    <div className={`mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-3.5 py-2 text-xs ${empty ? 'border border-amber-200 bg-amber-50 text-amber-900' : 'text-gray-500'}`}>
      {empty && <span className="font-medium">Nothing in the books for {czDate(r.periodStart)} – {czDate(r.periodEnd)} yet.</span>}
      <span>Latest in the books:</span>
      {items.map(([label, d]) => (
        <span key={label} className="whitespace-nowrap">
          {label} <b className={`font-semibold ${behind(d) ? (empty ? 'text-amber-900' : 'text-gray-700') : 'text-emerald-700'}`}>{d ? czDate(d) : '—'}</b>
        </span>
      ))}
    </div>
  );
}

function StatusStrip({ regime, filing, canEdit, onEditFiling }: { regime: MonthRegime; filing: VatFiling | undefined; canEdit: boolean; onEditFiling: () => void }) {
  if (!regime.khRequired) {
    return (
      <div className="flex gap-2.5 rounded-lg border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-xs text-gray-600">
        <span className={`mt-1 w-2 h-2 rounded-full shrink-0 ${REGIME_META[regime.regime].dot}`} />
        <span>
          {regime.regime === 'identified'
            ? <>An identified person doesn&apos;t file a control statement. The sections show what it would contain as a VAT payer. <b>A.2</b> is what the identified-person VAT return is based on.</>
            : <>The company isn&apos;t registered for VAT in this month, so nothing is filed. The sections are a what-if.</>}
        </span>
      </div>
    );
  }
  const filed = !!filing?.khSubmission;
  return (
    <div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm ${filed ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-gray-200 bg-white text-gray-700'}`}>
      <span className="flex items-center gap-2">
        <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold ${filed ? 'bg-emerald-500 text-white' : 'bg-gray-200 text-gray-500'}`}>{filed ? '✓' : '○'}</span>
        {filed
          ? <>Filed{filing?.filedOn ? ` ${czDate(filing.filedOn)}` : ''} · podací č. <span className="font-mono">{filing!.khSubmission}</span></>
          : <>Not filed yet</>}
        {regime.regime === 'transition' && (
          <span className="text-xs text-violet-700">· transition month: covers the VAT-payer days only; the accountant confirms how to file</span>
        )}
      </span>
      {canEdit && (
        <button onClick={onEditFiling} className="text-xs text-indigo-600 hover:text-indigo-800 underline">
          {filed ? 'edit' : 'record filing'}
        </button>
      )}
    </div>
  );
}

function TableHead({ title, note, right }: { title: string; note: string; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2 px-1">
      <div>
        <p className="text-sm font-semibold text-gray-900">{title}</p>
        <p className="text-[11px] text-gray-500">{note}</p>
      </div>
      {right}
    </div>
  );
}

function A2Table({ r, canEdit, onEditOta, base, vat }: { r: VatMonthResult; canEdit: boolean; onEditOta: (row: VatA2Row) => void; base: number; vat: number }) {
  return (
    <>
      <TableHead title="A.2 · Purchases from foreign suppliers (reverse charge)"
        note="Every document is listed, whatever the amount. We self-assess 21 % and deduct the same amount, so it nets to zero for a VAT payer." />
      <table className={`${tbl} bg-white rounded-lg`}>
        <thead><tr>
          <th className={th}>Supplier</th><th className={th}>VAT ID</th><th className={th}>Document</th><th className={th}>DPPD</th>
          <th className={`${th} text-right`}>Original × ČNB</th><th className={`${th} text-right`}>Base</th><th className={`${th} text-right`}>VAT 21 %</th><th className={th}>Row</th>
        </tr></thead>
        <tbody>
          {r.a2.map((a) => (
            <tr key={a.id} className="border-t border-gray-100">
              <td className={td}>
                {a.supplier}
                {a.foreignVatChargedHal !== 0 && <span className="block text-[11px] text-amber-700">charged us {kc(a.foreignVatChargedHal)} VAT (lost)</span>}
                {a.note && <span className="block text-[11px] text-gray-400">{a.note}</span>}
              </td>
              <td className={`${td} font-mono text-xs`}>{a.countryCode && a.vatId ? `${a.countryCode}${a.vatId}` : <span className="text-gray-400">non-EU</span>}</td>
              <td className={td}>
                {a.documentNumber ?? <span className="text-amber-700 text-xs font-medium">missing</span>}
                {a.settlementGroupId && canEdit && (
                  <button onClick={() => onEditOta(a)} className="ml-2 text-[11px] text-indigo-600 hover:text-indigo-800 underline">
                    {a.source === 'ota_document' ? 'edit' : 'enter invoice'}
                  </button>
                )}
              </td>
              <td className={td}>{toCzechDate(a.dppd)}</td>
              <td className={`${tdNum} text-xs text-gray-500`}>{a.currency !== 'CZK' && a.fxRate ? `${(a.originalMinor / 100).toFixed(2)} ${a.currency} × ${a.fxRate.toFixed(3)}` : ''}</td>
              <td className={tdNum}>{kc(a.baseHal)}</td>
              <td className={`${tdNum} text-rose-700`}>{kc(a.vatHal)}</td>
              <td className={`${td} text-xs text-gray-400`}>{a.dapRow}</td>
            </tr>
          ))}
          {r.a2.length === 0 && <tr><td className={`${td} text-gray-400`} colSpan={8}>No foreign purchases this month.</td></tr>}
        </tbody>
        {r.a2.length > 1 && (
          <tfoot><tr className="border-t-2 border-gray-200 font-semibold">
            <td className={td} colSpan={5}>Total</td><td className={tdNum}>{kc(base)}</td><td className={`${tdNum} text-rose-700`}>{kc(vat)}</td><td />
          </tr></tfoot>
        )}
      </table>
    </>
  );
}

function SalesTable({ r }: { r: VatMonthResult }) {
  return (
    <>
      <TableHead title="A.4 / A.5 · Sales"
        note="Guests without a Czech DIČ are reported as one total (A.5). Each sale is taxed on its tax point (rule shown)."
        right={<span className="text-xs text-gray-600 tabular-nums">12 %: {kc(r.a5.base12Hal)} base · <span className="text-rose-700">{kc(r.a5.vat12Hal)}</span> VAT{r.a5.base21Hal ? <> · 21 %: {kc(r.a5.base21Hal)} · <span className="text-rose-700">{kc(r.a5.vat21Hal)}</span></> : null}</span>} />
      <table className={`${tbl} bg-white rounded-lg`}>
        <thead><tr>
          <th className={th}>Tax point</th><th className={th}>Sale</th><th className={th}>Rule</th><th className={`${th} text-right`}>Rate</th>
          <th className={`${th} text-right`}>Gross</th><th className={`${th} text-right`}>Base</th><th className={`${th} text-right`}>VAT</th>
        </tr></thead>
        <tbody>
          {r.revenue.lines.map((l) => (
            <tr key={l.id} className="border-t border-gray-100">
              <td className={`${td} whitespace-nowrap`}>{toCzechDate(l.taxPoint)}</td>
              <td className={td}>{l.label}{l.note && <span className="block text-[11px] text-gray-400">{l.note}</span>}</td>
              <td className={`${td} text-xs text-gray-500`}>{l.taxPointRule}</td>
              <td className={tdNum}>{l.ratePct} %</td>
              <td className={tdNum}>{kc(l.grossHal)}</td>
              <td className={tdNum}>{kc(l.baseHal)}</td>
              <td className={`${tdNum} text-rose-700`}>{kc(l.vatHal)}</td>
            </tr>
          ))}
          {r.revenue.lines.length === 0 && <tr><td className={`${td} text-gray-400`} colSpan={7}>No sales in this period.</td></tr>}
        </tbody>
      </table>
    </>
  );
}

function B2Table({ r }: { r: VatMonthResult }) {
  return (
    <>
      <TableHead title="B.2 · Czech invoices over 10 000 Kč"
        note="Itemised with the supplier's DIČ and their exact document number. The tax office pairs them with the supplier's own control statement." />
      <table className={`${tbl} bg-white rounded-lg`}>
        <thead><tr><th className={th}>Supplier</th><th className={th}>Document</th><th className={th}>Date</th><th className={`${th} text-right`}>Total</th><th className={`${th} text-right`}>VAT</th></tr></thead>
        <tbody>
          {r.b2.map((d) => (
            <tr key={d.id} className="border-t border-gray-100">
              <td className={td}>{d.supplier}<span className={`block text-[11px] ${d.ico ? 'text-gray-400' : 'text-amber-700 font-medium'}`}>DIČ {d.ico ?? 'missing'}</span></td>
              <td className={td}>{d.documentNumber}</td>
              <td className={td}>{toCzechDate(d.date)}</td>
              <td className={tdNum}>{kc(d.totalHal)}</td>
              <td className={`${tdNum} text-emerald-700`}>{kc(d.vat21Hal + d.vat12Hal)}</td>
            </tr>
          ))}
          {r.b2.length === 0 && <tr><td className={`${td} text-gray-400`} colSpan={5}>None this month.</td></tr>}
        </tbody>
      </table>
    </>
  );
}

function B3Table({ r }: { r: VatMonthResult }) {
  const t = r.b3.totals;
  return (
    <>
      <TableHead title="B.3 · Czech invoices up to 10 000 Kč"
        note="Reported as one total per rate for all suppliers together. The documents behind the totals are listed below." />
      <div className="grid grid-cols-2 gap-2 mb-3 max-w-md">
        {([['21 %', t.base21Hal, t.vat21Hal], ['12 %', t.base12Hal, t.vat12Hal]] as const).map(([rate, base, vat]) => (
          <div key={rate} className="rounded-lg border border-emerald-100 bg-white px-3 py-2">
            <p className="text-[11px] text-gray-500">{rate} · base {kc(base)}</p>
            <p className="text-sm font-semibold text-emerald-700 tabular-nums">{kc(vat)}</p>
          </div>
        ))}
      </div>
      <table className={`${tbl} bg-white rounded-lg`}>
        <thead><tr><th className={th}>Date</th><th className={th}>Supplier</th><th className={th}>Document</th><th className={`${th} text-right`}>Total</th><th className={`${th} text-right`}>VAT 21 / 12</th></tr></thead>
        <tbody>
          {r.b3.docs.map((d) => (
            <tr key={d.id} className="border-t border-gray-100">
              <td className={`${td} whitespace-nowrap`}>{toCzechDate(d.date)}</td>
              <td className={td}>{d.supplier}{d.creditNote && <span className="ml-1 text-[11px] text-indigo-600">credit note</span>}</td>
              <td className={`${td} text-xs`}>{d.documentNumber}</td>
              <td className={tdNum}>{kc(d.totalHal)}</td>
              <td className={`${tdNum} text-xs text-emerald-700`}>{formatHal(d.vat21Hal)} / {formatHal(d.vat12Hal)}</td>
            </tr>
          ))}
          {r.b3.docs.length === 0 && <tr><td className={`${td} text-gray-400`} colSpan={5}>None this month.</td></tr>}
        </tbody>
      </table>
    </>
  );
}

function ExcludedTable({ r }: { r: VatMonthResult }) {
  return (
    <>
      <TableHead title="Not in the VAT return" note="Documents of this month that carry no deductible Czech VAT, and why." />
      <table className={`${tbl} bg-white rounded-lg`}>
        <thead><tr><th className={th}>Date</th><th className={th}>Supplier</th><th className={th}>Document</th><th className={`${th} text-right`}>Total</th><th className={th}>Reason</th></tr></thead>
        <tbody>
          {r.excluded.map((x) => (
            <tr key={x.id} className="border-t border-gray-100">
              <td className={`${td} whitespace-nowrap`}>{toCzechDate(x.date)}</td><td className={td}>{x.supplier}</td><td className={`${td} text-xs`}>{x.documentNumber}</td>
              <td className={tdNum}>{formatHal(x.totalHal)} {x.currency}</td><td className={`${td} text-xs text-gray-500`}>{x.reasonLabel}</td>
            </tr>
          ))}
          {r.excluded.length === 0 && <tr><td className={`${td} text-gray-400`} colSpan={5}>Nothing excluded this month.</td></tr>}
        </tbody>
      </table>
    </>
  );
}

/** Section C — the control rows, each next to the VAT-return row it must agree with. */
function SectionC({ r }: { r: VatMonthResult }) {
  const v = r.dap.values;
  const rows: Array<[string, string, number, string, number]> = [
    ['obrat23', 'Sales base 21 %', r.khC.obrat23, '1', v.r1b],
    ['obrat5', 'Sales base 12 %', r.khC.obrat5, '2', v.r2b],
    ['pln23', 'Purchases base 21 %', r.khC.pln23, '40', v.r40b],
    ['pln5', 'Purchases base 12 %', r.khC.pln5, '41', v.r41b],
    ['celk_zd_a2', 'Reverse-charge base (A.2)', r.khC.celkZdA2, '3 + 5 + 12', v.r3b + v.r5b + v.r12b],
  ];
  const allOk = rows.every(([, , h, , czk]) => Math.abs(h / 100 - czk) <= 1);
  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between gap-2 px-1 mb-1.5">
        <p className="text-sm font-semibold text-gray-900">Section C · cross-check with the VAT return</p>
        <span className={`text-xs font-medium ${allOk ? 'text-emerald-700' : 'text-red-600'}`}>
          {allOk ? '✓ All rows agree' : 'Rows disagree — do not file'}
        </span>
      </div>
      <table className={tbl}>
        <thead><tr>
          <th className={th}>Code</th><th className={th}>Meaning</th><th className={`${th} text-right`}>Kontrolní hlášení</th>
          <th className={th}>Return row</th><th className={`${th} text-right`}>Přiznání (Kč)</th><th className={`${th} text-center`}>Match</th>
        </tr></thead>
        <tbody>
          {rows.map(([code, label, h, row, czk]) => {
            const diff = h / 100 - czk;
            const ok = Math.abs(diff) <= 1;
            return (
              <tr key={code} className="border-t border-gray-50">
                <td className={`${td} font-mono text-xs text-gray-500`}>{code}</td>
                <td className={td}>{label}</td>
                <td className={tdNum}>{kc(h)}</td>
                <td className={`${td} text-xs text-gray-400`}>row {row}</td>
                <td className={tdNum}>{formatHal(czk * 100, { decimals: 0 })}</td>
                <td className={`${td} text-center`}>
                  {ok
                    ? <span className="inline-flex w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 text-[11px] font-bold items-center justify-center">✓</span>
                    : <span className="text-xs font-semibold text-red-600" title="The tax office tolerates ±1 000 Kč">{diff > 0 ? '+' : ''}{diff.toFixed(0)} Kč</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
