import { describe, expect, it } from 'vitest';
import {
  extractLinks,
  invoiceLinkCandidates,
  isFetchableUrl,
  linkedPdfFileName,
  looksLikePdfUrl,
  pdfAttachmentParts,
  pdfFileNameFrom,
  pdfLinksInHtml,
  platformPdfUrl,
} from './gmailInvoice';

describe('platformPdfUrl', () => {
  it('turns a Fakturoid public invoice page into its PDF link', () => {
    // Same shape as a real supplier's Fakturoid link (2 Dec 2026: page = HTML, + ".pdf" = the PDF)
    expect(platformPdfUrl('https://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20260901'))
      .toBe('https://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20260901.pdf');
  });
  it('leaves Fakturoid links that already are PDFs or other pages alone', () => {
    expect(platformPdfUrl('https://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20260901.pdf')).toBeNull();
    expect(platformPdfUrl('https://app.fakturoid.cz/examplesupplier/invoices')).toBeNull();
  });
  it('turns a Stripe hosted invoice page into its PDF link', () => {
    expect(platformPdfUrl('https://invoice.stripe.com/i/acct_1Abc/live_YWNjdF8xQ?s=em'))
      .toBe('https://pay.stripe.com/invoice/acct_1Abc/live_YWNjdF8xQ/pdf');
  });
});

describe('looksLikePdfUrl', () => {
  it('accepts .pdf, Stripe /pdf and pdf/download query values', () => {
    expect(looksLikePdfUrl('https://x.cz/faktura.pdf')).toBe(true);
    expect(looksLikePdfUrl('https://pay.stripe.com/invoice/acct_1/live_2/pdf?s=em')).toBe(true);
    expect(looksLikePdfUrl('https://portal.cz/doc?format=pdf')).toBe(true);
    expect(looksLikePdfUrl('https://portal.cz/doc?action=download&id=3')).toBe(true);
    expect(looksLikePdfUrl('https://portal.cz/faktura/123')).toBe(false);
  });
});

describe('extractLinks', () => {
  it('reads anchors with their text and decodes &amp; in hrefs', () => {
    const html = '<p>Hi</p><a class="b" href="https://portal.cz/doc?id=1&amp;format=pdf">Stáhnout <b>fakturu</b></a>';
    expect(extractLinks(html)).toEqual([{ url: 'https://portal.cz/doc?id=1&format=pdf', text: 'Stáhnout fakturu' }]);
  });
  it('reads bare URLs from plain-text mails', () => {
    const text = 'vystavil jsem pro Vás fakturu\nhttps://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20260901\n\nDíky!';
    expect(extractLinks(text).map((l) => l.url)).toEqual(['https://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20260901']);
  });
});

describe('invoiceLinkCandidates', () => {
  it('tries the Fakturoid PDF first (the old scan skipped this email as "no download link")', () => {
    const links = extractLinks('Hezký den, https://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20261101 Díky!');
    expect(invoiceLinkCandidates(links)[0]).toBe('https://app.fakturoid.cz/examplesupplier/p/AbCdEf1234/20261101.pdf');
  });
  it('ranks a Stripe invoice PDF above the receipt PDF', () => {
    const links = extractLinks(
      '<a href="https://pay.stripe.com/receipts/invoices/CAcQ/pdf?s=em">Download receipt</a>' +
      '<a href="https://pay.stripe.com/invoice/acct_1/live_2/pdf?s=em">Download invoice</a>',
    );
    expect(invoiceLinkCandidates(links)).toEqual([
      'https://pay.stripe.com/invoice/acct_1/live_2/pdf?s=em',
      'https://pay.stripe.com/receipts/invoices/CAcQ/pdf?s=em',
    ]);
  });
  it('never fetches unsubscribe / social / image links or private hosts', () => {
    const links = extractLinks(
      '<a href="https://shop.cz/unsubscribe?u=1">Odhlásit</a>' +
      '<a href="https://shop.cz/invoice-logo.png">x</a>' +
      '<a href="https://facebook.com/shop">Faktura</a>' +
      '<a href="http://127.0.0.1/faktura.pdf">pdf</a>' +
      '<a href="https://shop.cz/blog">Blog</a>',
    );
    expect(invoiceLinkCandidates(links)).toEqual([]);
  });
  it('keeps invoice-looking pages as a fallback (their page may link the PDF)', () => {
    const links = extractLinks('<a href="https://portal.cz/doklady/123">Zobrazit fakturu</a>');
    expect(invoiceLinkCandidates(links)).toEqual(['https://portal.cz/doklady/123']);
  });
});

describe('pdfLinksInHtml', () => {
  it('finds a relative PDF link on a portal page', () => {
    const html = '<a href="/help">Help</a><a href="/doc/123/download?format=pdf">Stáhnout PDF</a>';
    expect(pdfLinksInHtml(html, 'https://portal.cz/doc/123')).toEqual(['https://portal.cz/doc/123/download?format=pdf']);
  });
});

describe('isFetchableUrl', () => {
  it('blocks local and IP hosts', () => {
    expect(isFetchableUrl('https://app.fakturoid.cz/x')).toBe(true);
    expect(isFetchableUrl('http://localhost:3000/x.pdf')).toBe(false);
    expect(isFetchableUrl('http://169.254.169.254/latest')).toBe(false);
    expect(isFetchableUrl('ftp://x.cz/a.pdf')).toBe(false);
  });
});

describe('pdfFileNameFrom / linkedPdfFileName', () => {
  it('prefers Content-Disposition, then the URL', () => {
    expect(pdfFileNameFrom('inline; filename="examplesupplier-20260901.pdf"; filename*=UTF-8\'\'examplesupplier-20260901.pdf', 'https://x/y'))
      .toBe('examplesupplier-20260901.pdf');
    expect(pdfFileNameFrom(null, 'https://x.cz/docs/F-1.pdf?sig=1')).toBe('F-1.pdf');
    expect(pdfFileNameFrom(null, 'https://pay.stripe.com/invoice/a/b/pdf')).toBeNull();
    expect(linkedPdfFileName(null, 'abc')).toBe('invoice-abc.pdf');
  });
});

describe('pdfAttachmentParts', () => {
  it('finds nested PDFs (forwarded mails) once per file name', () => {
    const payload = {
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: 'aGk' } },
        { mimeType: 'application/pdf', filename: 'Faktura 1.pdf', body: { attachmentId: 'A1', size: 100 } },
        {
          mimeType: 'message/rfc822',
          parts: [
            { mimeType: 'application/octet-stream', filename: 'VOP.PDF', body: { attachmentId: 'A2', size: 50 } },
            { mimeType: 'application/pdf', filename: 'Faktura 1.pdf', body: { attachmentId: 'A3', size: 100 } },
            { mimeType: 'image/png', filename: 'logo.png', body: { attachmentId: 'A4' } },
          ],
        },
      ],
    };
    expect(pdfAttachmentParts(payload).map((p) => [p.fileName, p.attachmentId])).toEqual([
      ['Faktura 1.pdf', 'A1'],
      ['VOP.PDF', 'A2'],
    ]);
  });
});
