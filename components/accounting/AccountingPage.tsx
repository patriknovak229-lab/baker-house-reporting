'use client';
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type {
  SupplierInvoice,
  SupplierInvoiceStatus,
  ExtractedInvoiceData,
  SupplierInvoiceSource,
  WhitelistedSupplier,
} from '@/types/supplierInvoice';
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import SupplierInvoiceList, { formatInvoiceDate } from './SupplierInvoiceList';
import InvoiceImportModal, { type ImportQueueItem } from './InvoiceImportModal';
import InvoiceReviewDrawer from './InvoiceReviewDrawer';
import CategoryManager from './CategoryManager';
import WhitelistManager from './WhitelistManager';
import { useCategories } from './useCategories';
import { formatCurrency } from '@/utils/formatters';
import { prepareImageFile } from '@/utils/imageCompressor';
import { textColorFor } from '@/utils/categoryColors';
import { findKnownSupplier, normalizeIco } from '@/utils/supplierRegistry';
import { checkInvoice, findDuplicateInvoice, findOriginalInvoice } from '@/utils/invoiceChecks';
import BankPage from './BankPage';
import RevenuePage from './RevenuePage';
import StatementsPage from './StatementsPage';
import VouchersPage from './VouchersPage';
import CommissionPage from './CommissionPage';
import VatPage from './vat/VatPage';
import type { BankTransaction } from '@/types/bankTransaction';
import { settlementSkipReason } from '@/utils/otaSupplier';
import { recordGmailOutcomes } from '@/utils/gmailScanClient';
import type { GmailScanOutcome } from '@/types/gmailScan';

const PHASES = [
  { id: 1, label: 'Costs', description: 'Supplier invoices' },
  { id: 2, label: 'Bank', description: 'Reconciliation' },
  { id: 3, label: 'Revenue', description: 'Guest invoices' },
  { id: 4, label: 'Statements', description: 'P&L · Balance Sheet' },
  { id: 5, label: 'Vouchers', description: 'Discount codes' },
  { id: 6, label: 'Commission', description: 'Owner settlements' },
  { id: 7, label: 'VAT', description: 'DPH return · kontrolní hlášení' },
];

interface DrawerState {
  extracted: ExtractedInvoiceData | null;
  file: File | null;
  existing: SupplierInvoice | null;
  sourceType: SupplierInvoiceSource;
  gmailMessageId?: string;
  icloudFileName?: string;
  driveSourceFileId?: string;
  extractionFailed?: boolean;
  duplicateOf?: SupplierInvoice;   // set when API returned 409 Conflict
  /** Whitelisted supplier that was NOT auto-saved — why (shown in the drawer) */
  autoSaveBlockers?: string[];
  /** Gmail scan item behind this document — its outcome is recorded on save / dismiss */
  gmail?: ImportQueueItem['gmail'];
  /** Opened by the import queue — closing it finishes that batch item */
  fromQueue?: boolean;
}

interface GmailStatus {
  connected: boolean;
  email?: string;
  connectedAt?: string;
  /** Drive access granted — every Drive upload / scan runs on this connection */
  drive?: boolean;
}

/** The error text of a failed Drive upload response */
async function driveUploadError(res: Response): Promise<string> {
  const data = await res.json().catch(() => ({})) as { error?: string };
  return data.error ?? `Drive upload failed (${res.status})`;
}

type QueueItem = ImportQueueItem;

/** Record what happened to a Gmail scan item so the scan never offers it again (best-effort) */
function recordGmail(gmail: QueueItem['gmail'], outcome: GmailScanOutcome, invoiceId?: string) {
  if (!gmail) return;
  void recordGmailOutcomes([{
    messageId: gmail.messageId, itemKey: gmail.itemKey, outcome, invoiceId, subject: gmail.subject, from: gmail.from,
  }]);
}

interface AutoSavedEntry {
  supplierName: string;
  invoiceNumber: string;
  amountCZK: number;
}

