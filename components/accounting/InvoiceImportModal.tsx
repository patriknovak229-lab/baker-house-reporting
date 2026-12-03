'use client';
import { useState, useRef } from 'react';
import type { SupplierInvoiceSource } from '@/types/supplierInvoice';
import {
  GMAIL_SCAN_DEFAULT_SINCE,
  GMAIL_WHOLE_MESSAGE,
  type GmailRuleSkipped,
  type GmailScanItem,
  type GmailScanResponse,
  type GmailScanSkipped,
  type GmailSkipReason,
} from '@/types/gmailScan';
import { fetchGmailPdf, recordGmailOutcomes } from '@/utils/gmailScanClient';

/** One file for the import queue — either in hand, or downloaded when the queue reaches it (Gmail) */
export interface ImportQueueItem {
  file?: File;
  load?: () => Promise<File>;
  /** Gmail scan item — its outcome is recorded so the scan never offers it again */
  gmail?: { messageId: string; itemKey: string; subject: string; from: string; fileName: string };
  gmailMessageId?: string;
  icloudFileName?: string;
  driveSourceFileId?: string;
  sourceType?: SupplierInvoiceSource;
}

const SKIP_REASON_LABEL: Record<GmailSkipReason, string> = {
  login: 'Download link needs a login',
  expired: 'Download link has expired',
  unreachable: 'Download link did not respond',
  not_pdf: 'Download link did not return a PDF',
  no_pdf: 'No PDF attached and no download link',
};

const gmailKey = (item: { messageId: string; itemKey: string }) => `${item.messageId}|${item.itemKey}`;

interface DriveFile {
  fileName: string;
  fileSize: number;
  mimeType: string;
  driveFileId: string;
  data: string; // base64url
}

interface Props {
  onProcessBatch: (items: ImportQueueItem[]) => void;
  onFileSelected: (file: File, sourceType: SupplierInvoiceSource) => void;
  onManual: () => void;
  onClose: () => void;
}

type ActiveTab = 'upload' | 'gmail' | 'drive';

/** Best-effort MIME type from a filename extension (used when none is supplied) */
function mimeFromName(name: string): string {
  switch (name.split('.').pop()?.toLowerCase()) {
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'png':  return 'image/png';
    case 'heic': return 'image/heic';
    case 'heif': return 'image/heif';
    case 'webp': return 'image/webp';
    case 'pdf':  return 'application/pdf';
    default:     return 'application/pdf';
  }
}

function base64UrlToFile(data: string, name: string, mimeType?: string): File {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // Use the real MIME (Gmail attachments are PDFs; iCloud files carry their own type).
  // A wrong type here breaks downstream: extract would send an image to Claude as a PDF.
  return new File([bytes], name, { type: mimeType || mimeFromName(name) });
}

