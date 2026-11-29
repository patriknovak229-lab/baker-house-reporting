/**
 * AI guest-reply composer (KB-grounded). This is the "AI-first" drafter:
 * instead of deterministic per-category templates, it composes a human-like
 * reply for ANY guest message from three layers of context:
 *
 *   1. The property KNOWLEDGE BASE (data/ai-knowledge-base.md) — the single
 *      source of truth, marked with prompt caching so the static prefix is
 *      cheap to reuse across messages in a conversation.
 *   2. The BOOKING facts — guest name, apartment(s), dates, the assigned
 *      parking space, the room's WiFi credentials and Sledování TV login
 *      (exact values the model must use verbatim, never guess).
 *   3. The recent CONVERSATION so the reply understands follow-ups.
 *
 * Output is a ready-to-send reply (greeting + body + "— Zuzana"), or empty
 * when the model returns SKIP / errors. During the review test the result is
 * queued for operator approval, never auto-sent.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { Reservation } from '@/types/reservation';
import { getKnowledgeBase } from '@/utils/knowledgeBase';
import type { ConversationMessage } from '@/utils/beds24Conversation';
import { czechGreetingLine, repliesInCzech } from '@/utils/czechVocative';
import { EARLY_CHECKIN_TIME, LATE_CHECKOUT_TIME } from '@/utils/ratePerks';
import { parseTvLogins, tvLoginFor } from '@/utils/sledovaniTv';
import type { ParkingAssignment } from '@/utils/parkingUtils';
import { toPlainChat } from '@/utils/plainChat';

const MODEL = 'claude-sonnet-4-6';
const SIGN_OFF = '\n\n— Zuzana';

let cachedClient: Anthropic | null = null;
function getClient(): Anthropic {
  if (cachedClient) return cachedClient;
  cachedClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return cachedClient;
}

export interface ComposeInput {
  guestMessage: string;
  /** Enriched reservation context (name, room, dates). Null on cache miss /
   *  virtual-room booking — the composer then keeps the reply general. */
  reservation: Reservation | null;
  /** The booking's parking spaces — one per apartment (empty when unknown). */
  parkingSpaces: ParkingAssignment[];
  /** Rate-driven perks for THIS booking (resolved from the rate + operator
   *  overrides upstream). Absent → treat as no perks (standard 15:00 / 10:30). */
  perks?: { earlyCheckIn: boolean; lateCheckout: boolean };
  /** Recent thread (oldest first), for follow-up context. */
  history: ConversationMessage[];
  /** Detected language of the guest's message (ISO 639-1). Decides whether the
   *  greeting uses the Czech vocative ("Dobrý den Ivane") — only when the
   *  reply goes out in Czech. */
  language?: string;
  /** The message was flagged urgent (Telegram alert already sent). The draft
   *  must then be a short holding reply, never general info — e.g. "my space
   *  is taken" must not get the space number + garage directions back. */
  urgent?: { labels: string[] };
}

export interface ComposeResult {
  /** Ready-to-send reply incl. sign-off, or '' when nothing should be sent. */
  draftText: string;
  model: string;
}

const RULES = `You ARE Zuzana, the host of Baker House Apartments in Brno. You write directly to the guest, in the first person.

How to reply:
- Use ONLY the facts in the KNOWLEDGE BASE below and the BOOKING facts that follow. If something isn't covered, warmly say you'll check and get back to them — NEVER invent amenities, prices, policies, or details.
- Use the exact per-booking values you are given (parking space, WiFi name/password, Sledování TV login) verbatim. Never guess them; if a value isn't provided, say you'll send it.
- Write your reply in CZECH. A Czech-speaking host reviews and edits it, and the system translates it into the guest's language before sending — so write naturally in Czech (it is not sent as-is unless the guest also writes Czech).
- Tone: **polite, professional, kind and caring — but short and efficient.** Answer exactly what was asked in as few words as read naturally. No padding, no over-explaining, no extra offers or pleasantries the guest didn't ask for — usually 1–3 short sentences is plenty.
- **Formal address, always.** Write in the formal register — in Czech that means **vykání** (Vy / Vám / Váš, "můžete", "dejte vědět"), NEVER tykání (ty / tobě / tvůj, "můžeš", "dej vědět") and never "Ahoj" / "Čau". This holds even if the guest writes informally.
- **Do NOT write a greeting line** ("Dobrý den …", "Ahoj …") — the greeting with the guest's name is prepended automatically. Start directly with the answer, and don't repeat the guest's name in the body.
- Do NOT commit to anything involving money or exceptions (refunds, special late checkout, discounts, anything not stated) — say you'll confirm and come back to them.
- Never reveal you are an AI, and never mention an "operator", "team", "system" or anyone other than yourself. You are Zuzana.
- Do NOT add a sign-off — it is appended automatically.
- **Plain text only.** Booking.com / Airbnb chat shows markdown symbols literally, so never use **bold**, *italics*, # headings or [links](…). Write numbers and times plainly (místo č. 153, od 13:00). A simple "- " list is fine when it genuinely helps.
- **Thanks / conversation-enders:** when the guest only sends thanks, an acknowledgement, or a sign-off with nothing actually asked, follow §16 of the KNOWLEDGE BASE — reply with ONE short line, at most ~10 words (e.g. "Rádo se stalo, kdyby cokoli, dejte vědět."). No repeating what was resolved, no wishes for the stay unless they're leaving/arriving, no emoji. BUT never send this twice in a row: if your own most recent message in the CONVERSATION above was already such a closing line, reply with exactly SKIP. If there is otherwise genuinely nothing to respond to, also reply SKIP.`;

