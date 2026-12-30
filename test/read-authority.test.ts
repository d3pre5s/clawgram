import assert from "node:assert/strict";
import test from "node:test";
import { readFence, checkReadResult, type ReadInvocation } from "../src/read-authority";
import { normalizeHistoryMessage } from "../src/history";

const chat = "-1001234";
const target = chat + ":topic:17";
const turn: ReadInvocation = { action: "read", accountId: "default", conversationReadOrigin: "delegated" };
const live = () => () => {};
const deny = /outside authorized conversation/;

test("missing or expired host authority never authorizes a scheduled read", () => {
  assert.throws(() => readFence(turn, "default", chat, 17, [ target ], () => undefined), deny);
  let current = true;
  const fence = readFence(turn, "default", chat, 17, [ target ], () => () => {
    if (!current) throw new Error("expired");
  });
  assert.equal(fence?.topic, "17");
  current = false;
  assert.throws(() => checkReadResult(fence, chat, "17"), /expired/);
});

test("scoped history refuses a different account, whole group, wildcard, or adjacent topic", () => {
  for (const scope of [ [], undefined, [ "*" ], [ chat ], [ chat + ":topic:18" ] ]) {
    assert.throws(() => readFence(turn, "default", chat, 17, scope, live), deny);
  }
  assert.throws(() => readFence(turn, "other", chat, 17, [ target ], live), deny);
  assert.throws(() => readFence(turn, "default", chat, undefined, [ target ], live), deny);
  assert.throws(() => readFence(turn, "default", target, 18, [ target ], live), deny);
  assert.throws(() => readFence({ ...turn, action: "thread-list" }, "default", target, 17, [ target ], live), deny);
  const fence = readFence(turn, "default", target, 17, [ target ], live);
  for (const topic of [ undefined, "18" ]) assert.throws(() => checkReadResult(fence, chat, topic), deny);
  assert.throws(() => checkReadResult(fence, "-1001235", "17"), deny);
  checkReadResult(fence, chat, "17");
});

test("direct operator without a schedule stays separate from a trusted scheduled turn", () => {
  const request = { ...turn, conversationReadOrigin: "direct-operator" as const };
  assert.equal(readFence(request, "default", chat, 17, [], () => undefined), undefined);
  assert.throws(() => readFence(request, "default", chat, 17, [], live), deny);
});

test("an interactive request cannot borrow a scheduled chat or escape its own topic", () => {
  const request = { ...turn, requesterAccountId: "default",
    toolContext: { currentChannelProvider: "clawgram", currentChannelId: chat, currentThreadTs: "17" } };
  assert.throws(() => readFence(request, "default", "-1001235", 17, [ "-1001235:topic:17" ], live), deny);
  assert.throws(() => readFence(request, "default", chat, undefined, [ chat ], live), deny);
  assert.equal(readFence(request, "default", chat, 17, [], live)?.topic, "17");
});

test("topic replies use Telegram forum metadata, ordinary replies do not create topics", () => {
  const msg = { id: 9, replyTo: { replyToMsgId: 7 } };
  assert.equal(normalizeHistoryMessage(msg)?.messageThreadId, undefined);
  assert.equal(normalizeHistoryMessage({ id: 9, replyTo: { ...msg.replyTo, forumTopic: true } })?.messageThreadId, "7");
});
