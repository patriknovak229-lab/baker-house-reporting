/**
 * Browser helpers for the Gmail invoice scan: download one item's PDF and
 * record item outcomes (see types/gmailScan.ts).
 */
import type { GmailOutcomeEntry } from '@/types/gmailScan';

/** Download the PDF of one scan item as a File for the import queue */
export async function fetchGmailPdf(item: { messageId: string; itemKey: string; fileName: string }): Promise<File> {
  const res = await fetch('/api/supplier-invoices/gmail-scan/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: item.messageId, itemKey: item.itemKey }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(err.error ?? `Download failed (${res.status})`);
  }
  const blob = await res.blob();
  return new File([blob], item.fileName, { type: 'application/pdf' });
}

/** Record outcomes; resolves false on failure (the items are then simply offered again) */
export async function recordGmailOutcomes(entries: GmailOutcomeEntry[]): Promise<boolean> {
  if (entries.length === 0) return true;
  try {
    const res = await fetch('/api/supplier-invoices/gmail-scan/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
