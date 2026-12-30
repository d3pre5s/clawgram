import { createHash } from "node:crypto";
import { HTMLParser } from "telegram/extensions/html";
import { renderTelegramHtml } from "./html-render";
import { resolveGuardOwner } from "./inbound-guard-runtime";
import type { RuntimeMap } from "./types";
import type { HistoryMessage } from "./history";

const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();

export function compareOutgoing(messages: HistoryMessage[], owner: string, anchor: string, text: string) {
  const unknown = { state: "unknown" };
  if (!messages.some(m => m.messageId === anchor && m.isOutgoing) ||
      messages.some(m => m.chatId !== owner || !/^[1-9]\d*$/.test(m.messageId) ||
        typeof m.isOutgoing !== "boolean") ||
      new Set(messages.map(m => m.messageId)).size !== messages.length) return unknown;
  const expected = normalize(HTMLParser.parse(renderTelegramHtml(text))[0]);
  if (expected.length < 48 || text.length > 4096) return unknown;
  let ambiguous = false;
  for (const msg of messages) {
    if (!msg.isOutgoing || Number(msg.messageId) <= Number(anchor)) continue;
    const value = normalize(msg.text ?? "");
    if (value === expected || value === normalize(text)) return { state: "present", messageId: msg.messageId };
    if (value.includes(expected.slice(0, 24)) || value.includes(expected.slice(-48))) ambiguous = true;
  }
  return ambiguous ? unknown : { state: "absent" };
}

export function registerReceipt(api: any, runtimes: RuntimeMap) {
  api.registerGatewayMethod("clawgram.ownerReceipt.check", async ({params,respond}: any) => {
    try {
      const accountId = params.accountId;
      const cfg = api.config;
      const policy = cfg?.channels?.clawgram?.accounts?.[accountId]?.ownerReceipt;
      const gram = runtimes.get(accountId);
      const owner = resolveGuardOwner(cfg,accountId);
      const valid = () => gram && runtimes.get(accountId) === gram && resolveGuardOwner(cfg,accountId) === owner &&
        policy && Date.now() < policy.expiresAt && params.owner === owner &&
        /^[1-9]\d*$/.test(policy.anchor) && typeof params.text === "string" &&
        createHash("sha256").update(params.text).digest("hex") === policy.sha256;
      if (!valid()) throw Error();
      const page = await gram!.listMessages({target:owner,limit:300});
      if (!valid() || page.chatId !== owner) throw Error();
      const result = compareOutgoing(page.messages,owner,policy.anchor,params.text);
      return respond(true,{accountId,owner,anchor:policy.anchor,sha256:policy.sha256,...result});
    } catch {
      return respond(false,undefined,{code:"UNAVAILABLE",message:"Cannot verify owner receipt"});
    }
  },{scope:"operator.admin"});
}
