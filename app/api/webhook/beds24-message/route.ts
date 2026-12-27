/**
 * POST /api/webhook/beds24-message
 *
 * Single entry point for the Beds24 Inventory Webhook. Beds24's
 * Marketplace → Webhooks UI fires a MINIMAL payload on any room change:
 *
 *   { "roomId": "123456", "propId": "12345", "ownerId": "1234", "action": "SYNC_ROOM" }
 *
 * No booking object, no message object — just a "something changed for
 * this room" signal. We therefore run PULL-STYLE: receive the ping →
 * fetch fresh data from Beds24 → process new items.
 *
 * On every fire we:
 *   1. Fetch unread guest messages for the property (Beds24
 *      /bookings/messages?filter=unread&source=guest&maxAge=1).
 *   2. For each message not yet in `baker:auto-reply:processed`, run
 *      the categorise → 10s delay → send pipeline.
 *   3. Fetch the latest bookings from our Redis cache, find any with
 *      bookingTime within the last 30 min that aren't already in
 *      `notified:booking:*`, and fire the Telegram new-booking
 *      notification (subsumes the old /api/webhook/new-booking route).
 *
 * To avoid hammering Beds24 when Beds24 itself fires the webhook in
 * bursts (price + inventory changes can fan out to many SYNC_ROOM
 * events in a second), we debounce on `baker:auto-reply:last-poll`
 * with a 15-second window.
 *
 * Setup: Beds24 control panel → Settings → Marketplace → Webhooks →
 * Inventory Webhooks. Enter this URL once and enable every PHYSICAL
 * room (not the virtual selling rooms 648816 / 679714). Bypasses
 * NextAuth via `api/webhook` being in proxy.ts's matcher exclusion.
 */

import { NextRequest, NextResponse } from 'next/server';
import { after } from 'next/server';
import { rejectBadWebhookSecret } from '@/utils/webhookSecret';
import { Redis } from '@upstash/redis';
import { readAllAutoReplyLog, writeAllAutoReplyLog } from '@/utils/autoReplyLogStore';
import { readAllInvoiceRequests, writeAllInvoiceRequests } from '@/utils/invoiceRequestsStore';
import { readAllReservationOverrides, writeAllReservationOverrides } from '@/utils/reservationOverridesStore';
import type { Reservation, Issue, Room, InvoiceData, InvoiceModification, ParkingUse } from '@/types/reservation';
import type { InvoiceRequest } from '@/types/invoiceRequest';
import { getAccessToken } from '@/utils/beds24Auth';
import {
  isUnfinishedCheckout,
  unfinishedCheckoutVerdict,
  UNFINISHED_CHECKOUT_GRACE_MS,
} from '@/utils/unfinishedCheckout';
import { beds24MessagesSent, sendBeds24Message } from '@/utils/beds24Messages';
import { failedMessageAction } from '@/utils/autoReplyRetry';
import { appendMessageIssue, buildMessageIssue } from '@/utils/messageIssue';
import { pragueToday } from '@/utils/periodUtils';
import { translateReplyToGuest } from '@/utils/translateReply';
import { readAutoSendCategories } from '@/data-access/autoSendCategories';
import {
  detectAutoReplyCategory as detectAutoReplyCategoryUncached,
  type AutoReplyCategory,
  type DetectionResult,
  type ParkingIntent,
} from '@/utils/messageAutoReplyDetector';
import {
  buildTemplate,
  renderAutoReply,
} from '@/utils/messageAutoReplyTemplates';
import { draftAutoReply } from '@/utils/messageAutoReplyDrafter';
import { isInvoiceRequest } from '@/utils/invoiceRequestParser';
import {
  extractInvoiceFields,
  enrichFieldsFromAres,
  mergeInvoiceFields,
  missingMandatoryFields,
  sanitizeInvoiceEmail,
  type ExtractedInvoiceFields,
} from '@/utils/invoiceFieldExtractor';
import { deriveIcoFromDic, invoiceRequestSettledOnReservation } from '@/utils/invoiceUtils';
import { checkCronLiveness } from '@/utils/cronWatchdog';
import {
  renderMissingFieldsReply,
  renderInvoiceConfirmation,
  type InvoiceMandatory,
} from '@/utils/invoiceReplyTemplates';
import { computeParking, type ParkingAssignment, type ParkingResult } from '@/utils/parkingUtils';
import { composeAiReply } from '@/utils/aiReplyComposer';
import { fetchRecentConversation } from '@/utils/beds24Conversation';
import {
  mapToReservation,
  mergeGroupedBookings,
  reservationFromCachedBookings,
  type Beds24Booking,
} from '@/utils/beds24Reservations';
import { autoRatePerks, effectiveRatePerks, type PerkOverrides } from '@/utils/ratePerks';
import { RATE_TYPES_KEY } from '@/utils/ratePerksPublish';
import { assessUrgency, type UrgencyResult } from '@/utils/urgentMessage';
import { runContactPass, tryCaptureContactReply } from '@/utils/guestContactService';
import { isOperatorActive, markAutoSent } from '@/utils/operatorActivity';
import { escapeHtml, guestNameLine, invoiceAlertChatId, sendTelegram as sendTelegramTo } from '@/utils/telegram';
import { appendSyncedPropertyIds } from '@/utils/rooms';
import {
  amountHoldReason,
  amountTaskNote,
  invoiceConfirmationKind,
  isBeyondAutoSendWindow,
  manualInvoiceAlert,
  mismatchedAmounts,
  parseStatedAmounts,
  withAmountNote,
} from '@/utils/invoiceAutoSendRules';
import type { RateType } from '@/types/reservation';

const BEDS24_API_BASE = 'https://beds24.com/api/v2';
const POLL_DEBOUNCE_MS = 15_000; // 15s — collapses bursts of SYNC_ROOM events
/**
 * New-booking poll debounce. Slightly longer than the auto-reply
 * debounce because new-booking detection doesn't need millisecond
 * resolution — a 20s window costs the operator at most ~20s extra
 * Telegram latency in exchange for ~80% fewer Beds24 calls during
 * Beds24's frequent SYNC_ROOM bursts from channel price re-syncs
 * (which are most SYNC_ROOM events and return zero new bookings).
 */
const NEW_BOOKING_DEBOUNCE_MS = 20_000;
/**
 * Short-TTL "we're polling now" lock used purely for debouncing bursts.
 * Expires fast so a crashed handler doesn't permanently block future polls.
 */
const DEBOUNCE_KEY = 'baker:auto-reply:debounce-until';
/**
 * Independent debounce key for the new-booking notification flow.
 * Kept separate from DEBOUNCE_KEY so the two flows don't gate each
 * other — auto-reply debounce status shouldn't block Telegram, and
 * a fresh new-booking poll shouldn't reset the auto-reply window.
 */
const NEW_BOOKING_DEBOUNCE_KEY = 'baker:new-booking:debounce-until';
/**
 * Persistent diagnostic key — last time a webhook successfully kicked off
 * the after() block. Surfaced on /auto-reply-log as "Last webhook poll"
 * so the operator can tell whether Beds24 is firing the trigger at all.
 * No TTL — we want to keep the most recent value indefinitely.
 */
const LAST_POLL_KEY = 'baker:auto-reply:last-poll';

// Invoice flow: how long to wait between the initial ask and the
// (single) reminder. Per operator policy: remind once after 24 hours
// then stop — it's the guest's request, not ours.
const INVOICE_REMINDER_AFTER_MS = 24 * 60 * 60 * 1000;
const INVOICE_MAX_ASKS = 2; // initial ask + one 24h reminder

export const maxDuration = 60;

// Redis keys
const PROCESSED_KEY = 'baker:auto-reply:processed'; // Set<beds24MessageId>
const RATE_LIMIT_PREFIX = 'baker:auto-reply:count'; // :{bookingId}:{yyyymmdd}
const BOOKINGS_CACHE_KEY = 'baker:beds24-bookings-cache';
// Effective rate-driven perks (early check-in / late checkout) per reservation,
// published by the bookings sync (see app/api/bookings persistRateTypeMap).
// Keyed by reservationNumber; ABSENCE = no perks. Read-only here.
const RATE_PERKS_KEY = 'baker:reservation-rate-perks';

/**
 * One-shot per-booking per-category lock. Set after a successful auto-send
 * for a given (bookingId, category) pair; while it's set, follow-up
 * messages on that same category get routed to the operator-approval
 * queue (pending-drafts) instead of auto-sending again. 14-day TTL so a
 * fresh stay reuses the same booking without inheriting the lock from a
 * previous reservation under that id (Beds24 ids are unique, but the
 * TTL is a belt-and-braces hygiene measure).
 */
const CATEGORY_SENT_PREFIX = 'baker:auto-reply:category-sent'; // :{bookingId}:{category}
const CATEGORY_LOCK_TTL_SECONDS = 14 * 24 * 60 * 60;

/**
 * Pending drafts hash — messages for which the AI drafted a reply that
 * needs operator approval before sending. Field = beds24 messageId,
 * value = JSON of PendingDraft. Hashes don't support per-field TTL on
 * Upstash; we clean up on read (entries older than 14 days are HDEL'd).
 */
const PENDING_DRAFTS_KEY = 'baker:auto-reply:pending-drafts';
/**
 * Unread `other`-category messages awaiting operator handling. Same
 * shape considerations as pending-drafts. Cleanup of stale (>14d)
 * entries happens on read in /api/messages/unread.
 */
const PENDING_OTHERS_KEY = 'baker:auto-reply:pending-others';

const MAX_AUTO_REPLIES_PER_BOOKING_PER_DAY = 3;
const CONFIDENCE_THRESHOLD = 0.8;
const NATURAL_FEEL_DELAY_MS = 10_000;

/**
 * Categories currently in REVIEW-ONLY mode. Instead of auto-sending, the
 * fully-rendered reply (correct sub-case + translated) is queued for
 * operator approval in `pending-drafts` — the same queue the operator
 * already approves/edits/dismisses from. Lets us trial new reply logic
 * safely before letting it auto-send.
 *
 * TEST started 2026-06-08 — parking sub-intent replies. Remove 'parking'
 * from this set once the 1–2 week review trial is done to resume auto-send.
 */
const REVIEW_ONLY_CATEGORIES = new Set<AutoReplyCategory>(['parking']);

/**
 * AI-first REVIEW mode (test phase). When true, every incoming guest message
 * is answered by the KB-grounded AI composer and the draft is queued for
 * operator approval (pending-drafts) — nothing auto-sends, and the
 * deterministic category templates + invoice auto-flow are bypassed. Flip to
 * false to return to the deterministic pipeline.
 */
const AI_REVIEW_ALL = true;

/**
 * How recent an unread guest message must be for the pipeline to process it.
 * Kept in sync with ACTIVE_WINDOW_MS (120 min) in /api/messages/unread: that
 * route both SHOWS unread messages for 120 min and nudges this webhook every
 * ~30s while the dashboard is open. A tighter window here created a dead zone
 * (15–120 min) where a message stayed visible and kept nudging the pipeline
 * but was never actually picked up. Messages older than this are left for the
 * operator; the 24h Beds24 maxAge + per-message dedupe stop us re-replying to
 * anything already handled.
 */
const UNREAD_FRESHNESS_MS = 120 * 60 * 1000; // 120 min — matches the operator panel

// Beds24 roomId → physical Room name. Keep in sync with UNIT_MAP in
// app/api/bookings/route.ts. Intentionally duplicated rather than imported
// from a Next.js route file (Next discourages cross-route imports).
const UNIT_MAP: Record<number, Room> = {
  656437: 'K.201',
  648596: 'K.202',
  648772: 'K.203',
  674672: 'O.308',
  679703: 'K.102',
  679704: 'K.103',
  679705: 'K.106',
};

// New-booking notification — extended map including virtual rooms.
// For VRs we use the room-TYPE label (not the slash-joined physical list)
// because Beds24 doesn't auto-split VR bookings across nights — they sit
// on the VR until manually allocated. The Telegram should reflect that
// the operator booked an "Urban 1KK" and not pretend a specific physical
// room (K.102/K.103/K.106) has been assigned yet.
const ROOM_LABEL_MAP: Record<string, string> = {
  '656437': 'K.201',
  '648596': 'K.202',
  '648772': 'K.203',
  '674672': 'O.308',
  '648816': '1KK Deluxe Studios', // Deluxe VR — physical sub allocated later
  '679703': 'K.102',
  '679704': 'K.103',
  '679705': 'K.106',
  '679714': '1KK Urban Studios', // Urban VR — manual allocation required
};

const NEW_BOOKING_WINDOW_MS = 30 * 60 * 1000;       // 30 min — anything older is a modification
const NOTIFIED_TTL_SECONDS = 2 * 60 * 60;            // 2 h — Redis dedupe TTL for new-booking Telegram
/** Sorted set of unpaid Beds24 booking-page checkouts waiting for their grace
 *  period (member = booking id, score = bookingTime ms). See sweepUnfinishedCheckouts. */
const UNFINISHED_CHECKOUTS_KEY = 'baker:unfinished-checkouts';

/** Minimal Beds24 Inventory Webhook payload. Documented under
 *  Settings → Marketplace → Webhooks: `{"roomId":"X","propId":"X","ownerId":"X","action":"SYNC_ROOM"}`.
 *  No booking or message data — those are pulled from Beds24 on demand. */
interface Beds24InventoryWebhookPayload {
  roomId?: string | number;
  propId?: string | number;
  ownerId?: string | number;
  action?: string;
}

/** Shape we use internally for a fetched unread guest message. */
interface UnreadGuestMessage {
  id: number;
  bookingId: number;
  message: string;
  time: string;
}

/** Shape of a cached Beds24 booking entry (subset we need here). */
interface CachedBooking {
  id?: number;
  bookId?: number;
  roomId?: number;
  masterId?: number | null;
  firstName?: string;
  lastName?: string;
  arrival?: string;
  departure?: string;
  comments?: string;
  numAdult?: number | string;
  numChild?: number | string;
  price?: number | string;
  apiSource?: string;
  status?: string;
  bookingTime?: string;
  /** ISO timestamp Beds24 sets when a booking is cancelled — freshness signal
   *  for the cancellation notification (analogous to bookingTime for new). */
  cancelTime?: string;
  /** 'nonPayment' = cancelled by the pay-later engine, not by the guest. */
  subStatus?: string;
}

interface AutoReplyLogEntry {
  id: string;
  beds24MessageId: number;
  beds24SentMessageId: number | null;
  bookingId: number;
  reservationNumber: string;
  category: string;
  confidence: number;
  language: string;
  action:
    | 'sent'
    | 'sent-with-task'
    | 'task-only'            // task + details recorded, but nothing said to the guest
    | 'skipped-other'        // legacy; superseded by 'queued-other'
    | 'skipped-rate-limit'
    | 'skipped-no-template'
    | 'queued-draft'         // category matched, but lock was set → drafted for operator approval
    | 'queued-other'         // category=other or low confidence → queued for operator handling
    | 'approved'             // operator approved a pending draft and it was sent
    | 'edited-approved'      // operator edited then approved a pending draft
    | 'dismissed'            // operator dismissed a pending draft / other entry
    | 'errored';
  sentText: string | null;
  /** The incoming guest message this entry is about — stored so /auto-reply-log
   *  can show what was actually said (e.g. to spot "thanks"/no-reply messages).
   *  Optional: absent on entries written before this field existed. */
  guestMessage?: string;
  detail?: string;
  decidedAt: string;
}