function GmailConnectionBanner({ status, onDisconnect }: { status: GmailStatus | null; onDisconnect: () => void }) {
  if (status === null) return null;
  if (!status.connected) {
    return (
      <div className="flex items-center justify-between bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span className="w-2 h-2 rounded-full bg-amber-400 flex-shrink-0" />
          <div>
            <p className="text-sm font-medium text-amber-800">Google not connected</p>
            <p className="text-xs text-amber-600">Connect truthseeker.sro@gmail.com — it reads the invoice Gmail label and files every PDF to Drive</p>
          </div>
        </div>
        <a href="/api/accounting/connect-gmail" className="px-3 py-1.5 bg-amber-600 text-white text-xs font-medium rounded-lg hover:bg-amber-700 whitespace-nowrap">
          Connect Google
        </a>
      </div>
    );
  }
  if (!status.drive) {
    return (
      <div className="flex items-center justify-between bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 gap-3">
        <div className="flex items-center gap-2.5">
          <span className="w-2 h-2 rounded-full bg-amber-400 flex-shrink-0" />
          <div>
            <p className="text-sm font-medium text-amber-800">Google connected for Gmail only — Drive uploads are off</p>
            <p className="text-xs text-amber-600">
              Reconnect {status.email} once and allow Google Drive: invoice PDFs, the Drive scan and statement exports all go through this account.
            </p>
          </div>
        </div>
        <a href="/api/accounting/connect-gmail" className="px-3 py-1.5 bg-amber-600 text-white text-xs font-medium rounded-lg hover:bg-amber-700 whitespace-nowrap">
          Reconnect Google
        </a>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-xl px-4 py-3">
      <div className="flex items-center gap-2.5">
        <span className="w-2 h-2 rounded-full bg-green-500 flex-shrink-0" />
        <div>
          <p className="text-sm font-medium text-green-800">Google connected — Gmail + Drive</p>
          <p className="text-xs text-green-600">{status.email}</p>
        </div>
      </div>
      <button onClick={onDisconnect} className="text-xs text-green-700 hover:text-red-600 underline">Disconnect</button>
    </div>
  );
}

function AutoSavedBanner({ entries, onDismiss }: { entries: AutoSavedEntry[]; onDismiss: () => void }) {
  if (entries.length === 0) return null;
  return (
    <div className="flex items-start justify-between bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 gap-3">
      <div className="flex items-start gap-2.5">
        <span className="w-2 h-2 rounded-full bg-indigo-500 flex-shrink-0 mt-1.5" />
        <div>
          <p className="text-sm font-medium text-indigo-800">
            {entries.length} invoice{entries.length !== 1 ? 's' : ''} auto-processed
          </p>
          <div className="text-xs text-indigo-600 mt-0.5 space-y-0.5">
            {entries.map((e, i) => (
              <p key={i}>{e.supplierName} · {e.invoiceNumber} · {formatCurrency(e.amountCZK)}</p>
            ))}
          </div>
        </div>
      </div>
      <button onClick={onDismiss} className="text-indigo-400 hover:text-indigo-600 flex-shrink-0">×</button>
    </div>
  );
}

function SkippedDuplicatesBanner({ entries, onDismiss, title }: {
  entries: Array<{ supplierName: string; invoiceNumber: string }>;
  onDismiss: () => void;
  title?: string;
}) {
  if (entries.length === 0) return null;
  return (
    <div className="flex items-start justify-between bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 gap-3">
      <div className="flex items-start gap-2.5">
        <span className="w-2 h-2 rounded-full bg-gray-400 flex-shrink-0 mt-1.5" />
        <div>
          <p className="text-sm font-medium text-gray-700">
            {title ?? `${entries.length} already-imported invoice${entries.length !== 1 ? 's' : ''} skipped`}
          </p>
          <div className="text-xs text-gray-500 mt-0.5 space-y-0.5 max-h-32 overflow-y-auto">
            {entries.map((e, i) => (
              <p key={i}>{e.supplierName} · {e.invoiceNumber}</p>
            ))}
          </div>
        </div>
      </div>
      <button onClick={onDismiss} className="text-gray-400 hover:text-gray-600 flex-shrink-0">×</button>
    </div>
  );
}

interface BatchProgress {
  total: number;
  done: number;
  /** "Stop after current file" was used — the rest were not started */
  stopped?: boolean;
}

/** Import batch progress: running bar, then Completed / Stopped until dismissed */
function BatchProgressBanner({ progress, onDismiss }: { progress: BatchProgress | null; onDismiss: () => void }) {
  if (!progress || progress.total === 0) return null;
  const { total, done, stopped } = progress;
  const finished = done >= total;
  const pct = Math.round((Math.min(done, total) / total) * 100);
  const tone = stopped ? 'amber' : finished ? 'green' : 'indigo';
  const box = {
    indigo: 'bg-indigo-50 border-indigo-200 text-indigo-800',
    green: 'bg-green-50 border-green-200 text-green-800',
    amber: 'bg-amber-50 border-amber-200 text-amber-800',
  }[tone];
  const bar = { indigo: 'bg-indigo-500', green: 'bg-green-500', amber: 'bg-amber-500' }[tone];
  return (
    <div className={`border rounded-xl px-4 py-3 ${box}`}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium">
          {stopped
            ? `Stopped — ${done} of ${total} invoice${total !== 1 ? 's' : ''} processed, the rest were not started`
            : finished
              ? `✓ Completed — ${total} of ${total} invoice${total !== 1 ? 's' : ''} processed`
              : `Processing invoices — ${done} of ${total} done`}
        </p>
        {(finished || stopped) && (
          <button onClick={onDismiss} className="opacity-60 hover:opacity-100 flex-shrink-0">×</button>
        )}
      </div>
      <div className="mt-2 h-1.5 rounded-full bg-white/70 overflow-hidden">
        <div className={`h-full rounded-full transition-all ${bar}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function DriveFailureBanner({ count, error, onDismiss }: { count: number; error: string | null; onDismiss: () => void }) {
  if (count === 0) return null;
  return (
    <div className="flex items-start justify-between bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 gap-3">
      <div className="flex items-start gap-2.5">
        <span className="w-2 h-2 rounded-full bg-amber-500 flex-shrink-0 mt-1.5" />
        <div>
          <p className="text-sm font-medium text-amber-800">
            {count} invoice{count !== 1 ? 's' : ''} saved without a Google Drive copy
          </p>
          <p className="text-xs text-amber-700 mt-0.5">
            {error ?? 'The Drive upload failed.'} Once that is fixed, use the “↑ Upload” button in the Drive
            column to add the missing PDF{count !== 1 ? 's' : ''}.
          </p>
        </div>
      </div>
      <button onClick={onDismiss} className="text-amber-400 hover:text-amber-600 flex-shrink-0">×</button>
    </div>
  );
}

/**
 * Enrich extracted data from what we already know about this supplier.
 * IČO: only filled when extraction left it empty. Category, for repeat
 * suppliers: the fixed registry category (set by the extract route) > the
 * whitelist entry > the category last used for this supplier > the model's guess.
 */
function enrichFromHistory(
  extracted: ExtractedInvoiceData,
  invoices: SupplierInvoice[],
  whitelist: WhitelistedSupplier[],
): ExtractedInvoiceData {
  if (!extracted.supplierName) return extracted;
  const name = extracted.supplierName.trim().toLowerCase();
  const ico = normalizeIco(extracted.supplierICO);
  // Most-recent first (invoices are prepended on save)
  const match = invoices.find((inv) =>
    inv.supplierName.trim().toLowerCase() === name || (!!ico && normalizeIco(inv.supplierICO) === ico));
  const listed = matchWhitelist(extracted.supplierName, extracted.supplierICO, whitelist);
  const category = extracted.knownSupplierId
    ? extracted.suggestedCategory
    : listed?.category ?? match?.category ?? extracted.suggestedCategory;
  return {
    ...extracted,
    supplierICO: extracted.supplierICO ?? match?.supplierICO ?? null,
    suggestedCategory: category ?? null,
  };
}

/**
 * Match an extracted supplier against the whitelist — by name, by IČO, or by
 * being the same known supplier (utils/supplierRegistry) — so "ACTION",
 * "Action Retail Czech s.r.o." and IČO 03439747 all hit the same entry.
 */
function matchWhitelist(
  supplierName: string | null,
  supplierICO: string | null | undefined,
  whitelist: WhitelistedSupplier[],
): WhitelistedSupplier | null {
  const name = supplierName?.trim().toLowerCase();
  const ico = normalizeIco(supplierICO);
  const known = findKnownSupplier(supplierName, supplierICO);
  return whitelist.find((w) =>
    (!!name && w.supplierName.trim().toLowerCase() === name) ||
    (!!ico && !!w.supplierICO && normalizeIco(w.supplierICO) === ico) ||
    (!!known && findKnownSupplier(w.supplierName, w.supplierICO)?.id === known.id),
  ) ?? null;
}

/**
 * Find an already-saved invoice matching the extracted one (same supplier and
 * same number, or same date + amount). Used to auto-skip re-uploads of invoices
 * already in the system (e.g. re-scanning a folder that still holds old receipts).
 */
function findDuplicate(extracted: ExtractedInvoiceData, invoices: SupplierInvoice[]): SupplierInvoice | null {
  if (!extracted.supplierName || extracted.amountCZK == null) return null;
  return findDuplicateInvoice({
    id: '',
    supplierName: extracted.supplierName,
    supplierICO: extracted.supplierICO,
    invoiceNumber: extracted.invoiceNumber ?? '',
    invoiceDate: extracted.invoiceDate ?? '',
    amountCZK: extracted.amountCZK,
    documentType: extracted.documentType,
  }, invoices);
}

/** The original invoice an extracted credit note refers to, if it is already saved */
function originalFor(extracted: ExtractedInvoiceData, invoices: SupplierInvoice[]): SupplierInvoice | null {
  if (extracted.documentType !== 'credit_note') return null;
  return findOriginalInvoice(extracted.supplierName, extracted.supplierICO, extracted.originalInvoiceNumber, invoices);
}

/**
 * Whitelisted invoices are saved without review only when every required field
 * is present AND all sanity checks pass (VAT 12/21 %, plausible date, not our
 * own IČO, credit note linked …). Returns the reasons it can't be — empty = auto-save.
 */
function autoSaveBlockers(extracted: ExtractedInvoiceData, original: SupplierInvoice | null): string[] {
  const missing = [
    !extracted.supplierName && 'supplier name',
    !extracted.invoiceNumber && 'invoice number',
    !extracted.invoiceDate && 'invoice date',
    extracted.amountCZK == null && 'total amount',
  ].filter(Boolean);
  if (missing.length > 0) return [`No ${missing.join(', ')} found on the document.`];
  return checkInvoice({
    supplierName: extracted.supplierName,
    supplierICO: extracted.supplierICO,
    invoiceDate: extracted.invoiceDate,
    amount: extracted.amountCZK,
    vat: extracted.vatAmountCZK,
    currency: extracted.invoiceCurrency,
    documentType: extracted.documentType,
    vatBreakdown: extracted.vatBreakdown,
    // The printed original number is enough: the list groups it under that invoice
    // even when the credit note is imported before the invoice itself
    hasOriginalInvoice: !!original || !!extracted.originalInvoiceNumber,
  }).map((i) => i.message);
}

export default function AccountingPage() {
  const [activePhase, setActivePhase] = useState(1);
  const [invoices, setInvoices] = useState<SupplierInvoice[]>([]);
  const [bankTransactions, setBankTransactions] = useState<BankTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [showImportModal, setShowImportModal] = useState(false);
  const [drawerState, setDrawerState] = useState<DrawerState | null>(null);
  const [gmailStatus, setGmailStatus] = useState<GmailStatus | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [extracting, setExtracting] = useState(false);
  const [showCategoryManager, setShowCategoryManager] = useState(false);
  const [showWhitelistManager, setShowWhitelistManager] = useState(false);
  const [whitelist, setWhitelist] = useState<WhitelistedSupplier[]>([]);
  const [autoSavedEntries, setAutoSavedEntries] = useState<AutoSavedEntry[]>([]);
  const [driveFailures, setDriveFailures] = useState(0);
  /** Why the last Drive upload failed (shown in the banner) */
  const [driveError, setDriveError] = useState<string | null>(null);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillMsg, setBackfillMsg] = useState<string | null>(null);
  const [queueRunning, setQueueRunning] = useState(false);
  const [skippedDupes, setSkippedDupes] = useState<Array<{ supplierName: string; invoiceNumber: string }>>([]);
  /** Booking.com / Airbnb / Stripe-fee documents dropped during import — their cost comes from a settlement */
  const [skippedOta, setSkippedOta] = useState<Array<{ supplierName: string; invoiceNumber: string }>>([]);
  /** Import batch: how many items are finished out of how many */
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  /** Gmail PDFs the queue could not download (offered again on the next scan) */
  const [failedDownloads, setFailedDownloads] = useState<Array<{ supplierName: string; invoiceNumber: string }>>([]);
  const [whitelistNotice, setWhitelistNotice] = useState<string | null>(null);
  const [vatFill, setVatFill] = useState<{
    running: boolean;
    done: number;
    total: number;
    derived: number;
    reread: number;
    manual: Array<{ id: string; label: string; reason: string }>;
  } | null>(null);
  /** Row flashed in the list after jumping to it from an alert */
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const abortQueueRef = useRef(false);
  const { categories } = useCategories();
  const [filters, setFilters] = useState({
    status: 'all' as 'all' | SupplierInvoiceStatus,
    category: 'all' as string,
    /** 'credit_notes' = show only dobropisy (they normally sit nested under their invoice) */
    docType: 'all' as 'all' | 'credit_notes',
    search: '',
    dateFrom: '',
    dateTo: '',
  });

  const isFiltered = filters.status !== 'all' || filters.category !== 'all' || filters.docType !== 'all' ||
    !!filters.search || !!filters.dateFrom || !!filters.dateTo;

  const filteredInvoices = useMemo(() => invoices.filter((inv) => {
    if (filters.status !== 'all' && inv.status !== filters.status) return false;
    if (filters.category !== 'all' && inv.category !== filters.category) return false;
    if (filters.docType === 'credit_notes' && inv.documentType !== 'credit_note') return false;
    if (filters.dateFrom && inv.invoiceDate < filters.dateFrom) return false;
    if (filters.dateTo && inv.invoiceDate > filters.dateTo) return false;
    if (filters.search) {
      const q = filters.search.toLowerCase();
      if (!inv.supplierName.toLowerCase().includes(q) &&
          !inv.invoiceNumber.toLowerCase().includes(q) &&
          // a credit note also matches the invoice number it corrects, so it shows under that invoice
          !(inv.originalInvoiceNumber ?? '').toLowerCase().includes(q) &&
          !(inv.description ?? '').toLowerCase().includes(q)) return false;
    }
    return true;
  }), [invoices, filters]);

  // Invoices in the current view with VAT but no per-rate split yet (VAT report back-fill)
  const missingVatSplit = useMemo(
    () => filteredInvoices.filter((inv) => !!inv.vatAmountCZK && !(inv.vatBreakdown && inv.vatBreakdown.length > 0)),
    [filteredInvoices],
  );

  // Invoices whose supplier is "known": whitelisted / in the supplier registry, or a
  // repeat supplier (2+ documents across ALL invoices, matched by IČO, else by name)
  const knownSupplierInvoiceIds = useMemo(() => {
    const keyOf = (inv: SupplierInvoice) => normalizeIco(inv.supplierICO) || `n:${inv.supplierName.trim().toLowerCase()}`;
    const counts = new Map<string, number>();
    for (const inv of invoices) counts.set(keyOf(inv), (counts.get(keyOf(inv)) ?? 0) + 1);
    const ids = new Set<string>();
    for (const inv of invoices) {
      if ((counts.get(keyOf(inv)) ?? 0) >= 2 ||
          !!findKnownSupplier(inv.supplierName, inv.supplierICO) ||
          matchWhitelist(inv.supplierName, inv.supplierICO, whitelist)) ids.add(inv.id);
    }
    return ids;
  }, [invoices, whitelist]);

  // Invoices that can be recovered to Drive: missing a Drive copy but linked to a Gmail message
  const missingDriveCount = useMemo(
    () => invoices.filter((inv) => !inv.driveUrl && inv.gmailMessageId).length,
    [invoices],
  );

  // Use refs so processNextInQueue always sees the latest whitelist + invoices
  const whitelistRef = useRef<WhitelistedSupplier[]>([]);
  whitelistRef.current = whitelist;
  const invoicesRef = useRef<SupplierInvoice[]>([]);
  invoicesRef.current = invoices;

  const loadInvoices = useCallback(async () => {
    try {
      const res = await fetch('/api/supplier-invoices');
      if (res.ok) setInvoices(await res.json());
    } finally {
      setLoading(false);
    }
  }, []);

  const loadGmailStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/accounting/connect-gmail/status');
      if (res.ok) setGmailStatus(await res.json());
    } catch {
      setGmailStatus({ connected: false });
    }
  }, []);

  const loadWhitelist = useCallback(async () => {
    try {
      const res = await fetch('/api/supplier-invoices/whitelist');
      if (res.ok) setWhitelist(await res.json());
    } catch { /* non-fatal */ }
  }, []);

  const loadBankTransactions = useCallback(async () => {
    try {
      const res = await fetch('/api/bank-transactions');
      if (res.ok) setBankTransactions(await res.json());
    } catch { /* non-fatal */ }
  }, []);

  useEffect(() => {
    loadInvoices();
    loadGmailStatus();
    loadWhitelist();
    loadBankTransactions();
    const params = new URLSearchParams(window.location.search);
    if (params.get('gmailConnected')) {
      window.history.replaceState({}, '', window.location.pathname);
      loadGmailStatus();
    }
  }, [loadInvoices, loadGmailStatus, loadWhitelist, loadBankTransactions]);

  async function handleDisconnectGmail() {
    if (!confirm('Disconnect Google? The Gmail scan and every Drive upload stop until it is connected again.')) return;
    await fetch('/api/accounting/connect-gmail/status', { method: 'DELETE' });
    setGmailStatus({ connected: false });
  }

  /** Save an invoice directly (no drawer) — used for whitelisted auto-processing */
  async function autoSaveInvoice(
    extracted: ExtractedInvoiceData,
    matched: WhitelistedSupplier,
    file: File,
    gmailMessageId?: string,
    invoiceSourceType: SupplierInvoiceSource = 'email',
    icloudFileName?: string,
    driveSourceFileId?: string,
    gmail?: QueueItem['gmail'],
  ): Promise<'saved' | 'review' | 'failed'> {
    // Drive upload first
    let driveFileId: string | undefined;
    let driveFileName: string | undefined;
    let driveUrl: string | undefined;
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('supplierName', extracted.supplierName!);
      fd.append('invoiceNumber', extracted.invoiceNumber!);
      fd.append('amountCZK', String(Math.round(extracted.amountCZK!)));
      fd.append('invoiceDate', extracted.invoiceDate!);
      const driveRes = await fetch('/api/supplier-invoices/drive-upload', { method: 'POST', body: fd });
      if (driveRes.ok) {
        const d = await driveRes.json() as { fileId: string; fileName: string; driveUrl: string };
        driveFileId = d.fileId;
        driveFileName = d.fileName;
        driveUrl = d.driveUrl;
      } else {
        setDriveError(await driveUploadError(driveRes));
      }
    } catch { /* non-fatal */ }

    const invoice: SupplierInvoice = {
      id: crypto.randomUUID(),
      supplierName: extracted.supplierName!,
      supplierICO: extracted.supplierICO ?? undefined,
      invoiceNumber: extracted.invoiceNumber!,
      invoiceDate: extracted.invoiceDate!,
      dueDate: extracted.dueDate ?? undefined,
      amountCZK: extracted.amountCZK!,
      vatAmountCZK: extracted.vatAmountCZK ?? undefined,
      invoiceCurrency: extracted.invoiceCurrency && extracted.invoiceCurrency !== 'CZK' ? extracted.invoiceCurrency : undefined,
      duzpDate: extracted.duzpDate ?? undefined,
      // Signed + rounded (or derived for a single rate) by the save route
      vatBreakdown: extracted.vatBreakdown ?? undefined,
      documentType: extracted.documentType === 'credit_note' ? 'credit_note' : undefined,
      originalInvoiceNumber: extracted.originalInvoiceNumber ?? undefined,
      relatedInvoiceId: originalFor(extracted, invoicesRef.current)?.id,
      // Known suppliers (utils/supplierRegistry) carry a fixed category that wins over the whitelist entry
      category: extracted.knownSupplierId && extracted.suggestedCategory ? extracted.suggestedCategory : matched.category,
      status: 'pending',
      sourceType: invoiceSourceType,
      gmailMessageId,
      icloudFileName,
      driveSourceFileId,
      driveFileId,
      driveFileName,
      driveUrl,
      autoProcessed: true,
      createdAt: new Date().toISOString(),
    };

    const res = await fetch('/api/supplier-invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(invoice),
    });

    if (res.status === 409) {
      // Duplicate detected — open drawer so user can review
      const data = await res.json() as { code: string; existing: SupplierInvoice };
      setDrawerState({
        extracted,
        file,
        existing: null,
        sourceType: invoiceSourceType,
        gmailMessageId,
        icloudFileName,
        driveSourceFileId,
        duplicateOf: data.existing,
        gmail,
        fromQueue: true,
      });
      return 'review';
    }

    if (res.ok) {
      const saved = await res.json() as SupplierInvoice;
      recordGmail(gmail, 'imported', saved.id);
      setInvoices((prev) => [saved, ...prev]);
      setAutoSavedEntries((prev) => [...prev, {
        supplierName: saved.supplierName,
        invoiceNumber: saved.invoiceNumber,
        amountCZK: saved.amountCZK,
      }]);
      // The file is always present on this path, so a missing driveUrl means the Drive upload failed
      if (!saved.driveUrl) setDriveFailures((n) => n + 1);
      // Tidy the scan folder: move the imported receipt into _processed/<year>
      archiveIcloudFile(saved.icloudFileName, saved.invoiceDate);
      return 'saved';
    }
    return 'failed';
  }

  /** One batch item is finished (saved, skipped, or closed in the drawer) */
  function finishBatchItem() {
    setBatchProgress((p) => (p ? { ...p, done: Math.min(p.total, p.done + 1) } : p));
  }

  /**
   * Work through the import queue one item at a time. Every path either hands
   * off to the next item (which keeps the overlay on) or ends in the review
   * drawer / the end of the queue (which turns it off) — never both, so the
   * overlay no longer switches itself off between items.
   */
  async function processNextInQueue(remaining: QueueItem[]) {
    if (remaining.length === 0) { setExtracting(false); setQueueRunning(false); return; }
    // Abort requested: clear queue and stop
    if (abortQueueRef.current) {
      abortQueueRef.current = false;
      setQueueRunning(false);
      setQueue([]);
      setExtracting(false);
      setBatchProgress((p) => (p ? { ...p, stopped: true } : p));
      return;
    }
    const [next, ...rest] = remaining;
    setQueue(rest);
    setExtracting(true);
    // Gmail items are downloaded only now — the scan itself carries no PDF bytes
    let file = next.file;
    if (!file && next.load) {
      try {
        file = await next.load();
      } catch (e) {
        setFailedDownloads((prev) => [...prev, {
          supplierName: next.gmail?.subject ?? next.gmail?.fileName ?? 'Gmail item',
          invoiceNumber: e instanceof Error ? e.message : 'download failed',
        }]);
      }
    }
    if (!file) {
      finishBatchItem();
      processNextInQueue(rest);
      return;
    }
    const source = {
      sourceType: next.sourceType ?? 'email',
      gmailMessageId: next.gmailMessageId,
      icloudFileName: next.icloudFileName,
      driveSourceFileId: next.driveSourceFileId,
      gmail: next.gmail,
    } as const;
    try {
      const compressed = await prepareImageFile(file);
      const fd = new FormData();
      fd.append('file', compressed);
      const res = await fetch('/api/supplier-invoices/extract', { method: 'POST', body: fd });
      if (res.ok) {
        const extracted = enrichFromHistory(await res.json() as ExtractedInvoiceData, invoicesRef.current, whitelistRef.current);
        // Booking.com / Airbnb commission and Stripe fees are booked from settlements — never import their invoices
        if (settlementSkipReason(extracted.supplierName, extracted.supplierICO)) {
          skipSettlementDocument(extracted, next.driveSourceFileId, next.gmail);
          finishBatchItem();
          processNextInQueue(rest);
          return;
        }
        // Skip invoices already in the system (e.g. re-scanning a folder of old, reconciled receipts)
        const dup = findDuplicate(extracted, invoicesRef.current);
        if (dup) {
          setSkippedDupes((prev) => [...prev, {
            supplierName: extracted.supplierName ?? dup.supplierName,
            invoiceNumber: extracted.invoiceNumber ?? dup.invoiceNumber,
          }]);
          recordGmail(next.gmail, 'duplicate', dup.id);
          finishBatchItem();
          processNextInQueue(rest);
          return;
        }
        // Check whitelist
        const matched = matchWhitelist(extracted.supplierName, extracted.supplierICO, whitelistRef.current);
        const blockers = matched ? autoSaveBlockers(extracted, originalFor(extracted, invoicesRef.current)) : [];
        if (matched && blockers.length === 0) {
          const outcome = await autoSaveInvoice(extracted, matched, compressed, source.gmailMessageId, source.sourceType, source.icloudFileName, source.driveSourceFileId, source.gmail);
          if (outcome === 'review') {
            // Duplicate on save: the drawer is open and continues the queue when closed
            setExtracting(false);
            return;
          }
          finishBatchItem();
          processNextInQueue(rest);
          return;
        }
        setExtracting(false);
        setDrawerState({ extracted, file: compressed, existing: null, ...source, fromQueue: true, autoSaveBlockers: matched ? blockers : undefined });
      } else {
        setExtracting(false);
        setDrawerState({ extracted: null, file: compressed, existing: null, ...source, fromQueue: true, extractionFailed: true });
      }
    } catch {
      setExtracting(false);
      setDrawerState({ extracted: null, file, existing: null, ...source, fromQueue: true, extractionFailed: true });
    }
  }

  /**
   * Drop a document whose cost is booked from a settlement (Booking.com / Airbnb
   * commission, Stripe fees — see utils/otaSupplier); its Drive original or Gmail
   * item is never offered again.
   */
  function skipSettlementDocument(extracted: ExtractedInvoiceData, driveSourceFileId?: string, gmail?: QueueItem['gmail']) {
    setSkippedOta((prev) => [...prev, {
      supplierName: extracted.supplierName ?? 'Booking.com / Airbnb',
      invoiceNumber: extracted.invoiceNumber ?? '—',
    }]);
    recordGmail(gmail, 'booked_elsewhere');
    if (driveSourceFileId) {
      fetch('/api/supplier-invoices/drive-skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: driveSourceFileId, note: `${extracted.supplierName ?? 'OTA'} ${extracted.invoiceNumber ?? ''} — booked from settlement report` }),
      }).catch(() => { /* non-fatal: it would just be offered (and skipped) again */ });
    }
  }

  function handleProcessBatch(items: QueueItem[]) {
    setShowImportModal(false);
    setAutoSavedEntries([]);
    setDriveFailures(0);
    setDriveError(null);
    setSkippedDupes([]);
    setSkippedOta([]);
    setFailedDownloads([]);
    setBatchProgress({ total: items.length, done: 0 });
    abortQueueRef.current = false;
    setQueueRunning(true);
    processNextInQueue(items);
  }

  async function handleFileSelected(file: File, sourceType: SupplierInvoiceSource = 'upload') {
    setShowImportModal(false);
    setExtracting(true);
    let compressed = file;
    try {
      compressed = await prepareImageFile(file);
      const fd = new FormData();
      fd.append('file', compressed);
      const res = await fetch('/api/supplier-invoices/extract', { method: 'POST', body: fd });
      if (res.ok) {
        const extracted = enrichFromHistory(await res.json() as ExtractedInvoiceData, invoices, whitelist);
        if (settlementSkipReason(extracted.supplierName, extracted.supplierICO)) {
          setSkippedOta([]);
          skipSettlementDocument(extracted);
          return;
        }
        setDrawerState({ extracted, file: compressed, existing: null, sourceType });
      } else {
        setDrawerState({ extracted: null, file: compressed, existing: null, sourceType, extractionFailed: true });
      }
    } catch {
      setDrawerState({ extracted: null, file: compressed, existing: null, sourceType, extractionFailed: true });
    } finally {
      setExtracting(false);
    }
  }

  async function persistInvoice(inv: SupplierInvoice, force = false): Promise<{ ok: boolean; dupOf?: SupplierInvoice; error?: string }> {
    const isNew = !invoices.some((e) => e.id === inv.id);
    const method = isNew ? 'POST' : 'PUT';
    const url = isNew ? '/api/supplier-invoices' : `/api/supplier-invoices/${inv.id}`;
    const body = force ? { ...inv, force: true } : inv;
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 409) {
      const data = await res.json() as { code: string; existing: SupplierInvoice };
      return { ok: false, dupOf: data.existing };
    }
    if (res.status === 422) {
      const data = await res.json() as { error?: string };
      return { ok: false, error: data.error ?? 'This invoice cannot be saved.' };
    }
    if (res.ok) {
      const saved = await res.json() as SupplierInvoice;
      setInvoices((prev) => isNew ? [saved, ...prev] : prev.map((e) => (e.id === saved.id ? saved : e)));
    }
    return { ok: res.ok };
  }

  async function handleSave(inv: SupplierInvoice, force = false) {
    const hadFile = !!drawerState?.file;
    const result = await persistInvoice(inv, force);
    if (!result.ok && result.dupOf) {
      // Keep drawer open, show duplicate warning
      setDrawerState((prev) => prev ? { ...prev, duplicateOf: result.dupOf } : prev);
      return;
    }
    if (result.error) {
      alert(result.error);
      return;
    }
    // The drawer uploads the file to Drive before saving; a file present but no
    // driveUrl means that upload failed (silently) — surface it via the banner.
    if (result.ok && hadFile && !inv.driveUrl) setDriveFailures((n) => n + 1);
    // Tidy the scan folder: move the imported receipt into _processed/<year>
    if (result.ok) archiveIcloudFile(inv.icloudFileName, inv.invoiceDate);
    if (result.ok) recordGmail(drawerState?.gmail, 'imported', inv.id);
    if (drawerState?.fromQueue) finishBatchItem();
    setDrawerState(null);
    if (queue.length > 0) processNextInQueue(queue);
  }

  async function handleSaveAndWhitelist(inv: SupplierInvoice) {
    const saved = await persistInvoice(inv);
    if (saved.error) {
      alert(saved.error);
      return;
    }
    if (saved.ok) recordGmail(drawerState?.gmail, 'imported', inv.id);
    // Add supplier to whitelist
    try {
      const res = await fetch('/api/supplier-invoices/whitelist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ supplierName: inv.supplierName, supplierICO: inv.supplierICO, category: inv.category }),
      });
      if (res.ok) {
        const entry = await res.json() as WhitelistedSupplier & { alreadyListed?: boolean };
        if (entry.alreadyListed) {
          setWhitelist((prev) => prev.map((w) => (w.id === entry.id ? entry : w)));
          setWhitelistNotice(`${inv.supplierName} is already whitelisted (as "${entry.supplierName}"${entry.supplierICO ? `, IČO ${entry.supplierICO}` : ''}) — invoice saved.`);
        } else {
          setWhitelist((prev) => [...prev, entry]);
          setWhitelistNotice(`${entry.supplierName} added to the whitelist${entry.supplierICO ? ` (IČO ${entry.supplierICO})` : ''} — its future invoices will be auto-saved.`);
        }
      }
    } catch { /* non-fatal */ }
    if (drawerState?.fromQueue) finishBatchItem();
    setDrawerState(null);
    if (queue.length > 0) processNextInQueue(queue);
  }

  async function handleDelete(id: string) {
    if (!confirm('Delete this invoice?')) return;
    const res = await fetch(`/api/supplier-invoices/${id}`, { method: 'DELETE' });
    if (res.ok) setInvoices((prev) => prev.filter((inv) => inv.id !== id));
  }

  function handleManualEntry() {
    setShowImportModal(false);
    setDrawerState({ extracted: null, file: null, existing: null, sourceType: 'manual' });
  }

  async function handleReuploadDrive(inv: SupplierInvoice, file: File) {
    const compressed = await prepareImageFile(file);
    const fd = new FormData();
    fd.append('file', compressed);
    fd.append('supplierName', inv.supplierName);
    fd.append('invoiceNumber', inv.invoiceNumber);
    fd.append('amountCZK', String(Math.round(inv.amountCZK)));
    fd.append('invoiceDate', inv.invoiceDate);
    const driveRes = await fetch('/api/supplier-invoices/drive-upload', { method: 'POST', body: fd });
    if (!driveRes.ok) {
      alert(await driveUploadError(driveRes));
      return;
    }
    const d = await driveRes.json() as { fileId: string; fileName: string; driveUrl: string };
    const updated: SupplierInvoice = {
      ...inv,
      driveFileId: d.fileId,
      driveFileName: d.fileName,
      driveUrl: d.driveUrl,
    };
    const res = await fetch(`/api/supplier-invoices/${inv.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated),
    });
    if (res.ok) {
      const saved = await res.json() as SupplierInvoice;
      setInvoices((prev) => prev.map((e) => (e.id === saved.id ? saved : e)));
    }
  }

  /**
   * Move a successfully-imported iCloud receipt out of the scan folder into
   * _processed/<year>. Best-effort and fire-and-forget: failures are ignored
   * (the file just stays in place; dedup keeps it from re-importing). Only does
   * anything when running locally, where the iCloud folder exists.
   */
  function archiveIcloudFile(fileName?: string, invoiceDate?: string) {
    if (!fileName) return;
    const year = /^\d{4}/.test(invoiceDate ?? '') ? invoiceDate!.slice(0, 4) : undefined;
    fetch('/api/supplier-invoices/icloud-archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName, year }),
    }).catch(() => { /* non-fatal */ });
  }

  /** Fill the per-rate VAT split for every invoice in the current view that lacks it */
  async function handleFillVatRates() {
    const todo = missingVatSplit;
    const state = { running: true, done: 0, total: todo.length, derived: 0, reread: 0, manual: [] as Array<{ id: string; label: string; reason: string }> };
    setVatFill({ ...state });
    for (const inv of todo) {
      const label = `${inv.supplierName} #${inv.invoiceNumber} (${formatInvoiceDate(inv.invoiceDate)})`;
      try {
        const res = await fetch(`/api/supplier-invoices/${inv.id}/vat-breakdown`, { method: 'POST' });
        const out = await res.json() as {
          status: string;
          reason?: string;
          vatBreakdown?: SupplierInvoice['vatBreakdown'];
        };
        if ((out.status === 'derived' || out.status === 'reread') && out.vatBreakdown) {
          if (out.status === 'derived') state.derived += 1; else state.reread += 1;
          setInvoices((prev) => prev.map((e) => (e.id === inv.id ? { ...e, vatBreakdown: out.vatBreakdown } : e)));
        } else if (out.status === 'manual' || !res.ok) {
          state.manual.push({ id: inv.id, label, reason: out.reason ?? 'Failed' });
        }
      } catch {
        state.manual.push({ id: inv.id, label, reason: 'Request failed' });
      }
      state.done += 1;
      setVatFill({ ...state, manual: [...state.manual] });
    }
    setVatFill({ ...state, running: false, manual: [...state.manual] });
  }

  async function handleBackfillDrive() {
    setBackfilling(true);
    setBackfillMsg(null);
    try {
      const res = await fetch('/api/supplier-invoices/backfill-drive', { method: 'POST' });
      const data = await res.json() as {
        scanned: number; updated: number; failed?: Array<{ reason: string }>; error?: string;
      };
      if (!res.ok) { setBackfillMsg(data.error ?? 'Back-fill failed.'); return; }
      await loadInvoices();
      const failedCount = data.failed?.length ?? 0;
      setBackfillMsg(
        `Backed up ${data.updated} of ${data.scanned} invoice${data.scanned !== 1 ? 's' : ''} to Drive` +
        (failedCount > 0 ? ` · ${failedCount} couldn’t be recovered — re-upload those manually.` : '.'),
      );
    } catch {
      setBackfillMsg('Back-fill failed — please try again.');
    } finally {
      setBackfilling(false);
    }
  }

  /** From an alert: scroll the row into view, flash it, and open its drawer */
  function jumpToInvoice(id: string) {
    const inv = invoices.find((i) => i.id === id);
    if (!inv) return;
    setHighlightId(id);
    const row = document.getElementById(`supplier-invoice-${id}`);
    // instant: a smooth scroll gets cut off when the drawer opens on top
    if (row) row.scrollIntoView({ behavior: 'instant', block: 'center' });
    handleEdit(inv);
  }

  function handleEdit(inv: SupplierInvoice) {
    setDrawerState({ extracted: null, file: null, existing: inv, sourceType: inv.sourceType });
  }

  function handleDrawerClose() {
    if (drawerState?.fromQueue) finishBatchItem();
    setDrawerState(null);
    if (queue.length > 0) processNextInQueue(queue);
  }

  /** Gmail item settled from the drawer: not an invoice, or a duplicate the user skipped */
  function handleDrawerDismiss(outcome: 'dismissed' | 'duplicate') {
    recordGmail(drawerState?.gmail, outcome, outcome === 'duplicate' ? drawerState?.duplicateOf?.id : undefined);
    handleDrawerClose();
  }

  function handleInvoiceUpdate(updated: SupplierInvoice) {
    setInvoices((prev) => prev.map((inv) => (inv.id === updated.id ? updated : inv)));
  }

  function handleBankTxUpdate(updated: BankTransaction) {
    setBankTransactions((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
  }

  const now = new Date();

  // Time-period helpers (applied to filteredInvoices so category/status/search filters are respected)
  const thisMonthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const quarterMonth = Math.floor(now.getMonth() / 3) * 3;
  const quarterStart = new Date(now.getFullYear(), quarterMonth, 1).toISOString().slice(0, 10);
  const yearStart = `${now.getFullYear()}-01-01`;

  const monthInvoices   = filteredInvoices.filter((inv) => inv.invoiceDate.startsWith(thisMonthPrefix));
  const quarterInvoices = filteredInvoices.filter((inv) => inv.invoiceDate >= quarterStart);
  const yearInvoices    = filteredInvoices.filter((inv) => inv.invoiceDate >= yearStart);

  const monthTotal   = monthInvoices.reduce((s, inv)   => s + inv.amountCZK, 0);
  const quarterTotal = quarterInvoices.reduce((s, inv) => s + inv.amountCZK, 0);
  const yearTotal    = yearInvoices.reduce((s, inv)    => s + inv.amountCZK, 0);
  const pendingCount = filteredInvoices.filter((inv) => inv.status === 'pending').length;

  // Category pie data (by amount, filtered)
  const categoryPieData = categories
    .map((cat) => ({
      name: cat.label,
      value: filteredInvoices.filter((inv) => inv.category === cat.id).reduce((s, inv) => s + inv.amountCZK, 0),
      color: cat.color,
    }))
    .filter((d) => d.value > 0)
    .sort((a, b) => b.value - a.value);

  return (
    <div className="max-w-screen-xl mx-auto px-4 sm:px-6 py-6 space-y-6">
      {/* Phase navigation */}
      <div className="flex items-center gap-1 p-1 bg-gray-100 rounded-xl w-fit">
        {PHASES.map((phase) => {
          const enabled = phase.id <= 7;
          const active = activePhase === phase.id;
          return (
            <div key={phase.id}
              onClick={() => enabled && setActivePhase(phase.id)}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm transition-colors ${
                active ? 'bg-white shadow-sm text-indigo-700 font-medium' :
                enabled ? 'text-gray-500 hover:text-gray-700 cursor-pointer' :
                'text-gray-400 cursor-not-allowed'
              }`}
              title={!enabled ? 'Coming soon' : undefined}
            >
              <span className={`w-5 h-5 rounded-full text-xs font-bold flex items-center justify-center ${
                active ? 'bg-indigo-600 text-white' :
                enabled ? 'bg-gray-400 text-white' :
                'bg-gray-300 text-gray-500'
              }`}>
                {phase.id}
              </span>
              <span className="hidden sm:inline">{phase.label}</span>
            </div>
          );
        })}
      </div>

      {/* Phase 2 — Bank */}
      {activePhase === 2 && (
        <BankPage
          invoices={invoices}
          onInvoiceUpdate={handleInvoiceUpdate}
          transactions={bankTransactions}
          onTransactionsChange={setBankTransactions}
          knownSupplierInvoiceIds={knownSupplierInvoiceIds}
        />
      )}

      {/* Phase 3 — Revenue */}
      {activePhase === 3 && (
        <RevenuePage
          bankTransactions={bankTransactions}
          onBankTxUpdate={handleBankTxUpdate}
          onCostRecordsChanged={loadInvoices}
        />
      )}

      {/* Phase 4 — Statements */}
      {activePhase === 4 && (
        <StatementsPage />
      )}

      {/* Phase 5 — Vouchers */}
      {activePhase === 5 && (
        <VouchersPage />
      )}

      {/* Phase 6 — Commission */}
      {activePhase === 6 && (
        <CommissionPage />
      )}

      {/* Phase 7 — VAT */}
      {activePhase === 7 && (
        <VatPage />
      )}

      {/* Phase 1 — Costs */}
      {activePhase === 1 && (<>

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Supplier Invoices</h1>
          <p className="text-sm text-gray-500 mt-0.5">Track and manage costs — cleaning, utilities, services</p>
        </div>
        <div className="flex items-center gap-2">
          {missingDriveCount > 0 && (
            <button onClick={handleBackfillDrive} disabled={backfilling}
              title="Re-fetch missing PDFs from Gmail and upload them to Drive"
              className="px-3 py-2 text-sm font-medium text-amber-700 border border-amber-300 bg-amber-50 rounded-lg hover:bg-amber-100 disabled:opacity-50">
              {backfilling ? 'Backing up…' : `↑ Back-fill Drive (${missingDriveCount})`}
            </button>
          )}
          {(missingVatSplit.length > 0 || vatFill?.running) && (
            <button onClick={handleFillVatRates} disabled={!!vatFill?.running}
              title="Split VAT per rate (21 % / 12 %) for the invoices in the current view — from the totals, or by re-reading the PDF for mixed receipts"
              className="px-3 py-2 text-sm font-medium text-indigo-700 border border-indigo-200 bg-indigo-50 rounded-lg hover:bg-indigo-100 disabled:opacity-50">
              {vatFill?.running ? `Filling VAT rates ${vatFill.done}/${vatFill.total}…` : `Fill VAT rates (${missingVatSplit.length})`}
            </button>
          )}
          <button onClick={() => setShowWhitelistManager(true)} className="px-3 py-2 text-sm text-gray-600 border border-gray-200 rounded-lg hover:bg-gray-50">
            Whitelist
          </button>
          <button onClick={() => setShowCategoryManager(true)} className="px-3 py-2 text-sm text-gray-600 border border-gray-200 rounded-lg hover:bg-gray-50">
            Categories
          </button>
          <button onClick={() => setShowImportModal(true)}
            className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            Add Invoice
          </button>
        </div>
      </div>

      {/* Gmail connection banner */}
      <GmailConnectionBanner status={gmailStatus} onDisconnect={handleDisconnectGmail} />

      {/* Import batch progress → Completed */}
      <BatchProgressBanner progress={batchProgress} onDismiss={() => setBatchProgress(null)} />

      {/* Auto-saved notification */}
      <AutoSavedBanner entries={autoSavedEntries} onDismiss={() => setAutoSavedEntries([])} />

      {/* Drive upload failures (e.g. expired Google sign-in) */}
      <DriveFailureBanner count={driveFailures} error={driveError} onDismiss={() => { setDriveFailures(0); setDriveError(null); }} />

      {/* Already-imported invoices auto-skipped during a batch */}
      <SkippedDuplicatesBanner entries={skippedDupes} onDismiss={() => setSkippedDupes([])} />
      <SkippedDuplicatesBanner
        entries={skippedOta}
        onDismiss={() => setSkippedOta([])}
        title={`${skippedOta.length} invoice${skippedOta.length !== 1 ? 's' : ''} not imported — booked from a settlement instead (Booking.com / Airbnb: settlement report; Stripe fees: Stripe payout)`}
      />
      <SkippedDuplicatesBanner
        entries={failedDownloads}
        onDismiss={() => setFailedDownloads([])}
        title={`${failedDownloads.length} Gmail PDF${failedDownloads.length !== 1 ? 's' : ''} could not be downloaded — sync Gmail again to retry`}
      />

      {/* Fill VAT rates result */}
      {vatFill && !vatFill.running && (
        <div className="flex items-start justify-between bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 gap-3">
          <div className="text-sm text-indigo-800">
            <p>
              VAT rates filled for {vatFill.derived + vatFill.reread} of {vatFill.total} invoices
              ({vatFill.derived} from the totals, {vatFill.reread} re-read from the PDF).
            </p>
            {vatFill.manual.length > 0 && (
              <div className="mt-1 text-xs text-amber-800">
                <p className="font-medium">{vatFill.manual.length} need the split entered by hand — open each and fill &quot;VAT by rate&quot;:</p>
                <ul className="list-disc pl-4 max-h-40 overflow-y-auto">
                  {vatFill.manual.map((m) => {
                    const fixed = !!invoices.find((i) => i.id === m.id)?.vatBreakdown?.length;
                    return (
                      <li key={m.id}>
                        <button type="button" onClick={() => jumpToInvoice(m.id)}
                          title="Open this invoice"
                          className={`text-left hover:underline underline-offset-2 ${fixed ? 'text-emerald-700 line-through decoration-emerald-400' : 'hover:text-amber-950'} ${highlightId === m.id ? 'font-semibold' : ''}`}>
                          {m.label}
                        </button>
                        {fixed ? <span className="text-emerald-700"> — ✓ split entered</span> : <> — {m.reason}</>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
          <button onClick={() => setVatFill(null)} className="text-indigo-400 hover:text-indigo-600 flex-shrink-0">×</button>
        </div>
      )}

      {/* Save & Whitelist result */}
      {whitelistNotice && (
        <div className="flex items-start justify-between bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 gap-3">
          <p className="text-sm text-indigo-800">{whitelistNotice}</p>
          <button onClick={() => setWhitelistNotice(null)} className="text-indigo-400 hover:text-indigo-600 flex-shrink-0">×</button>
        </div>
      )}

      {/* Bulk Drive back-fill result */}
      {backfillMsg && (
        <div className="flex items-start justify-between bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 gap-3">
          <p className="text-sm text-indigo-800">{backfillMsg}</p>
          <button onClick={() => setBackfillMsg(null)} className="text-indigo-400 hover:text-indigo-600 flex-shrink-0">×</button>
        </div>
      )}

      {/* Summary cards */}
      {isFiltered && (
        <p className="text-xs text-indigo-600 font-medium -mb-2">
          ⚡ Filters active — dashboard reflects filtered results
        </p>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">This month</p>
          <p className="text-xl font-semibold text-gray-800">{formatCurrency(monthTotal)}</p>
          <p className="text-xs text-gray-400 mt-0.5">{monthInvoices.length} invoice{monthInvoices.length !== 1 ? 's' : ''}</p>
        </div>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">This quarter</p>
          <p className="text-xl font-semibold text-gray-800">{formatCurrency(quarterTotal)}</p>
          <p className="text-xs text-gray-400 mt-0.5">{quarterInvoices.length} invoice{quarterInvoices.length !== 1 ? 's' : ''}</p>
        </div>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">This year</p>
          <p className="text-xl font-semibold text-gray-800">{formatCurrency(yearTotal)}</p>
          <p className="text-xs text-gray-400 mt-0.5">{yearInvoices.length} invoice{yearInvoices.length !== 1 ? 's' : ''}</p>
        </div>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">Pending reconciliation</p>
          <p className="text-xl font-semibold text-amber-600">{pendingCount}</p>
          <p className="text-xs text-gray-400 mt-0.5">invoice{pendingCount !== 1 ? 's' : ''} to match</p>
        </div>
      </div>

      {/* Category breakdown */}
      {categoryPieData.length > 0 && (
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">
            Spend by category{isFiltered ? ' · filtered' : ''}
          </p>
          <div className="flex flex-col sm:flex-row gap-4 items-center">
            <div className="w-full sm:w-64 h-48 flex-shrink-0">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={categoryPieData} dataKey="value" nameKey="name"
                    cx="50%" cy="50%" innerRadius="55%" outerRadius="80%"
                    paddingAngle={2}>
                    {categoryPieData.map((entry) => (
                      <Cell key={entry.name} fill={entry.color} stroke={textColorFor(entry.color)} strokeWidth={0.5} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(v) => typeof v === 'number' ? formatCurrency(v) : v} />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-y-2 gap-x-6 w-full">
              {(() => {
              const pieTotal = categoryPieData.reduce((s, d) => s + d.value, 0);
              return categoryPieData.map((entry) => {
                const pct = pieTotal > 0 ? Math.round((entry.value / pieTotal) * 100) : 0;
                return (
                  <div key={entry.name} className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: entry.color }} />
                    <span className="text-sm text-gray-700 flex-1 truncate">{entry.name}</span>
                    <span className="text-sm font-medium text-gray-800 whitespace-nowrap">{formatCurrency(entry.value)}</span>
                    <span className="text-xs text-gray-400 w-8 text-right">{pct}%</span>
                  </div>
                );
              });
            })()}
            </div>
          </div>
        </div>
      )}

      {/* Period presets */}
      {(() => {
        type PeriodPreset = 'all' | 'this_month' | 'last_month' | 'this_quarter' | 'this_year';
        const PERIOD_PRESETS: { value: PeriodPreset; label: string }[] = [
          { value: 'all',          label: 'All time' },
          { value: 'this_month',   label: 'This month' },
          { value: 'last_month',   label: 'Last month' },
          { value: 'this_quarter', label: 'This quarter' },
          { value: 'this_year',    label: 'This year' },
        ];
        function applyPreset(p: PeriodPreset) {
          if (p === 'all') { setFilters((f) => ({ ...f, dateFrom: '', dateTo: '' })); return; }
          const n = new Date(); const y = n.getFullYear(); const m = n.getMonth();
          const pad = (v: number) => String(v).padStart(2, '0');
          if (p === 'this_month')   { setFilters((f) => ({ ...f, dateFrom: `${y}-${pad(m+1)}-01`, dateTo: `${y}-${pad(m+1)}-31` })); }
          if (p === 'last_month')   { const lm = m === 0 ? 11 : m-1; const ly = m === 0 ? y-1 : y; setFilters((f) => ({ ...f, dateFrom: `${ly}-${pad(lm+1)}-01`, dateTo: `${ly}-${pad(lm+1)}-31` })); }
          if (p === 'this_quarter') { const q = Math.floor(m/3); setFilters((f) => ({ ...f, dateFrom: `${y}-${pad(q*3+1)}-01`, dateTo: `${y}-${pad(q*3+3)}-31` })); }
          if (p === 'this_year')    { setFilters((f) => ({ ...f, dateFrom: `${y}-01-01`, dateTo: `${y}-12-31` })); }
        }
        const activePreset = (): PeriodPreset => {
          if (!filters.dateFrom && !filters.dateTo) return 'all';
          const n = new Date(); const y = n.getFullYear(); const m = n.getMonth();
          const pad = (v: number) => String(v).padStart(2, '0');
          if (filters.dateFrom === `${y}-${pad(m+1)}-01`) return 'this_month';
          const lm = m === 0 ? 11 : m-1; const ly = m === 0 ? y-1 : y;
          if (filters.dateFrom === `${ly}-${pad(lm+1)}-01`) return 'last_month';
          const q = Math.floor(m/3);
          if (filters.dateFrom === `${y}-${pad(q*3+1)}-01`) return 'this_quarter';
          if (filters.dateFrom === `${y}-01-01`) return 'this_year';
          return 'all';
        };
        const active = activePreset();
        return (
          <div className="flex gap-1 p-1 bg-gray-100 rounded-xl w-fit">
            {PERIOD_PRESETS.map((p) => (
              <button key={p.value} onClick={() => applyPreset(p.value)}
                className={`px-3 py-1.5 rounded-lg text-sm transition-colors whitespace-nowrap ${active === p.value ? 'bg-white shadow-sm text-gray-900 font-medium' : 'text-gray-500 hover:text-gray-700'}`}>
                {p.label}
              </button>
            ))}
          </div>
        );
      })()}

      {/* Filters */}
      <div className="bg-white border border-gray-100 rounded-xl p-4">
        <div className="flex flex-wrap gap-3">
          <input type="text" placeholder="Search supplier, invoice #…" value={filters.search}
            onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm flex-1 min-w-40 focus:outline-none focus:ring-1 focus:ring-indigo-400"
          />
          <select value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value as typeof filters.status }))}
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-indigo-400"
          >
            <option value="all">All statuses</option>
            <option value="review_needed">⚑ Review needed</option>
            <option value="pending">Pending</option>
            <option value="reconciled">Reconciled</option>
          </select>
          <select value={filters.docType} onChange={(e) => setFilters((f) => ({ ...f, docType: e.target.value as typeof filters.docType }))}
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-indigo-400"
          >
            <option value="all">All documents</option>
            <option value="credit_notes">Credit notes only</option>
          </select>
          <select value={filters.category} onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value }))}
            className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm bg-white focus:outline-none focus:ring-1 focus:ring-indigo-400"
          >
            <option value="all">All categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>{c.label}</option>
            ))}
          </select>
          <div className="flex items-center gap-1.5">
            <input type="date" value={filters.dateFrom} onChange={(e) => setFilters((f) => ({ ...f, dateFrom: e.target.value }))}
              className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400" />
            <span className="text-gray-400 text-sm">–</span>
            <input type="date" value={filters.dateTo} onChange={(e) => setFilters((f) => ({ ...f, dateTo: e.target.value }))}
              className="border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-400" />
          </div>
          {(filters.status !== 'all' || filters.category !== 'all' || filters.docType !== 'all' || filters.search || filters.dateFrom || filters.dateTo) && (
            <button onClick={() => setFilters({ status: 'all', category: 'all', docType: 'all', search: '', dateFrom: '', dateTo: '' })}
              className="text-xs text-gray-400 hover:text-gray-600 px-2">
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* Invoice list */}
      <div className="bg-white border border-gray-100 rounded-xl overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <div className="w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          </div>
        ) : (
          <SupplierInvoiceList invoices={filteredInvoices} onEdit={handleEdit} onDelete={handleDelete} onReuploadDrive={handleReuploadDrive}
            knownSupplierInvoiceIds={knownSupplierInvoiceIds} highlightId={highlightId} />
        )}
      </div>

      </>)}

      {/* Modals / Drawers */}
      {showCategoryManager && <CategoryManager onClose={() => setShowCategoryManager(false)} />}
      {showWhitelistManager && (
        <WhitelistManager
          onClose={() => { setShowWhitelistManager(false); loadWhitelist(); }}
        />
      )}

      {showImportModal && (
        <InvoiceImportModal
          onProcessBatch={handleProcessBatch}
          onFileSelected={handleFileSelected}
          onManual={handleManualEntry}
          onClose={() => setShowImportModal(false)}
        />
      )}

      {extracting && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/20">
          <div className="bg-white rounded-xl shadow-lg px-8 py-6 flex flex-col items-center gap-3">
            <div className="w-8 h-8 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
            <p className="text-sm font-medium text-gray-700">
              {batchProgress && batchProgress.total > 1
                ? `Processing invoice ${Math.min(batchProgress.done + 1, batchProgress.total)} of ${batchProgress.total}…`
                : 'Extracting with Claude…'}
            </p>
            {batchProgress && batchProgress.total > 1 && (
              <div className="w-48 h-1.5 rounded-full bg-gray-100 overflow-hidden">
                <div
                  className="h-full rounded-full bg-indigo-500 transition-all"
                  style={{ width: `${Math.round((batchProgress.done / batchProgress.total) * 100)}%` }}
                />
              </div>
            )}
            {queueRunning && (
              <button
                onClick={() => { abortQueueRef.current = true; }}
                className="text-xs text-red-500 hover:text-red-700 underline mt-1"
              >
                Stop after current file
              </button>
            )}
          </div>
        </div>
      )}

      {drawerState && (
        <InvoiceReviewDrawer
          extracted={drawerState.extracted}
          file={drawerState.file}
          existing={drawerState.existing}
          sourceType={drawerState.sourceType}
          gmailMessageId={drawerState.gmailMessageId}
          icloudFileName={drawerState.icloudFileName}
          driveSourceFileId={drawerState.driveSourceFileId}
          extractionFailed={drawerState.extractionFailed}
          duplicateOf={drawerState.duplicateOf}
          autoSaveBlockers={drawerState.autoSaveBlockers}
          invoices={invoices}
          onSave={handleSave}
          onSaveAndWhitelist={drawerState.existing ? undefined : handleSaveAndWhitelist}
          onClose={handleDrawerClose}
          onDismissSource={drawerState.gmail ? handleDrawerDismiss : undefined}
          onDriveError={setDriveError}
          queueRemaining={queue.length}
          batchPosition={drawerState.fromQueue && batchProgress && batchProgress.total > 1
            ? { current: Math.min(batchProgress.done + 1, batchProgress.total), total: batchProgress.total }
            : undefined}
        />
      )}
    </div>
  );
}
