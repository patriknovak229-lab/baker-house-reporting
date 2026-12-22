# Corporate section

Tab **Corporate** (between Transactions and Performance), admin only
(`TAB_ACCESS.corporate` in `utils/roles.ts` — widen to `super` there when the
operators should run it). Manages *corporate agreements*: a company's standing
request for repeated stays, paid on invoice, usually at a negotiated price.

> "1KK Urban or 1KK Deluxe, Monday and Tuesday nights, every week from Monday
> 12 Oct to 17 Dec, same guest each time (name may differ)."

The agreement is **ours** (Postgres). Every stay it produces is a **normal
Beds24 booking** created by this app — channel Direct-Phone, tagged with a
`[CORPORATE:<agreement id>]` comment marker — so Transactions, cleaning,
performance and the bookings archive all see it like any other direct booking,
plus a 🏢 Corporate badge.

---

## 1. The model

| Term | Meaning |
|---|---|
| **Agreement** | Company + billing details, company contact, default guest, suitable room **types** (+ preferred), the night pattern, pricing mode, invoicing rhythm, notes. Fixed once saved except contacts/billing/notes/status. |
| **Stay** | One occurrence of the pattern: `arrival → departure`, nights, chosen room type, optional own guest, agreed price, status, Beds24 booking id. |
| **Pattern** | *Nights of the week* the guest sleeps here + first/last night. **Consecutive chosen nights merge into one stay**: Mon + Tue nights = one Mon → Wed booking; Sat + Sun + Mon = one Sat → Tue booking across the week boundary; all seven nights = one continuous stay. `endDate` is the **last night**, inclusive. |
| **Pricing** | `flat` — nightly rate × nights (discount ignored). `dynamic` — the real Beds24 web offer for those dates − discount %. Either can be overridden per stay while planned (source `manual`). Whole CZK. |
| **Stay status** | `planned` → `created` (BH number) / `failed` (Beds24 reason, retryable) · `skipped` (operator excluded) · `cancelled` (cancelled in Beds24 via the app). |
| **Agreement status** | `draft` (nothing in Beds24) → `active` (≥1 created) → `completed` / `cancelled` (manual; cancelling the agreement does **not** cancel bookings). |

Pure logic lives in `utils/corporateSchedule.ts` (generator + pricing) and
`utils/corporateShared.ts` (types, marker, summary) — both tested, both safe to
import from the client. The server regenerates the schedule from the pattern
and matches the client's rows by `seq`, so the UI can choose and price a stay
but never invent one.

## 2. Creating an agreement (wizard, `components/corporate/NewAgreementModal.tsx`)

1. **Form** — live line "N stays · M nights · first … · last …".
2. **Preview** — one row per stay: dates, nights, room type (planner's pick,
   editable — the agreed types first, every other sellable type under "Other
   types"), **availability**, optional guest, price (flat computed; dynamic
   fetched from `POST /api/corporate/quote`, sequential Beds24 offers, ≤ 60
   stays), include/exclude. Totals: reservations, nights, price per
   reservation, **average rate per night** (over priced stays), total.
   **Download offer PDF** produces the company-facing quote from the rows as
   they stand, before anything is saved.

   Availability (`utils/corporateAvailability.ts`, tested) asks the Stay
   Request planner one type at a time, in preference order, and a plan only
   counts if it keeps the guest in ONE unit (the planner otherwise answers with
   a split itinerary even at `maxRoomChanges 0`). A type that is free without
   moving anyone always beats one that needs a shuffle. Verdicts:
   *Free · K.102* / *Needs shuffle · K.203 (1 move)* + "Free without moves: …" /
   *Blocked in agreed types* + **"Vacancy: K.201 2KK (K.201) · O.308 2BR (O.308)"**
   (or "Vacancy after a shuffle: …", or "No apartment is free for these dates") /
   *In the past*. Blocked stays are also listed in a notice above the table so
   the operator can switch the row to a type with vacancy or untick it.
3. **Save & create** → `POST /api/corporate/agreements` then
   `POST …/[id]/create-bookings` → per-stay result (BH number or refusal).
   "Save as draft only" skips Beds24.

