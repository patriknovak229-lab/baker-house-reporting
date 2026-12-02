# Durable revenue — plan

**Status:** DECISIONS SETTLED, T1–T4 APPROVED by Patrik on 2026-12-01: everything as recommended, see §11–§12.
**P1 progress (2026-12-01):** migration 0030 applied (5 empty tables + guards; `scripts/verify/revenue-ledger-guards.ts`: 17/17). Backfill dry run (`scripts/backfill/revenue-ledger.ts`): 710 bookings, 1 815 nights. Ledger = engine to the haléř, and 15/15 issued settlements match. **Backfill WRITTEN 2026-12-01 at Patrik's go-ahead:** 710 basis rows (v1) and 1 815 nights. `scripts/verify/revenue-ledger.ts` passes all three checks: nights = basis totals, stored = engine on the archive, and 15/15 issued settlements. No month is closed yet.
**P2 built (2026-12-01):**
- **Close card** at the top of Accounting → Commission, with the checklist and Close (admin only).
- **Daily sync** on the 09:00 `send-due-invoices` cron, plus "Re-check now". A crash sends only a technical alert. Change alerts are in-app only (D10), and the close reminder from the 5th is in-app too.
- **Pending changes** via the Transactions pill (admins) and on the close card, with Accept/Reject.
- **Issue gate:** owner statements can be issued only for a closed month (D2).
- Migration 0031 allows one pending change per booking.
- `scripts/verify/revenue-ledger-writes.ts` exercises the silent-update, change and accept writes in a rolled-back transaction. It passes, and a planted wrong expectation is caught.
- The sync refuses to run unless overlays and Stripe payments are read from Postgres. That protects production from a local dev server.