export default function InvoiceImportModal({ onProcessBatch, onFileSelected, onManual, onClose }: Props) {
  const [tab, setTab] = useState<ActiveTab>('upload');
  const [dragging, setDragging] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gmailItems, setGmailItems] = useState<GmailScanItem[]>([]);
  const [gmailSkipped, setGmailSkipped] = useState<GmailScanSkipped[]>([]);
  const [gmailNotScanned, setGmailNotScanned] = useState(0);
  const [gmailRuleSkipped, setGmailRuleSkipped] = useState<GmailRuleSkipped[]>([]);
  const [gmailAccount, setGmailAccount] = useState<string | null>(null);
  const [gmailSince, setGmailSince] = useState(GMAIL_SCAN_DEFAULT_SINCE);
  const [gmailScanned, setGmailScanned] = useState(false);
  const [dismissing, setDismissing] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadSourceType, setUploadSourceType] = useState<'upload' | 'portal'>('upload');
  const [driveFiles, setDriveFiles] = useState<DriveFile[]>([]);
  const [driveSelected, setDriveSelected] = useState<Set<string>>(new Set());
  const fileInputRef = useRef<HTMLInputElement>(null);

  function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    const valid = Array.from(files).filter((f) => {
      if (f.type === 'application/pdf' || f.type.startsWith('image/')) return true;
      // iOS/mobile Safari sends HEIC files with an empty MIME type — allow by extension
      const ext = f.name.split('.').pop()?.toLowerCase();
      return ext === 'heic' || ext === 'heif';
    });
    if (valid.length === 0) {
      setError('Only PDF or image files are supported.');
      return;
    }
    setError(null);
    if (valid.length === 1) {
      // Single file — go directly to extraction drawer
      onFileSelected(valid[0], uploadSourceType);
    } else {
      // Multiple files — show queue preview
      setUploadFiles((prev) => {
        const existingNames = new Set(prev.map((f) => f.name));
        return [...prev, ...valid.filter((f) => !existingNames.has(f.name))];
      });
    }
  }

  function removeUploadFile(name: string) {
    setUploadFiles((prev) => prev.filter((f) => f.name !== name));
  }

  function handleProcessUploadFiles() {
    onProcessBatch(uploadFiles.map((file) => ({ file, sourceType: uploadSourceType })));
  }

  async function handleGmailScan() {
    setScanning(true);
    setError(null);
    setGmailItems([]);
    setGmailSkipped([]);
    setGmailNotScanned(0);
    setGmailRuleSkipped([]);
    setGmailScanned(false);
    setSelected(new Set());
    try {
      const res = await fetch('/api/supplier-invoices/gmail-scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ since: gmailSince }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(err.error ?? 'Gmail scan failed');
      }
      const data = await res.json() as GmailScanResponse;
      setGmailItems(data.items);
      setGmailSkipped(data.skipped);
      setGmailNotScanned(data.notScanned);
      setGmailRuleSkipped(data.ruleSkipped);
      setGmailAccount(data.account ?? null);
      setGmailScanned(true);
      // Auto-select all by default
      setSelected(new Set(data.items.map(gmailKey)));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gmail scan failed.');
    } finally {
      setScanning(false);
    }
  }

  /** Never offer these Gmail items again (not an invoice, already uploaded by hand, …) */
  async function dismissGmail(entries: Array<{ messageId: string; itemKey: string; subject: string; from: string }>) {
    const keys = entries.map(gmailKey);
    setDismissing((prev) => new Set([...prev, ...keys]));
    const ok = await recordGmailOutcomes(entries.map((e) => ({
      messageId: e.messageId, itemKey: e.itemKey, outcome: 'dismissed' as const, subject: e.subject, from: e.from,
    })));
    setDismissing((prev) => { const next = new Set(prev); keys.forEach((k) => next.delete(k)); return next; });
    if (!ok) { setError('Could not dismiss — try again.'); return; }
    const gone = new Set(keys);
    setGmailItems((prev) => prev.filter((i) => !gone.has(gmailKey(i))));
    setGmailSkipped((prev) => prev.filter((m) => !gone.has(gmailKey({ messageId: m.messageId, itemKey: GMAIL_WHOLE_MESSAGE }))));
    setSelected((prev) => new Set([...prev].filter((k) => !gone.has(k))));
  }

  function dismissAllSkipped() {
    if (!confirm(`Stop offering these ${gmailSkipped.length} emails? Do this once their invoices are uploaded (or they are not invoices).`)) return;
    dismissGmail(gmailSkipped.map((m) => ({ messageId: m.messageId, itemKey: GMAIL_WHOLE_MESSAGE, subject: m.subject, from: m.from })));
  }

  function toggleItem(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  }

  function toggleAll() {
    if (selected.size === gmailItems.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(gmailItems.map(gmailKey)));
    }
  }

  function handleProcessSelected() {
    const items: ImportQueueItem[] = gmailItems
      .filter((a) => selected.has(gmailKey(a)))
      .map((a) => ({
        // Downloaded when the queue reaches it — the scan itself carries no PDF bytes
        load: () => fetchGmailPdf(a),
        gmail: { messageId: a.messageId, itemKey: a.itemKey, subject: a.subject, from: a.from, fileName: a.fileName },
        gmailMessageId: a.messageId,
        sourceType: a.sourceType as SupplierInvoiceSource,
      }));
    onProcessBatch(items);
  }

  async function handleDriveScan() {
    setScanning(true);
    setError(null);
    setDriveFiles([]);
    setDriveSelected(new Set());
    try {
      const res = await fetch('/api/supplier-invoices/drive-scan', { method: 'POST' });
      if (!res.ok) {
        const err = await res.json() as { error?: string };
        throw new Error(err.error ?? 'Drive scan failed');
      }
      const data = await res.json() as { files: DriveFile[] };
      setDriveFiles(data.files);
      setDriveSelected(new Set(data.files.map((f) => f.driveFileId)));
      if (data.files.length === 0) {
        setError('No new files found in the Faktury Přijaté folder.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Drive scan failed.');
    } finally {
      setScanning(false);
    }
  }

  function toggleDriveItem(driveFileId: string) {
    setDriveSelected((prev) => {
      const next = new Set(prev);
      next.has(driveFileId) ? next.delete(driveFileId) : next.add(driveFileId);
      return next;
    });
  }

  function toggleAllDrive() {
    if (driveSelected.size === driveFiles.length) {
      setDriveSelected(new Set());
    } else {
      setDriveSelected(new Set(driveFiles.map((f) => f.driveFileId)));
    }
  }

  function handleProcessDriveFiles() {
    const items = driveFiles
      .filter((f) => driveSelected.has(f.driveFileId))
      .map((f) => {
        const file = base64UrlToFile(f.data, f.fileName, f.mimeType);
        return { file, sourceType: 'drive' as SupplierInvoiceSource, driveSourceFileId: f.driveFileId };
      });
    onProcessBatch(items);
  }

  const allSelected = gmailItems.length > 0 && selected.size === gmailItems.length;
  const gmailNothingNew = gmailScanned && gmailItems.length === 0 && gmailSkipped.length === 0;
  const allDriveSelected = driveFiles.length > 0 && driveSelected.size === driveFiles.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div className="relative bg-white rounded-xl shadow-xl w-full max-w-lg mx-4 flex flex-col max-h-[90vh] overflow-hidden">

        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 flex-shrink-0">
          <h2 className="text-base font-semibold text-gray-800">Add Invoice</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-gray-100 flex-shrink-0">
          {(['upload', 'gmail', 'drive'] as const).map((t) => (
            <button
              key={t}
              onClick={() => { setTab(t); setError(null); setGmailItems([]); setGmailScanned(false); setSelected(new Set()); setDriveFiles([]); setDriveSelected(new Set()); }}
              className={`flex-1 py-2.5 text-sm font-medium transition-colors ${
                tab === t ? 'text-indigo-600 border-b-2 border-indigo-600' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              {t === 'upload' ? 'Upload File' : t === 'gmail' ? 'Scan Gmail' : 'Drive Folder'}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {error && (
            <div className="mb-4 bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-700">
              {error}
            </div>
          )}

          {/* ── Upload tab ── */}
          {tab === 'upload' && (
            <div className="space-y-3">
              {/* Source type toggle */}
              <div className="flex rounded-lg border border-gray-200 overflow-hidden">
                <button
                  onClick={() => setUploadSourceType('upload')}
                  className={`flex-1 py-1.5 text-xs font-medium transition-colors ${
                    uploadSourceType === 'upload'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-500 hover:bg-gray-50'
                  }`}
                >
                  📷 Photo receipt
                </button>
                <button
                  onClick={() => setUploadSourceType('portal')}
                  className={`flex-1 py-1.5 text-xs font-medium transition-colors border-l border-gray-200 ${
                    uploadSourceType === 'portal'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-500 hover:bg-gray-50'
                  }`}
                >
                  🌐 Portal download
                </button>
              </div>

              <div
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => { e.preventDefault(); setDragging(false); handleFiles(e.dataTransfer.files); }}
                onClick={() => fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl flex flex-col items-center justify-center py-10 cursor-pointer transition-colors ${
                  dragging ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 hover:border-indigo-300 hover:bg-gray-50'
                }`}
              >
                <div className="w-12 h-12 rounded-full bg-gray-100 flex items-center justify-center mb-3">
                  <svg className="w-6 h-6 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                  </svg>
                </div>
                <p className="text-sm font-medium text-gray-700">
                  {uploadSourceType === 'portal' ? 'Drop portal PDF here' : 'Drop PDFs or photos here'}
                </p>
                <p className="text-xs text-gray-400 mt-1">or click to browse · multiple files supported</p>
                <p className="text-xs text-gray-400">
                  {uploadSourceType === 'portal' ? 'PDF' : 'PDF, JPG, PNG, HEIC'}
                </p>
              </div>

              {/* Multi-file queue preview */}
              {uploadFiles.length > 0 && (
                <div className="space-y-1.5">
                  {uploadFiles.map((f) => (
                    <div key={f.name} className="flex items-center justify-between bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                      <div className="min-w-0">
                        <p className="text-sm text-gray-800 truncate">{f.name}</p>
                        <p className="text-xs text-gray-400">{Math.round(f.size / 1024)} KB</p>
                      </div>
                      <button onClick={() => removeUploadFile(f.name)} className="text-gray-300 hover:text-red-500 ml-2 flex-shrink-0">×</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <input ref={fileInputRef} type="file" accept=".pdf,image/*,.heic,.heif" multiple className="hidden" onChange={(e) => handleFiles(e.target.files)} />

          {/* ── Drive tab ── */}
          {tab === 'drive' && (
            <div className="space-y-4">
              <p className="text-xs text-gray-500">
                Scans the <span className="font-medium">Faktury Přijaté</span> Drive folder for invoices you (or your phone) dropped in, skipping anything already imported.
              </p>
              <button
                onClick={handleDriveScan}
                disabled={scanning}
                className="w-full py-2.5 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {scanning ? (
                  <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Scanning…</>
                ) : 'Scan Drive Folder'}
              </button>

              {driveFiles.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={allDriveSelected}
                        onChange={toggleAllDrive}
                        className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-400"
                      />
                      <span className="text-xs font-medium text-gray-600">
                        {driveSelected.size} of {driveFiles.length} selected
                      </span>
                    </label>
                    <button onClick={toggleAllDrive} className="text-xs text-indigo-600 hover:underline">
                      {allDriveSelected ? 'Deselect all' : 'Select all'}
                    </button>
                  </div>

                  <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                    {driveFiles.map((f) => (
                      <label
                        key={f.driveFileId}
                        className={`flex items-start gap-3 border rounded-lg px-3 py-2.5 cursor-pointer transition-colors ${
                          driveSelected.has(f.driveFileId)
                            ? 'border-indigo-300 bg-indigo-50'
                            : 'border-gray-200 hover:border-gray-300'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={driveSelected.has(f.driveFileId)}
                          onChange={() => toggleDriveItem(f.driveFileId)}
                          className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-400 flex-shrink-0"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="font-medium text-sm text-gray-800 truncate">{f.fileName}</p>
                          <p className="text-xs text-gray-400">{Math.round(f.fileSize / 1024)} KB · {f.mimeType}</p>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ── Gmail tab ── */}
          {tab === 'gmail' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-2 text-xs text-gray-600 whitespace-nowrap">
                  Emails since
                  <input
                    type="date"
                    value={gmailSince}
                    onChange={(e) => setGmailSince(e.target.value || GMAIL_SCAN_DEFAULT_SINCE)}
                    className="border border-gray-200 rounded-md px-2 py-1.5 text-xs text-gray-800 focus:outline-none focus:ring-1 focus:ring-indigo-400"
                  />
                </label>
                <button
                  onClick={handleGmailScan}
                  disabled={scanning}
                  className="flex-1 py-2.5 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {scanning ? (
                    <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Scanning…</>
                  ) : 'Sync Gmail Label'}
                </button>
              </div>
              <p className="text-xs text-gray-400 -mt-2">
                Each email is offered once: imported, duplicate, skipped or dismissed emails don&apos;t come back.
              </p>

              {gmailNothingNew && (
                <p className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                  No new invoices in your Gmail label since {gmailSince}.
                </p>
              )}

              {gmailItems.length > 0 && (
                <div className="space-y-2">
                  {/* Select all row */}
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={toggleAll}
                        className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-400"
                      />
                      <span className="text-xs font-medium text-gray-600">
                        {selected.size} of {gmailItems.length} selected
                      </span>
                    </label>
                    <button onClick={toggleAll} className="text-xs text-indigo-600 hover:underline">
                      {allSelected ? 'Deselect all' : 'Select all'}
                    </button>
                  </div>

                  {/* Item list */}
                  <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                    {gmailItems.map((att) => {
                      const key = gmailKey(att);
                      return (
                        <label
                          key={key}
                          className={`flex items-start gap-3 border rounded-lg px-3 py-2.5 cursor-pointer transition-colors ${
                            selected.has(key)
                              ? 'border-indigo-300 bg-indigo-50'
                              : 'border-gray-200 hover:border-gray-300'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={selected.has(key)}
                            onChange={() => toggleItem(key)}
                            className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-400 flex-shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-sm text-gray-800 truncate">{att.fileName}</span>
                              {att.sourceType === 'portal' && (
                                <span className="flex-shrink-0 text-[10px] font-medium text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded-full">link</span>
                              )}
                              {att.viaThread && (
                                <span
                                  title="This message has no Faktury label itself — it was found in the conversation of a labelled email"
                                  className="flex-shrink-0 text-[10px] font-medium text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded-full"
                                >
                                  in conversation
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-gray-600 truncate">{att.subject}</div>
                            {att.viaThread && (
                              <div className="text-[11px] text-amber-700 truncate">Found via: {att.viaThread.subject}</div>
                            )}
                            <div className="text-xs text-gray-500 truncate">{att.from}</div>
                            <div className="text-xs text-gray-400">{att.date} · {Math.round(att.size / 1024)} KB</div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); dismissGmail([att]); }}
                            disabled={dismissing.has(key)}
                            title="Not an invoice — don't offer it again"
                            className="flex-shrink-0 text-[11px] text-gray-400 hover:text-red-600 disabled:opacity-50"
                          >
                            {dismissing.has(key) ? '…' : 'Dismiss'}
                          </button>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {gmailNotScanned > 0 && (
                <p className="text-xs text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-lg px-3 py-2">
                  {gmailNotScanned} more email{gmailNotScanned !== 1 ? 's' : ''} waiting — process these, then sync again.
                </p>
              )}

              {gmailRuleSkipped.map((r) => (
                <p key={r.ruleId} className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                  {r.count} new {r.label} email{r.count !== 1 ? 's' : ''} not scanned — {r.note}
                </p>
              ))}

              {gmailSkipped.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5 text-xs text-amber-900 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-semibold">
                      {gmailSkipped.length} email{gmailSkipped.length !== 1 ? 's' : ''} had no readable invoice — not imported
                    </p>
                    <button onClick={dismissAllSkipped} className="text-amber-700 hover:text-red-600 underline whitespace-nowrap">
                      Dismiss all
                    </button>
                  </div>
                  <p className="text-amber-800">
                    Download the invoice from the supplier and upload it, then click Dismiss so the email stops showing up here.
                  </p>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                    {gmailSkipped.map((m) => {
                      const key = gmailKey({ messageId: m.messageId, itemKey: GMAIL_WHOLE_MESSAGE });
                      return (
                        <div key={m.messageId} className="flex items-start gap-2 bg-white border border-amber-100 rounded-md px-2.5 py-1.5">
                          <a
                            href={`https://mail.google.com/mail/${gmailAccount ? `?authuser=${encodeURIComponent(gmailAccount)}` : ''}#all/${m.messageId}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="min-w-0 flex-1 hover:underline"
                          >
                            <span className="font-medium text-gray-800 block truncate">{m.subject}</span>
                            <span className="text-gray-500 block truncate">{m.from} · {m.date}</span>
                            <span className="text-amber-700">{SKIP_REASON_LABEL[m.reason]} · open in Gmail ↗</span>
                          </a>
                          <button
                            onClick={() => dismissGmail([{ messageId: m.messageId, itemKey: GMAIL_WHOLE_MESSAGE, subject: m.subject, from: m.from }])}
                            disabled={dismissing.has(key)}
                            className="flex-shrink-0 text-[11px] text-amber-700 hover:text-red-600 disabled:opacity-50"
                          >
                            {dismissing.has(key) ? '…' : 'Dismiss'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between flex-shrink-0">
          <button onClick={onManual} className="text-sm text-gray-500 hover:text-indigo-600">
            Enter manually
          </button>
          <div className="flex items-center gap-3">
            <button onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700">
              Cancel
            </button>
            {tab === 'upload' && uploadFiles.length > 0 && (
              <button
                onClick={handleProcessUploadFiles}
                className="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700"
              >
                Process {uploadFiles.length} file{uploadFiles.length !== 1 ? 's' : ''}
              </button>
            )}
            {tab === 'gmail' && selected.size > 0 && (
              <button
                onClick={handleProcessSelected}
                className="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700"
              >
                Process {selected.size} invoice{selected.size !== 1 ? 's' : ''}
              </button>
            )}
            {tab === 'drive' && driveSelected.size > 0 && (
              <button
                onClick={handleProcessDriveFiles}
                className="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700"
              >
                Process {driveSelected.size} file{driveSelected.size !== 1 ? 's' : ''}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
