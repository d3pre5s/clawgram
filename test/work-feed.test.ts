import test from "node:test";
import assert from "node:assert/strict";
import { createFeed, registerFeed } from "../src/work-feed";

const chat = "-1001234", key = chat + ":topic:17";
function fixture() {
  const account = { workFeed: true, scheduledReadTargets: [key], readChats: [chat] };
  const msg = { isOutgoing: false, chatId: chat, messageId: "19", messageThreadId: "17" };
  let calls = 0;
  const feed = createFeed({channels:{clawgram:{accounts:{primary:account}}}}, "primary", {
    async listMessages(args) {
      calls++;
      assert.equal(args.messageThreadId, 17);
      return { chatId: chat, messages: [msg], truncated: false };
    },
    async listDialogs() { throw Error("not allowed"); },
  });
  return { account, msg, feed, calls: () => calls };
}

test("feed fails closed for other topics, disabled discovery and revoked access", async () => {
  const {account, feed, calls} = fixture();
  for (const other of [chat, key + "1", "roster", "*"]) await assert.rejects(feed.collect(other));
  assert.equal(calls(), 0);
  await feed.collect(key);
  assert.equal(feed.get(key)?.accountId, "primary");
  account.readChats = [];
  assert.equal(feed.get(key), undefined);
  await assert.rejects(feed.collect(key));
  account.readChats = [chat];
  account.workFeed = false;
  await assert.rejects(feed.collect(key));
  feed.stop();
  assert.equal(feed.get(key), undefined);
});

test("reject cross-topic results and never cache after stop", async () => {
  const {msg,feed} = fixture();
  msg.messageThreadId = "18";
  await assert.rejects(feed.collect(key), /origin/);
  assert.equal(feed.get(key), undefined);
  msg.messageThreadId = "17";
  const pending = feed.collect(key);
  feed.stop();
  await pending;
  assert.equal(feed.get(key), undefined);
});

test("admin snapshot RPC cannot trigger I/O or change the source", async () => {
  const {feed,calls} = fixture();
  let query: any;
  registerFeed({registerGatewayMethod(name, handler, opts) {
    assert.equal(name,"clawgram.workFeed.snapshot");
    assert.equal(opts.scope,"operator.admin");
    query = params => handler({params,respond: ok => ok});
  }},new Map([["primary",feed.get]]));
  const params = {accountId:"primary",key};
  assert.equal(query(params),false);
  await feed.collect(key);
  assert.equal(query(params),true);
  assert.equal(query({...params,accountId:"other"}),false);
  assert.equal(query({...params,limit:300}),false);
  assert.equal(calls(),1);
  feed.stop();
});