Availability in the preview is advisory. The real guard is Beds24's own
`checkAvailability` action on each booking: a stay with no availability is
**refused** (→ `failed`, with the reason) instead of saved as an overbooking.
A stay Beds24 accepts but cannot fit into one unit lands unallocated and the
existing room-assignment panel resolves it.

### 2a. Client only, stays later

Step 1 has **Save client only**: saves company, billing (IČO, DIČ, address,
invoice email), contacts, default guest, commission and notes with **no
schedule and no stays** (`POST /api/corporate/agreements` with
`clientOnly: true`). Such an agreement has `start_date`, `end_date`,
`pricing_mode` = null and `room_ids` / `night_weekdays` = `[]`
(`hasSchedule()` in `utils/corporateShared.ts`; migration
`0033_corporate_client_only` dropped the NOT NULLs). The list shows it as
"Client only"; the detail panel hides stays, Offer PDF and Invoice, and shows
**Set up stays →**, which reopens the wizard prefilled with the client.
Saving there calls `POST /api/corporate/agreements/[id]/schedule` — allowed
once, while the agreement still has no schedule and no stays (update guarded
by `start_date IS NULL`, stays insert in the same `db.batch`). From then on it
is an ordinary agreement: schedule fixed, bookings created by the usual step.

## 3. The Beds24 booking (`utils/corporateBooking.ts`)

Posted on the **sellable** room id (VR for the studio types, physical for K.201
/ O.308) — exactly what the manual New Booking "Sellable" path does, so Beds24
allocates the unit. Per booking: `status confirmed`, guests, `company`,
`country`/`lang` from the agreement's nationality, `referer PhoneDirect`,
`comments` = phone marker + corporate marker + "Corporate stay 3/10 · Company"
+ agreement notes, `notes` (internal) = agreement id, IČO, invoicing rhythm,
billing email, company contact, `flagText Corporate` (indigo flag in the Beds24
calendar), `price` + one Accommodation invoice item, `actions.checkAvailability`.
Guest fallback: stay's own → agreement default → `"<Company> TBA"`.
Sent in array POSTs of 25; the reply is matched by position, and a count
mismatch marks the chunk **unverified** (never "failed") so a retry cannot
duplicate.

## 4. Managing stays (`components/corporate/AgreementDetail.tsx`)

| Action | Endpoint | Rule |
|---|---|---|
| Edit guest (name/phone/email) | `PATCH /api/corporate/stays/[id]` | Any time. On a created stay the effective guest is pushed to Beds24 first (master + sub-bookings via `includeBookingGroup`); saved only if Beds24 accepted. |
| Change price / room type | same | Only while planned/failed — once created, edit in Beds24 (same rule as shorten-stay). Any sellable type is allowed, not only the agreed ones. |
| Skip / unskip | same (`status`) | Only before anything exists in Beds24. |
| Create / Retry | `POST …/[id]/create-bookings { stayIds }` | Needs price > 0. |
| Cancel a created stay | `POST /api/corporate/stays/[id]/cancel` | Sets `cancelled` on the whole booking group; nights go back on sale. Telegram. |
| Edit contacts / billing / notes / status | `PATCH /api/corporate/agreements/[id]` | Default-guest (or company name / rep phone) changes are pushed to Beds24 on every created, not-yet-departed stay without its own guest; refusals reported per stay. |
| Add reservation | `POST /api/corporate/agreements/[id]/stays` | One more stay outside the pattern, same terms — see §4a. |
| Delete | `DELETE /api/corporate/agreements/[id]` | Only while no stay was ever created. |
| Offer PDF | `POST /api/corporate/offer-pdf` | Stateless: renders `utils/corporateOfferHtml.ts` (bilingual CZ/EN, invoice branding) via `generatePDF`; listed in `CHROMIUM_ROUTES`. Number `OFF-<yyyymmdd>-<agreement suffix>`, valid 14 days by default. Shows period, nights pattern, apartment types, stays, total nights, **rate per night** (flat rate, or the average with the discount note), guests, invoicing rhythm, the stay table and the total. The detail header also shows the average rate per night. |

