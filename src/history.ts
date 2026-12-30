/**
 * Reading a window of chat history.
 *
 * The channel could only ever send. An assistant that is expected to summarize
 * what a team wrote during a standup needs to read it, and inbound events do not
 * cover that: under `groupPolicy: "mention"` a message without a mention is
 * dropped at the gate, and nothing is buffered anywhere.
 *
 * Everything here is pure so it can be tested without a Telegram client. The
 * transport call lives in `GramJsClientManager.listMessages`.
 */

export const HISTORY_DEFAULT_LIMIT = 100;
export const HISTORY_MAX_LIMIT = 500;

import { describeMedia, type HistoryMedia } from "./media";
import { resolveActiveUsername, readChatTargetParam } from "./helpers";
import { TELEGRAM_SERVICE_CHAT_ID } from "./constants";
import { resolveMessageThreadId, toStringId } from "./normalize";

export type ListMessagesParams = {
  target: string;
  limit: number;
  /** Unix seconds, inclusive. Messages older than this are dropped. */
  since?: number;
  /** Unix seconds, inclusive. Messages newer than this are dropped. */
  until?: number;
  /** Exclusive lower bound by message id — OpenClaw's `--after`. */
  minId?: number;
  /** Exclusive upper bound by message id — OpenClaw's `--before`. */
  maxId?: number;
  /**
   * Forum topic to read instead of the whole chat. Telegram numbers a topic by
   * the id of the message that opened it, so this is a message id like any
   * other — including the General topic, which is always 1.
   */
  messageThreadId?: number;
};

export type HistoryMessage = {
  messageId: string;
  chatId?: string;
  senderId?: string;
  senderUsername?: string;
  senderDisplay?: string;
  text?: string;
  /** Unix seconds — the unit Telegram itself uses for `message.date`. */
  timestamp?: number;
  /**
   * The same instant as ISO 8601 UTC. Redundant on purpose: the consumer is a
   * language model, and epoch arithmetic is exactly the kind of step it gets
   * quietly wrong when summarizing "who wrote during the standup window".
   */
  sentAt?: string;
  replyToMessageId?: string;
  /**
   * The fragment the sender highlighted when replying (2.4.0). Reading a chat
   * window is where the agent reconstructs a conversation it did not witness,
   * and a reply stripped of its highlight reads as an answer to the whole
   * parent message rather than to the one line that was pointed at.
   */
  replyQuoteText?: string;
  messageThreadId?: string;
  /**
   * Attachment metadata, when the message carries one. Absent for plain text.
   * A photo-only message would otherwise be indistinguishable from an empty
   * one: its `text` is the caption, and a caption is often not written.
   */
  media?: HistoryMedia;
  isOutgoing: boolean;
};

/**
 * Matches `normalize.ts` and `gramjs-client.ts` deliberately.
 *
 * GramJS carries ids as `big-integer` instances — plain objects whose `typeof`
 * is "object", not native `bigint`. A `typeof value === "bigint"` check misses
 * every one of them, and the failure is silent: `senderId` simply comes back
 * undefined and a standup summary loses the one field that says who wrote.
 *
 * The `[object Object]` guard catches the opposite mistake — passing a whole
 * Peer instead of the id inside it, which would otherwise produce a plausible
 * looking string.
 */


/**
 * Accepts Unix seconds or anything `Date` can parse (ISO 8601 in practice).
 *
 * Milliseconds are converted rather than rejected: a caller reading OpenClaw
 * metadata has millisecond timestamps at hand, and silently treating 1.7e12 as
 * seconds would place the window some fifty thousand years out.
 */
export function parseTimeBoundary(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;

  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) throw new Error(`clawgram: ${field} must be a positive timestamp`);
    return value >= 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
  }

  if (typeof value === "string") {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && value.trim() !== "") {
      return parseTimeBoundary(numeric, field);
    }
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new Error(`clawgram: ${field} is not a valid date: ${value}`);
    }
    return Math.floor(parsed / 1000);
  }

  throw new Error(`clawgram: ${field} must be a timestamp or an ISO 8601 date`);
}

