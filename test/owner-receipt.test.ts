import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { compareOutgoing, registerReceipt } from "../src/owner-receipt";

const plain = "Daily work digest for Wednesday: reply to the project group after lunch";
const text = "<b>Daily work digest</b> for Wednesday: reply to the project group after lunch";
const anchor = { chatId:"100", messageId:"8", isOutgoing:true, text:"Yesterday" };
const message = {...anchor,messageId:"9",text:plain};

test("owner delivery requires the previous receipt and exact rendered body", () => {
  const check = rows => compareOutgoing(rows,"100","8",text);
  assert.deepEqual(check([anchor,message]), {state:"present",messageId:"9"});
  assert.equal(check([message]).state,"unknown");
  assert.equal(check([anchor,{...message,chatId:"200"}]).state,"unknown");
  assert.equal(check([anchor,{...message,text:plain.slice(0,38)}]).state,"unknown");
  assert.equal(check([anchor,{...message,isOutgoing:false}]).state,"absent");
});

test("receipt only checks one approved payload in the allowed owner DM", async () => {
  const policy = {anchor:"8",sha256:createHash("sha256").update(text).digest("hex"),expiresAt:Date.now()+60000};
  const account = {ownerReceipt:policy,allowFrom:["100"],readChats:["100"]};
  const config = {commands:{ownerAllowFrom:["clawgram:100"]},channels:{clawgram:{accounts:{default:account}}}};
  let calls = 0, query: any;
  const gram = {async listMessages({target}) {calls++;return {chatId:target,messages:[anchor,message]};}};
  registerReceipt({config,registerGatewayMethod(name,handler,opts) {
    assert.equal(opts.scope,"operator.admin");
    query = params => handler({params,respond:(ok,result)=>ok ? result : null});
  }},new Map([["default",gram as any]]));
  const params = {accountId:"default",owner:"100",text};
  const result = await query(params);
  assert.equal(result.messageId,"9");
  assert.ok(!JSON.stringify(result).includes("digest"));
  for (const patch of [{owner:"200"},{text:"other"},{accountId:"test"}]) assert.equal(await query({...params,...patch}),null);
  account.readChats=[];
  assert.equal(await query(params),null);
  account.readChats=["100"];
  policy.expiresAt=0;
  assert.equal(await query(params),null);
  assert.equal(calls,1);
});
