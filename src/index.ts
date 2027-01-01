import { registerReceipt } from "./owner-receipt";
import { registerFeed, registerFeedDocuments, type FeedRegistry } from "./work-feed";
import { RuntimeMap } from './types';
import { createChannelPlugin } from './channel';
import { getTelegramUserbotCliDescriptors, registerTelegramUserbotCli } from './cli';
import { registerInboundGuardStatus, type GuardRegistry } from './inbound-guard-runtime';

const plugin = {
  id: 'clawgram',
  name: 'Clawgram',
  description: "Connect your personal Telegram account to OpenClaw via MTProto. Your AI assistant responds as you.",

  register(api: any): void {
    const runtimes: RuntimeMap = new Map();
    const guards: GuardRegistry = new Map();
    registerInboundGuardStatus(api, guards);
    const feeds: FeedRegistry = new Map();
    registerFeed(api, feeds);
    registerFeedDocuments(api, feeds);
    registerReceipt(api, runtimes);

    api.registerCli(({ program, config }: { program: any; config: any }) => {
      registerTelegramUserbotCli(program, config);
    }, {
      commands: getTelegramUserbotCliDescriptors().map((entry) => entry.name),
      descriptors: getTelegramUserbotCliDescriptors()
    });

    // api.runtime carries the media-understanding pipeline; without it an
    // inbound voice note has nothing to be turned into words with.
    api.registerChannel({ plugin: createChannelPlugin(runtimes, api?.runtime, guards, feeds) });
  }
};

export default plugin;