/**
 * `limit` is clamped rather than rejected. A model asking for 10000 messages is
 * making a scale mistake, not a security one, and failing the whole call would
 * teach it nothing useful.
 */
export function parseLimit(value: unknown): number {
  if (value === undefined || value === null || value === "") return HISTORY_DEFAULT_LIMIT;

  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    throw new Error("clawgram: limit must be a number");
  }
  if (numeric < 1) {
    throw new Error("clawgram: limit must be at least 1");
  }
  return Math.min(Math.floor(numeric), HISTORY_MAX_LIMIT);
}

/** Message ids are integers, and confusing one with a date is the bug this exists to prevent. */
export function parseMessageId(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;

  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 1) {
    // Значение в тексте — из копии, которая жила в reactions.ts: без него
    // «must be a positive message id» не говорит, что именно пришло, а
    // приходит туда обычно чужой объект. Две копии расходились ещё и
    // проверками (`Number.isFinite` была только здесь) — A12-05.
    throw new Error(
      `clawgram: ${field} must be a positive message id, got ${JSON.stringify(value)}`,
    );
  }
  return numeric;
}

export function parseListMessagesParams(params: Record<string, unknown>): ListMessagesParams {
  const rawTarget = readChatTargetParam(params);
  const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!target) {
    throw new Error("clawgram: list requires a chatId");
  }

  // Only `since`/`until` carry dates. `before`/`after` are NOT accepted here:
  // in OpenClaw's vocabulary they are message ids, and `openclaw message read
  // --before 12345` would otherwise parse an id as a Unix timestamp and quietly
  // place the window in 1970.
  const since = parseTimeBoundary(params.since, "since");
  const until = parseTimeBoundary(params.until, "until");

  if (since !== undefined && until !== undefined && since > until) {
    throw new Error("clawgram: since must not be later than until");
  }

  const rawThreadId = params.threadId ?? params.topicId ?? params.messageThreadId ?? params.topic;

  return {
    target,
    limit: parseLimit(params.limit),
    since,
    until,
    minId: parseMessageId(params.after, "after"),
    maxId: parseMessageId(params.before, "before"),
    messageThreadId: parseMessageId(rawThreadId, "threadId"),
  };
}

export const PARTICIPANTS_DEFAULT_LIMIT = 200;
export const PARTICIPANTS_MAX_LIMIT = 1000;

export type Participant = {
  userId: string;
  username?: string;
  isBot: boolean;
  firstName?: string;
  lastName?: string;
};

/**
 * Membership as the caller sees it.
 *
 * The handle comes through `resolveActiveUsername`, not off the raw field:
 * once an account holds more than one username — several handles, or a
 * collectible one — Telegram moves them into `usernames[]` and leaves the
 * legacy `username` EMPTY. Reading the raw field is why the owner of this
 * deployment appeared in every generated table as "(без тэга)" beside a bare
 * numeric id, the only person without a handle in chats of 23, 9, 7 and 3.
 */
export function normalizeParticipants(
  raw: unknown,
  options: { includeNames: boolean },
): Participant[] {
  if (!Array.isArray(raw)) return [];

  const participants: Participant[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;

    const candidate = entry as Record<string, unknown>;
    const userId = toStringId(candidate.id);
    if (!userId) continue;

    const member: Participant = {
      userId,
      username: resolveActiveUsername(candidate),
      isBot: candidate.bot === true,
    };

    // Display names are personal data, so they are opt-in: only the identity
    // linking flow asks for them, and it discards them once a link is made.
    if (options.includeNames) {
      if (typeof candidate.firstName === "string" && candidate.firstName.length > 0) {
        member.firstName = candidate.firstName;
      }
      if (typeof candidate.lastName === "string" && candidate.lastName.length > 0) {
        member.lastName = candidate.lastName;
      }
    }

    participants.push(member);
  }

  return participants;
}

export type ParticipantsFilter = "all" | "admins";