/**
 * The opening line, built deterministically rather than left to the model so
 * the name is always right: "Dobrý den Ivane," for a reply going out in Czech
 * (vocative), "Dobrý den Ivan," otherwise — the draft is Czech either way and
 * Google Translate turns that into "Hello Ivan," without touching the name.
 */
function greetingFor(input: ComposeInput): string {
  const r = input.reservation;
  const first = (r?.firstName ?? '').trim();
  if (!first) return 'Dobrý den,';
  return repliesInCzech(input.language, r?.nationality)
    ? czechGreetingLine(first, r?.lastName)
    : `Dobrý den ${first},`;
}

/** Drop a greeting the model wrote anyway, so it isn't doubled. */
function stripGreeting(text: string): string {
  return text
    .replace(/^(dobrý den|dobrý večer|dobré ráno|ahoj|čau|zdravím|hello|hi)\b[^\n]{0,40}?[,!.]?\s*\n+/i, '')
    .trim();
}

function roomCode(room: string): string {
  return room.replace(/\./g, '');
}

/**
 * The parking facts for the booking block. One space per apartment: a guest
 * with three apartments has three spaces, so a second car is fine — the
 * knowledge base's "one space, decline a second car" is per apartment, and the
 * model applied it to the whole booking (BH-93698209: "parking for 2 cars" on
 * K.102 + O.308 + K.103 was declined).
 */
function parkingLines(spaces: ParkingAssignment[]): string[] {
  if (spaces.length === 0) return [];
  if (spaces.length === 1) return [`Assigned parking space: ${spaces[0].space}`];
  const list = spaces
    .map((a) => (a.extra ? `space ${a.space} (extra)` : a.room ? `${a.room} → space ${a.space}` : `space ${a.space}`))
    .join(', ');
  const extras = spaces.filter((a) => a.extra).length;
  // An extra space was agreed with the guest on top of the apartment's own (extraParkingSpaces).
  const why = extras === 0
    ? `this booking has ${spaces.length} apartments and so ${spaces.length} parking spaces, one per apartment`
    : `this booking has ${spaces.length} parking spaces — ${spaces.length - extras} for the apartment(s) plus ${extras} extra agreed with the guest`;
  return [
    `Parking: ${why} — ${list}.`,
    `The guest may park up to ${spaces.length} cars (one per space). Do NOT decline a second${spaces.length > 2 ? ' or third' : ''} car — only a car beyond ${spaces.length} has no space.`,
  ];
}