**P3, Commission part (2026-12-02):** a closed month's Commission cards and annual-overview cells take their revenue from `revenue_months.totals` (`GET /api/revenue-ledger/closed`; `computeSettlement(…, closed)`), costs stay live (D13). So a closed month shows even outside the loaded booking window. In the annual overview a month is green ✓ and counted in Total / Avg **exactly when it is closed** (Patrik, 2 Dec: "only when a month gets closed do the numbers appear in the annual overview as green"); open months are greyed live figures, and issued statements still show as issued. Issue also refuses a statement whose revenue differs from the closed month's figures (`revenue-not-frozen`). Still to do in P3: Performance, Analytics → Apartment performance (still on the old `isReliableMonth` rule), the occupancy snapshot.
**Next:** close Dec 2025 – Oct 2026 (Patrik's tick that refunds are recorded; Dec 2025 + Jan 2026 closed 1 Dec), then November by the 10th.
**Principle (Patrik, 2026-12-01):** "we do not want any revenue or cost to be recalculated automatically and should be kept in a durable way = in postgres".
**Cost side:** done (frozen cost per row, dated price changes, cleaning-event ledger — reporting `61b6116`, cleaning `0a45db6`). This plan applies the same idea to revenue.

---

## 1. TL;DR

- Store revenue in Postgres **per booking × apartment × night**, computed by the engine we have today (`reservationRevenue` × `revenueShareInPeriod`).
- A month gets **closed** (a deliberate admin step with a checklist). After that its nights never change. A DB trigger enforces it.
- A closed month changes only through an **adjustment**: its own row, with a reason, who made it and when, never deleted.
- A late Beds24 change, an overlay edit or a code fix that would move a closed month does not move it silently. It becomes a **pending change** (Telegram + a Transactions pill) that an admin **accepts** (which writes an adjustment) or **rejects** (the figure stays and the rejection is logged).
- Commission, Performance, Apartment performance and the occupancy snapshot read closed months from the ledger. Open months stay live. Only one server path computes revenue.
- Backfill from `bookings_mirror.raw` through the same pipeline Apartment performance already uses, plus a parity report against the issued settlements. **No edit to `utils/beds24Reservations.ts` is needed.**
- Deadline: from about **Feb 2027** the ±1-year cache window starts dropping the first stays (Feb 2026) from every live view. This is about *showing* old months, not about updates: Performance and Commission's computed months would read 0 or "—" for those months, even though the data is safe in the archive. Closed months in the ledger are not affected by that.
- The plan adds **no Beds24 fetch**. Change detection reads the Postgres archive. The existing delta sync (`modifiedFrom`, no date limit) is what brings in a change to a booking of any age.

---

## 2. What can change a finished month today

| Cause | Where it bites | Real example |
|---|---|---|
| Beds24 / OTA re-saves or re-imports a past stay with a different price, commission, dates or status | Every live view: `price`, `commissionAmount` and dates come straight from the latest Beds24 record | Booking.com amendments come down the channel. Refunds do not (see platform-refunds note). |
| No-op re-save (only `modifiedTime` moves) | No money effect, but false "past-stay modification" alerts | Beds24 sweep since 2026-09-25 (60+ acknowledged by hand) |
| ±1-year cache window and the 14-month prune | Transactions, Performance and Commission lose old stays. Commission's annual view shows "—" where no settlement was issued. | Full sync keeps arrivals ≥ today−1y, so the first stays (Feb 2026) start dropping around **2027-02-06**. The prune (departure > 14 months ago, on every sync) follows about **Apr 2027**. |
| Overlay edits: platform refund, non-arrival net price, cancellation fee, stay shortening, `paymentStatus = Refunded` | All money views. They are applied at read time, so editing one re-prices every month of that stay. | BH-92586229: a refund recorded on 22 Oct for a Sep/Oct stay |
| Engine or normaliser code changes | Every month, restated | `a1cfdea` (shortened-stay model) moved Urban Sep −8 509 / Oct +8 509 GBV per unit |
| Mid-stay move history or a room re-allocation | Moves revenue between apartments: invisible inside the Urban pool, visible for O.308 and the Deluxe units | Room moves `ad9526d` |
| Stripe fee arriving later (webhook → `additional_payments`) | Payment fees on direct bookings | — |
| `bookings_mirror` is upsert-latest | Apartment performance is safe from the window, but still re-projects the latest state, so every row above still applies to it | — |

Issued commission settlements are already frozen snapshots (`commission_settlements`). That covers only the three owner units, and only for months that were issued. Everything else is live.

---

## 3. Design rules (copied from the cleaning-event ledger)

1. **Change only on positive evidence.** A booking that disappears from the inputs (aged out of the window, Redis emptied, a short Beds24 page) changes nothing. Only a fetched record whose revenue really differs counts.
2. **Every change carries a reason**, plus who, when and the source (beds24, overlay, stripe-fee, room-move, engine).
3. **Never delete.** Corrections are new rows. A reversal is an opposite entry.
4. **One engine.** The ledger is written by the existing `reservationRevenue` / `revenueShareInPeriod` / `expandLinkedReservations` / `attachRoomSegments` code, not a second copy. Write and read can't drift, and the backfill parity check can be exact.
5. **No PII in the ledger.** Only `reservation_number`. Unlike `bookings_mirror` (open decision 5 there), a "never delete" trigger here can't conflict with a later GDPR redaction.

---

## 4. The frozen unit: booking × apartment × night

**Recommended:** one row per `(reservation_number, apartment, stay_date)`.

Why not booking × month:
- Performance has a **custom date range** (`PeriodSelector`), and the Analytics SQL tabs already work per night (`generate_series` in `data-access/analytics/shared.ts`). A monthly grain can't answer either one, so they would stay on live numbers.
- Package bookings (`linkedRoomShares`), mid-stay moves (segments) and shortened stays (unused nights stay on their original dates) are all per-night facts already. The night row stores the engine's answer instead of re-deriving it.
- Volume is tiny: about 3–4k rows a year.

The **month** is still the unit you lock (§6) and report on. Rows are per night, the lock is per month.

How each row is computed: the engine evaluated on a one-night range. `gbv = reservationRevenue(piece).gbv × revenueShareInPeriod(piece, night)`, and the same for commission and fee. Amounts are stored as **unbounded `numeric`, unrounded** (the Wave-2 precision rule), so the nights of a booking add up to exactly what the engine says. Rounding happens only on display.

---

## 5. Tables (sketch)

| Table | Purpose | Key columns | Mutability |
|---|---|---|---|
| `revenue_basis` | The **inputs** each booking's revenue was computed from, versioned | `reservation_number`, `version`, `inputs` jsonb (price, commission, payment charge, dates, room/linked rooms + shares, status, channel, Stripe fee, segments, overlays: nonArrival + net, platformRefund, cancellationFee, stayShortened, paymentStatus override, `engineVersion`), `inputs_hash`, totals, `reason`, `created_by` (`sync` or user), `created_at` | Append-only. A booking has one *current* version. |
| `revenue_nights` | The ledger | `reservation_number`, `apartment` (physical, or the VR label if unallocated), `stay_date`, `month`, `channel`, `kind` (`stay` · `unused` (trimmed nights of a shortened stay) · `non-arrival` · `cancellation-fee` · `legacy`), `occupied` (counts as a sold night for occupancy/ADR), `gbv`, `ota_commission`, `payment_fee`, `net_sales` (generated), `basis_version` | Free while the month is open. **Trigger blocks UPDATE/DELETE once the month is closed.** |
| `revenue_months` | Close register | `month`, `status` (`open`/`closed`), `closed_at`, `closed_by`, `note`, `totals` jsonb per apartment (gbv, commission, fee, net, nights) + checksum | Closing is one-way (see D12) |
| `revenue_adjustments` | The only way a closed month changes | `id`, `reservation_number`, `apartment`, `booked_month` (where it counts), `relates_to_month` (the stay month), Δgbv/Δcommission/Δfee, `reason_code`, `note`, `change_id`, `created_at/by` | Append-only, never deleted |
| `revenue_changes` | Pending / decided late changes | `id`, `reservation_number`, `detected_at`, `source`, `basis_from`, `inputs_after`, `field_diff` (before → after, revenue-relevant fields), `delta` per month × apartment, `status` (`pending`/`accepted`/`rejected`/`superseded`), `decided_at/by`, `decision_note`, `adjustment_ids` | Status moves forward only |

**Basis pinning: the rule that prevents double counting.** A booking with **no** night in a closed month simply follows live (its basis updates silently on every run, as today). A booking with **any** night in a closed month is pinned to its current basis. *All* its nights, including open-month ones, are computed from that basis until a change is accepted. Without the pin, an Oct/Nov booking whose price changes would show the old October plus the new November, which adds up to neither total.

---

## 6. When a month closes

**Recommended (D2), location settled by Patrik 2026-12-01:** a manual **"Close month"** card at the top of **Accounting → Commission** for the selected month. That tab already defaults to last month and already computes the per-apartment cleaning reconciliation. Admin only. Its checklist has to be green:

- no pending revenue changes touching that month
- no unallocated VR booking with nights in the month
- refunds that are known have been recorded (operator ticks this; it can't be automated, because OTA refunds never reach Beds24)
- cleaning reconciliation badge green for every apartment (costs are already durable; this only confirms they're complete — the close does NOT lock costs, D13)

Closing runs the ledger sync one last time, then stamps `revenue_months` with totals and a checksum. A Telegram nudge goes out from the 5th of the following month while the previous month is still open. The target is to close by the 10th, after the Booking.com monthly invoice and the Airbnb payouts have landed.

Commission **Issue** reads the closed month. Optionally (D2), issuing is allowed only once the month is closed. Re-issuing a closed month then reproduces the same figures unless an adjustment was booked into it.

The current month and future months are always open and live.

---

## 7. What may still change a closed month

Only an **adjustment** row with a reason. It gets there one of two ways:

1. **An accepted change** from the queue (§8).
2. **An explicit operator correction**: a drawer money action (refund, non-arrival net, fee, shortening, "Refunded" status) on a booking with closed nights. A reason is required. Whether that writes the adjustment directly or goes through Accept is D6.

**Where the delta lands (D3):**
- **(a) Prospective (recommended):** the adjustment counts in the **current open month** (`booked_month` = now) and keeps `relates_to_month` = the stay month. Closed months and issued owner statements never change. The owner sees the correction in the next statement's GBV, which fits the rule "statements don't itemise refunds". Analytics can still show a *restated* view by grouping on `relates_to_month`.
  - Worked example: stay 15 Oct – 15 Dec (61 nights), October closed, 3 050 Kč refund recorded on 20 Nov. The engine spreads a refund over the stay's nights (50 Kč/night). Oct's 850 is booked into November as an adjustment; Nov's 1 500 stays on November nights; Dec's 700 stays on December nights. Result: Nov −2 350, Dec −700, Oct unchanged. **Settled (Patrik, 2026-12-01): refunds stay spread over the stay's nights.** They are not put into the month the refund was recorded.
- **(b) Restate:** the adjustment counts in the stay month. The closed total changes visibly and the settlement for that unit-month is flagged "re-issue needed".

---

## 8. Late Beds24 changes: alert + accept/reject

**Detection, with no change to the hard-rule file.** A new `syncRevenueLedger()` reads its inputs through `loadArchiveReservations()` in `data-access/analytics/performance.ts`: `bookings_mirror.raw` → `mapToReservation` → Stripe fees → `attachRoomSegments` → `attachNonArrivalOverlay`. That is the exact path Apartment performance uses today. Both cache-refresh paths already publish to the archive (`172f557`), so the archive is the complete input.

For each booking, the sync hashes its inputs and compares the hash with its current basis:

| Situation | What happens |
|---|---|
| Hash unchanged | nothing |
| Changed, no closed nights | new basis version (`created_by: sync`), open-month nights rewritten. Normal life, silent. |
| Changed, has closed nights, but the closed-night amounts come out identical | new basis, silent (e.g. guest name, phone) |
| Changed and closed-night amounts differ | **pending change**: field diff + delta per month × apartment. Booking stays pinned. Alert. |
| Booking missing from inputs | nothing (positive evidence only) |
| `engineVersion` bumped (code fix) | same queue, `source: engine`, grouped into one review card per month |

**Runs on:** the existing 09:00 `send-due-invoices` cron (where the mirror health check already lives, so no new Vercel cron slot is needed), right before a month is closed, "Re-check now" on the changes panel, and scoped to one booking after a drawer money action.

**Alert (D10 settled 2026-12-01: no Telegram):**
- a **"Closed-month revenue changes (N)"** pill in the Transactions right-hand column. It is a job to finish, so it doesn't go into Stay Restrictions and isn't made as large as Pending tasks.
- the same list on the Commission page
- a pending item blocks Close and Issue for its month

**Accept:** writes the adjustment(s) per D3 and a new basis version (reason = the field diff, e.g. "Beds24 price 8 743.68 → 6 243.68, commission unchanged"). Open-month nights are then recomputed from the new basis.
**Reject:** a reason is required. The basis stays pinned and the rejected `inputs_hash` is stored, so the same state never alerts again. A *further* change does alert. The drawer shows "Beds24 now says X · revenue keeps Y (rejected 3 Dec, reason …)".

**Side benefit:** the no-op re-save class (the 2026-09-25 sweep) produces an empty revenue diff, so it never alerts. The same field diff can later drive the "Past-stay modifications" panel. That replaces the `booking_changes` proposal, which needed an edit inside `fetchAllBookings`. Known gap, same as that proposal: two opposite changes between daily runs cancel out.

---

## 9. How each view reads it

One server function, `revenueRows(range, rooms)`:
- **closed months:** rows from `revenue_nights`, plus adjustments booked into those months
- **open months:** the live engine, except that pinned bookings are computed from their basis

It returns night rows (`reservation_number`, apartment, channel, date, kind, occupied, amounts). Every view sums those rows instead of `reservation × fraction`.

| View | Today | After |
|---|---|---|
| **Commission** (`computeSettlement`, annual view) | Live revenue from Redis; issued settlements frozen | Revenue side from `revenueRows`; costs as now. Issued cells unchanged. Computed cells for closed months become stable. Urban pool ÷3 unchanged. |
| **Performance** (GBV/ADR, Net sales bridge, GP bridge, Channel mix, Occupancy) | Client-side engine over `/api/bookings` | New `/api/revenue?from&to&rooms` endpoint; the four views aggregate rows. With D9 = yes, ADR uses frozen nights for closed months too. |
| **Analytics → Apartment performance** | Re-projects `bookings_mirror.raw` (latest state) | Reads `revenueRows`. Equal to Commission by construction. |
| **Occupancy snapshot** (`utils/occupancySnapshot.ts`) | Client engine | Same endpoint |
| **Transactions** | Beds24 price + overlays | List keeps showing Beds24's price, which is a fact about the booking. The drawer gets a "Revenue" block: per-month figures marked closed/open, adjustment history, pending/rejected state. Pinned bookings get a small badge. |
| **Analytics SQL tabs** (Rates, Booking window, Occupancy, Costs, Overview) | Even spread over `bookings_mirror`; no refunds, non-arrivals or shortenings | Later phase: join `revenue_nights` in place of `price / span_nights`. Same grain, and it closes the "Analytics ignores overlays" gap. **Coordinate with the analytics-alignment work now in progress** so it doesn't build a third attribution. |
| Statements P&L, VAT | Built from settlements, invoices and bank | Unaffected |

---

## 10. Migration and backfill

1. **Migration** `0030`: the 5 tables + triggers (block UPDATE/DELETE on closed `revenue_nights`; block UPDATE/DELETE on `revenue_basis` and `revenue_adjustments` entirely). Readers stay on live behind `READ_REVENUE_FROM=live|ledger` (same style as the `STORE_*` flags).
2. **Backfill script** `scripts/backfill/revenue-ledger.ts`, dry-run by default: `loadArchiveReservations()` → basis v1 + night rows for all history. `legacy-import` rows (Dec 2025 – Feb 2026) become `kind: legacy`, revenue + commission only, as Apartment performance treats them now.
3. **Parity report** per apartment × month, written to `docs/` for review:
   - ledger vs the live engine on the archive (Apartment performance): **must be 0**
   - ledger vs **issued settlements** (gbv / otaCommission / paymentFees per unit-month): every difference listed with its likely cause (refund recorded after issue, `a1cfdea`, a Stripe fee that arrived late, …)
   - ledger vs live Redis Performance for months still in the cache: lists any mirror-vs-cache gap
4. **Review with Patrik**, then decide D7 (what counts as truth where ledger ≠ issued).
5. **Close Dec 2025 – Oct 2026** in one go (D8). **November 2026** is the first close through the normal flow.
6. Change detection on (cron) → watch one week → flip readers to `ledger` → remove the flag.

Limits to accept: the archive holds only the **latest** state of each booking, so the backfill freezes *today's best knowledge*, not what was believed at the time. A booking hard-deleted in Beds24 before the archive went live (2026-08-13) can't be recovered; differences against issued settlements are the only way to spot one.

---

## 11. Touches booking / payment logic: APPROVED by Patrik 2026-12-01 (T1–T4)

On T1, Patrik said: once a month is closed, the ledger is the "truth". Corrections go only through the defined process, with admin approval. He accepts the risk that corrections differ from issued statements, and wants them kept to a minimum.

| # | Touchpoint | Why it needs the OK |
|---|---|---|
| T1 | `computeSettlement` revenue source → ledger | Owner money. Changes what Issue writes. |
| T2 | Drawer money actions (Mark partially refunded, Non-arrival + net, Cancellation fee, Shorten stay, Refund via Stripe, Guest Cancellation, Refunded status pill): add "reason required + adjustment/change item" when the booking has closed nights | Payment-adjacent routes. The Stripe and Beds24 calls themselves stay untouched; only the overlay-save path gets a hook. |
| T3 | Stripe fee roll-up read by the ledger (`withStripeFees`, the twin of `aggregateStripeFees` in `/api/bookings`) | Read-only reuse, but a late fee on a closed month becomes a change item |
| T4 | Performance / Apartment performance / occupancy snapshot switch to the server endpoint | Display logic, not booking logic, but it changes every revenue figure shown. Gated by the parity report. |

**Not touched:** `utils/beds24Reservations.ts`, the Beds24 webhooks, the `/api/bookings` POST / shorten / move / relocate routes, rental-site checkout. (Stopping the cache wipe, mirror Phase 4, is still its own decision.)

---

## 12. Decisions: ALL SETTLED by Patrik 2026-12-01, as recommended

| # | Decision | Settled |
|---|---|---|
| D1 | Frozen unit | **Booking × apartment × night** (§4) |
| D2 | When a month closes | **Manual "Close month"** with checklist, nudge from the 5th, target the 10th. Issue allowed only on a closed month. |
| D3 | Where an accepted change to a closed month counts | **(a) Prospective**: in the current open month; closed months and statements never move |
| D4 | Booking straddling the close (e.g. 25 Oct – 5 Nov) gets a change | **Queue it like any other** (explicit). Alternative: auto-absorb the delta into its own open-month nights. |
| D5 | Who can accept/reject and close | **Admin only** |
| D6 | Drawer money action on a closed-month booking | **Writes the adjustment directly**, reason required (the operator already acted explicitly), and is logged like an accepted change |
| D7 | Backfill truth where ledger ≠ issued settlement | **Ledger = today's recompute**; issued settlements stay as sent (Commission already shows them); differences listed. Pushing differences into the next owner statement is a money call, yours only. |
| D8 | Months closed at go-live | **Dec 2025 – Oct 2026**; Nov via the normal flow |
| D9 | Freeze occupancy nights for closed months too | **Yes**: ADR = frozen GBV ÷ frozen nights; otherwise ADR mixes the two |
| D10 | Alert destination | **Settled (Patrik, 2026-12-01): Transactions pill only, no Telegram** |
| D13 | Does closing a month also lock **costs** dated in it (wear & tear, misc, consumables, manual cleanings)? | **Settled (Patrik, 2026-12-01): revenue only.** Costs stay as they are (durable per row, editable by date); a cost dated in a closed month still changes that month's costs. |
| D11 | Code fixes after close | **Always surface as change items**, never auto-restate |
| D12 | Reopening a closed month | **Never**; corrections go through adjustments |

---

## 13. Phasing

| Phase | Content | Needs |
|---|---|---|
| P1 | Migration, backfill (dry-run), parity report | D1, D7 to read the report |
| P2 | Close register + "Close month" UI, change detection on the cron, queue UI (accept/reject), alerts. Readers still live; closed months show an amber "live differs from closed" note (like issued Commission cards). | D2, D3, D5, D8, D10–D12 |
| P3 | `/api/revenue` + Commission / Performance / Apartment performance / snapshot read the ledger (flag, parity, flip) | **T1, T4 OK**, D9 |
| P4 | Drawer hooks for closed-month bookings | **T2 OK**, D6 |
| P5 | Analytics SQL tabs join `revenue_nights`; Past-stay panel driven by the field diff | coordination with the analytics work |

P1–P3 should land before **Feb 2027**, when the cache window starts dropping Feb 2026 stays.