export type ListParticipantsParams = {
  target: string;
  limit: number;
  /** Opt-in: display names are personal data and are only needed while linking identities. */
  includeNames: boolean;
  /**
   * Whose membership to read. `admins` exists because "answer only the admins
   * of this chat" is a standing rule, and a rule needs a list that can be
   * re-read rather than a list copied out by hand once.
   */
  filter: ParticipantsFilter;
};

function parseParticipantsFilter(params: Record<string, unknown>): ParticipantsFilter {
  if (params.admins === true) return "admins";

  const raw = params.filter;
  if (raw === undefined || raw === null || raw === "") return "all";
  if (raw === "all" || raw === "admins") return raw;

  throw new Error('clawgram: participants filter must be "all" or "admins"');
}

/**
 * Membership is asked for by chat, so a target is required. `limit` is clamped
 * for the same reason it is clamped when reading history: a large group must
 * not silently turn into an unbounded response.
 */
export function parseListParticipantsParams(params: Record<string, unknown>): ListParticipantsParams {
  const rawTarget = readChatTargetParam(params);
  const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!target) {
    throw new Error("clawgram: participants requires a chatId");
  }

  const includeNames = params.includeNames === true || params.includeNames === "true";
  const filter = parseParticipantsFilter(params);

  const rawLimit = params.limit;
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return { target, limit: PARTICIPANTS_DEFAULT_LIMIT, includeNames, filter };
  }

  const parsed = Number(rawLimit);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("clawgram: participants limit must be a positive number");
  }

  return { target, limit: Math.min(Math.floor(parsed), PARTICIPANTS_MAX_LIMIT), includeNames, filter };
}

/**
 * Builds the GramJS query for a window.
 *
 * `offsetDate` is Unix seconds (`DateLike = number`) and Telegram documents it
 * exclusive — "messages previous to this date". `until` here is inclusive, so
 * the bound is shifted by a second and the exact bound is re-applied by
 * `isWithinWindow` afterwards. There is no server-side lower bound in this
 * call, which is why `limit` is the real guard: `since` can only be enforced
 * after the fact.
 */
export function buildHistoryQuery(
  args: { limit: number; until?: number; minId?: number; maxId?: number; messageThreadId?: number },
): Record<string, unknown> {
  const query: Record<string, unknown> = { limit: args.limit };
  // GramJS turns `replyTo` into messages.GetReplies, which is Telegram's way of
  // asking for one forum topic rather than the whole chat.
  if (args.messageThreadId !== undefined) {
    query.replyTo = args.messageThreadId;
  }
  if (args.until !== undefined) {
    query.offsetDate = args.until + 1;
  }
  if (args.minId !== undefined) {
    query.minId = args.minId;
  }
  if (args.maxId !== undefined) {
    query.maxId = args.maxId;
  }
  return query;
}

export function normalizeChatKey(value: unknown): string {
  return String(value ?? "").trim().replace(/^@/, "").toLowerCase();
}

/**
 * A configured chat scope (`readChats`, `sendChats`, `manageChats`) as a list
 * of chat keys — or `undefined` when the key is absent, because every gate
 * tells "not configured" from "configured empty" by that difference.
 *
 * Four copies of this normalizer used to live in three files, two of them
 * trimming only and two lowercasing, so the same entry could pass one gate
 * and fail another (audit B5-13). One now.
 */
export function normalizeScopeList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  return (Array.isArray(raw) ? raw : [ raw ]).map(normalizeChatKey).filter(Boolean);
}

/**
 * Все написания одной цели, по которым её ищут в списке доступа.
 *
 * Ворота сравнивали сырое написание, а адрес приходит в нескольких формах:
 * `-1001234`, `clawgram:-1001234` (префикс канала от ядра), `-1001234:topic:5`
 * (тема форума). Разбор этих форм живёт в `gramjs-client`, то есть ПОСЛЕ
 * ворот, — и чат, честно перечисленный в `readChats`, получал отказ, стоило
 * ядру адресовать его с префиксом (находка A5-17).
 *
 * Возвращается и полное написание, и «только чат»: запись списка вида
 * `-1001234:topic:5` сегодня работает как область в одну тему, и сведение
 * всего к чату молча расширило бы её на весь чат.
 */