function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return new Redis({ url, token });
}

export async function POST(req: NextRequest) {
  const denied = rejectBadWebhookSecret(req, 'beds24 webhook');
  if (denied) return denied;

  let payload: Beds24InventoryWebhookPayload;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ ok: false, reason: 'invalid-json' }, { status: 200 });
  }

  // Beds24 only sends `action: "SYNC_ROOM"` events here. Anything else
  // gets a friendly 200 so Beds24 doesn't retry indefinitely.
  if (payload.action !== 'SYNC_ROOM') {
    return NextResponse.json({ ok: true, reason: 'unknown-action', action: payload.action });
  }

  const redis = getRedis();

  // ── New-booking Telegram path ──
  // Runs in its OWN debounce window (NEW_BOOKING_DEBOUNCE_KEY), separate
  // from the auto-reply path so the two flows don't gate each other.
  // The new-booking-specific debounce is necessary because Beds24 fires
  // SYNC_ROOM in bursts for every price-list re-sync, availability tweak,
  // and channel update — most of which return zero new bookings but each
  // costs a Beds24 API credit. A 20s window collapses those bursts
  // without harming operator-perceived latency.
  //
  // Per-booking dedupe (`notified:booking:{id}`, 2h TTL) still prevents
  // duplicate Telegrams if multiple SYNC_ROOMs slip past the debounce.
  after(async () => {
    try {
      if (redis) {
        // SET NX — a read-then-write lets a burst of simultaneous fires all
        // see an expired window and all poll.
        const now = Date.now();
        const acquired = await redis.set(NEW_BOOKING_DEBOUNCE_KEY, now + NEW_BOOKING_DEBOUNCE_MS, {
          nx: true,
          px: NEW_BOOKING_DEBOUNCE_MS,
        });
        if (!acquired) return;
      }
      await pollAndNotifyNewBookings(redis);
    } catch (err) {
      console.error('[beds24 webhook] new-booking poll failed:', err);
    }
    // Cancellation notifications ride the SAME debounced pass (a cancellation
    // frees inventory → fires SYNC_ROOM, just like a new booking). Own
    // try/catch so neither poll can suppress the other.
    try {
      await pollAndNotifyCancellations(redis);
    } catch (err) {
      console.error('[beds24 webhook] cancellation poll failed:', err);
    }
    // Unpaid checkouts parked by the poll above get their verdict here once the
    // grace period is over (alert if still unpaid, drop silently if paid).
    try {
      await sweepUnfinishedCheckouts(redis);
    } catch (err) {
      console.error('[beds24 webhook] unfinished-checkout sweep failed:', err);
    }
  });

  // ── Post-booking contact question (phone / car / plate) ──
  // Catch-up capture, the one reminder, drawer phones → Beds24.
  // Self-throttled to one pass per 15 min (Redis lock), so it can ride every fire.
  after(async () => {
    try {
      await runContactPass(redis);
    } catch (err) {
      console.error('[beds24 webhook] contact pass failed:', err);
    }
  });

  // ── Auto-reply debounce ──
  // The auto-reply pipeline is expensive (Claude Haiku call per message,
  // Beds24 fetch, 10s natural-feel sleep). Collapsing SYNC_ROOM bursts
  // into one pass per 15s avoids hammering Beds24 and Anthropic during
  // price-update storms.
  if (redis) {
    // SET NX, same reason as the new-booking window above.
    const now = Date.now();
    const acquired = await redis.set(DEBOUNCE_KEY, now + POLL_DEBOUNCE_MS, {
      nx: true,
      px: POLL_DEBOUNCE_MS,
    });
    if (!acquired) {
      return NextResponse.json({ ok: true, reason: 'debounced-auto-reply' });
    }
    await redis.set(LAST_POLL_KEY, now); // persistent — no TTL
  }

  after(async () => {
    try {
      await pollAndProcessUnreadMessages(redis);
    } catch (err) {
      console.error('[auto-reply webhook] after() handler failed:', err);
    }
  });

  return NextResponse.json({ ok: true, branch: 'sync-room-poll' });
}

// ─── Automatic-send + classification helpers ─────────────────────────────────

/**
 * Every message this route sends is automatic. Mark it by Beds24 id so the
 * operator-activity check (utils/operatorActivity) doesn't mistake our own
 * replies for the operator stepping in.
 */
async function sendAutoMessage(
  bookingId: number,
  text: string,
): Promise<Awaited<ReturnType<typeof sendBeds24Message>>> {
  const result = await sendBeds24Message(bookingId, text);
  await markAutoSent(getRedis(), result.messageId);
  return result;
}

/**
 * One classifier call per message text per poll. The urgency check, the
 * invoice flow and the reply composer all need the same answer; without this
 * a single message cost up to three Sonnet calls. Cleared at the start of
 * every poll so it never grows.
 */
const detectionMemo = new Map<string, Promise<DetectionResult>>();
function detectAutoReplyCategory(text: string): Promise<DetectionResult> {
  let p = detectionMemo.get(text);
  if (!p) {
    p = detectAutoReplyCategoryUncached(text);
    detectionMemo.set(text, p);
  }
  return p;
}

// ─── Pull-style: unread guest messages ───────────────────────────────────────

/**
 * Fetch every currently-unread guest message from Beds24 and run the
 * auto-reply pipeline on any we haven't already processed. Dedupe via
 * the `baker:auto-reply:processed` Redis Set ensures each message gets
 * handled exactly once even when SYNC_ROOM fires repeatedly.
 */
async function pollAndProcessUnreadMessages(redis: Redis | null): Promise<void> {
  detectionMemo.clear();
  // Pass 0 — is the Vercel cron scheduler still reaching its jobs? TRANSITION
  // (2026-11-25): the watchdogs now have their own route, app/api/webhook/watchdog,
  // so a bug in this guest code can't take them down. They stay here until
  // cron-job.org points at that route, then these two calls go. Running from
  // both is harmless: they share the same Redis throttles.
  if (redis) {
    try {
      await checkCronLiveness(redis);
    } catch (err) {
      console.error('[auto-reply] cron liveness check failed:', err);
    }
    // Pay later: a payment step 2 h overdue means the charge job's runs were
    // lost — fire it from here (utils/webPayments/watchdog.ts).
    try {
      const { payLaterWatchdog } = await import('@/utils/webPayments/watchdog');
      await payLaterWatchdog(redis);
    } catch (err) {
      console.error('[auto-reply] pay-later watchdog failed:', err);
    }
  }

  // Pass 1 — chase any 24-hour invoice reminders. Independent of any
  // incoming message; runs on every webhook fire so reminders are sent
  // promptly without needing a separate cron slot.
  // Invoice reminders run even in review mode — they're part of detail recovery.
  if (redis) {
    try {
      await sendDueInvoiceReminders(redis);
    } catch (err) {
      console.error('[auto-reply] invoice reminder pass failed:', err);
    }
  }

  const messages = await fetchUnreadGuestMessages();
  if (messages.length === 0) return;

  // Pass 2 — process new messages. Serially so the 10-second human-feel
  // delay doesn't compound into ten simultaneous replies on a chatty
  // conversation.
  for (const m of messages) {
    // Dedupe — shared between invoice + regular auto-reply paths so a
    // message that triggers the invoice flow doesn't ALSO trigger the
    // regular auto-reply later in the same poll.
    // SADD returns 0 when the id was already there, so check and claim are one
    // atomic step — overlapping polls can't both take the same message.
    if (redis) {
      const claimed = await redis.sadd(PROCESSED_KEY, String(m.id));
      if (!claimed) continue;
    }

    // The message is claimed now, so a step that throws must not drop it
    // silently: `failure` keeps the first error, and the finally block decides
    // whether to release it for the next poll or hand it to a human.
    let failure: unknown = null;
    const sentBefore = beds24MessagesSent();
    try {
      // Urgent? (lockout, no power / heating / water, "we can't stay here"…)
      // → Telegram the ops group straight away, before any reply logic, and
      // keep the message out of auto-send so a human answers it.
      let urgency: UrgencyResult = { urgent: false, labels: [] };
      try {
        urgency = assessUrgency(m.message, await detectAutoReplyCategory(m.message));
        if (urgency.urgent) await notifyUrgentMessage(redis, m, urgency);
      } catch (err) {
        console.error(`[urgent] check failed for msg ${m.id}:`, err);
        failure ??= err;
      }

      // An answer to the post-booking contact question? Whatever it finds is
      // saved; true = the message was only that answer and the guest has been
      // thanked, so nothing else needs to reply to it.
      try {
        const contactHandled = await tryCaptureContactReply({
          redis,
          bookingId: m.bookingId,
          messageId: m.id,
          messageText: m.message,
          language: (await detectAutoReplyCategory(m.message)).language,
          urgent: urgency.urgent,
        });
        if (contactHandled) continue;
      } catch (err) {
        console.error(`[guest-contact] capture failed for msg ${m.id}:`, err);
        failure ??= err;
      }

      try {
        // The invoice flow ALWAYS runs (even in review mode): it collects the
        // invoice details and creates the checkout-dated "Send invoice" task.
        // It never issues the actual invoice — that stays manual. Only its
        // deterministic ask/confirmation messages auto-send.
        const handled = await tryInvoiceFlow({
          redis,
          bookingId: m.bookingId,
          messageId: m.id,
          messageText: m.message,
        });
        if (handled) continue;

        // AI review mode: every OTHER (non-invoice) message → KB-grounded draft
        // → operator approval queue. Nothing here auto-sends.
        if (AI_REVIEW_ALL) {
          await aiReviewDraft({
            redis,
            bookingId: m.bookingId,
            messageId: m.id,
            messageText: m.message,
            urgent: urgency.urgent,
            urgentLabels: urgency.labels,
          });
          continue;
        }

        await processGuestMessage({
          bookingId: m.bookingId,
          messageId: m.id,
          messageText: m.message,
          skipDedupe: true, // already deduped above
        });
      } catch (err) {
        console.error(`[auto-reply] processing failed for msg ${m.id}:`, err);
        failure ??= err;
      }
    } finally {
      // Runs on `continue` too, so a step that failed before a later step
      // handled the message is still counted.
      if (failure && redis) {
        await afterFailedMessage(redis, m, failure, beds24MessagesSent() > sentBefore);
      }
    }
  }
}

/** Hash: Beds24 guest-message id → how many times its handling has failed. */
const FAILED_ATTEMPTS_KEY = 'baker:auto-reply:failed-attempts';
const FAILED_ATTEMPTS_TTL_SECONDS = 14 * 24 * 60 * 60;

/**
 * A claimed guest message failed part-way. Either release it so the next
 * poll runs the pipeline on it again, or give up (utils/autoReplyRetry decides
 * which). Giving up puts a "Message issue" task on the reservation in the
 * Transactions overview, plus an ops Telegram when the guest got nothing and
 * is still waiting. Never throws.
 *
 * A retry re-runs steps that already succeeded; that is safe for the urgent
 * Telegram (SET NX per message) and the pending draft (keyed by message id),
 * but not for anything sent to the guest, which is why `sentToGuest` is passed.
 */
async function afterFailedMessage(
  redis: Redis,
  m: UnreadGuestMessage,
  err: unknown,
  sentToGuest: boolean,
): Promise<void> {
  const reason = err instanceof Error ? err.message : String(err);
  try {
    const attempt = await redis.hincrby(FAILED_ATTEMPTS_KEY, String(m.id), 1);
    await redis.expire(FAILED_ATTEMPTS_KEY, FAILED_ATTEMPTS_TTL_SECONDS);
    if (failedMessageAction(attempt, sentToGuest) === 'retry') {
      await redis.srem(PROCESSED_KEY, String(m.id));
      console.warn(`[auto-reply] msg ${m.id} failed (attempt ${attempt}: ${reason}) — released for the next poll`);
      return;
    }
    console.error(`[auto-reply] msg ${m.id} failed (attempt ${attempt}: ${reason}) — handing to the operator`);
    const reservationNumber = `BH-${m.bookingId}`;
    const overrides = await readAllReservationOverrides<{ issues?: Issue[] }>();
    const current = overrides[reservationNumber] ?? {};
    const next = appendMessageIssue(
      Array.isArray(current.issues) ? current.issues : [],
      buildMessageIssue({
        beds24MessageId: m.id,
        guestMessage: m.message,
        reason,
        attempts: attempt,
        sentToGuest,
        today: pragueToday(),
        nowIso: new Date().toISOString(),
      }),
    );
    if (next) {
      overrides[reservationNumber] = { ...current, issues: next };
      await writeAllReservationOverrides(overrides);
    }
    // The guest got nothing and is waiting: say so in the ops group too.
    if (!sentToGuest) {
      await sendTelegram(
        [
          `⚠️ <b>Guest message not handled automatically — ${reservationNumber}</b>`,
          `💬 ${escapeHtml(trimQuote(m.message))}`,
          `Reason: ${escapeHtml(reason)} (failed ${attempt}×)`,
          'Please answer it by hand.',
        ].join('\n'),
      );
    }
  } catch (e) {
    console.error(`[auto-reply] failure handling for msg ${m.id} failed:`, e);
  }
}

async function fetchUnreadGuestMessages(): Promise<UnreadGuestMessage[]> {
  let token: string;
  try {
    token = await getAccessToken();
  } catch (err) {
    console.error('[auto-reply] Beds24 token fetch failed:', err);
    return [];
  }

  // maxAge=1 → past 24h; source=guest → only guest messages.
  // We then narrow further in-process: keep only messages from the last
  // 15 min so a long-stale unread isn't auto-replied days later.
  const params = new URLSearchParams({
    filter: 'unread',
    maxAge: '1',
    source: 'guest',
  });

  let res: Response;
  try {
    res = await fetch(`${BEDS24_API_BASE}/bookings/messages?${params}`, {
      headers: { token },
      cache: 'no-store',
    });
  } catch (err) {
    console.error('[auto-reply] Beds24 messages fetch failed:', err);
    return [];
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`[auto-reply] Beds24 messages ${res.status}: ${text.slice(0, 200)}`);
    return [];
  }

  const json = await res.json().catch(() => null);
  const raw: Array<Record<string, unknown>> =
    Array.isArray(json) ? json : (Array.isArray((json as { data?: unknown[] })?.data) ? (json as { data: Record<string, unknown>[] }).data : []);

  const freshnessCutoff = Date.now() - UNREAD_FRESHNESS_MS;
  const out: UnreadGuestMessage[] = [];
  for (const m of raw) {
    const id = Number(m.id);
    const bookingId = Number(m.bookingId);
    const message = typeof m.message === 'string' ? m.message : '';
    const time = typeof m.time === 'string' ? m.time : '';
    if (!Number.isFinite(id) || !Number.isFinite(bookingId)) continue;
    if (!message.trim()) continue;
    // Drop messages older than the freshness window so a re-fire on a
    // long-stale unread doesn't reply hours after the fact. Window matches
    // the operator panel's 120-min visibility so nothing shown as actionable
    // unread is silently skipped here.
    if (time) {
      const t = new Date(time).getTime();
      if (Number.isFinite(t) && t < freshnessCutoff) continue;
    }
    out.push({ id, bookingId, message, time });
  }
  return out;
}

// ─── Pull-style: new bookings Telegram notification ──────────────────────────

