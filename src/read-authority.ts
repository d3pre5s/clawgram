import * as fetchRuntime from "openclaw/plugin-sdk/fetch-runtime";
import { parseTargetWithThread } from "./history";

type Capture = () => (() => void) | undefined;
const capture = (fetchRuntime as { captureChannelReadAuthority?: Capture }).captureChannelReadAuthority;
const reads = [ "read", "thread-list", "download-file" ] as const;

// Only opt in on hosts with the SDK's live read fence. The Gateway resolves
// scheduledAccess internally. Nothing in action params can mint a grant.
export const readGates = typeof capture === "function"
  ? { providerOwnedReadGates: reads, readAuthorityActions: reads } : {};

export type ReadInvocation = {
  action: string;
  accountId?: string | null;
  requesterAccountId?: string | null;
  conversationReadOrigin?: "delegated" | "direct-operator";
  toolContext?: {
    currentChannelProvider?: string;
    currentChannelId?: string;
    currentMessagingTarget?: string;
    currentThreadTs?: string;
  };
  abortSignal?: AbortSignal;
};

export type ReadFence = {
  check: () => void;
  chat: string;
  topic?: string;
};

function deny(): never {
  throw new Error("clawgram: read outside authorized conversation");
}

function address(target: string) {
  const raw = target.replace(/^clawgram:/, "");
  const { chatId, messageThreadId } = parseTargetWithThread(raw);
  if (!/^-?[1-9]\d*$/.test(chatId) ||
      (messageThreadId !== undefined && (!Number.isSafeInteger(messageThreadId) || messageThreadId < 1))) deny();
  return { chat: chatId, topic: messageThreadId?.toString() };
}

export function readFence(
  invocation: ReadInvocation,
  account: string,
  target: string,
  topicId: number | undefined,
  allowed: unknown,
  getAuthority = capture,
): ReadFence | undefined {
  if (!reads.some(name => name === invocation.action)) return;
  if (!getAuthority && invocation.conversationReadOrigin === undefined) return; // older SDK
  const assertCurrent = getAuthority?.();
  // Trusted schedules can also have direct origin, but carry a live fence.
  if (!assertCurrent && invocation.conversationReadOrigin === "direct-operator") return;
  if (!assertCurrent || !invocation.conversationReadOrigin || invocation.accountId !== account ||
      (invocation.requesterAccountId != null && invocation.requesterAccountId !== account)) deny();
  const { chat, topic: embedded } = address(target);
  if (embedded && topicId !== undefined && embedded !== String(topicId)) deny();
  const topic = embedded ?? topicId?.toString();
  const context = invocation.toolContext;
  const check = () => {
    invocation.abortSignal?.throwIfAborted();
    assertCurrent();
    if (context?.currentChannelId || context?.currentMessagingTarget || context?.currentThreadTs) {
      if (context.currentChannelProvider !== "clawgram" || invocation.requesterAccountId !== account) deny();
      for (const id of [ context.currentChannelId, context.currentMessagingTarget ]) {
        if (!id) continue;
        const source = address(id);
        if (source.chat !== chat || (source.topic && source.topic !== topic)) deny();
      }
      if (!context.currentChannelId && !context.currentMessagingTarget) deny();
      if (context.currentThreadTs && String(context.currentThreadTs) !== topic) deny();
    } else {
      const key = topic ? chat + ":topic:" + topic : chat;
      if (!/^-[1-9]\d*$/.test(chat) || !Array.isArray(allowed) || !allowed.includes(key)) deny();
    }
    if (topic && invocation.action === "thread-list") deny();
  };
  check();
  return { chat, topic, check };
}

export function checkReadResult(fence: ReadFence | undefined, chat: string | undefined, topic?: string): void {
  if (!fence) return;
  fence.check();
  if (chat !== fence.chat || (fence.topic && topic !== fence.topic)) deny();
}