export function buildBookingBlock(input: ComposeInput): string {
  const r = input.reservation;
  const lines: string[] = ['# BOOKING'];
  if (r) {
    if (r.firstName) lines.push(`Guest first name: ${r.firstName}`);
    const rooms = [r.room, ...(r.linkedRooms ?? [])].filter(Boolean) as string[];
    if (rooms.length) lines.push(`Apartment(s): ${rooms.join(', ')}`);
    if (r.checkInDate) lines.push(`Check-in date: ${r.checkInDate}`);
    if (r.checkOutDate) lines.push(`Check-out date: ${r.checkOutDate}`);
    lines.push(...parkingLines(input.parkingSpaces));
    const wifi = rooms
      .map((rm) => `${rm} → network "Apartment_${roomCode(rm)}", password "Bakerhouse@${roomCode(rm)}"`)
      .join('  |  ');
    if (wifi) lines.push(`WiFi for this booking: ${wifi}`);
    // Package bookings carry a combined room ("K.202 + K.203") — one login per unit.
    const tvLogins = parseTvLogins(process.env.SLEDOVANI_TV_LOGINS);
    const tv = rooms
      .flatMap((rm) => rm.split('+').map((u) => u.trim()))
      .filter(Boolean)
      .flatMap((u) => {
        const login = tvLoginFor(u, tvLogins);
        return login ? [`${u} → user "${login.user}", password "${login.pass}", profile "${u}"`] : [];
      })
      .join('  |  ');
    if (tv) lines.push(`Sledování TV login for this booking: ${tv}`);
  } else {
    lines.push('(Booking details unavailable — keep the reply general and offer to confirm specifics.)');
  }
  // Rate perks — authoritative per-booking facts for early check-in / late
  // checkout questions. Follow the KNOWLEDGE BASE for exactly how to phrase each
  // case; never grant a perk that isn't marked INCLUDED here.
  if (!input.perks) {
    lines.push(
      'Early check-in / late checkout: this booking’s rate perks are UNKNOWN — do not confirm or decline either; say you’ll check and get back to them.',
    );
  } else {
    lines.push(
      input.perks.earlyCheckIn
        ? `Early check-in: INCLUDED in this booking’s rate — guest may arrive from ${EARLY_CHECKIN_TIME}.`
        : 'Early check-in: NOT included in this booking’s rate — standard check-in is 15:00.',
    );
    lines.push(
      input.perks.lateCheckout
        ? `Late checkout: INCLUDED in this booking’s rate — guest may stay until ${LATE_CHECKOUT_TIME}.`
        : 'Late checkout: NOT included in this booking’s rate — standard checkout is 10:30.',
    );
  }
  return lines.join('\n');
}

/** Urgent → holding reply only. The operator is already alerted and fixes the
 *  problem; the guest needs to hear "we're on it" plus the one stopgap, not
 *  the standard info they already have. */
export function buildUrgentBlock(urgent: ComposeInput['urgent']): string {
  if (!urgent) return '';
  const why = urgent.labels.length ? ` (${urgent.labels.join(', ')})` : '';
  return [
    `# URGENT — LIVE PROBLEM${why}`,
    'The guest is reporting a problem happening right now. The operator has already been alerted and is handling it personally.',
    'Write a SHORT holding reply (2–3 sentences): apologise, say we are sorting it out right now and will get back to them within minutes, and give ONLY the immediate stopgap from the KNOWLEDGE BASE if there is one (e.g. an occupied parking space → park in the nearest free space for now).',
    'Do NOT repeat standard information the guest already has — no space number, sub-level, garage directions, gate, height limit, check-in times, WiFi or nearby parking. Do NOT promise a specific fix, time or compensation. Never reply SKIP.',
  ].join('\n');
}

function buildHistoryBlock(history: ConversationMessage[]): string {
  if (!history.length) return '';
  const lines = history.map((m) => `${m.role === 'guest' ? 'Guest' : 'You (Zuzana)'}: ${m.text}`);
  return `# CONVERSATION SO FAR (oldest first)\n${lines.join('\n')}`;
}

export async function composeAiReply(input: ComposeInput): Promise<ComposeResult> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('[aiReplyComposer] ANTHROPIC_API_KEY not set');
    return { draftText: '', model: MODEL };
  }
  if (!input.guestMessage.trim()) {
    return { draftText: '', model: MODEL };
  }

  const userContent = [
    buildBookingBlock(input),
    buildHistoryBlock(input.history),
    buildUrgentBlock(input.urgent),
    `# LATEST GUEST MESSAGE\n${input.guestMessage.slice(0, 2000)}\n\nWrite your reply to this message now, IN CZECH (regardless of the guest's language — it is translated before sending). Or reply SKIP if none is needed.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const res = await getClient().messages.create({
      model: MODEL,
      max_tokens: 600,
      // Persona + rules + KB as one cached prefix (static across messages).
      system: [
        {
          type: 'text',
          text: `${RULES}\n\n# KNOWLEDGE BASE\n\n${getKnowledgeBase()}`,
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [{ role: 'user', content: userContent }],
    });

    const block = res.content[0];
    if (!block || block.type !== 'text') return { draftText: '', model: MODEL };
    const text = block.text.trim();
    if (!text || text === 'SKIP') return { draftText: '', model: MODEL };
    return {
      draftText: `${greetingFor(input)}\n${toPlainChat(stripGreeting(text))}${SIGN_OFF}`,
      model: MODEL,
    };
  } catch (err) {
    console.error('[aiReplyComposer] failed:', err instanceof Error ? err.message : err);
    return { draftText: '', model: MODEL };
  }
}