/**
 * Fetch recently-modified bookings DIRECTLY from Beds24 and fire a
 * Telegram notification for any that are brand-new (bookingTime within
 * the last 30 min) and not already notified.
 *
 * We deliberately do NOT read `baker:beds24-bookings-cache` here. That
 * cache only refreshes when an operator opens the dashboard — so a
 * booking landing outside operator hours would never appear in the
 * cache, and the Telegram would never fire until somebody loaded the
 * app. Hitting Beds24 directly removes that dependency: Telegram now
 * arrives within seconds regardless of dashboard activity.
 *
 * Cost: one extra Beds24 `/bookings?modifiedFrom=...` call per webhook
 * fire (typically <500ms, returns at most a handful of recently-modified
 * bookings). The per-booking `notified:booking:*` lock prevents duplicate
 * sends across overlapping polls.
 */
async function pollAndNotifyNewBookings(redis: Redis | null): Promise<void> {
  // Redis is needed for the per-booking dedupe lock further down the
  // pipeline. Without it we'd risk re-sending the same Telegram on every
  // SYNC_ROOM fire, so just bail.
  if (!redis) return;

  let token: string;
  try {
    token = await getAccessToken();
  } catch (err) {
    console.error('[new-booking poll] Beds24 token fetch failed:', err);
    return;
  }

  // 5-minute lookback is wider than (debounce ✕ retry-burst) + Vercel
  // cold-start budget, so a SYNC_ROOM landing slightly late still picks
  // up the booking. Per-booking dedupe handles the resulting overlap.
  const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const params = new URLSearchParams();
  params.set('modifiedFrom', since);
  // Only statuses we'd actually notify on — keeps the payload small and
  // avoids parsing cancelled/black bookings just to discard them.
  params.append('status', 'confirmed');
  appendSyncedPropertyIds(params);
  params.append('status', 'new');

  let fetched: CachedBooking[];
  try {
    const res = await fetch(`${BEDS24_API_BASE}/bookings?${params}`, {
      headers: { token },
      cache: 'no-store',
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(
        `[new-booking poll] Beds24 ${res.status}: ${text.slice(0, 200)}`,
      );
      return;
    }
    const json = await res.json();
    fetched = Array.isArray(json) ? json : (json.data ?? []);
  } catch (err) {
    console.error('[new-booking poll] Beds24 fetch failed:', err);
    return;
  }

  const now = Date.now();
  for (const b of fetched) {
    if (!b.bookingTime) continue;
    const age = now - new Date(b.bookingTime).getTime();
    if (age > NEW_BOOKING_WINDOW_MS || age < 0) continue;
    try {
      await maybeNotifyNewBooking(b);
    } catch (err) {
      console.error(`[beds24 webhook] notify failed for booking ${b.id}:`, err);
    }
  }
}

interface ProcessArgs {
  bookingId: number;
  messageId: number;
  messageText: string;
  /** Optional: payload-provided booking. Pull-style flow leaves this undefined
   *  and the reservation context is loaded from Redis cache instead. */
  booking?: CachedBooking;
  /** When true, skip the dedupe step inside this function — the caller has
   *  already added the message id to `baker:auto-reply:processed`. Used by
   *  the polling loop where dedupe happens at the top so it's shared with
   *  the invoice flow. */
  skipDedupe?: boolean;
}

/**
 * AI review-mode handler: compose a KB-grounded reply for ONE guest message
 * and queue it for operator approval (pending-drafts). Never auto-sends. Used
 * while AI_REVIEW_ALL is on. Always persists a pending draft (even an empty
 * one) so the message still surfaces for the operator if composing fails.
 */
interface AiReviewArgs {
  redis: Redis | null;
  bookingId: number;
  messageId: number;
  messageText: string;
  /** Urgent messages are always answered by a human — never auto-sent. */
  urgent?: boolean;
  /** Why it is urgent (alert labels) — steers the holding-reply draft. */
  urgentLabels?: string[];
}

async function aiReviewDraft(args: AiReviewArgs): Promise<void> {
  const { redis, bookingId, messageId, messageText, urgent, urgentLabels } = args;
  const reservationNumber = `BH-${bookingId}`;

  // Detect the guest's language (+ category for a nicer panel label). The
  // language is stored so the approve step can translate the Czech draft into
  // it on send.
  const detection = await detectAutoReplyCategory(messageText);

  const reservation = await buildReservationContext(redis, bookingId);

  // Assigned parking space(s) (best-effort) for the booking-facts block — one
  // per apartment when the guest booked several.
  let parkingSpaces: ParkingAssignment[] = [];
  if (reservation && redis) {
    try {
      const parking = await computeBookingParking(redis, reservation);
      parkingSpaces = parking.spacesByReservation.get(reservationNumber) ?? [];
    } catch (err) {
      console.warn(`[ai-review] parking compute failed for ${bookingId}:`, err);
    }
  }

  // Rate-driven perks (early check-in / late checkout) for THIS booking, so the
  // AI grants a late checkout to a Flexi guest but not to a Non-Refundable one.
  const perks = await resolveRatePerks(redis, bookingId, reservation);

  const history = await fetchRecentConversation(bookingId, 12);

  let draftText = '';
  let model = 'claude-sonnet-4-6';
  try {
    const result = await composeAiReply({
      guestMessage: messageText,
      reservation,
      parkingSpaces,
      perks,
      history,
      language: detection.language,
      urgent: urgent ? { labels: urgentLabels ?? [] } : undefined,
    });
    draftText = result.draftText;
    model = result.model;
  } catch (err) {
    console.error(`[ai-review] compose failed for ${bookingId}:`, err);
  }

  // ── Per-category auto-send gate ────────────────────────────────────────────
  // Categories the operator flipped to auto-send (Postgres app_settings) skip
  // the review queue: the composed Czech draft is translated and sent straight
  // to the guest. Everything else — plus 'other', empty/SKIP drafts, and
  // low-confidence detections — still queues for approval. Fail-safe: any error
  // (config read, translate, or send) falls through to the review queue.
  // Two more reasons to hold back even an enabled category: the message is
  // urgent (a human answers those), or the operator has written to this guest
  // in the last 24 h (a canned reply on top of a human conversation reads as
  // a bot butting in — e.g. "thanks!" after the operator fixed something).
  let holdReason = '';
  if (urgent) holdReason = 'urgent message — auto-send held for the operator';
  else if (await isOperatorActive(redis, bookingId, history)) {
    holdReason = 'operator replied in the last 24 h — auto-send paused';
  }

  if (
    !holdReason &&
    draftText &&
    detection.category !== 'other' &&
    detection.confidence >= CONFIDENCE_THRESHOLD
  ) {
    let enabled = false;
    try {
      enabled = (await readAutoSendCategories()).includes(detection.category);
    } catch (err) {
      console.warn(`[ai-review] auto-send config read failed for ${bookingId}:`, err);
    }
    if (enabled) {
      const targetLang = detection.language;
      try {
        const textToSend =
          targetLang && targetLang.toLowerCase() !== 'cs'
            ? await translateReplyToGuest(draftText, targetLang)
            : draftText;
        const result = await sendAutoMessage(bookingId, textToSend);
        await appendLog(redis, {
          id: makeLogId(),
          beds24MessageId: messageId,
          beds24SentMessageId: result.messageId,
          bookingId,
          reservationNumber,
          category: detection.category,
          confidence: detection.confidence,
          language: detection.language,
          action: 'sent',
          sentText: textToSend,
          guestMessage: messageText,
          detail: `auto-sent — category '${detection.category}' is enabled (${model})${
            targetLang && targetLang.toLowerCase() !== 'cs' ? `; translated to ${targetLang}` : ''
          }`,
          decidedAt: new Date().toISOString(),
        });
        console.log(`[ai-review] booking ${bookingId} msg ${messageId} → AUTO-SENT (${detection.category})`);
        return;
      } catch (err) {
        console.error(`[ai-review] auto-send failed for ${bookingId}, queuing for review:`, err);
        await appendLog(redis, {
          id: makeLogId(),
          beds24MessageId: messageId,
          beds24SentMessageId: null,
          bookingId,
          reservationNumber,
          category: detection.category,
          confidence: detection.confidence,
          language: detection.language,
          action: 'errored',
          sentText: null,
          guestMessage: messageText,
          detail: `auto-send failed (${err instanceof Error ? err.message : String(err)}) — queued for operator`,
          decidedAt: new Date().toISOString(),
        });
        // fall through to persist the pending draft + queued-draft log below
      }
    }
  }

  if (redis) {
    await persistPendingDraft(redis, {
      beds24MessageId: messageId,
      bookingId,
      reservationNumber,
      guestMessageText: messageText,
      guestMessageTime: new Date().toISOString(),
      category: detection.category,
      confidence: detection.confidence,
      language: detection.language,
      draftText,
      // Czech-first: the draft is in Czech; the approve step translates it to
      // the guest's language before sending.
      draftLanguage: 'cs',
      targetLanguage: detection.language,
      createdAt: new Date().toISOString(),
    });
  }

  await appendLog(redis, {
    id: makeLogId(),
    beds24MessageId: messageId,
    beds24SentMessageId: null,
    bookingId,
    reservationNumber,
    category: detection.category,
    confidence: detection.confidence,
    language: detection.language,
    action: 'queued-draft',
    sentText: null,
    guestMessage: messageText,
    detail:
      (draftText
        ? `AI review-mode draft in Czech (${model}); sends in ${detection.language || 'guest language'}`
        : `AI review-mode: no draft produced (${model}) — operator to handle`) +
      (holdReason ? ` · ${holdReason}` : ''),
    decidedAt: new Date().toISOString(),
  });

  console.log(
    `[ai-review] booking ${bookingId} msg ${messageId} → ${draftText ? 'draft queued' : 'queued (no draft)'}`,
  );
}

async function processGuestMessage(args: ProcessArgs): Promise<void> {
  const { bookingId, messageId, messageText, booking, skipDedupe } = args;
  const redis = getRedis();
  const reservationNumber = `BH-${bookingId}`;

  // ── Step 1: dedupe (skipped when the caller already deduped) ───────────────
  if (redis && !skipDedupe) {
    // Claim eagerly (atomic SADD) so a retry from Beds24 doesn't double-send
    const claimed = await redis.sadd(PROCESSED_KEY, String(messageId));
    if (!claimed) {
      console.log(`[auto-reply] msg ${messageId} already processed — skipping`);
      return;
    }
  }

  // ── Step 2: detect category ────────────────────────────────────────────────
  const detection = await detectAutoReplyCategory(messageText);
  console.log(
    `[auto-reply] msg ${messageId} (booking ${bookingId}) → category=${detection.category} conf=${detection.confidence.toFixed(2)} lang=${detection.language}`,
  );

  // invoice-request shouldn't reach this function — tryInvoiceFlow above
  // handles it — but if it does (e.g. confidence below threshold for
  // the invoice path), treat it as "other" and queue for the operator
  // rather than passing an unsupported category to buildTemplate.
  if (
    detection.category === 'other' ||
    detection.category === 'invoice-request' ||
    detection.confidence < CONFIDENCE_THRESHOLD
  ) {
    // Queue for the operator's "Unread messages" panel. We still try to
    // draft a candidate reply so the operator doesn't type from scratch
    // — but it's best-effort; empty draft is fine.
    let draftText = '';
    try {
      const draftReservation = await buildReservationContext(redis, bookingId, booking);
      if (draftReservation) {
        const result = await draftAutoReply({
          guestMessage: messageText,
          category: detection.category,
          language: detection.language,
          reservation: draftReservation,
        });
        // The drafter returns the literal "SKIP" when it doesn't have
        // enough grounding to write something useful. Treat that as
        // "no draft" so the operator gets a clean slate.
        draftText = result.draftText === 'SKIP' ? '' : result.draftText;
      }
    } catch (err) {
      console.warn(`[auto-reply] draft for other-message ${messageId} failed:`, err);
    }

    if (redis) {
      await persistPendingOther(redis, {
        beds24MessageId: messageId,
        bookingId,
        reservationNumber,
        guestMessageText: messageText,
        guestMessageTime: new Date().toISOString(),
        draftText,
        confidence: detection.confidence,
        language: detection.language,
        createdAt: new Date().toISOString(),
      });
    }

    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: messageId,
      beds24SentMessageId: null,
      bookingId,
      reservationNumber,
      category: detection.category,
      confidence: detection.confidence,
      language: detection.language,
      action: 'queued-other',
      sentText: null,
      detail:
        detection.category === 'other'
          ? 'classified as other — queued for operator'
          : `confidence ${detection.confidence.toFixed(2)} below threshold — queued for operator`,
      decidedAt: new Date().toISOString(),
    });
    return;
  }

  // ── Review-only gate (test phase) ──────────────────────────────────────────
  // For categories under trial, never auto-send: render the EXACT reply that
  // would have gone out (correct sub-case + translated) and queue it for
  // operator approval (pending-drafts) instead. Bypasses the one-shot lock and
  // daily rate limit so every message surfaces a fresh, correctly-classified
  // draft. Remove the category from REVIEW_ONLY_CATEGORIES to resume auto-send.
  if (REVIEW_ONLY_CATEGORIES.has(detection.category)) {
    const reviewReservation = await buildReservationContext(redis, bookingId, booking);
    if (!reviewReservation) {
      await appendLog(redis, {
        id: makeLogId(),
        beds24MessageId: messageId,
        beds24SentMessageId: null,
        bookingId,
        reservationNumber,
        category: detection.category,
        confidence: detection.confidence,
        language: detection.language,
        action: 'errored',
        sentText: null,
        detail: 'reservation context unavailable (review mode)',
        decidedAt: new Date().toISOString(),
      });
      return;
    }
    const reviewParking = await computeBookingParking(redis, reviewReservation);
    const reviewBuilt = buildTemplate(
      detection.category,
      reviewReservation,
      reviewParking,
      detection.parkingIntent,
    );
    if (!reviewBuilt) {
      await appendLog(redis, {
        id: makeLogId(),
        beds24MessageId: messageId,
        beds24SentMessageId: null,
        bookingId,
        reservationNumber,
        category: detection.category,
        confidence: detection.confidence,
        language: detection.language,
        action: 'skipped-no-template',
        sentText: null,
        detail: `no template for ${detection.category} on room ${reviewReservation.room} (review mode)`,
        decidedAt: new Date().toISOString(),
      });
      return;
    }
    const reviewText = await renderAutoReply(
      reviewBuilt,
      reviewReservation.firstName,
      detection.language,
    );
    if (redis) {
      await persistPendingDraft(redis, {
        beds24MessageId: messageId,
        bookingId,
        reservationNumber,
        guestMessageText: messageText,
        guestMessageTime: new Date().toISOString(),
        category: detection.category,
        confidence: detection.confidence,
        language: detection.language,
        draftText: reviewText,
        parkingIntent: detection.parkingIntent,
        createdAt: new Date().toISOString(),
      });
    }
    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: messageId,
      beds24SentMessageId: null,
      bookingId,
      reservationNumber,
      category: detection.category,
      confidence: detection.confidence,
      language: detection.language,
      action: 'queued-draft',
      sentText: null,
      detail: `review mode (${detection.category}${detection.parkingIntent ? `/${detection.parkingIntent}` : ''}) — rendered reply queued for operator approval`,
      decidedAt: new Date().toISOString(),
    });
    console.log(
      `[auto-reply] review mode — queued ${detection.category}/${detection.parkingIntent ?? '-'} draft for booking ${bookingId}`,
    );
    return;
  }

  // ── One-shot per-category lock check ───────────────────────────────────────
  // Even if this is a recognised, high-confidence category, only the FIRST
  // such question per booking auto-sends. Subsequent messages on the same
  // category get drafted for operator approval — protects against the
  // canned reply firing on every follow-up. For parking the lock is keyed per
  // sub-intent, so answering "where's my spot?" doesn't suppress a later
  // "can I charge my EV?".
  if (redis) {
    const locked = await isCategoryLocked(redis, bookingId, detection.category, detection.parkingIntent);
    if (locked) {
      // Build reservation context so the drafter has guest name + room.
      // If it fails (cache miss) we still queue the message with empty
      // draft — operator sees the question and types the reply.
      let draftText = '';
      const draftReservation = await buildReservationContext(redis, bookingId, booking);
      if (draftReservation) {
        try {
          const result = await draftAutoReply({
            guestMessage: messageText,
            category: detection.category,
            language: detection.language,
            reservation: draftReservation,
          });
          draftText = result.draftText === 'SKIP' ? '' : result.draftText;
        } catch (err) {
          console.warn(`[auto-reply] draft for follow-up ${messageId} failed:`, err);
        }
      }

      await persistPendingDraft(redis, {
        beds24MessageId: messageId,
        bookingId,
        reservationNumber,
        guestMessageText: messageText,
        guestMessageTime: new Date().toISOString(),
        category: detection.category,
        confidence: detection.confidence,
        language: detection.language,
        draftText,
        createdAt: new Date().toISOString(),
      });

      await appendLog(redis, {
        id: makeLogId(),
        beds24MessageId: messageId,
        beds24SentMessageId: null,
        bookingId,
        reservationNumber,
        category: detection.category,
        confidence: detection.confidence,
        language: detection.language,
        action: 'queued-draft',
        sentText: null,
        detail: `category ${detection.category} already auto-replied for this booking — drafted for operator`,
        decidedAt: new Date().toISOString(),
      });
      console.log(
        `[auto-reply] booking ${bookingId} ${detection.category} already auto-replied — drafted follow-up for operator`,
      );
      return;
    }
  }

  // ── Step 3: rate limit ─────────────────────────────────────────────────────
  if (redis) {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const counterKey = `${RATE_LIMIT_PREFIX}:${bookingId}:${day}`;
    const count = Number((await redis.get(counterKey)) ?? 0);
    if (count >= MAX_AUTO_REPLIES_PER_BOOKING_PER_DAY) {
      console.log(`[auto-reply] booking ${bookingId} hit daily cap (${count}) — skipping`);
      await appendLog(redis, {
        id: makeLogId(),
        beds24MessageId: messageId,
        beds24SentMessageId: null,
        bookingId,
        reservationNumber,
        category: detection.category,
        confidence: detection.confidence,
        language: detection.language,
        action: 'skipped-rate-limit',
        sentText: null,
        detail: `${count} auto-replies already sent for this booking today`,
        decidedAt: new Date().toISOString(),
      });
      return;
    }
  }

  // ── Step 4: build reservation context for templates ───────────────────────
  const reservation = await buildReservationContext(redis, bookingId, booking);
  if (!reservation) {
    console.warn(`[auto-reply] no reservation context for booking ${bookingId} — skipping`);
    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: messageId,
      beds24SentMessageId: null,
      bookingId,
      reservationNumber,
      category: detection.category,
      confidence: detection.confidence,
      language: detection.language,
      action: 'errored',
      sentText: null,
      detail: 'reservation context unavailable',
      decidedAt: new Date().toISOString(),
    });
    return;
  }

  // ── Step 5: build the template ─────────────────────────────────────────────
  const parking = await computeBookingParking(redis, reservation);
  const built = buildTemplate(detection.category, reservation, parking, detection.parkingIntent);
  if (!built) {
    console.log(`[auto-reply] no template for ${detection.category} on ${reservation.room} — skipping`);
    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: messageId,
      beds24SentMessageId: null,
      bookingId,
      reservationNumber,
      category: detection.category,
      confidence: detection.confidence,
      language: detection.language,
      action: 'skipped-no-template',
      sentText: null,
      detail: `category ${detection.category} not applicable for room ${reservation.room}`,
      decidedAt: new Date().toISOString(),
    });
    return;
  }

  // ── Step 6: render + delay + send ──────────────────────────────────────────
  const finalText = await renderAutoReply(built, reservation.firstName, detection.language);

  // 10-second "natural feel" pause so the auto-reply doesn't betray itself
  // as a bot. Inside an `after()` block so we don't hold up the webhook response.
  await sleep(NATURAL_FEEL_DELAY_MS);

  let sentMessageId: number | null = null;
  try {
    const sendResult = await sendAutoMessage(bookingId, finalText);
    sentMessageId = sendResult.messageId;
  } catch (err) {
    console.error(`[auto-reply] send failed for booking ${bookingId}:`, err);
    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: messageId,
      beds24SentMessageId: null,
      bookingId,
      reservationNumber,
      category: detection.category,
      confidence: detection.confidence,
      language: detection.language,
      action: 'errored',
      sentText: finalText,
      detail: err instanceof Error ? err.message : String(err),
      decidedAt: new Date().toISOString(),
    });
    return;
  }

  // ── Step 7: rate-limit counter + per-category lock + task creation ─────────
  let action: AutoReplyLogEntry['action'] = 'sent';
  if (redis) {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const counterKey = `${RATE_LIMIT_PREFIX}:${bookingId}:${day}`;
    await redis.incr(counterKey);
    await redis.expire(counterKey, 48 * 60 * 60); // 48h auto-cleanup

    // Set the one-shot per-category lock so any follow-up message in this
    // category for this booking goes through the operator approval queue
    // rather than auto-sending again. Keyed per parking sub-intent so each
    // distinct parking question can still auto-reply once.
    await lockCategory(redis, bookingId, detection.category, detection.parkingIntent);

    if (detection.category === 'early-checkin' || detection.category === 'late-checkout') {
      await appendIssueToReservation(
        redis,
        reservationNumber,
        detection.category,
        messageText,
        reservation,
      );
      action = 'sent-with-task';
    }
  }

  await appendLog(redis, {
    id: makeLogId(),
    beds24MessageId: messageId,
    beds24SentMessageId: sentMessageId,
    bookingId,
    reservationNumber,
    category: detection.category,
    confidence: detection.confidence,
    language: detection.language,
    action,
    sentText: finalText,
    decidedAt: new Date().toISOString(),
  });
  console.log(`[auto-reply] sent ${detection.category} reply to booking ${bookingId}`);
}