### 4a. Add reservation (a stay outside the pattern)

**Add reservation** pill in the agreement header (scheduled agreements, not
cancelled; a client-only one uses *Set up stays*). For when the company asks
for something the pattern doesn't produce — extra nights, a colleague in a
second apartment, an earlier arrival — without a new agreement and the client
retyped. `components/corporate/AddReservationModal.tsx`.

- **Form**: arrival, departure (checkout morning), room type (the planner's
  pick among the agreed types until the operator chooses; any sellable type
  allowed), price, optional guest (empty = the agreement's default guest).
  Availability chip = the wizard's verdict (advisory). A warning lists any
  wanted stay of the agreement that shares a night ("a second apartment").
- **Same terms**: priced by the agreement's rule — flat rate × nights, or the
  Beds24 web offer (`POST /api/corporate/quote`) − the agreed discount; a typed
  number that differs is `manual` (`parseAddedStay` in `utils/corporateInput.ts`,
  tested; price > 0 required). Party size, nationality, commission % and
  invoice notes come from the agreement.
- **Saved** as a planned stay with the next seq (`max(seq) + 1`; the unique
  `(agreement, seq)` index refuses a concurrent duplicate → 409, retry).
  **Add & create in Beds24** then calls the usual `…/create-bookings
  { stayIds: [new] }` — same payload builder (marker, Corporate flag,
  commission), Telegram summary, `fullSync` nudge. **Add as planned** stops
  after saving; the row's *Create* button books it later. The agreement's
  pattern dates are left as they were (they describe the original deal); the
  summary line and the Offer PDF period stretch to cover every stay.
- **Invoicing**: nothing special — an invoice bills every *created* stay of
  the agreement whose nights fall in its range, computed at issue. The form
  (before saving) and the result (after) show per run of nights
  (`invoiceCoverage` in `utils/corporateInvoice.ts`, tested):
  ✓ *on the scheduled <month> invoice* · • *no invoice yet* (+ **Schedule the
  missing invoice →**, which opens Invoices on the monthly form — the new
  month is listed there because months come from the stays) · ⚠ *already
  invoiced*: an issued invoice's lines were frozen at issue, so nights of a
  reservation added afterwards are **not** on it, and the overlap rule stops
  any other invoice from billing them (open item, see §7).
- A stay Beds24 refuses stays **Failed** (retry / change room / skip). While a
  failed or planned stay sits in a scheduled invoice's range, the cron holds
  that invoice — the result says so.

Every create run and every cancel posts one Telegram summary to the ops group.
After a create/cancel the UI fires `GET /api/bookings?fullSync=true` so
Transactions shows the change without waiting out the sync guard.

### 4b. Stays follow their Beds24 booking (`utils/corporateLiveStays.ts`)

A stay row stores the booking **as the app created it** (dates, nights, room
type, agreed price). Once it exists, changes happen in Beds24 — shortening,
extending, re-pricing, moving it to another apartment, cancelling there. Every
agreement the API hands the client (list, detail, and the responses of PATCH /
Add reservation / create-bookings) is overlaid with the **bookings mirror**
(`bookings_mirror`, refreshed on every Beds24 sync — one indexed read, no Beds24
call): a created stay shows Beds24's dates, nights, price and room type, the
unit (K.202), and `stay.beds24.agreed` keeps what was created. The row says
*"dates and price changed in Beds24"*, with *agreed …* / *was …* lines under the
cells; a booking cancelled straight in Beds24 reads as **Cancelled** (off the
totals, no Cancel / cleaning actions). The roll-up (nights, value, average,
commission) and the list follow. Nothing is written — the stored row stays the
agreed terms, and server logic (invoices, Beds24 writes) is unchanged: invoices
already bill Beds24's dates and price (§6). Mirror unreadable → the stays show
as created. Mid-stay cleanings outside the new dates read *"3 of 10 mid-stay
cleanings in the stay"*; the cleaning app never gets those (the publisher only
sends dates inside the live booking), and *Edit cleanings* flags them for removal.

## 5. Storage

