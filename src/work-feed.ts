import { resolveAccountReadChats, resolveAccountDiscoverChats } from "./account-scopes";
import { isChatReadable } from "./history";
import { isChatDiscoveryEnabled } from "./dialogs";
import { readJoinRecords, resolveJoinsJournalPath, selectJoinRecords } from "./joins";
import type { GramJsClientManager } from "./gramjs-client";

type Source = Pick<GramJsClientManager, "listMessages" | "listDialogs">;
type Snapshot = { accountId: string; key: string; startedAt: number; data: unknown };
export type FeedRegistry = Map<string, (key: string) => Snapshot | undefined>;
const target = /^(-[1-9]\d*)(?::topic:([1-9]\d*))?$/;
const interval = (key: string) => key.includes(":topic:") ? 40000 : 600000;

// Only the account lifecycle schedules Telegram I/O. The operator RPC can
// retrieve an existing snapshot but cannot supply queries or trigger a fetch.
export function createFeed(cfg: any, accountId: string, gram: Source) {
  const account = cfg.channels?.clawgram?.accounts?.[accountId];
  const cache = new Map<string, Snapshot>();
  const next = new Map<string, number>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  function allowed(key: string) {
    if (stopped || account?.workFeed !== true) return false;
    if (key === "roster") return isChatDiscoveryEnabled(resolveAccountDiscoverChats(cfg, accountId));
    const match = target.exec(key);
    return !!match && Array.isArray(account.scheduledReadTargets) && account.scheduledReadTargets.includes(key)
      && isChatReadable(match[1], resolveAccountReadChats(cfg, accountId));
  }

  async function collect(key: string, active = () => true) {
    if (!allowed(key)) throw Error("feed disabled");
    const startedAt = Date.now();
    let data: unknown;
    if (key === "roster") {
      const result = await gram.listDialogs({ limit: 200 });
      const joins = selectJoinRecords(readJoinRecords(resolveJoinsJournalPath(account, accountId)), { limit: 100 });
      data = { ...result, joins };
    } else {
      const [, chat, topic] = target.exec(key)!;
      const limit = topic ? 200 : 100;
      const result = await gram.listMessages({ target: chat, messageThreadId: topic ? Number(topic) : undefined, limit });
      if (result.chatId !== chat || result.messages.length > limit ||
          result.messages.some(m => m.chatId !== chat || (topic && m.messageThreadId !== topic && (m.messageThreadId != null || m.messageId !== topic)))) {
        throw Error("unexpected feed origin");
      }
      data = result;
    }
    if (active() && allowed(key)) cache.set(key, { accountId, key, startedAt, data });
  }

  function get(key: string) {
    const item = cache.get(key);
    if (!item || !allowed(key) || Date.now() - item.startedAt > interval(key) * 2) return;
    return item;
  }

  async function tick() {
    if (stopped) return;
    const keys: string[] = [...(account.scheduledReadTargets ?? []), "roster"];
    const now = Date.now();
    const due = keys.filter(k => allowed(k) && (next.get(k) ?? 0) <= now);
    // Keep topic deadlines short without starving older dialog reads.
    const key = due.sort((a,b) => (next.get(a) ?? now) - (next.get(b) ?? now)
      || interval(a) - interval(b))[0];
    if (key) {
      let active = true;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          collect(key, () => active),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(Error("feed timeout")), 12000);
          }),
        ]);
      } catch {
        cache.delete(key);
      } finally {
        active = false;
        clearTimeout(deadline);
        if (!stopped) next.set(key, Date.now() + interval(key));
      }
    }
    if (!stopped) timer = setTimeout(tick, key ? 1500 : 5000);
  }
  return { get, collect, start: () => { if (account?.workFeed === true) void tick(); },
    stop: () => { stopped = true; clearTimeout(timer); cache.clear(); } };
}

export function registerFeed(api: any, feeds: FeedRegistry) {
  api.registerGatewayMethod("clawgram.workFeed.snapshot", ({ params, respond }: any) => {
    const { accountId, key } = params ?? {};
    const item = typeof accountId === "string" && typeof key === "string" && Object.keys(params).length === 2
      ? feeds.get(accountId)?.(key) : undefined;
    if (!item) return respond(false, undefined, { code: "UNAVAILABLE", message: "No fresh authorized snapshot" });
    return respond(true, item);
  }, { scope: "operator.admin" });
}
