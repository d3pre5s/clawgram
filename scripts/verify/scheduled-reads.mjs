// Test only. The dispatcher is private to this exact host build. Production uses
// the public SDK and never constructs a scheduled authorization or a registry.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
if (process.argv[2] !== "--fixture") {
  assert.ok(process.argv[2], "Pass the isolated OpenClaw 2026.12.23 node_modules directory");
  const dir = mkdtempSync(join(tmpdir(), "clawgram-reads-"));
  try {
    symlinkSync(realpathSync(process.argv[2]), join(dir, "node_modules"), "dir");
    cpSync("dist", join(dir, "plugin"), { recursive: true });
    const runner = join(dir, "probe.mjs");
    cpSync(script, runner);
    const child = spawnSync(process.execPath, [ runner, "--fixture" ], {
      cwd: dir, stdio: "inherit", timeout: 90000,
      env: { HOME: dir, OPENCLAW_STATE_DIR: join(dir, "state"), NODE_PATH: resolve("node_modules") },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  await verify();
}

async function verify() {
  const { t: dispatch } = await import("./node_modules/openclaw/dist/message-action-dispatch-BtWaedCN.mjs");
  const { w: setActive } = await import("./node_modules/openclaw/dist/runtime-xNcADLX7.mjs");
  const { t: empty } = await import("./node_modules/openclaw/dist/registry-empty-zFwjoaX9.mjs");
  const { createChannelPlugin } = createRequire(import.meta.url)("./plugin/channel.js");
  const billing = "-1001234", shop = "-1001235", team = "-1001236";
  const account = {
    enabled: true, readChats: [ billing, shop, team ],
    scheduledReadTargets: [ billing, shop + ":topic:17", team, team + ":topic:19" ],
  };
  const cfg = { channels: { clawgram: { enabled: true, accounts: { default: account } } } };
  let reads = 0, downloads = 0, active = true, topic = 17;
  const mock = {
    async listMessages({ target, messageThreadId }) {
      reads++;
      const row = { chatId: target, messageId: "42", messageThreadId: messageThreadId?.toString() };
      return { chatId: target, messages: [ row ], truncated: false };
    },
    async listTopics({ target }) {
      return { chatId: target, topics: [ { topicId: "19", title: "work" } ], truncated: false };
    },
    async getMessageById(chatId, id) {
      const replyTo = chatId === shop ? { forumTopic: true, replyToMsgId: topic } : undefined;
      const media = id <= 6
        ? { className: "MessageMediaDocument", document: { mimeType: "application/pdf", size: 50, attributes: [] } }
        : { className: "MessageMediaPhoto" };
      return { chatId, message: { id, chatId, replyTo, media } };
    },
    getClient: () => ({ downloadMedia: async () => { downloads++; return Buffer.from("fixture"); } }),
  };
  const plugin = createChannelPlugin(new Map([ [ "default", mock ] ]));
  const registry = empty();
  registry.channels.push({ plugin, pluginId: "clawgram", origin: "global", captureReadAuthority: () => () => active });
  setActive(registry);
  const scheduled = {
    policy: { mode: "account", ownerAccountId: "default", ownerOrigin: { kind: "external", channel: "clawgram" } },
    assertCurrent() { assert.ok(active); },
  };
  const run = (action, params, options = {}) => dispatch({
    channel: "clawgram", cfg, action, params, accountId: "default", messageActionAuthorization: { scheduled }, ...options,
  });
  const details = r => r.details ?? JSON.parse(r.content[0].text);
  await assert.rejects(run("read", { chatId: billing, scheduledAccess: true },
    { messageActionAuthorization: undefined }), /current|context/);
  assert.equal(reads, 0);
  assert.equal(details(await run("read", { target: billing })).chatId, billing);
  assert.equal(details(await run("thread-list", { chatId: team })).topics[0].topicId, "19");
  assert.equal(details(await run("read", { target: team, threadId: 19 })).messages[0].messageThreadId, "19");
  await assert.rejects(run("read", { target: shop }), /outside/);
  await assert.rejects(run("read", { target: shop, threadId: 18 }), /outside/);
  await assert.rejects(run("read", { target: team }, { accountId: "other" }), /account/);
  console.log("PASS scheduled history, topics, account and scope");
  const fetch = (chatId, messageId) => run("download-file", {
    target: chatId, chatId, messageId, mode: "file", ...(chatId === shop && { threadId: 17 }),
  });
  for (let id = 1; id <= 13; id++) {
    const row = details(await fetch(id === 13 ? shop : billing, id));
    assert.equal(row.ok, true);
    assert.equal(row.messageId, String(id));
    if (id === 13) assert.equal(row.messageThreadId, "17");
  }
  topic = 18;
  await assert.rejects(fetch(shop, 14), /outside/);
  assert.equal(downloads, 13);
  console.log("PASS six PDF and seven photo fixtures, wrong-topic download refused");
  mock.listMessages = async () => {
    active = false;
    return { chatId: billing, messages: [], truncated: false };
  };
  await assert.rejects(run("read", { target: billing }));
  console.log("PASS read revoked during provider I/O");
}