/**
 * One target address, split into the chat and the forum topic it may name.
 *
 * Two spellings carry a topic: `-1001234:topic:5` and the short `-1001234:5`
 * (a numeric chat, a colon, a number). This is the parser the resolver in
 * `gramjs-client` uses, and since B5-08 the only one: the gates used to strip
 * `:topic:N` with a regex of their own and did not know the short form, so
 * `-1001234:5` passed the resolver as a topic of a listed chat and failed the
 * gate as an unknown one.
 */
export function parseTargetWithThread(rawTarget: string): {
  raw: string;
  chatId: string;
  messageThreadId?: number;
} {
  const raw = rawTarget.trim();
  const topicMatch = /^(.+?):topic:(\d+)$/.exec(raw);
  if (topicMatch) {
    return {
      raw,
      chatId: topicMatch[1],
      messageThreadId: Number.parseInt(topicMatch[2], 10),
    };
  }

  const colonMatch = /^(.+):(\d+)$/.exec(raw);
  if (colonMatch && /^-?\d+$/.test(colonMatch[1])) {
    return {
      raw,
      chatId: colonMatch[1],
      messageThreadId: Number.parseInt(colonMatch[2], 10),
    };
  }

  return {
    raw,
    chatId: raw,
  };
}

export function chatKeyCandidates(target: unknown): string[] {
  const raw = String(target ?? "").trim();
  const withoutChannel = raw.replace(/^(?:clawgram|tguserbot|telegram|tg):/i, "");
  const withoutKind = withoutChannel.replace(/^(?:user|channel|group|conversation|room|dm):/i, "");
  const chatOnly = parseTargetWithThread(withoutKind).chatId;

  const candidates = [ raw, withoutKind, chatOnly ]
    .map(normalizeChatKey)
    .filter(Boolean);

  return [ ...new Set(candidates) ];
}

/**
 * Read scope for the account, checked before any history call.
 *
 * Sending is gated by whoever asks; reading is not, so the scope has to be
 * declared. This account belongs to a person, not a bot: it sits in family
 * chats and private conversations alongside the work ones, and a model that
 * has been talked into reading the wrong chat pulls that correspondence into
 * a prompt — and from there into whatever it publishes next.
 *
 * An absent list means "no restriction", which keeps the plugin generally
 * usable; a deployment that cares sets `readChats` and gets a hard boundary
 * rather than a sentence in a prompt that a model may be argued out of.
 */
export function isChatReadable(target: unknown, readChats?: unknown): boolean {
  // The inbound path has always dropped Telegram's service chat so login codes
  // never reach the model; the read path did not, so `read chatId=777000`
  // handed them over whenever `readChats` was absent (the default `--auth`
  // writes) or held `*`. The deny is unconditional on purpose: no deployment
  // has a reason to let the agent read its own login codes, and a config entry
  // that enabled it would be an account-takeover switch.
  const candidates = chatKeyCandidates(target);
  if (candidates.includes(TELEGRAM_SERVICE_CHAT_ID)) return false;

  const entries = normalizeScopeList(readChats);
  if (entries === undefined) return true;

  // An empty list is a configured empty list — deny, rather than silently
  // reading everything because someone left brackets behind.
  if (entries.length === 0) return false;
  if (entries.includes("*")) return true;

  return candidates.some((candidate) => entries.includes(candidate));
}

export function isWithinWindow(timestamp: number | undefined, since?: number, until?: number): boolean {
  // A message without a date cannot be placed in the window. Keeping it only
  // when the window is open avoids silently widening a bounded request.
  if (timestamp === undefined) return since === undefined && until === undefined;
  if (since !== undefined && timestamp < since) return false;
  if (until !== undefined && timestamp > until) return false;
  return true;
}