// ─── Reservation context helpers ─────────────────────────────────────────────

/**
 * The bookings cache only refreshes when the dashboard syncs, so a guest who
 * writes minutes after booking ("can we check in early?" — common) isn't in it
 * yet. The reply then had no name, rate or perks: BH-95788868 was told 15:00
 * although its Standard rate includes early check-in. On a cache miss we read
 * the booking and its group straight from Beds24 (read-only GETs), memoised
 * per booking for a few minutes so one message's several lookups cost one call.
 *
 * `masterId=X` returns X plus its sub-bookings; asked about a sub it returns
 * only the sub, so a sub costs a second call for the whole group.
 */
const LIVE_BOOKING_TTL_MS = 5 * 60 * 1000;
const liveBookingMemo = new Map<number, { at: number; rows: CachedBooking[] }>();

async function fetchLiveBookingGroup(bookingId: number): Promise<CachedBooking[]> {
  const hit = liveBookingMemo.get(bookingId);
  if (hit && Date.now() - hit.at < LIVE_BOOKING_TTL_MS) return hit.rows;

  const byMaster = async (token: string, masterId: number): Promise<CachedBooking[]> => {
    const params = new URLSearchParams({ masterId: String(masterId), includeInfoItems: 'true' });
    const res = await fetch(`${BEDS24_API_BASE}/bookings?${params}`, { headers: { token }, cache: 'no-store' });
    if (!res.ok) throw new Error(`Beds24 ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const json = await res.json();
    return Array.isArray(json) ? json : (json.data ?? []);
  };

  try {
    const token = await getAccessToken();
    let rows = await byMaster(token, bookingId);
    const self = rows.find((r) => r.id === bookingId);
    if (self?.masterId && self.masterId !== bookingId) rows = await byMaster(token, Number(self.masterId));
    if (!rows.some((r) => r.id === bookingId)) return []; // not found — don't memoise, a retry may see it
    liveBookingMemo.set(bookingId, { at: Date.now(), rows });
    console.log(`[auto-reply] booking ${bookingId} not cached yet — read live from Beds24 (${rows.length} in group)`);
    return rows;
  } catch (err) {
    console.warn(`[auto-reply] live booking fetch failed for ${bookingId}:`, err);
    return [];
  }
}

/** The raw booking from the cache, else live from Beds24 (see above). */
async function findRawBooking(redis: Redis | null, bookingId: number): Promise<CachedBooking | undefined> {
  if (redis) {
    const cached = (await redis.get<Record<string, CachedBooking>>(BOOKINGS_CACHE_KEY)) ?? {};
    if (cached[String(bookingId)]) return cached[String(bookingId)];
  }
  return (await fetchLiveBookingGroup(bookingId)).find((r) => r.id === bookingId);
}

/**
 * Effective early check-in / late checkout for one booking.
 *
 *   1. The perk map the bookings sync publishes is authoritative — it carries
 *      the operator's overrides and the dashboard's merged-group rate.
 *   2. A booking the sync HAS seen (it's in the rate-types map) but that has no
 *      perk entry genuinely has no perks (Non-Refundable, One-Night, …).
 *   3. A booking the sync hasn't seen yet (made minutes ago — the maps only
 *      refresh when the dashboard syncs) is derived on the spot with the same
 *      formula, instead of being told "not included" just for being new —
 *      from the raw booking (cache or live Beds24) when no Reservation could
 *      be built, e.g. it still sits on a virtual room.
 *
 * Returns undefined only when nothing at all is known, which the composer
 * treats as "don't promise either way".
 */
async function resolveRatePerks(
  redis: Redis | null,
  bookingId: number,
  reservation: Reservation | null,
): Promise<{ earlyCheckIn: boolean; lateCheckout: boolean } | undefined> {
  const reservationNumber = `BH-${bookingId}`;
  if (redis) {
    try {
      const [perkMap, rateMap] = await Promise.all([
        redis.get<Record<string, { earlyCheckIn?: boolean; lateCheckout?: boolean }>>(RATE_PERKS_KEY),
        redis.get<Record<string, RateType>>(RATE_TYPES_KEY),
      ]);
      const p = perkMap?.[reservationNumber];
      if (p) return { earlyCheckIn: !!p.earlyCheckIn, lateCheckout: !!p.lateCheckout };
      if (rateMap && reservationNumber in rateMap) return { earlyCheckIn: false, lateCheckout: false };
    } catch (err) {
      console.warn(`[ai-review] perk lookup failed for ${reservationNumber}:`, err);
    }
  }
  if (reservation?.rateType || reservation?.paidExtras) {
    const eff = effectiveRatePerks(
      autoRatePerks(reservation.rateType, reservation.reservationDate, reservation.channel, reservation.paidExtras),
      reservation.perkOverrides,
    );
    return { earlyCheckIn: eff.earlyCheckIn, lateCheckout: eff.lateCheckout };
  }
  if (!reservation) {
    try {
      const raw = await findRawBooking(redis, bookingId);
      if (raw) {
        const mapped = mapToReservation(raw as unknown as Beds24Booking);
        const own = (
          await readAllReservationOverrides<{ rateTypeOverride?: RateType; perkOverrides?: PerkOverrides }>()
        )[reservationNumber];
        const rateType = own?.rateTypeOverride ?? mapped.rateType;
        if (rateType || mapped.paidExtras) {
          const eff = effectiveRatePerks(
            autoRatePerks(rateType, mapped.reservationDate, mapped.channel, mapped.paidExtras),
            own?.perkOverrides,
          );
          return { earlyCheckIn: eff.earlyCheckIn, lateCheckout: eff.lateCheckout };
        }
      }
    } catch (err) {
      console.warn(`[ai-review] raw-booking perk derivation failed for ${reservationNumber}:`, err);
    }
  }
  return undefined;
}


/**
 * Build a minimal Reservation shape for template purposes from the cached
 * Beds24 booking + local-state overrides. Avoids re-running the full
 * bookings/route.ts pipeline (mergeGroupedBookings + mapToReservation etc.)
 * — we only need firstName, room, linkedRooms, parkingOverride.
 *
 * `linkedRooms` is best-effort: we look up siblings via masterId in the
 * cache. Multi-unit packages via the [GROUP:xxx] comment marker fall
 * through to single-room handling — the wifi reply will then only list
 * the primary room. That's an acceptable v1 trade-off.
 */
async function buildReservationContext(
  redis: Redis | null,
  bookingId: number,
  /** Optional payload-provided booking — pull-style doesn't carry one, in
   *  which case all context is read from the bookings cache. */
  webhookBooking?: CachedBooking,
): Promise<Reservation | null> {
  let cached: Record<string, CachedBooking> = {};
  if (redis) {
    cached = (await redis.get<Record<string, CachedBooking>>(BOOKINGS_CACHE_KEY)) ?? {};
  }

  // Prefer cached booking (it has fields the webhook payload might omit) —
  // fall back to webhook payload data, then to a live Beds24 read, if the cache
  // hasn't ingested this booking yet.
  const cachedThis = cached[String(bookingId)];
  let b: CachedBooking | undefined = cachedThis ?? webhookBooking;
  if (!b) {
    const live = await fetchLiveBookingGroup(bookingId);
    b = live.find((r) => r.id === bookingId);
    // Its group siblings are just as new — make them visible to linkedRooms below.
    for (const r of live) if (r.id && !cached[String(r.id)]) cached[String(r.id)] = r;
  }
  if (!b) {
    // Not in the cache and not readable from Beds24 → can't render templates safely
    return null;
  }

  const primaryRoomId = Number(b.roomId);
  const primaryRoom = UNIT_MAP[primaryRoomId];
  if (!primaryRoom) {
    // Virtual-room booking with no physical roomId assigned yet — skip
    return null;
  }

  // The guest's other apartments in the SAME group. Booking.com sells several
  // rooms as several bookings tied by masterId: the subs point at the master,
  // the master itself carries none. Read the group from either end — guests
  // usually write on the master, and only looking for a masterId on THIS
  // booking showed BH-93698209 (K.102 + O.308 + K.103) as a K.102 stay.
  const linkedRooms: string[] = [];
  const groupId = b.masterId ? Number(b.masterId) : bookingId;
  for (const other of Object.values(cached)) {
    if (other.id === bookingId) continue;
    if (other.status === 'cancelled' || other.status === 'canceled') continue;
    if (other.id !== groupId && Number(other.masterId) !== groupId) continue;
    const r = UNIT_MAP[Number(other.roomId)];
    if (r && r !== primaryRoom && !linkedRooms.includes(r)) {
      linkedRooms.push(r);
    }
  }

  // Apply local-state overrides (parkingOverride + additionalEmail).
  // additionalEmail is needed by autoCompleteInvoiceRequest as a fallback
  // when the chat extraction couldn't pull an email.
  // Overrides go through the flag-aware store (its own backend), so this read is
  // no longer gated on the webhook's Redis client being present.
  let parkingOverride: string | undefined;
  let additionalEmail = '';
  const overrides = await readAllReservationOverrides<{
    parkingOverride?: string;
    extraParkingSpaces?: string[];
    additionalEmail?: string;
    rateTypeOverride?: RateType;
    perkOverrides?: PerkOverrides;
  }>();
  const own = overrides[`BH-${bookingId}`];
  parkingOverride = own?.parkingOverride;
  additionalEmail = own?.additionalEmail ?? '';

  // Nationality (drives the Czech vocative greeting), rate plan and booking
  // date (drive early check-in / late checkout perks) come from the SAME
  // mapper the dashboard uses, so the chat sees exactly what Transactions
  // shows. Best-effort: a mapping failure just leaves them blank.
  let nationality = '';
  let rateType: RateType | undefined;
  let reservationDate = '';
  try {
    const mapped = mapToReservation(b as unknown as Beds24Booking);
    nationality = mapped.nationality ?? '';
    rateType = own?.rateTypeOverride ?? mapped.rateType ?? undefined;
    reservationDate = mapped.reservationDate ?? '';
  } catch (err) {
    console.warn(`[auto-reply] reservation mapping failed for ${bookingId}:`, err);
  }

  // Build a minimal Reservation just for what the templates need.
  // Fields not used by buildTemplate are left as sensible defaults.
  return {
    reservationNumber: `BH-${bookingId}`,
    isBlackout: false,
    firstName: b.firstName ?? webhookBooking?.firstName ?? '',
    lastName: b.lastName ?? webhookBooking?.lastName ?? '',
    channel: 'Direct',
    room: primaryRoom,
    linkedRooms: linkedRooms.length > 0 ? linkedRooms : undefined,
    checkInDate: b.arrival ?? webhookBooking?.arrival ?? '',
    checkOutDate: b.departure ?? webhookBooking?.departure ?? '',
    reservationDate,
    bookingTimestamp: '',
    numberOfNights: 0,
    numberOfGuests: 0,
    email: '',
    phone: '',
    price: 0,
    nationality,
    ...(rateType ? { rateType } : {}),
    ...(own?.perkOverrides ? { perkOverrides: own.perkOverrides } : {}),
    cleaningStatus: 'Pending',
    paymentStatus: 'Unpaid',
    amountPaid: 0,
    commissionAmount: 0,
    paymentChargeAmount: 0,
    additionalEmail,
    paymentStatusOverride: null,
    notes: '',
    manualFlagOverrides: {},
    ratingStatus: 'none',
    invoiceData: null,
    invoiceStatus: 'Not Issued',
    parkingOverride,
    ...(own?.extraParkingSpaces?.length ? { extraParkingSpaces: own.extraParkingSpaces } : {}),
  };
}

/**
 * Parking for every active reservation, computed on the SAME merged
 * reservations the dashboard uses, so a reply names the spaces the drawer
 * shows. A guest with several apartments is one reservation holding one space
 * per apartment; computing per raw Beds24 booking made BH-93698209
 * (K.102 + O.308 + K.103) look like a one-space stay, and Zuzana declined the
 * guest's second car. Every other booking of a group is aliased to the
 * group's reservation, since the guest may write on any of them.
 */
async function computeBookingParking(redis: Redis | null, reservation: Reservation): Promise<ParkingResult> {
  const cached = redis ? ((await redis.get<Record<string, CachedBooking>>(BOOKINGS_CACHE_KEY)) ?? {}) : {};
  // A booking too new for the cache (read live in buildReservationContext)
  // still needs its space — add it and its group so it's assigned as the
  // dashboard will once it syncs.
  const ownId = Number(reservation.reservationNumber.replace(/^BH-/, ''));
  if (ownId && !cached[String(ownId)]) {
    for (const r of await fetchLiveBookingGroup(ownId)) if (r.id && !cached[String(r.id)]) cached[String(r.id)] = r;
  }
  const overrides = await readAllReservationOverrides<{
    parkingOverride?: string;
    parkingUse?: ParkingUse | null;
    extraParkingSpaces?: string[];
  }>();

  // Copies: the merge sums prices onto the master in place.
  const live = Object.values(cached)
    .filter((b) => b.status !== 'cancelled' && b.status !== 'canceled' && b.id && b.roomId && b.arrival && b.departure)
    .map((b) => ({ ...b }) as unknown as Beds24Booking);
  const all = mergeGroupedBookings(live).map((b) => {
    const r = mapToReservation(b);
    const own = overrides[r.reservationNumber];
    return {
      ...r,
      parkingOverride: own?.parkingOverride,
      ...(own?.parkingUse ? { parkingUse: own.parkingUse } : {}),
      ...(own?.extraParkingSpaces?.length ? { extraParkingSpaces: own.extraParkingSpaces } : {}),
    };
  });
  const parking = computeParking(all.length > 0 ? all : [reservation]);

  for (const b of live) {
    if (!b.masterId || b.masterId === b.id) continue;
    const group = `BH-${b.masterId}`;
    const spaces = parking.spacesByReservation.get(group);
    if (!spaces || parking.spacesByReservation.has(`BH-${b.id}`)) continue;
    parking.spacesByReservation.set(`BH-${b.id}`, spaces);
    parking.byReservation.set(`BH-${b.id}`, parking.byReservation.get(group) ?? null);
  }
  return parking;
}

// ─── Task creation (early-checkin / late-checkout) ───────────────────────────

// ─── Pending drafts & pending others (operator approval queue) ───────────────

/**
 * A message that the auto-reply pipeline classified into a known category
 * BUT did NOT auto-send — because the per-booking per-category one-shot
 * lock had already fired. The drafter wrote a candidate reply; the
 * operator approves, edits, or dismisses from the unread-messages panel.
 */
export interface PendingDraft {
  beds24MessageId: number;
  bookingId: number;
  reservationNumber: string;
  guestMessageText: string;
  guestMessageTime: string;
  category: AutoReplyCategory;
  /** Parking sub-intent when category==='parking' — surfaced for the operator
   *  and for audit. Undefined for every other category. */
  parkingIntent?: ParkingIntent;
  confidence: number;
  language: string;
  draftText: string;
  /** Czech-first AI drafts: the language `draftText` is written in ('cs'), and
   *  the guest's language to translate it into on send. Absent on legacy
   *  (already guest-language) drafts, which send as-is. */
  draftLanguage?: string;
  targetLanguage?: string;
  /** ISO timestamp when the draft was created (used for stale cleanup). */
  createdAt: string;
}

/**
 * An unread guest message that classified as `other` (or below the
 * confidence threshold). The operator handles these manually — we still
 * draft a candidate reply when possible, but it's optional context for
 * the operator, not a queued auto-send.
 */
export interface PendingOther {
  beds24MessageId: number;
  bookingId: number;
  reservationNumber: string;
  guestMessageText: string;
  guestMessageTime: string;
  /** AI's best-effort draft for the operator to use as a starting point.
   *  Empty string when the drafter declined (e.g. SKIP) or errored. */
  draftText: string;
  confidence: number;
  language: string;
  createdAt: string;
}

// Optional `subKey` namespaces the lock below the category — used to key
// the parking lock per sub-intent so each distinct parking question can
// still auto-reply once.
function categoryLockKey(
  bookingId: number,
  category: AutoReplyCategory,
  subKey?: string,
): string {
  const base = `${CATEGORY_SENT_PREFIX}:${bookingId}:${category}`;
  return subKey ? `${base}:${subKey}` : base;
}

async function isCategoryLocked(
  redis: Redis,
  bookingId: number,
  category: AutoReplyCategory,
  subKey?: string,
): Promise<boolean> {
  const v = await redis.get(categoryLockKey(bookingId, category, subKey));
  return v !== null && v !== undefined;
}

async function lockCategory(
  redis: Redis,
  bookingId: number,
  category: AutoReplyCategory,
  subKey?: string,
): Promise<void> {
  await redis.set(categoryLockKey(bookingId, category, subKey), Date.now(), {
    ex: CATEGORY_LOCK_TTL_SECONDS,
  });
}

async function persistPendingDraft(redis: Redis, entry: PendingDraft): Promise<void> {
  await redis.hset(PENDING_DRAFTS_KEY, {
    [String(entry.beds24MessageId)]: JSON.stringify(entry),
  });
}

async function persistPendingOther(redis: Redis, entry: PendingOther): Promise<void> {
  await redis.hset(PENDING_OTHERS_KEY, {
    [String(entry.beds24MessageId)]: JSON.stringify(entry),
  });
}

async function appendIssueToReservation(
  redis: Redis,
  reservationNumber: string,
  category: 'early-checkin' | 'late-checkout',
  originalMessage: string,
  reservation: Reservation,
): Promise<void> {
  const overrides = await readAllReservationOverrides<{ issues?: Issue[] }>();
  const current = overrides[reservationNumber] ?? {};
  const issues: Issue[] = Array.isArray(current.issues) ? current.issues : [];

  // Actionable date: the actual day of the event — arrival day for
  // early check-in, departure day for late checkout. That's when the
  // operator needs to decide and act, so that's when the task surfaces
  // in the dashboard's "next 7 days" banner.
  const actionableDate =
    (category === 'early-checkin' ? reservation.checkInDate : reservation.checkOutDate) ||
    new Date().toISOString().slice(0, 10);

  // Phrased explicitly as a REQUEST so it's clear nothing has been
  // auto-approved — the operator decides whether to accommodate. The
  // category gets its own visual lane (teal for early, orange for late),
  // distinct from the red "problem" lane which is reserved for actual
  // host-side issues.
  const text =
    category === 'early-checkin'
      ? `REQUEST · early check-in — guest wrote: "${trimQuote(originalMessage)}". Auto-reply offered keys from 12:00 + notify when ready. Operator to confirm timing on the day.`
      : `REQUEST · late checkout — guest wrote: "${trimQuote(originalMessage)}". Auto-reply said we'll confirm. Operator to decide on the day.`;

  const issueCategory: Issue['category'] =
    category === 'early-checkin' ? 'earlyCheckin' : 'lateCheckout';

  const newIssue: Issue = {
    id: `auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    category: issueCategory,
    text,
    actionableDate,
    resolved: false,
    createdAt: new Date().toISOString(),
  };

  overrides[reservationNumber] = {
    ...current,
    issues: [...issues, newIssue],
  };
  await writeAllReservationOverrides(overrides);
}

function trimQuote(s: string): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > 120 ? clean.slice(0, 117) + '…' : clean;
}

// ─── Audit log ───────────────────────────────────────────────────────────────

async function appendLog(redis: Redis | null, entry: AutoReplyLogEntry): Promise<void> {
  if (!redis) return; // best-effort: skip audit logging if Redis env is absent
  const existing = await readAllAutoReplyLog<AutoReplyLogEntry>();
  // Keep most recent 500 entries to bound memory
  const next = [...existing, entry].slice(-500);
  await writeAllAutoReplyLog(next);
}

function makeLogId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

// ─── Multi-turn invoice request flow ─────────────────────────────────────────

interface InvoiceFlowArgs {
  redis: Redis | null;
  bookingId: number;
  messageId: number;
  messageText: string;
}

/**
 * Dispatch the message to the invoice flow IF it belongs there. Returns
 * true when the invoice flow handled the message (the regular auto-reply
 * pipeline should then be skipped). Returns false to let the regular
 * pipeline take over.
 *
 * Decision tree:
 *   1. If this booking has a `pending` invoice request (legacy operator-
 *      driven flow), don't touch it — operator is handling.
 *   2. If `awaiting-info` exists → treat this message as a follow-up,
 *      extract fields, merge, decide auto-complete or wait.
 *   3. Else: check keyword path (existing Booking.com template detector)
 *      and LLM categorisation. If either fires → it's a NEW invoice
 *      request.
 *   4. Otherwise return false — regular pipeline handles it.
 */
async function tryInvoiceFlow(args: InvoiceFlowArgs): Promise<boolean> {
  const { redis, bookingId, messageId, messageText } = args;
  if (!redis) return false;

  const all = await readAllInvoiceRequests();
  const forThisBooking = all.filter(
    (r) => r.reservationNumber === `BH-${bookingId}`,
  );

  // Existing pending request (legacy keyword path created it before this
  // webhook ran) → operator is in control. Don't fire auto-flow.
  const pending = forThisBooking.find((r) => r.status === 'pending');
  if (pending) return false;

  // Existing accepted/auto-completed → already done, nothing more to do here.
  // BUT we still classify this message as invoice-related so the regular
  // pipeline doesn't kick in with the wrong template (e.g. categoriser
  // returning 'other' on a "thanks!" follow-up).
  const completed = forThisBooking.find(
    (r) => r.status === 'accepted' || r.status === 'auto-completed',
  );

  const awaiting = forThisBooking.find((r) => r.status === 'awaiting-info');

  // Follow-up path — already in awaiting-info
  if (awaiting) {
    const surface = await handleInvoiceFollowUp({
      redis,
      messageId,
      messageText,
      request: awaiting,
      allRequests: all,
    });
    return !surface; // surface → let the regular pipeline queue it for the operator
  }

  if (completed) {
    // Guest came back naming an amount that isn't the booking price (typically
    // a "Booking.com pays" discount Beds24 never sees) → hold the open invoice
    // task so the cron can't send the booking price, alert once, and let the
    // message fall through to the operator's draft queue. No auto-ack.
    if (await holdInvoiceForStatedAmount({ redis, request: completed, messageText })) {
      return false;
    }
    // Invoice already auto-completed (or operator-accepted). If the guest
    // is just reassuring / clarifying ("issue it for 1 person", "thanks,
    // looking forward"), AI-draft a short acknowledgement and AUTO-SEND
    // it. The drafter's `invoice-followup` mode is held to a higher bar:
    // any substantive change (cancel, different company, different email,
    // dispute) returns SKIP and falls through to the operator queue.
    const handled = await tryInvoiceFollowUpAutoSend({
      redis,
      bookingId,
      messageId,
      messageText,
      completed,
    });
    return handled;
  }

  // No existing record — is THIS message a new invoice request?
  // Two parallel detection paths run in any order.
  const keywordHit = isInvoiceRequest(messageText);
  let detected = keywordHit;
  let language = '';
  if (!detected) {
    const detection = await detectAutoReplyCategory(messageText);
    if (detection.category === 'invoice-request' && detection.confidence >= 0.8) {
      detected = true;
      language = detection.language;
    }
  }
  if (!detected) return false;

  const surface = await handleNewInvoiceRequest({
    redis,
    bookingId,
    messageId,
    messageText,
    language,
    allRequests: all,
  });
  return !surface; // surface → let the regular pipeline queue it for the operator
}

interface InvoiceFollowUpArgs {
  redis: Redis;
  bookingId: number;
  messageId: number;
  messageText: string;
  completed: InvoiceRequest;
}

/**
 * Decide whether to AUTO-SEND an AI-drafted reply to an invoice follow-up
 * message. Returns `true` when handled (auto-sent OR explicitly decided
 * to ignore), `false` to fall through to the regular operator queue.
 *
 * Returns `false` (= fall through) when:
 *   - Message doesn't look invoice-related (low confidence + no keyword
 *     hit) → it's probably about something else, regular pipeline picks
 *     it up.
 *   - Drafter returns SKIP → guest is asking for a substantive change
 *     the operator must handle.
 *   - Reservation context can't be built (cache miss) → operator handles.
 *   - sendBeds24Message throws → log the error, fall through so the
 *     operator at least sees the message in the queue.
 */
async function tryInvoiceFollowUpAutoSend(args: InvoiceFollowUpArgs): Promise<boolean> {
  const { redis, bookingId, messageId, messageText, completed } = args;

  // First: does this message even look invoice-related? Avoid drafting
  // for every random message on a booking that happens to have a
  // completed invoice request.
  const detection = await detectAutoReplyCategory(messageText);
  const looksInvoiceRelated =
    isInvoiceRequest(messageText) ||
    (detection.category === 'invoice-request' && detection.confidence >= 0.8);
  if (!looksInvoiceRelated) {
    return false;
  }

  // Operator has been talking to this guest in the last 24 h → don't send a
  // canned acknowledgement on top; the regular queue drafts it for approval.
  if (await isOperatorActive(redis, bookingId, await fetchRecentConversation(bookingId, 12))) {
    return false;
  }

  // Build reservation context for the drafter (guest name + room).
  const reservation = await buildReservationContext(redis, bookingId);
  if (!reservation) {
    return false;
  }

  // Draft a candidate reply. Mode='invoice-followup' tells the drafter
  // to SKIP anything substantive.
  let draft;
  try {
    draft = await draftAutoReply({
      guestMessage: messageText,
      category: 'invoice-request',
      language: detection.language,
      reservation,
      mode: 'invoice-followup',
    });
  } catch (err) {
    console.error(`[invoice follow-up] drafter failed for ${bookingId}:`, err);
    return false;
  }

  const trimmed = (draft.draftText ?? '').trim();
  if (!trimmed || trimmed === 'SKIP') {
    // Substantive change OR no useful draft — operator handles via queue.
    return false;
  }

  // Auto-send with the standard "— Zuzana" sign-off + 10s natural-feel
  // delay so it doesn't feel bot-instantaneous.
  const replyText = `${trimmed}\n\n— Zuzana`;
  await sleep(NATURAL_FEEL_DELAY_MS);

  let sentMessageId: number | null = null;
  try {
    const result = await sendAutoMessage(bookingId, replyText);
    sentMessageId = result.messageId;
  } catch (err) {
    console.error(`[invoice follow-up] auto-send failed for ${bookingId}:`, err);
    // Don't mark as handled — let the operator queue pick it up so the
    // guest still gets a response.
    return false;
  }

  await appendLog(redis, {
    id: makeLogId(),
    beds24MessageId: messageId,
    beds24SentMessageId: sentMessageId,
    bookingId,
    reservationNumber: completed.reservationNumber,
    category: 'invoice-request',
    confidence: detection.confidence,
    language: detection.language,
    action: 'sent',
    sentText: replyText,
    detail: 'invoice follow-up auto-sent via AI drafter',
    decidedAt: new Date().toISOString(),
  });
  console.log(
    `[invoice follow-up] booking ${bookingId} — AI follow-up auto-sent`,
  );
  return true;
}

/**
 * Price + channel of a reservation exactly as the invoice will print it.
 * buildReservationContext can't be used for this: it is a template-only stub
 * with `price: 0` and `channel: 'Direct'` hard-coded. Price is null when the
 * reservation can't be resolved, which makes any stated amount count as a
 * mismatch (hold + alert) rather than letting the cron bill a guess.
 */
async function invoiceBookingView(
  redis: Redis,
  reservationNumber: string,
): Promise<{ price: number | null; channel: string | null }> {
  try {
    const cached = (await redis.get<Record<string, Beds24Booking>>(BOOKINGS_CACHE_KEY)) ?? {};
    const r = reservationFromCachedBookings(Object.values(cached), reservationNumber);
    return { price: r ? r.price : null, channel: r ? r.channel : null };
  } catch (err) {
    console.error(`[invoice flow] booking price lookup failed for ${reservationNumber}:`, err);
    return { price: null, channel: null };
  }
}

/**
 * Invoice "needs a manual send" alerts go to the price-parity chat, NOT the
 * Baker House Operations group: operator request (2026-10-08) to keep the ops
 * group quiet. This file's own sendTelegram() always targets the ops group,
 * hence the shared util with an explicit chat. Never throws.
 */
async function sendInvoiceAlert(text: string): Promise<void> {
  const ok = await sendTelegramTo(text, { chatId: invoiceAlertChatId() });
  if (!ok) console.error('[invoice flow] manual-send alert could not be delivered');
}

interface StatedAmountHoldArgs {
  redis: Redis;
  request: InvoiceRequest;
  messageText: string;
}

/**
 * A guest whose invoice request is already complete writes back naming an
 * amount ("please issue it for 3 509,41 Kč"). When that isn't the booking
 * price, the open "Send invoice" task gets `holdAutoSend` + a note, and one
 * Telegram goes to the price-parity chat (sendInvoiceAlert). If the invoice
 * already went out, nothing is held but the Telegram still fires so the
 * operator can re-issue.
 *
 * Returns true when it acted (caller then routes the message to the operator
 * queue instead of auto-acknowledging it). Returns false when the message names
 * no amount, the amount matches, or the task is already held for this amount.
 */
async function holdInvoiceForStatedAmount(args: StatedAmountHoldArgs): Promise<boolean> {
  const { redis, request, messageText } = args;
  const stated = parseStatedAmounts([messageText]);
  if (stated.length === 0) return false;

  const priced = await invoiceBookingView(redis, request.reservationNumber);
  const bookingPrice = priced.price;

  const overrides = await readAllReservationOverrides<{
    invoiceData?: InvoiceData;
    invoiceStatus?: string;
    issues?: Issue[];
    invoiceModifications?: InvoiceModification[];
  }>();
  const current = overrides[request.reservationNumber] ?? {};
  const issues: Issue[] = Array.isArray(current.issues) ? current.issues : [];
  const alreadySent = current.invoiceStatus === 'Sent';

  // Once sent, compare with what was actually invoiced: the operator may have
  // already sent a corrected (modified-amount) version, and a guest's "thanks,
  // 3 509,41 Kč received" must not raise a false alarm.
  const lastSentModAmount = (current.invoiceModifications ?? [])
    .filter((m) => m.sentAt && m.amount != null)
    .sort((a, b) => (b.sentAt ?? '').localeCompare(a.sentAt ?? ''))[0]?.amount;
  const comparedPrice = alreadySent && lastSentModAmount != null ? lastSentModAmount : bookingPrice;
  const mismatched = mismatchedAmounts(stated, comparedPrice);
  if (mismatched.length === 0) return false;
  const reason = amountHoldReason(mismatched, bookingPrice);
  const note = amountTaskNote(mismatched, bookingPrice, priced.channel);

  let held = false;
  if (!alreadySent) {
    const next = issues.map((i) => {
      if (i.category !== 'invoice' || i.resolved || i.holdAutoSend === reason) return i;
      held = true;
      return { ...i, holdAutoSend: reason, text: withAmountNote(i.text, note) };
    });
    if (held) {
      overrides[request.reservationNumber] = { ...current, issues: next };
      await writeAllReservationOverrides(overrides);
    }
  }
  // Unsent with nothing newly held = no open task, or already held for this
  // exact amount (a repeat message) → nothing new to tell anyone.
  if (!alreadySent && !held) return false;

  await sendInvoiceAlert(
    manualInvoiceAlert(
      {
        reservationNumber: request.reservationNumber,
        companyName: current.invoiceData?.companyName ?? request.companyName,
        channel: priced.channel,
        bookingPriceCzk: comparedPrice,
        mismatched,
        alreadySent,
      },
      escapeHtml,
    ),
  );
  console.log(
    `[invoice flow] ${request.reservationNumber}: guest named a different amount (${reason})` +
      (alreadySent ? ' — invoice already sent, alerted' : ' — auto-send held'),
  );
  return true;
}

interface NewRequestArgs {
  redis: Redis;
  bookingId: number;
  messageId: number;
  messageText: string;
  language: string;
  allRequests: InvoiceRequest[];
}

/**
 * Returns `true` when the message should be SURFACED to the operator (it asked
 * other things besides the invoice, so we saved the billing data quietly and
 * sent nothing) — the caller then lets the regular pipeline draft/queue it.
 * Returns `false` when fully handled by the invoice flow.
 */
async function handleNewInvoiceRequest(args: NewRequestArgs): Promise<boolean> {
  const { redis, bookingId, messageId, messageText, language, allRequests } = args;
  const reservationNumber = `BH-${bookingId}`;

  // Extract whatever the guest provided in the initial message, then let the
  // business register fill in the identity an IČO implies.
  const extracted = await enrichFieldsFromAres(await extractInvoiceFields(messageText));
  // Same message also asks about non-billing things → no canned reply; the
  // operator answers, and we surface the whole message to them.
  const hasOther = extracted.hasOtherRequests;
  // Detect language if extractor didn't surface one — small extra Haiku
  // call kept consistent with the regular pipeline's behaviour. Only
  // run when keyword path detected (language not yet known).
  let lang = language;
  if (!lang) {
    const d = await detectAutoReplyCategory(messageText);
    lang = d.language;
  }

  const request: InvoiceRequest = {
    id: `ir_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    reservationNumber,
    beds24MessageId: messageId,
    rawMessage: messageText.slice(0, 4000),
    companyName: extracted.companyName,
    companyAddress: extracted.companyAddress,
    ico: extracted.ico,
    dic: extracted.dic,
    email: extracted.email,
    detectedAt: new Date().toISOString(),
    status: 'awaiting-info',
    asksCount: 0,
    lastExtractedFromAt: new Date().toISOString(),
  };

  const missing = missingMandatoryFields(extracted);
  if (missing.length === 0) {
    // Had everything. Save invoiceData + create the task. Confirm to the guest
    // ONLY when the message was invoice-only; when it also asked other things,
    // stay silent (`silent: hasOther`) and surface it to the operator.
    await autoCompleteInvoiceRequest({
      redis,
      request: { ...request, status: 'auto-completed' },
      language: lang,
      allRequests,
      silent: hasOther,
    });
    return hasOther;
  }

  if (hasOther) {
    // Details incomplete AND the message asks other things → don't send the
    // fields-ask. Save the partial request so a later reply is recognised, and
    // surface the whole message to the operator to handle.
    await persistInvoiceRequests([...allRequests, request]);
    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: messageId,
      beds24SentMessageId: null,
      bookingId,
      reservationNumber,
      category: 'invoice-request',
      confidence: 1,
      language: lang,
      action: 'task-only',
      sentText: null,
      detail: `invoice + other questions — saved partial details, no ask sent, surfaced to operator (still missing: ${missing.join(', ')})`,
      decidedAt: new Date().toISOString(),
    });
    console.log(`[invoice flow] booking ${bookingId}: invoice+other → surfaced to operator`);
    return true;
  }

  // Missing mandatory fields, invoice-only — send the ask, persist as awaiting-info.
  const reservation = await buildReservationContext(redis, bookingId);
  const firstName = reservation?.firstName ?? '';
  const replyText = await renderMissingFieldsReply(firstName, missing, lang);

  await sleep(10_000); // natural-feel delay
  let sentMessageId: number | null = null;
  try {
    const result = await sendAutoMessage(bookingId, replyText);
    sentMessageId = result.messageId;
  } catch (err) {
    console.error(`[invoice flow] missing-fields send failed for booking ${bookingId}:`, err);
  }

  const finalRequest: InvoiceRequest = {
    ...request,
    asksCount: 1,
    lastAskedAt: new Date().toISOString(),
  };
  await persistInvoiceRequests([...allRequests, finalRequest]);
  await appendLog(redis, {
    id: makeLogId(),
    beds24MessageId: messageId,
    beds24SentMessageId: sentMessageId,
    bookingId,
    reservationNumber,
    category: 'invoice-request',
    confidence: 1,
    language: lang,
    action: 'sent',
    sentText: replyText,
    detail: `awaiting-info; missing: ${missing.join(', ')}`,
    decidedAt: new Date().toISOString(),
  });
  console.log(`[invoice flow] booking ${bookingId}: asked for ${missing.join(', ')}`);
  return false;
}