`corporate_agreements` + `corporate_stays` (`lib/db/schema/corporate.ts`,
migration `0016_complex_inertia`), Postgres-only — no Redis, no `STORE_*` flag.
Money is `numeric` (string in Drizzle; converted in `data-access/corporate.ts`).
`(agreement_id, seq)` is unique; stays are never renumbered.

## 6. Invoices

**Invoices & payments** sits under the stays table — always shown once the
billing details are complete (company, address, IČO or DIČ, a valid invoice
email; the Billing block says what's missing otherwise), or as soon as the
client has invoices. The **Invoices** pill in the header jumps there and shows
*N open* / *N overdue*. `components/corporate/InvoicePanel.tsx`.

- **Where the client stands** (`utils/corporateBilling.ts`, tested): booked in
  Beds24 (live price of the created stays) · invoiced · paid · outstanding (and
  overdue) · not invoiced yet (booked − invoiced; scheduled invoices bill part of
  it when issued).
- **Per stay**, under its price: *invoiced X · paid Y*, from the invoice lines.
- **Flags**: a stay whose every night is on an issued invoice but whose total
  differs from Beds24 (*"3 282 Kč is on no invoice"* — the booking changed
  after a month was invoiced; issued lines are frozen), and a scheduled invoice
  with no booked or planned night left in its period (the cron would hold it —
  cancel it). Neither is fixed automatically.
- The invoice list: number, period, amount, issue/due, status with sent / paid
  date (bank match or by hand) and days overdue, plus the actions below.

| Kind | What it bills | How it goes out |
|---|---|---|
| **Monthly** | One calendar month of nights (`billed_month`). | Scheduled ahead, one row per month. Issue timing (in advance N days before the month · 1st of the month · last day · 1st of the next month, in arrears) and a due rule (N days after issue · day X of the previous / billed / following month, 31 = last day) prefill each month's dates; every date stays editable. The **daily cron (09:00 UTC = 10:00 Prague, 11:00 in summer)** issues + emails each on its issue date; scheduling never sends — a month dated today goes out at the next run unless "Send now" is used. |
| **Ad hoc** | Any range of nights (first night … last night). | **Send now**, **Issue only** (number + PDF, email later), or **Schedule** for a date. Due date with +7/+14/+30/end-of-month shortcuts. |

**How lines are computed** (`utils/corporateInvoice.ts`, tested): only
**created** stays are billed. Each stay's price is spread over its nights in
whole crowns (cumulative rounding, sums back exactly) and an invoice takes the
nights inside its range — so a 73-night stay split Dec/Jan/Feb adds back to
its price to the crown, whatever mix of monthly and ad hoc invoices covers it.

**True-up** (`buildInvoiceLines` with the agreement's other issued lines,
tested): issued lines are frozen, so when a booking changes after some of its
nights were invoiced, the line that continues the stay right where its earlier
issued lines end also settles the difference — what those nights come to at
today's price minus what was invoiced for them — shown on the document as
*"vč. doplatku / incl. balance … dříve vyfakturováno / invoiced before …"* and
as a preview note. MITEA BH-96733484 (Dec billed 27 518 at 73 n / 143 485;
shortened to 25 n / 55 000): January = 24 200 + 30 800 − 27 518 = **27 482**.
Unchanged bookings give exactly the plain spread; it settles once (a later
month never repeats it); a line never goes below 0.

**Replace** (Invoices row, issued/sent and unpaid; `replaceInvoice` in
`utils/corporateInvoiceService.ts`, action `replace`): a NEW invoice over the
same nights, issued today and emailed now, with *"Tato faktura nahrazuje fakturu
č. … ze dne …, která se tímto ruší. Původní fakturu prosím nehraďte."* (CZ + EN)
on the document, in the email and the subject; then the old one is voided
(number used, revenue record → mistake). The amount is computed fresh and
REQUIRES a verified Beds24 read (never the agreed figures). Due date: the old
one if still ahead, else +7 days. The note lives in the frozen `bill_to` jsonb
(`replaces`) — no migration. The rows show *replaces / replaced by*. Refused
for paid, void or bank-matched invoices.
Stays are overlaid with the **live Beds24 booking** (`utils/corporateInvoiceService.ts`):
its dates/price win when they differ, a booking cancelled in Beds24 is left
off, the guest name comes from Beds24; every difference shows as a note in the
preview. Ranges of non-void invoices may not overlap — a night is never billed
twice.

**Statuses**: `scheduled` (dates, no number, amount computed at issue) →
`issued` (number, frozen lines + bill-to snapshot, revenue record) → `sent`
→ `paid`; `void` keeps the number and turns the revenue record into a
"mistake". A scheduled invoice can be rescheduled or cancelled (deleted —
it never existed as a document).

**Numbers**: `INV-C<year>-<seq>` (e.g. `INV-C2026-001`), a yearly sequence
allocated by a conditional UPDATE (`… WHERE invoice_number IS NULL`, unique
index), so two senders can't both number one invoice. The digits (`2026001`)
are the variable symbol; 7 digits can't collide with the booking-based guest
invoices (`INV-<8-digit Beds24 id>`).

**Document** (`utils/corporateInvoiceHtml.ts`): bilingual, same branding as
the guest invoice, issue + due dates, period, one line per stay part
("part of stay …" when a stay crosses the range), total, payment block (account,
IBAN/SWIFT, VS, QR) unless unticked. `GET /api/corporate/invoices/document?id=&format=pdf|html`
(a scheduled one renders as a watermarked HTML preview). Emailed from
`SMTP_FROM` with a CZ/EN text through `sendMailWithRetry` (`utils/invoiceSend.ts`)
— the same sent/deferred/no-duplicate rules as guest invoices.

**Payment**: issuing writes a revenue record `rev-<CI id>` (issued,
accommodation_direct, `clientName` = company, `dueDate`), so Accounting's
auto-match pairs the company's transfer by VS or name + amount. When that
record is reconciled the invoice turns **paid** (synced whenever invoices are
listed). Otherwise "Mark paid" by hand.

**Booking payment status** (Transactions badge, drawer "Amount paid"): a
corporate booking's paid-to-date is the sum of its lines on **paid** invoices
(`paidByReservation` + `corporatePaymentState`, applied in `GET /api/bookings`
by reservation number). Part of the price → **Partially Paid** with the
outstanding balance; all of it (to half a crown) → **Paid**. Nothing is written
to Beds24. The larger of the Beds24 deposit and the invoiced amount counts,
never the sum. A manual payment-status override still wins.

**Drive**: every issued PDF is filed to "Baker House - Příjmy" (the guest
invoices' folder, `getOrCreateRevenueFolder`) and linked on its revenue record,
where Statements → invoice folder copies it for the accountant. Filing runs on
the signed-in operator's Google token, so: Issue / Send now (panel or ad hoc
form) file straight away; invoices the cron issued are filed by
`POST /api/corporate/invoices/drive` when the Corporate tab or the Invoices
panel next loads (a few per call, Redis lock per invoice, idempotent). The row
shows **Drive** once filed, **File to Drive** otherwise.

**Check invoice payment** (Transactions pill, right column, corporate view
roles): every issued/sent invoice from the day AFTER its due date while
unpaid — `GET /api/corporate/invoices/overdue`. Panel: PDF, Mark paid,
Resend (reminder copy), Snooze 3 days.

**Cron** (`/api/cron/send-due-invoices`, 09:00 UTC, Prague date): after the
guest invoices, `sendDueCorporateInvoices` issues + emails every scheduled
invoice due today. It **holds** (no number, reason on the row, Telegram once)
when Beds24 can't be read or a planned/failed stay sits in the range; an
invoice numbered but not emailed stays `issued` for the operator. Summary to
the invoice-alert Telegram chat.

**Routes**: `GET|POST /api/corporate/invoices` (list / create monthly or ad
hoc), `POST …/preview` (no save), `POST …/action` (issue, send, reschedule,
cancel, void, markPaid, unmarkPaid, snooze, fileToDrive), `GET …/document`,
`GET …/overdue`, `POST …/drive` (file the ones not in Drive yet).
The four that render PDFs are in `CHROMIUM_ROUTES`; the PDF/email half lives
in `utils/corporateInvoiceSend.ts` so preview/overdue don't bundle Chromium.

**Storage**: `corporate_invoices` (`lib/db/schema/corporate.ts`, migration
`0027_corporate_invoices`). Deleting an agreement is refused once any of its
invoices has a number.

## 6b. Commission / rebate (`utils/corporateCommission.ts`)

Some companies (travel agencies, other intermediaries) invoice a % of
every booking's total back to us. That is a cost of the sale, like a
Booking.com commission, so it is stored exactly where OTA commissions are:
the booking's own Beds24 **`commission`** field.

- **Where it is set**: `commission_percent` on the agreement (migration
  `0029_corporate_commission`, default 0) — in the wizard's Price section and
  in Edit details. Unlike pricing it stays editable: it changes no stay's
  price, only what the company bills back.
- **New bookings**: `buildCorporateBookingPayload` sends
  `commission = price × % / 100` (to the haléř) with the booking, plus a line in
  the internal notes. Nothing is sent when the % is 0.
- **Existing bookings**: changing the % rewrites `commission` on EVERY created
  stay (past ones too) as % × the **live** Beds24 price (a price edited in
  Beds24 later is the base, not the frozen stay price). Only the record the
  agreement created is written, never sub-bookings (the group merge reads
  price and commission from that record — writing both would double it).
  `utils/corporateCommissionSync.ts`; idempotent, so a retry is always safe.
- **Drift check**: the detail screen calls `GET …/agreements/[id]/commission`
  on open when a % is set (one Beds24 read per 50 bookings) and shows
  "✓ Beds24 matches on N bookings" or "⚠ N not updated" with **Push to
  Beds24** (`POST` same route).
- **Where it shows up, unchanged code**: Beds24 `commission` →
  `Reservation.commissionAmount` → Net Sales / Gross Profit (Performance,
  shown as the Corporate channel's commission) → owner settlements
  (Commission tab: owners bear their 75 % share, like OTA fees; issued
  settlements stay frozen) → `bookings_mirror.commission_amount` → Analytics
  → the drawer's "Corporate commission" line. Booster detection is
  Booking.com-only, so it is unaffected.
- **Not covered yet (accounting phase)**: the company's commission invoice as
  a supplier invoice, its bank payment, VAT, and the P&L line. Statements are
  built from accounting documents, not booking commission, so there is no
  double count today — the cost simply isn't in the P&L until that invoice is
  booked.

## 7. Not built yet

- Per-stay ("before each arrival") and up-front invoicing as automatic
  schedules — today: ad hoc invoices with a scheduled date.
- Credit notes (dobropis) for a sent invoice — today: void + a new invoice.
- Re-patterning an existing agreement (today: new agreement). Single extra
  stays: **Add reservation** (§4a).
- Billing nights of a reservation added AFTER its month was invoiced (§4a ⚠):
  the overlap rule blocks a second invoice over an issued range. Needs a
  supplementary-invoice rule (e.g. bill only nights not on any non-void
  invoice's frozen lines).
- Billing a difference after a booking changes under issued invoices (shortened
  or re-priced stay): §6 flags it; a supplementary invoice / credit note is not built.
- A Corporate filter chip in Transactions (badge only for now).
- Availability hints in the agreement DETAIL for failed stays (the preview has
  them; the detail would need to load `/api/bookings`).

## 8. Verifying live

Local dev has no `BEDS24_REFRESH_TOKEN`: the wizard, preview and the draft
path work; availability reads "unknown" (no reservations), dynamic pricing and
booking creation only work on Vercel. The offer PDF also fails locally with
"Attempted to use detached Frame" — the desktop Chrome in
`CHROME_EXECUTABLE_PATH` rejects the serverless Chromium flags; every PDF
route behaves the same locally and works on Vercel.
`POST …/create-bookings { dryRun: true }` returns the exact payload without
sending it. First live run: one short agreement (2–3 stays), check the Beds24
calendar shows the bookings with the indigo Corporate flag and the right price,
then check Transactions shows the 🏢 badge.
