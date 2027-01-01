import { createHash } from "node:crypto";
import type { HistoryMessage } from "./history";

type Entry = { version: string; bytes?: Buffer; sha256?: string };
type Job = { key: string; id: string; entry: Entry; message: unknown };
const maxSize = 8 * 1024 * 1024;
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

// Raw messages live only in the bounded worker queue, never in the RPC snapshot.
export function documentStore(authorized: (key: string) => boolean, download: (m: unknown) => Promise<unknown>) {
  const sources = new Map<string, Map<string, Entry>>();
  let queue: Job[] = [];
  let running = false;
  function current(job: Job) {
    return authorized(job.key) && sources.get(job.key)?.get(job.id) === job.entry;
  }
  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift()!;
        if (!current(job)) continue;
        try {
          const bytes = await download(job.message);
          if (!current(job) || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxSize) continue;
          let total = bytes.length;
          for (const entries of sources.values()) for (const e of entries.values()) total += e.bytes?.length ?? 0;
          if (total > 64 * 1024 * 1024) continue;
          job.entry.sha256 = hash(bytes);
          job.entry.bytes = bytes;
        } catch { /* Missing document stays unavailable until next scheduled refresh. */ }
      }
    } finally { running = false; }
  }
  function clear(key: string) {
    sources.delete(key);
    queue = queue.filter(job => job.key !== key);
  }
  function refresh(key: string, rows: HistoryMessage[], raw: Map<string, any>, ids?: string[]) {
    const previous = sources.get(key);
    clear(key);
    if (!authorized(key)) return;
    const entries = new Map<string, Entry>();
    sources.set(key, entries);
    for (const row of rows.slice().reverse()) {
      const id = row.messageId;
      if (entries.size >= 32 || (ids && !ids.includes(id)) || row.isOutgoing !== false) continue;
      const msg = raw.get(id);
      const media = row.media;
      const type = media?.kind === "photo" ? "image/jpeg" : media?.mimeType;
      const ref = msg?.media?.photo?.id ?? msg?.media?.document?.id;
      if (!ref || !type || !["image/jpeg","image/png","application/pdf"].includes(type) ||
          (media?.kind !== "photo" && !(media?.kind === "document" && media.size > 0 && media.size <= maxSize))) continue;
      const version = hash(JSON.stringify([key,id,row.messageThreadId,type,String(ref)]));
      const old = previous?.get(id);
      const entry = old?.version === version && old.bytes ? old : { version };
      entries.set(id,entry);
      if (!entry.bytes) queue.push({key,id,entry,message:msg});
    }
    void pump();
  }
  function describe(key: string, m: HistoryMessage) {
    const entry = sources.get(key)?.get(m.messageId);
    if (!entry) return m;
    return {...m,mediaVersion:entry.version,...(entry.bytes && {
      feedDocument:{sha256:entry.sha256,size:entry.bytes.length},
    })};
  }
  function chunk(key: string, id: string, sha256: string, offset: number) {
    const e = sources.get(key)?.get(id);
    if (!authorized(key) || !e?.bytes || e.sha256 !== sha256 || !Number.isSafeInteger(offset) ||
        offset < 0 || offset % 262144 !== 0 || offset >= e.bytes.length) return;
    return e.bytes.subarray(offset,offset+262144).toString("base64");
  }
  return { refresh, describe, chunk, clear, stop() { sources.clear(); queue = []; } };
}