interface FollowUpArgs {
  redis: Redis;
  messageId: number;
  messageText: string;
  request: InvoiceRequest;
  allRequests: InvoiceRequest[];
}

/** Returns `true` to SURFACE the message to the operator (it asked other things
 *  too), `false` when fully handled by the invoice flow. */
async function handleInvoiceFollowUp(args: FollowUpArgs): Promise<boolean> {
  const { redis, messageId, messageText, request, allRequests } = args;
  const bookingId = Number(request.reservationNumber.replace(/^BH-/, ''));

  // Re-extract from this new message
  const extracted = await extractInvoiceFields(messageText);
  const hasOther = extracted.hasOtherRequests;
  const prior: ExtractedInvoiceFields = {
    companyName: request.companyName,
    companyAddress: request.companyAddress ?? null,
    ico: request.ico,
    dic: request.dic,
    email: request.email,
    hasOtherRequests: false,
  };
  // Enrich AFTER merging: the IČO may have arrived in an earlier message than
  // the one we just read, and the register answers either way.
  const merged = await enrichFieldsFromAres(mergeInvoiceFields(prior, extracted));
  const missing = missingMandatoryFields(merged);

  const updatedRequest: InvoiceRequest = {
    ...request,
    companyName: merged.companyName,
    companyAddress: merged.companyAddress,
    ico: merged.ico,
    dic: merged.dic,
    email: merged.email,
    lastExtractedFromAt: new Date().toISOString(),
  };

  if (missing.length === 0) {
    // We have everything — auto-complete. Stay silent + surface when the same
    // message also asked other things.
    await autoCompleteInvoiceRequest({
      redis,
      request: { ...updatedRequest, status: 'auto-completed' },
      language: '', // detector will infer for confirmation message
      allRequests,
      latestMessage: messageText,
      silent: hasOther,
    });
    return hasOther;
  }

  // Still missing — DO NOT send another ask here (the 24h reminder pass
  // handles the single follow-up). Just persist the merged fields and
  // log so we have a paper trail. Surface to the operator when the message
  // also raised other questions.
  await persistInvoiceRequests(replaceInvoiceRequest(allRequests, updatedRequest));
  await appendLog(redis, {
    id: makeLogId(),
    beds24MessageId: messageId,
    beds24SentMessageId: null,
    bookingId,
    reservationNumber: request.reservationNumber,
    category: 'invoice-request',
    confidence: 1,
    language: '',
    action: 'skipped-rate-limit', // closest existing action label
    sentText: null,
    detail: `partial info received, still missing: ${missing.join(', ')}${hasOther ? ' — surfaced to operator (also asked other questions)' : ''}`,
    decidedAt: new Date().toISOString(),
  });
  return hasOther;
}

