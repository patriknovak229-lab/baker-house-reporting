/**
 * The "Baker House search check" bookmarklet — client-safe.
 *
 * WHY A BOOKMARKLET: Booking.com answers an automated browser on its SEARCH
 * page with a bot challenge (HTTP 202 → bounce to the city landing page; seen
 * from the Mac parity runner on 2026-12-28), so the runner cannot read search
 * results and we do not try to get around that. The operator's own browser
 * gets the page normally; this script, run from a bookmark on a results page
 * they have open, reads what is on screen.
 *
 * WHAT IT DOES, in the page:
 *   1. Loads every result (scrolls, clicks "Load more results" until the count
 *      stops growing or reaches Booking's "N properties found").
 *   2. Reads each property card: stay price, apartment-like or not, Featured
 *      badge, review score; our card(s) by title, with rank, recommended unit,
 *      strikethrough price and deal badges.
 *   3. Shows a small summary box with a "Save to Baker House" link. The link
 *      opens /search-capture with the capture in the URL FRAGMENT — fragments
 *      never leave the browser, so the data reaches the app only through the
 *      operator's signed-in session (no CORS, no secret, nothing on
 *      booking.com's side).
 *
 * Kept as a plain string (not a compiled function's toString) so bundler
 * transforms can never break it. The DOM selectors are the same ones the
 * manual checks of 27–28 Dec 2026 used.
 */

