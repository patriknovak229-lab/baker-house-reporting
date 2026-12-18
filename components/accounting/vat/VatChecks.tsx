'use client';
import { useState } from 'react';
import type { VatDecision, VatFlag } from '@/types/vat';
import { toCzechDate } from '@/utils/vat/czechCalendar';
import { Pill, SectionCard, kc } from './vatUi';

const SEVERITY_STYLE = {
  error: { box: 'bg-red-50 border-red-200', dot: 'bg-red-500', text: 'text-red-800' },
  warning: { box: 'bg-amber-50 border-amber-200', dot: 'bg-amber-500', text: 'text-amber-800' },
  info: { box: 'bg-slate-50 border-slate-200', dot: 'bg-slate-400', text: 'text-slate-700' },
} as const;

const ACK_STYLE = { box: 'bg-white border-gray-200 opacity-70', dot: 'bg-emerald-500', text: 'text-gray-600' } as const;

const DECISION_LABEL: Record<VatDecision, string> = {
  merge: 'Count once', separate: 'Count both', include: 'Include', exclude: 'Exclude',
};

interface Props {
  id: string;
  step: number;
  flags: VatFlag[];
  canEdit: boolean;
  onDecide: (key: string, d: VatDecision | null) => void;
  onAcknowledge: (key: string, ok: boolean) => void;
}

export function flagCounts(flags: VatFlag[]) {
  return {
    error: flags.filter((f) => f.severity === 'error' && !f.acknowledged).length,
    warning: flags.filter((f) => f.severity === 'warning' && !f.acknowledged).length,
    confirmed: flags.filter((f) => f.acknowledged).length,
  };
}

/** Everything the engine found in the month's data — errors block filing, checked warnings can be marked OK. */
export default function VatChecks({ id, step, flags, canEdit, onDecide, onAcknowledge }: Props) {
  const counts = flagCounts(flags);
  const badge = (
    <span className="flex items-center gap-1">
      {counts.error > 0 && <Pill className="bg-red-100 text-red-700">{counts.error} error{counts.error === 1 ? '' : 's'}</Pill>}
      {counts.warning > 0 && <Pill className="bg-amber-100 text-amber-800">{counts.warning} warning{counts.warning === 1 ? '' : 's'}</Pill>}
      {counts.confirmed > 0 && <Pill className="bg-emerald-50 text-emerald-700">{counts.confirmed} confirmed OK</Pill>}
      {counts.error === 0 && counts.warning === 0 && <Pill className="bg-emerald-100 text-emerald-800">✓ ready</Pill>}
    </span>
  );
  return (
    <SectionCard id={id} step={step} title="Checks before filing" badge={badge}
      subtitle="Errors must be fixed before filing. Warnings you have checked can be marked as OK (admin).">
      <FlagList flags={flags} canEdit={canEdit} onDecide={onDecide} onAcknowledge={onAcknowledge} />
    </SectionCard>
  );
}

function FlagList({ flags, canEdit, onDecide, onAcknowledge }: Omit<Props, 'id' | 'step'>) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (flags.length === 0) {
    return <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">No flags. The month looks clean.</div>;
  }
  return (
    <div className="space-y-2">
      {flags.map((f) => {
        const ack = f.acknowledged;
        const s = ack ? ACK_STYLE : SEVERITY_STYLE[f.severity];
        const key = `${f.code}|${f.severity}`;
        const items = f.items ?? [];
        const expanded = open[key] ?? (!ack && (f.severity === 'error' || items.some((i) => i.options)));
        return (
          <div key={key} className={`rounded-xl border px-4 py-3 ${s.box}`}>
            <div className="flex items-start gap-2.5">
              <button className="flex-1 min-w-0 flex items-start gap-2.5 text-left" onClick={() => setOpen((o) => ({ ...o, [key]: !expanded }))}>
                <span className={`w-2 h-2 rounded-full mt-1.5 flex-shrink-0 ${s.dot}`} />
                <div className="flex-1 min-w-0">
                  <p className={`text-sm font-medium ${s.text}`}>
                    {ack && <span className="mr-1">✓</span>}
                    {f.title}{items.length > 0 && <span className="font-normal opacity-70"> · {items.length}</span>}
                  </p>
                  {ack
                    ? <p className="text-xs text-gray-500 mt-0.5">Confirmed OK by {ack.by} · {toCzechDate(ack.at.slice(0, 10))}</p>
                    : f.detail && <p className="text-xs text-gray-600 mt-0.5">{f.detail}</p>}
                </div>
                {items.length > 0 && <span className="text-xs text-gray-400">{expanded ? '▾' : '▸'}</span>}
              </button>
              {f.ackKey && canEdit && (
                <button onClick={() => onAcknowledge(f.ackKey!, !ack)}
                  className={`flex-shrink-0 px-2 py-0.5 rounded-md border text-[11px] ${ack ? 'border-transparent text-gray-400 hover:text-gray-600 underline' : 'bg-white border-gray-300 text-gray-600 hover:border-emerald-500 hover:text-emerald-700'}`}>
                  {ack ? 'Undo' : 'Mark as OK'}
                </button>
              )}
            </div>
            {expanded && items.length > 0 && (
              <ul className="mt-2 ml-4.5 space-y-1">
                {items.map((it, i) => (
                  <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-700">
                    <span className="font-medium">{it.label}</span>
                    {it.detail && <span className="text-gray-500">{it.detail}</span>}
                    {it.date && <span className="text-gray-400">{toCzechDate(it.date)}</span>}
                    {it.amountHal !== undefined && <span className="tabular-nums">{kc(it.amountHal)}</span>}
                    {it.options && it.decisionKey && (
                      <span className="flex items-center gap-1">
                        {it.options.map((opt) => (
                          <button key={opt} disabled={!canEdit}
                            onClick={() => onDecide(it.decisionKey!, opt)}
                            className={`px-2 py-0.5 rounded-md border text-[11px] ${it.decision === opt ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-gray-300 text-gray-600 hover:border-indigo-400'} disabled:opacity-60`}>
                            {DECISION_LABEL[opt]}
                          </button>
                        ))}
                        {it.decided && canEdit && (
                          <button onClick={() => onDecide(it.decisionKey!, null)} className="text-[11px] text-gray-400 hover:text-gray-600 underline">reset</button>
                        )}
                        {!it.decided && <span className="text-[11px] text-gray-400">(default)</span>}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