interface AutoCompleteArgs {
  redis: Redis;
  request: InvoiceRequest;
  language: string;
  allRequests: InvoiceRequest[];
  /** The guest message that completed the request, when it isn't the original
   *  `request.rawMessage` — scanned together with it for a stated amount. */
  latestMessage?: string;
  /** Save invoiceData + create the task but send NO confirmation to the guest.
   *  Used when the same message also asks other questions — the operator answers
   *  (and the message is surfaced to them) rather than a canned invoice reply. */
  silent?: boolean;
}

async function autoCompleteInvoiceRequest(args: AutoCompleteArgs): Promise<void> {
  const { redis, request, language, allRequests, latestMessage, silent } = args;
  const bookingId = Number(request.reservationNumber.replace(/^BH-/, ''));

  // Look up reservation for checkout date + first name
  const reservation = await buildReservationContext(redis, bookingId);
  const checkoutDate = reservation?.checkOutDate ?? '';
  const firstName = reservation?.firstName ?? '';

  // Detect language from the most recent message if caller didn't pass it
  let lang = language;
  if (!lang) {
    const d = await detectAutoReplyCategory(request.rawMessage);
    lang = d.language;
  }

  // Persist invoiceData + create the red Send-invoice Issue via local-state.
  // Both end up in the same Redis blob so we do one read-modify-write.
  const overrides =
    await readAllReservationOverrides<{
      invoiceData?: InvoiceData;
      invoiceStatus?: string;
      issues?: Issue[];
      additionalEmail?: string;
    }>();
  const current = overrides[request.reservationNumber] ?? {};

  // Don't clobber any pre-existing invoiceData the operator may have set
  const existing = current.invoiceData ?? {
    companyName: '',
    companyAddress: '',
    ico: '',
    vatNumber: '',
    billingEmail: '',
  };
  // Fall back to additionalEmail from the reservation when the chat
  // extraction didn't pull an email (e.g. guest provided company/ICO but
  // assumed we already have their email on file). Same OTA-conduit
  // rejection applies so we never write back @guest.booking.com etc.
  const fallbackEmail = sanitizeInvoiceEmail(reservation?.additionalEmail);
  // A Czech/Slovak company's DIČ carries its IČO, so recover it when the guest
  // only gave the DIČ. A foreign VAT number yields nothing here — that's fine:
  // the invoice prints DIČ alone and the VAT number is the legal identifier.
  const newInvoiceData: InvoiceData = {
    companyName: existing.companyName || request.companyName || '',
    companyAddress: existing.companyAddress || request.companyAddress || '',
    ico: existing.ico || request.ico || deriveIcoFromDic(request.dic) || '',
    vatNumber: existing.vatNumber || request.dic || '',
    billingEmail: existing.billingEmail || request.email || fallbackEmail || '',
  };

  // Also backfill the guest's "Guest Email" (additionalEmail) when it's
  // empty. The invoice extraction is often the only time we capture a
  // real (non-OTA-conduit) guest email, so reuse it for the reservation's
  // contact email too — but never clobber an address the operator/guest
  // already provided.
  const existingGuestEmail = (current.additionalEmail ?? reservation?.additionalEmail ?? '').trim();
  const guestEmailBackfill = sanitizeInvoiceEmail(newInvoiceData.billingEmail);
  const additionalEmailPatch =
    !existingGuestEmail && guestEmailBackfill
      ? { additionalEmail: guestEmailBackfill }
      : {};

  // Issue (red task per operator) actionable on checkout day
  const issues: Issue[] = Array.isArray(current.issues) ? current.issues : [];
  const newIssue: Issue = {
    id: `auto-invoice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    category: 'invoice',
    text: newInvoiceData.companyName
      ? `Send invoice — ${newInvoiceData.companyName}${newInvoiceData.vatNumber ? ` (DIČ ${newInvoiceData.vatNumber})` : ''}`
      : 'Send invoice — guest requested',
    actionableDate: checkoutDate || new Date().toISOString().slice(0, 10),
    resolved: false,
    createdAt: new Date().toISOString(),
  };

  // Did the guest name an amount that isn't the booking price? Then the cron
  // must not auto-send the booking price: hold the task and say why in its
  // text. Beds24 can't tell us the real figure (a "Booking.com pays" discount
  // never reaches it), so the operator sets the invoice amount by hand.
  const stated = parseStatedAmounts([request.rawMessage, latestMessage]);
  const priced = stated.length > 0 ? await invoiceBookingView(redis, request.reservationNumber) : null;
  const bookingPrice = priced?.price ?? null;
  const mismatched = mismatchedAmounts(stated, bookingPrice);
  if (mismatched.length > 0) {
    newIssue.text = withAmountNote(
      newIssue.text,
      amountTaskNote(mismatched, bookingPrice, priced?.channel),
    );
    newIssue.holdAutoSend = amountHoldReason(mismatched, bookingPrice);
  }
  // Checkout beyond the ~6-month auto-send window → the cron will skip it.
  const tooOld = isBeyondAutoSendWindow(checkoutDate, todayUTC());

  overrides[request.reservationNumber] = {
    ...current,
    ...additionalEmailPatch,
    invoiceData: newInvoiceData,
    issues: [...issues, newIssue],
  };
  await writeAllReservationOverrides(overrides);

  // Mark the request auto-completed + persist
  const completedRequest: InvoiceRequest = {
    ...request,
    status: 'auto-completed',
    processedAt: new Date().toISOString(),
  };
  await persistInvoiceRequests(
    replaceOrAppendInvoiceRequest(allRequests, completedRequest),
  );

  // One-off heads-up when this invoice won't go out by itself. Fired here, at
  // task creation, rather than from the daily cron so it isn't repeated daily.
  if (mismatched.length > 0 || tooOld) {
    await sendInvoiceAlert(
      manualInvoiceAlert(
        {
          reservationNumber: request.reservationNumber,
          companyName: newInvoiceData.companyName,
          channel: priced?.channel,
          bookingPriceCzk: bookingPrice,
          mismatched,
          tooOldCheckout: tooOld ? checkoutDate : null,
        },
        escapeHtml,
      ),
    );
  }

  // Confirmation reply. Before checkout: "will be sent after your checkout on
  // X". After checkout (late requests, often weeks later): "we will send it
  // shortly", since it goes out on the next cron run or from the operator when
  // held. Nothing when the invoice already went out, or when the checkout is
  // beyond the 6-month window (the operator decides and replies personally).
  const alreadySent = current.invoiceStatus === 'Sent';
  // `silent` = the same guest message also asked other things, so the operator
  // handles the reply; we still saved the data + created the task above.
  const confirmation = silent
    ? null
    : invoiceConfirmationKind({
        checkoutDate,
        todayYmd: todayUTC(),
        invoiceAlreadySent: alreadySent,
      });

  let replyText: string | null = null;
  let sentMessageId: number | null = null;
  if (confirmation) {
    replyText = await renderInvoiceConfirmation(
      firstName,
      newInvoiceData.billingEmail,
      checkoutDate,
      lang,
      confirmation,
    );
    await sleep(10_000);
    try {
      const result = await sendAutoMessage(bookingId, replyText);
      sentMessageId = result.messageId;
    } catch (err) {
      console.error(`[invoice flow] confirmation send failed for booking ${bookingId}:`, err);
    }
  }

  await appendLog(redis, {
    id: makeLogId(),
    beds24MessageId: request.beds24MessageId,
    beds24SentMessageId: sentMessageId,
    bookingId,
    reservationNumber: request.reservationNumber,
    category: 'invoice-request',
    confidence: 1,
    language: lang,
    action: replyText ? 'sent-with-task' : 'task-only',
    sentText: replyText,
    detail:
      (replyText
        ? `auto-completed; invoiceData + issue created for checkout ${checkoutDate}` +
          (confirmation === 'after-checkout' ? '; late request, post-checkout confirmation' : '')
        : `auto-completed silently (${alreadySent ? 'invoice already sent' : `checkout ${checkoutDate} beyond auto-send window`}); invoiceData + issue created`) +
      (newIssue.holdAutoSend ? `; auto-send held: ${newIssue.holdAutoSend}` : '') +
      (tooOld ? '; checkout beyond 6-month auto-send window' : ''),
    decidedAt: new Date().toISOString(),
  });
  console.log(
    `[invoice flow] booking ${bookingId}: auto-completed, invoice task created${replyText ? '' : ' (no guest message)'}`,
  );
}

/** Today in UTC as YYYY-MM-DD — matches the send cron's date basis. */
function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Current mandatory-field state of a stored request. */
function requestFields(r: InvoiceRequest): ExtractedInvoiceFields {
  return {
    companyName: r.companyName,
    companyAddress: r.companyAddress ?? null,
    ico: r.ico,
    dic: r.dic,
    email: r.email,
    hasOtherRequests: false, // stored request — not a fresh message
  };
}

/**
 * Housekeeping pass over awaiting-info invoice requests. Two jobs:
 *
 *   1. SELF-HEAL — any request that already has every mandatory field but is
 *      still sitting at awaiting-info gets auto-completed straight away, no
 *      24h wait. This is what rescues requests stranded by an earlier, stricter
 *      completeness rule (foreign companies blocked on a Czech IČO they never
 *      had): the moment the rule loosens, the next webhook fire finishes them.
 *   2. REMINDER — requests still genuinely missing something, whose initial ask
 *      went out more than 24 hours ago and have only been asked once, get the
 *      single reminder and a bumped asksCount. After that the request stays at
 *      awaiting-info indefinitely — operator handles it in the drawer. Per
 *      operator policy: no further nudges. A request the reservation has
 *      already settled (invoice issued/sent, or the drawer's invoice details
 *      fill the gaps) gets no reminder: it's marked `accepted`, the same
 *      take-over the drawer's "issue with partial details" records.
 */
async function sendDueInvoiceReminders(redis: Redis): Promise<void> {
  const all = await readAllInvoiceRequests();
  const now = Date.now();

  // ── 1. Self-heal: complete-but-stuck requests ──
  // autoCompleteInvoiceRequest persists the whole array itself, so feed each
  // call the running copy AND mirror the completion into it — otherwise the
  // reminder pass's own write at the end would revert what it just completed.
  let updated = [...all];

  // ── 0. Top up stored requests from the business register ──
  // A request holding an IČO but no company name is one lookup from complete,
  // and by the time it is stuck its ask quota is usually long spent — so there
  // is nothing left to rescue it. Doing this before the completeness check
  // means the self-heal below picks it up on the same pass.
  let enrichedCount = 0;
  for (const r of all) {
    if (r.status !== 'awaiting-info' || !r.ico || r.companyName) continue;
    const enriched = await enrichFieldsFromAres(requestFields(r));
    if (!enriched.companyName) continue;
    enrichedCount += 1;
    updated = replaceOrAppendInvoiceRequest(updated, {
      ...r,
      companyName: enriched.companyName,
      companyAddress: enriched.companyAddress,
      dic: enriched.dic,
    });
    console.log(
      `[invoice flow] ${r.reservationNumber}: company name resolved from IČO ${r.ico} — "${enriched.companyName}"`,
    );
  }

  const stuck = updated.filter(
    (r) => r.status === 'awaiting-info' && missingMandatoryFields(requestFields(r)).length === 0,
  );
  for (const r of stuck) {
    const completed: InvoiceRequest = {
      ...r,
      status: 'auto-completed',
      processedAt: new Date().toISOString(),
    };
    await autoCompleteInvoiceRequest({
      redis,
      request: { ...r, status: 'auto-completed' },
      language: '',
      allRequests: updated,
    });

    updated = replaceOrAppendInvoiceRequest(updated, completed);
    console.log(
      `[invoice flow] ${r.reservationNumber}: stranded awaiting-info had all fields — auto-completed`,
    );
  }

  // ── 2. Reminders for the ones still genuinely missing something ──
  const due = updated.filter(
    (r) =>
      r.status === 'awaiting-info' &&
      (r.asksCount ?? 0) < INVOICE_MAX_ASKS &&
      r.lastAskedAt &&
      now - new Date(r.lastAskedAt).getTime() >= INVOICE_REMINDER_AFTER_MS,
  );
  if (due.length === 0) {
    if (stuck.length > 0 || enrichedCount > 0) await persistInvoiceRequests(updated);
    return;
  }

  const overrides = await readAllReservationOverrides<{
    invoiceData?: InvoiceData;
    invoiceStatus?: string;
  }>();

  for (const r of due) {
    const bookingId = Number(r.reservationNumber.replace(/^BH-/, ''));

    // Operator already has it on the reservation → no reminder, close it out.
    const stored = overrides[r.reservationNumber];
    const settled = invoiceRequestSettledOnReservation(requestFields(r), stored && {
      invoiceStatus: stored.invoiceStatus,
      invoiceData: stored.invoiceData && {
        ...stored.invoiceData,
        billingEmail: sanitizeInvoiceEmail(stored.invoiceData.billingEmail) ?? '',
      },
    });
    if (settled) {
      const idx = updated.findIndex((x) => x.id === r.id);
      if (idx >= 0) {
        updated[idx] = {
          ...updated[idx],
          status: 'accepted',
          processedAt: new Date().toISOString(),
        };
      }
      await appendLog(redis, {
        id: makeLogId(),
        beds24MessageId: r.beds24MessageId,
        beds24SentMessageId: null,
        bookingId,
        reservationNumber: r.reservationNumber,
        category: 'invoice-request',
        confidence: 1,
        language: '',
        action: 'task-only',
        sentText: null,
        detail: `24h reminder skipped — reservation already settled (invoice ${stored?.invoiceStatus ?? 'Not Issued'}, details on the reservation); request marked accepted`,
        decidedAt: new Date().toISOString(),
      });
      console.log(`[invoice flow] ${r.reservationNumber}: settled on the reservation — no reminder`);
      continue;
    }

    const reservation = await buildReservationContext(redis, bookingId);
    const firstName = reservation?.firstName ?? '';
    const missing = missingMandatoryFields(requestFields(r));

    // Detect language from the most recent raw message
    const detection = await detectAutoReplyCategory(r.rawMessage);
    const replyText = await renderMissingFieldsReply(firstName, missing, detection.language);

    await sleep(10_000);
    let sentMessageId: number | null = null;
    try {
      const result = await sendAutoMessage(bookingId, replyText);
      sentMessageId = result.messageId;
    } catch (err) {
      console.error(`[invoice flow] reminder send failed for booking ${bookingId}:`, err);
    }

    // Update the request in place
    const idx = updated.findIndex((x) => x.id === r.id);
    if (idx >= 0) {
      updated[idx] = {
        ...updated[idx],
        asksCount: (updated[idx].asksCount ?? 0) + 1,
        lastAskedAt: new Date().toISOString(),
      };
    }

    await appendLog(redis, {
      id: makeLogId(),
      beds24MessageId: r.beds24MessageId,
      beds24SentMessageId: sentMessageId,
      bookingId,
      reservationNumber: r.reservationNumber,
      category: 'invoice-request',
      confidence: 1,
      language: detection.language,
      action: 'sent',
      sentText: replyText,
      detail: `24h reminder #${(r.asksCount ?? 0) + 1}; still missing: ${missing.join(', ')}`,
      decidedAt: new Date().toISOString(),
    });
  }
  await persistInvoiceRequests(updated);
}

