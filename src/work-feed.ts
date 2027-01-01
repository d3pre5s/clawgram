import { documentStore } from "./feed-documents";
import type { HistoryMessage } from "./history";
import { resolveAccountReadChats, resolveAccountDiscoverChats } from "./account-scopes";
import { isChatReadable } from "./history";
import { isChatDiscoveryEnabled } from "./dialogs";
import { readJoinRecords, resolveJoinsJournalPath, selectJoinRecords } from "./joins";
import type { GramJsClientManager } from "./gramjs-client";

type Source = Pick<GramJsClientManager, "listMessages" | "listDialogs"> & Partial<Pick<GramJsClientManager, "getClient" | "listTopics">>;
type Snapshot = { accountId: string; key: string; startedAt: number; data: unknown };
export type FeedRegistry = Map<string, ((key: string) => Snapshot | undefined) & { document?: ReturnType<typeof documentStore>["chunk"] }>;
const target = /^(-[1-9]\d*)(?::topic:([1-9]\d*))?$/;
const interval = (key: string) => key.includes(":topic:") ? 40000 : 600000;

// Only the account lifecycle schedules Telegram I/O. The operator RPC can
// retrieve an existing snapshot but cannot supply queries or trigger a fetch.
export function createFeed(cfg: any, accountId: string, gram: Source) {
  const account = cfg.channels?.clawgram?.accounts?.[accountId];
  const cache = new Map<string, Snapshot & {rule?: string}>();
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

  function documentsFor(key: string) {
    const rules = account?.workFeedDocuments;
    if (!Array.isArray(rules) || rules.length > 4 || !target.test(key) || !allowed(key)) return;
    const matches = rules.filter(rule => rule?.key === key);
    if (matches.length !== 1) return;
    const ids = matches[0].messageIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 32 || ids.some(id => typeof id !== "string" || !/^[1-9]\d*$/.test(id)))) return;
    return matches[0];
  }
  const documents = documentStore(key => {
    const item = cache.get(key);
    return !!item && Date.now() - item.startedAt <= interval(key)*2 &&
      item.rule === JSON.stringify(documentsFor(key)) && !!item.rule;
  }, message => gram.getClient!().downloadMedia(message as any, {}));

  async function collect(key: string, active = () => true) {
    if (!allowed(key)) throw Error("feed disabled");
    const startedAt = Date.now();
    let data: unknown;
    const rule = documentsFor(key);
    const raw = rule ? new Map<string, unknown>() : undefined;
    if (key === "roster") {
      const result = await gram.listDialogs({ limit: 200 });
      const joins = selectJoinRecords(readJoinRecords(resolveJoinsJournalPath(account, accountId)), { limit: 100 });
      data = { ...result, joins };
    } else {
      const [, chat, topic] = target.exec(key)!;
      const limit = rule ? 500 : topic ? 200 : 100;
      const result = await gram.listMessages({ target: chat, messageThreadId: topic ? Number(topic) : undefined, limit },raw);
      if (result.chatId !== chat || result.messages.length > limit || new Set(result.messages.map(m => m.messageId)).size !== result.messages.length ||
          result.messages.some(m => m.chatId !== chat || (topic && m.messageThreadId !== topic && (m.messageThreadId != null || m.messageId !== topic)))) {
        throw Error("unexpected feed origin");
      }
      data = result;
      if (!topic && active() && allowed(key) && Array.isArray(account.workFeedForums) &&
          account.workFeedForums.includes(chat) && gram.listTopics) {
        const index = await gram.listTopics({target:chat,limit:500});
        if (index.chatId !== chat || index.topics.length > 500) throw Error("unexpected forum origin");
        data = {...result,topicIndex:{topics:index.topics.map(({topicId})=>({topicId})),truncated:index.truncated}};
      }
    }
    if (active() && allowed(key)) {
      cache.set(key, { accountId, key, startedAt, data, rule:JSON.stringify(rule) });
      if (raw) documents.refresh(key,(data as {messages:HistoryMessage[]}).messages,raw,rule.messageIds);
      else documents.clear(key);
    }
  }

  function get(key: string) {
    const item = cache.get(key);
    if (!item || !allowed(key) || Date.now() - item.startedAt > interval(key) * 2) return;
    if (item.rule !== JSON.stringify(documentsFor(key))) return;
    const { accountId, startedAt, data } = item;
    if (!item.rule) return {accountId,key,startedAt,data};
    const page = data as {messages:HistoryMessage[]};
    return {accountId,key,startedAt,data:{...page,messages:page.messages.map(m => documents.describe(key,m))}};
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
        documents.clear(key);
      } finally {
        active = false;
        clearTimeout(deadline);
        if (!stopped) next.set(key, Date.now() + interval(key));
      }
    }
    if (!stopped) timer = setTimeout(tick, key ? 1500 : 5000);
  }
  return { get:Object.assign(get,{document:documents.chunk}), collect, start: () => { if (account?.workFeed === true) void tick(); },
    stop: () => { stopped = true; clearTimeout(timer); cache.clear(); documents.stop(); } };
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

export function registerFeedDocuments(api: any, feeds: FeedRegistry) {
  api.registerGatewayMethod("clawgram.workFeed.document", ({ params, respond }: any) => {
    const { accountId,key,messageId,sha256,offset } = params ?? {};
    const base64 = typeof accountId === "string" && typeof key === "string" &&
      typeof messageId === "string" && typeof sha256 === "string" && Object.keys(params).length === 5
      ? feeds.get(accountId)?.document?.(key,messageId,sha256,offset) : undefined;
    if (!base64) return respond(false,undefined,{code:"UNAVAILABLE",message:"No fresh authorized document"});
    return respond(true,{accountId,key,messageId,sha256,offset,base64});
  }, {scope:"operator.admin"});
}