const SOURCE = String.raw`(async () => {
  const APP = '__APP_ORIGIN__';
  if (!/(^|\.)booking\.com$/.test(location.hostname) || !/searchresults/.test(location.pathname)) {
    alert('Baker House search check: open a Booking.com search results page first.');
    return;
  }
  document.getElementById('bh-search-box')?.remove();
  const box = document.createElement('div');
  box.id = 'bh-search-box';
  box.setAttribute('style', 'position:fixed;z-index:2147483647;top:16px;right:16px;width:340px;background:#fff;color:#111;border:2px solid #1e3a8a;border-radius:10px;padding:12px 14px;font:13px/1.45 -apple-system,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.25)');
  document.body.appendChild(box);
  const el = (tag, text, style) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (style) e.setAttribute('style', style); return e; };
  const say = (...nodes) => { box.replaceChildren(el('div', 'Baker House · search check', 'font-weight:700;margin-bottom:4px'), ...nodes); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const digits = (s) => { const m = String(s || '').replace(/\u00a0|\u202f/g, ' ').match(/\d[\d\s,.]*/); if (!m) return null; const n = Number(m[0].replace(/[^\d]/g, '')); return n > 0 ? n : null; };
  const cards = () => Array.from(document.querySelectorAll('[data-testid="property-card"]'));
  const h1 = (document.querySelector('h1') || {}).textContent || '';
  const rm = h1.match(/([\d\s,.\u00a0]+)\s*propert/i);
  const reported = rm ? digits(rm[1]) : null;

  let last = -1, idle = 0;
  for (let i = 0; i < 150 && idle < 6; i++) {
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(700);
    const more = Array.from(document.querySelectorAll('button')).find((b) => /load more results/i.test(b.textContent || ''));
    if (more) { more.scrollIntoView({ block: 'center' }); more.click(); await sleep(1600); }
    else { window.scrollBy(0, -1400); await sleep(450); }
    const n = cards().length;
    if (n === last) idle++; else { idle = 0; last = n; }
    say(el('div', 'Loading every result… ' + n + (reported ? ' of ' + reported : '')));
    if (reported && n >= reported) break;
  }
  window.scrollTo(0, 0);

  const q = new URLSearchParams(location.search);
  const checkIn = q.get('checkin'), checkOut = q.get('checkout');
  const adults = Number(q.get('group_adults') || 2);
  const list = cards().map((c, i) => {
    const title = ((c.querySelector('[data-testid="title"]') || {}).textContent || '').trim();
    const pe = c.querySelector('[data-testid="price-and-discounted-price"]');
    const price = pe ? digits(pe.textContent) : null;
    const txt = c.innerText || '';
    const om = txt.match(/Original price[^\d]*([\d\s,.\u00a0]+)/i);
    const apt = /Entire (apartment|studio|home)|apartment|studio|apartm[aá]n/i.test(title + ' ' + txt) && !/hotel|hostel|pension|penzion/i.test(title);
    const sm = (((c.querySelector('[data-testid="review-score"]') || {}).textContent) || '').match(/\d+[.,]\d/);
    const ue = c.querySelector('[data-testid="recommended-units"] h4, [data-testid="recommended-units"] [role="link"]');
    const unitName = ue ? ue.textContent.trim() : ((txt.match(/(Apartment with Terrace|Studio with Terrace|Deluxe Studio|Two-Bedroom[^\n]*|Studio[^\n]*)/) || [])[0] || null);
    const labels = Array.from(new Set(txt.match(/(Getaway Deal|Limited-time Deal|Early \d{4} Deal|Late Escape Deal|Last-minute Deal|Black Friday Deal|Mobile-only price|Genius)/g) || []));
    return { rank: i + 1, title, price, originalPrice: om ? digits(om[1]) : null, apt, featured: /\bFeatured\b/.test(txt), score: sm ? Number(sm[0].replace(',', '.')) : null, unitName, labels };
  });
  const priced = list.filter((x) => x.price);
  const asc = (a, b) => a - b;
  const payload = {
    v: 1, url: location.href.slice(0, 600), checkIn, checkOut, adults, reported, loaded: list.length,
    prices: priced.map((x) => x.price).sort(asc),
    apt: priced.filter((x) => x.apt).map((x) => x.price).sort(asc),
    ours: list.filter((x) => /^Baker House/i.test(x.title)).map((x) => ({ rank: x.rank, title: x.title, unitName: x.unitName, price: x.price, originalPrice: x.originalPrice, featured: x.featured, score: x.score, labels: x.labels })),
    top: list.slice(0, 15).map((x) => ({ rank: x.rank, title: x.title.slice(0, 80), price: x.price, featured: x.featured, apt: x.apt })),
    featured: list.filter((x) => x.featured).length,
    capturedAt: new Date().toISOString(),
  };

  const field = payload.apt.length >= 15 ? payload.apt : payload.prices;
  const median = field.length ? field[Math.max(0, Math.ceil(field.length / 2) - 1)] : null;
  const ours = payload.ours.filter((x) => x.price).sort((a, b) => a.price - b.price)[0];
  const kc = (n) => (n == null ? '—' : n.toLocaleString('cs-CZ') + ' Kč');
  const nodes = [el('div', checkIn + ' → ' + checkOut + ' · ' + adults + ' adults · ' + list.length + (reported ? ' of ' + reported : '') + ' results loaded')];
  if (reported && list.length < reported * 0.95) nodes.push(el('div', 'Partial read — scroll to the bottom and click the bookmark again for the whole field.', 'color:#b45309;margin-top:4px'));
  if (ours) {
    const cheaper = Math.round((100 * field.filter((p) => p < ours.price).length) / field.length);
    nodes.push(el('div', 'Baker House #' + ours.rank + ' · ' + kc(ours.price) + (ours.unitName ? ' · ' + ours.unitName : ''), 'margin-top:6px;font-weight:600'));
    nodes.push(el('div', cheaper + '% of ' + (payload.apt.length >= 15 ? 'apartments' : 'properties') + ' are cheaper · median ' + kc(median)));
  } else {
    nodes.push(el('div', 'Baker House is not in these results.', 'margin-top:6px;color:#b91c1c;font-weight:600'));
  }
  const row = el('div', null, 'margin-top:10px;display:flex;gap:8px;align-items:center');
  const save = el('a', 'Save to Baker House', 'background:#1e3a8a;color:#fff;padding:6px 10px;border-radius:6px;text-decoration:none;font-weight:600');
  save.href = APP + '/search-capture#' + encodeURIComponent(JSON.stringify(payload));
  save.target = '_blank';
  save.rel = 'noopener';
  const close = el('button', 'Close', 'background:#f3f4f6;border:1px solid #d1d5db;border-radius:6px;padding:5px 10px;cursor:pointer');
  close.onclick = () => box.remove();
  row.append(save, close);
  nodes.push(row);
  say(...nodes);
})();`;

/** The bookmark URL for an app served at `appOrigin` (e.g. https://reporting.bakerhouseapartments.cz). */
export function searchBookmarkletHref(appOrigin: string): string {
  const code = SOURCE.replace('__APP_ORIGIN__', appOrigin.replace(/'/g, '').replace(/\/$/, ''));
  // Encoded whole: a javascript: URL is percent-decoded once before it runs,
  // so a bare "%" in the code could otherwise be eaten.
  return `javascript:${encodeURIComponent(code)}`;
}
