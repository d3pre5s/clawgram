import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createFeed, registerFeedDocuments } from "../src/work-feed";

const chat = "-1001234", key = chat + ":topic:17";

test("only scheduled intake downloads the 13 selected files, edits invalidate chunks", async () => {
  const ids = Array.from({length:13},(_,i)=>String(20+i));
  const account = {workFeed:true,scheduledReadTargets:[key],readChats:[chat],workFeedDocuments:[] as any[]};
  const rows = [...ids,"39","40"].map((id,i)=>({
    messageId:id,chatId:chat,messageThreadId:"17",isOutgoing:id==="40",
    media:i<6 ? {kind:"document" as const,mimeType:"application/pdf",size:12} : {kind:"photo" as const},
  }));
  let calls = 0, version = 1;
  const feed = createFeed({channels:{clawgram:{accounts:{primary:account}}}},"primary",{
    async listMessages(args,raw) {
      for (const row of rows) raw?.set(row.messageId,{media:{document:{id:row.messageId==="20"?version:row.messageId}}});
      return {chatId:chat,messages:rows,truncated:false};
    },
    async listDialogs() { throw Error("not allowed"); },
    getClient: () => ({downloadMedia:async () => Buffer.alloc(12,++calls)}) as any,
  });
  let query: any;
  registerFeedDocuments({registerGatewayMethod(name,handler,opts) {
    assert.equal(name,"clawgram.workFeed.document");
    assert.equal(opts.scope,"operator.admin");
    query = params => handler({params,respond:(ok,item)=>ok && item});
  }},new Map([["primary",feed.get]]));
  await feed.collect(key);
  assert.equal(calls,0);
  account.workFeedDocuments=[{key,messageIds:[...ids,"40"]}];
  await feed.collect(key);
  await flush();
  const messages = ()=>(feed.get(key)?.data as any).messages;
  assert.equal(messages().filter(m=>m.feedDocument).length,13);
  const p = {accountId:"primary",key,messageId:"20",sha256:messages()[0].feedDocument.sha256,offset:0};
  assert.ok(query(p).base64);
  for (const invalid of [{key:chat},{offset:1},{offset:-1},{messageId:"40"},{sha256:""},{limit:1}])
    assert.equal(query({...p,...invalid}),false);
  await feed.collect(key);
  await flush();
  assert.equal(calls,13);
  version++;
  await feed.collect(key);
  await flush();
  assert.equal(calls,14);
  assert.equal(query(p),false);
  const fresh = {...p,sha256:messages()[0].feedDocument.sha256};
  assert.ok(query(fresh));
  account.readChats=[];
  assert.equal(query(fresh),false);
  feed.stop();
});

test("only an authorized parent forum gets a scheduled topic index",async () => {
  const account = {workFeed:true,scheduledReadTargets:[chat],readChats:[chat],workFeedForums:[chat]};
  const feed = createFeed({channels:{clawgram:{accounts:{primary:account}}}},"primary",{
    async listMessages() { return {chatId:chat,messages:[],truncated:false}; },
    async listDialogs() { throw Error("not allowed"); },
    async listTopics({target}) {
      assert.equal(target,chat);
      return {chatId:chat,topics:[{topicId:"17",title:"private"}],truncated:false};
    },
  });
  await feed.collect(chat);
  assert.deepEqual((feed.get(chat)?.data as any).topicIndex,{topics:[{topicId:"17"}],truncated:false});
  feed.stop();
});