function readSender(msg: any, key: string): string | undefined {
  const value = msg?.sender?.[key] ?? msg?._sender?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Хэндл отправителя — через `resolveActiveUsername`, а не с сырого поля.
 *
 * Telegram оставляет `username` пустым, как только у аккаунта больше одного
 * хэндла: они переезжают в `usernames[]`. Разбор участников в этом же файле
 * так и делает и объясняет почему, а разбор истории читал сырое поле — то есть
 * терял хэндл ровно у владельца, у которого хэндлов несколько. Сводки
 * подписывали его сообщения голым id, пока у всех остальных стоял `@`, а
 * `allowFrom`, пересобранный из `read`, терял того же человека (A6-04).
 */
function senderHandle(msg: any): string | undefined {
  return resolveActiveUsername(msg?.sender ?? msg?._sender);
}

function resolveSenderDisplay(msg: any): string | undefined {
  const first = readSender(msg, "firstName");
  const last = readSender(msg, "lastName");
  const joined = [ first, last ].filter(Boolean).join(" ").trim();
  if (joined) return joined;
  return readSender(msg, "title") ?? senderHandle(msg);
}

/**
 * Same rule as the inbound path (`normalize.ts`): the text is the evidence,
 * not the `quote` flag, and blank text means no highlight.
 */
function resolveHistoryReplyQuote(msg: any): string | undefined {
  const raw = msg?.replyTo?.quoteText ?? msg?.quoteText;
  return typeof raw === "string" && raw.trim() ? raw : undefined;
}

/**
 * Deliberately drops `raw`. Inbound events carry it because the runtime may need
 * the original object; history is read straight into a model's context, where an
 * unbounded GramJS structure is both expensive and a way for internals to leak
 * into a prompt.
 */
export function normalizeHistoryMessage(msg: any, fallbackChatId?: string): HistoryMessage | null {
  const messageId = toStringId(msg?.id);
  if (!messageId) return null;

  const text =
    typeof msg?.message === "string" ? msg.message :
    typeof msg?.text === "string" ? msg.text :
    undefined;

  const rawDate = msg?.date;
  let timestamp: number | undefined;
  if (rawDate instanceof Date) {
    timestamp = Math.floor(rawDate.getTime() / 1000);
  } else if (typeof rawDate === "number" && Number.isFinite(rawDate)) {
    timestamp = rawDate >= 10_000_000_000 ? Math.floor(rawDate / 1000) : Math.floor(rawDate);
  }

  return {
    messageId,
    chatId: toStringId(msg?.chatId) ?? fallbackChatId,
    senderId: toStringId(msg?.senderId) ?? toStringId(msg?.fromId?.userId) ?? toStringId(msg?.fromId?.channelId),
    senderUsername: senderHandle(msg),
    senderDisplay: resolveSenderDisplay(msg),
    text,
    timestamp,
    sentAt: timestamp === undefined ? undefined : new Date(timestamp * 1000).toISOString(),
    replyToMessageId: toStringId(msg?.replyTo?.replyToMsgId) ?? toStringId(msg?.replyToMsgId),
    replyQuoteText: resolveHistoryReplyQuote(msg),
    messageThreadId: resolveMessageThreadId(msg) ?? toStringId(msg?.replyTo?.replyToTopId) ?? toStringId(msg?.replyToTopId),
    media: describeMedia(msg?.media),
    isOutgoing: msg?.out === true,
  };
}

/**
 * Normalizes, drops what falls outside the window, and returns oldest first —
 * reading order, which is what a summary needs. Telegram hands back newest
 * first, so an unsorted result would have the model reconstruct a conversation
 * backwards.
 */
export function collectHistoryWindow(
  messages: unknown[],
  options: { since?: number; until?: number; fallbackChatId?: string } = {},
): HistoryMessage[] {
  const collected: HistoryMessage[] = [];

  for (const raw of messages ?? []) {
    const normalized = normalizeHistoryMessage(raw, options.fallbackChatId);
    if (!normalized) continue;
    if (!isWithinWindow(normalized.timestamp, options.since, options.until)) continue;
    collected.push(normalized);
  }

  return collected.sort((a, b) => {
    const byTime = (a.timestamp ?? 0) - (b.timestamp ?? 0);
    if (byTime !== 0) return byTime;
    return Number(a.messageId) - Number(b.messageId);
  });
}