// ─── Invoice-request Redis helpers ───────────────────────────────────────────

async function persistInvoiceRequests(
  requests: InvoiceRequest[],
): Promise<void> {
  await writeAllInvoiceRequests(requests);
}

/** Update an existing request in-place by id. Adds it if not present. */
function replaceOrAppendInvoiceRequest(
  list: InvoiceRequest[],
  updated: InvoiceRequest,
): InvoiceRequest[] {
  const idx = list.findIndex((r) => r.id === updated.id);
  if (idx < 0) return [...list, updated];
  const out = [...list];
  out[idx] = updated;
  return out;
}

/** Update an existing request in-place by id. Returns unchanged list if not found. */
function replaceInvoiceRequest(
  list: InvoiceRequest[],
  updated: InvoiceRequest,
): InvoiceRequest[] {
  const idx = list.findIndex((r) => r.id === updated.id);
  if (idx < 0) return list;
  const out = [...list];
  out[idx] = updated;
  return out;
}

// ─── New-booking Telegram notification (ported from /api/webhook/new-booking) ─

/**
 * Send a Telegram notification when this payload represents a brand-new
 * confirmed booking (not a modification, cancellation, sub-allocation,
 * or owner blackout). Dedupes by booking id via Redis so Beds24 retries
 * never spam the operator chat.
 */
async function maybeNotifyNewBooking(
  booking: CachedBooking,
): Promise<void> {
  // Cancellations + blackouts: not notified
  if (booking.status === 'cancelled' || booking.status === 'canceled') return;
  if (booking.status === 'black') return;

  // Sub-bookings of a virtual master always carry price=0; the master
  // holds the real price and is notified separately. Prevents duplicate
  // notifications for Twin Apartments / Urban Studios package bookings.
  if (Number(booking.price ?? 0) === 0) return;

  // Modifications: bookingTime older than 30 min = pre-existing booking
  // got changed (status flip, message, etc.). Not a new arrival.
  if (booking.bookingTime) {
    const age = Date.now() - new Date(booking.bookingTime).getTime();
    if (age > NEW_BOOKING_WINDOW_MS) return;
  }

  const roomKey = String(booking.roomId ?? '');
  const room = ROOM_LABEL_MAP[roomKey];
  if (!room) return; // virtual or unmapped room

  // Redis dedupe: one Telegram per booking id, regardless of how many
  // webhook retries fire.
  const bookingId = String(booking.id ?? '');
  const redis = getRedis();
  if (bookingId && redis) {
    // Claim BEFORE sending, atomically (SET NX), so parallel webhook fires
    // can't both send
    const fresh = await redis.set(`notified:booking:${bookingId}`, '1', {
      nx: true,
      ex: NOTIFIED_TTL_SECONDS,
    });
    if (!fresh) return;
  }

  const firstName = booking.firstName ?? '';
  const lastName = booking.lastName ?? '';
  const guests =
    (Number(booking.numAdult ?? 0) + Number(booking.numChild ?? 0)) || '—';
  const nights =
    booking.arrival && booking.departure
      ? Math.round(
          (new Date(booking.departure).getTime() -
            new Date(booking.arrival).getTime()) /
            86_400_000,
        )
      : '—';
  const channel = booking.apiSource || 'Direct';
  const price = booking.price
    ? `${Number(booking.price).toLocaleString('cs-CZ')} Kč`
    : '—';

  const text = [
    `🏠 <b>New Booking — ${room}</b>`,
    guestNameLine(firstName, lastName),
    `📅 ${formatDate(booking.arrival ?? '')} → ${formatDate(booking.departure ?? '')} (${nights} nights)`,
    `👥 ${guests} guests`,
    `📣 ${escapeHtml(channel)}`,
    `💰 ${price}`,
  ].join('\n');

  // IMPORTANT: must be `await`, not fire-and-forget. Vercel's
  // `after()` only extends function lifetime for promises it can see
  // awaited — an orphaned `void sendTelegram(...)` gets killed mid-flight
  // when the surrounding async function returns, before the fetch to
  // api.telegram.org completes, and silently drops the Telegram (the
  // dedupe lock is already set, so retries skip too). A 1-3s wait here
  // is well under our 60s maxDuration, so the original concern about
  // stretching the function isn't worth the silent-drop risk.
  await sendTelegram(text);
}

// ─── Urgent guest message Telegram notification ──────────────────────────────

/** Re-fires are harmless to dedupe for a week — the message id never repeats. */
const URGENT_NOTIFIED_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Telegram the ops group about an urgent guest message. One alert per Beds24
 * message id (lock set BEFORE sending so overlapping polls can't double-fire;
 * the send itself is awaited — see maybeNotifyNewBooking for why).
 */
async function notifyUrgentMessage(
  redis: Redis | null,
  m: UnreadGuestMessage,
  urgency: UrgencyResult,
): Promise<void> {
  if (redis) {
    const key = `notified:urgent:${m.id}`;
    const fresh = await redis.set(key, '1', { nx: true, ex: URGENT_NOTIFIED_TTL_SECONDS });
    if (fresh !== 'OK') return;
  }

  // Best-effort booking context — a virtual-room or uncached booking still
  // gets an alert, just with the booking number instead of name/apartment.
  let who = `Booking BH-${m.bookingId}`;
  let stay = '';
  try {
    const r = await buildReservationContext(redis, m.bookingId);
    if (r) {
      const name = `${r.firstName} ${r.lastName}`.trim();
      const rooms = [r.room, ...(r.linkedRooms ?? [])].join(' + ');
      who = `${name || 'Guest'} — ${rooms} (BH-${m.bookingId})`;
      if (r.checkInDate) stay = `📅 ${formatDate(r.checkInDate)} → ${formatDate(r.checkOutDate)}`;
    }
  } catch (err) {
    console.warn(`[urgent] context failed for ${m.bookingId}:`, err);
  }

  const excerpt = m.message.length > 700 ? `${m.message.slice(0, 700)}…` : m.message;
  const reasons = [...new Set(urgency.labels)].slice(0, 3).join(' · ');
  const text = [
    `🚨 <b>Urgent guest message</b>`,
    `👤 ${escapeHtml(who)}`,
    ...(stay ? [stay] : []),
    ...(reasons ? [`⚠️ ${escapeHtml(reasons)}`] : []),
    '',
    `<i>${escapeHtml(excerpt)}</i>`,
    '',
    'Not auto-answered — reply from the Transactions inbox.',
  ].join('\n');

  await sendTelegram(text);
  console.log(`[urgent] alerted ops group for msg ${m.id} (booking ${m.bookingId}): ${reasons}`);
}

// ─── Cancellation Telegram notification ──────────────────────────────────────

/**
 * Fetch recently-modified CANCELLED bookings from Beds24 and fire a Telegram
 * for genuine guest cancellations. Mirrors pollAndNotifyNewBookings but keys
 * freshness off `cancelTime` (a booking made months ago can be cancelled today,
 * so bookingTime is irrelevant here). Beds24's default response excludes
 * cancelled bookings, so status=cancelled must be requested explicitly.
 */
async function pollAndNotifyCancellations(redis: Redis | null): Promise<void> {
  if (!redis) return;

  let token: string;
  try {
    token = await getAccessToken();
  } catch (err) {
    console.error('[cancellation poll] Beds24 token fetch failed:', err);
    return;
  }

  const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const params = new URLSearchParams();
  params.set('modifiedFrom', since);
  params.append('status', 'cancelled');
  appendSyncedPropertyIds(params);

  let fetched: CachedBooking[];
  try {
    const res = await fetch(`${BEDS24_API_BASE}/bookings?${params}`, {
      headers: { token },
      cache: 'no-store',
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(`[cancellation poll] Beds24 ${res.status}: ${text.slice(0, 200)}`);
      return;
    }
    const json = await res.json();
    fetched = Array.isArray(json) ? json : (json.data ?? []);
  } catch (err) {
    console.error('[cancellation poll] Beds24 fetch failed:', err);
    return;
  }

  if (fetched.length === 0) return;

  // Operator "non-arrival" resell cancellations (guest still booked on the OTA)
  // are flagged in overrides — read once and exclude them below.
  let overrides: Record<string, { nonArrival?: unknown }> = {};
  try {
    overrides = await readAllReservationOverrides<{ nonArrival?: unknown }>();
  } catch (err) {
    console.error('[cancellation poll] overrides read failed:', err);
  }

  const now = Date.now();
  for (const b of fetched) {
    // Freshness gate: only announce cancellations that happened just now. An old
    // cancelled booking re-touched by a channel sync has a stale cancelTime and
    // is skipped, so we never re-announce historical cancellations.
    if (b.cancelTime) {
      const age = now - new Date(b.cancelTime).getTime();
      if (age > NEW_BOOKING_WINDOW_MS || age < 0) continue;
    }
    try {
      await maybeNotifyCancellation(b, overrides, redis);
    } catch (err) {
      console.error(`[cancellation poll] notify failed for booking ${b.id}:`, err);
    }
  }
}

/**
 * Telegram a single guest cancellation, using the SAME details as new bookings.
 * Skips: sub-bookings (price=0, master is notified), virtual/unmapped rooms, and
 * operator non-arrival cancellations (the guest did NOT cancel). Dedupes per
 * booking id so Beds24 retries / overlapping polls don't double-send.
 * An unpaid Beds24 booking-page checkout (Google Hotel Ads) arrives here too —
 * it is worded as "Booking not completed", not as a cancellation.
 */
async function maybeNotifyCancellation(
  booking: CachedBooking,
  overrides: Record<string, { nonArrival?: unknown }>,
  redis: Redis | null,
  /** Set by sweepUnfinishedCheckouts: the grace period is over and the booking
   *  is still unpaid, so send the "Booking not completed" alert now. */
  abandonedAfterGrace = false,
): Promise<void> {
  if (booking.status !== 'cancelled' && booking.status !== 'canceled') return;

  // Skip sub-bookings of a virtual/package master (they carry a non-null
  // masterId); the master row is notified instead. NOTE: unlike the new-booking
  // path we must NOT skip on price=0 here — a channel (e.g. Booking.com) zeroes
  // out a booking's price when it's cancelled, so price=0 is the NORMAL case for
  // a cancellation and is not a sub-booking signal. masterId is the reliable one.
  if (booking.masterId != null) return;

  const roomKey = String(booking.roomId ?? '');
  const room = ROOM_LABEL_MAP[roomKey];
  if (!room) return; // virtual or unmapped room

  const bookingId = String(booking.id ?? '');
  if (!bookingId) return;

  // Operator "non-arrival": we cancelled in Beds24 to resell the nights, but the
  // guest is still booked on the OTA — NOT a guest cancellation, so don't alert.
  if (overrides[`BH-${bookingId}`]?.nonArrival) return;

  // Pay later cancelled it for non-payment (utils/webPayments) — the technical
  // chat already has its own message; it is not a guest cancellation.
  if (booking.subStatus === 'nonPayment') return;

  // Booking-page checkout the guest never paid for — not a cancellation of a
  // live booking, so say what actually happened (see isUnfinishedCheckout).
  const unfinished =
    abandonedAfterGrace || isUnfinishedCheckout(booking, Date.now(), NEW_BOOKING_WINDOW_MS);

  // Beds24 writes this shape while the guest is STILL on the Stripe step, so an
  // alert now would be premature (BH-96978615 paid 62 s later). Park it; the
  // sweep re-reads it after the grace period. No dedupe key yet, so a later
  // real cancellation of the same booking still alerts normally.
  if (unfinished && !abandonedAfterGrace) {
    if (redis && booking.bookingTime) {
      await redis.zadd(UNFINISHED_CHECKOUTS_KEY, {
        score: new Date(booking.bookingTime).getTime(),
        member: bookingId,
      });
    }
    return;
  }

  // Dedupe: one Telegram per cancelled booking. Set BEFORE sending so parallel
  // webhook fires can't race (same rationale as the new-booking path).
  if (redis) {
    const fresh = await redis.set(`notified:cancel:${bookingId}`, '1', {
      nx: true,
      ex: NOTIFIED_TTL_SECONDS,
    });
    if (!fresh) return;
  }

  const firstName = booking.firstName ?? '';
  const lastName = booking.lastName ?? '';
  const guests =
    (Number(booking.numAdult ?? 0) + Number(booking.numChild ?? 0)) || '—';
  const nights =
    booking.arrival && booking.departure
      ? Math.round(
          (new Date(booking.departure).getTime() -
            new Date(booking.arrival).getTime()) /
            86_400_000,
        )
      : '—';
  const channel = booking.apiSource || 'Direct';
  const price = booking.price
    ? `${Number(booking.price).toLocaleString('cs-CZ')} Kč`
    : '—';

  const text = [
    unfinished
      ? `💳 <b>Booking not completed — ${room}</b>`
      : `❌ <b>Booking Cancelled — ${room}</b>`,
    guestNameLine(firstName, lastName),
    `📅 ${formatDate(booking.arrival ?? '')} → ${formatDate(booking.departure ?? '')} (${nights} nights)`,
    `👥 ${guests} guests`,
    `📣 ${escapeHtml(channel)}`,
    `💰 ${price}`,
    ...(unfinished
      ? ['ℹ️ Guest left the booking page without paying — no room is held.']
      : []),
  ].join('\n');

  await sendTelegram(text);
}

/**
 * Resolve parked unpaid checkouts whose grace period is over: one Beds24 read
 * for all of them, then alert / drop per unfinishedCheckoutVerdict. Costs
 * nothing (no Beds24 call) while nothing is due.
 */
async function sweepUnfinishedCheckouts(redis: Redis | null): Promise<void> {
  if (!redis) return;
  const now = Date.now();
  const due = (await redis.zrange(UNFINISHED_CHECKOUTS_KEY, 0, now - UNFINISHED_CHECKOUT_GRACE_MS, {
    byScore: true,
    withScores: true,
  })) as (string | number)[];
  if (due.length === 0) return;

  const parked: { id: string; bookingTimeMs: number }[] = [];
  for (let i = 0; i + 1 < due.length; i += 2) {
    parked.push({ id: String(due[i]), bookingTimeMs: Number(due[i + 1]) });
  }

  const token = await getAccessToken();
  const params = new URLSearchParams();
  for (const p of parked) params.append('id', p.id);
  // Default responses omit cancelled bookings — ask for every status we judge.
  for (const st of ['cancelled', 'new', 'confirmed', 'request']) params.append('status', st);
  params.set('includeInvoiceItems', 'true');
  const res = await fetch(`${BEDS24_API_BASE}/bookings?${params}`, {
    headers: { token },
    cache: 'no-store',
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`[unfinished-checkout sweep] Beds24 ${res.status}: ${text.slice(0, 200)}`);
    return; // keep everything parked; the next pass retries
  }
  const json = await res.json();
  const rows: (CachedBooking & { invoiceItems?: { type?: string; amount?: number }[] })[] =
    Array.isArray(json) ? json : (json.data ?? []);
  const byId = new Map(rows.map((b) => [String(b.id), b]));

  let overrides: Record<string, { nonArrival?: unknown }> = {};
  try {
    overrides = await readAllReservationOverrides<{ nonArrival?: unknown }>();
  } catch (err) {
    console.error('[unfinished-checkout sweep] overrides read failed:', err);
  }

  for (const p of parked) {
    const b = byId.get(p.id);
    const paymentsReceived = (b?.invoiceItems ?? [])
      .filter((i) => i.type === 'payment')
      .reduce((sum, i) => sum + Number(i.amount ?? 0), 0);
    const verdict = unfinishedCheckoutVerdict(b && { ...b, paymentsReceived }, p.bookingTimeMs, now);
    if (verdict === 'wait') continue;
    await redis.zrem(UNFINISHED_CHECKOUTS_KEY, p.id);
    if (verdict === 'alert' && b) {
      try {
        await maybeNotifyCancellation(b, overrides, redis, true);
      } catch (err) {
        console.error(`[unfinished-checkout sweep] notify failed for booking ${p.id}:`, err);
      }
    }
  }
}

async function sendTelegram(message: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.error('[beds24 webhook] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set');
    return;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'HTML',
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error('[beds24 webhook] Telegram error:', text);
  }
}

function formatDate(iso: string): string {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
