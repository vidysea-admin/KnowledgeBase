/**
 * scripts/webinar/send-now/standing-tick.ts - D-266 R2. Turns standing meetings (apps/api/src/standing-meetings) into
 * capture jobs: for each ENABLED entry of a served tenant, the occurrence running now or next, in the entry's own time
 * zone; once now >= start - STANDING_LEAD_MS (and before the end) ONE job is queued with notBefore = start - 2 min and
 * until = end. The occurrence key `${standingId}:${rev}:${occurrenceStart}` is unique in capture_jobs and kept after
 * the job ends, so a rerun never queues a second job for the same occurrence; `rev` (store.ts) grows when an admin
 * changes when/where the bot goes or pauses/resumes, so the corrected occurrence gets a fresh key. After creating a
 * job the entry is read again: if it was deleted, paused or edited meanwhile, the new job is cancelled at once.
 * Fix cycle 2: before queuing, the tick cancels this entry's queued jobs of OLDER revisions itself, and checks every
 * earlier job of the same occurrence: while one is still live (claimed, running) nothing is queued (never two live jobs
 * for one occurrence); once they are all terminal, a new job is queued only if none was ever claimed with the current
 * link (`linkRev`): a corrected link gets a retry, a length/title/pause edit after the bot attended does not re-join.
 *
 *   node --import tsx scripts/webinar/send-now/standing-tick.ts --once
 *
 * CALLED BY the bot loop (docker/meeting-bot/entrypoint.sh, only with LKB_SEND_NOW_QUEUE=1): once per loop, before the queue
 * worker claims; a non-zero exit is logged there and never stops the loop. The queue worker gives a standing job a 600 s admission
 * timeout (queue-worker.ts), so an empty or locked room ends the job and the summary mail says "not admitted".
 * The link is re-checked here with the hosted send-now rules (checkHostedLink) and again by the bot before it joins.
 * Env: MONGODB_URL, MONGODB_DB, LKB_SEND_NOW_TENANTS / LKB_TENANT_ID. Exit 0 (also when nothing was due), 1 config or
 * database error. Never prints the link; only entry and job ids.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { CaptureJobDuplicate, CaptureJobQueue, StandingOccurrenceExists, terminalCaptureState } from "../../../apps/api/src/join-rules/capture-job-queue.js";
import { checkHostedLink, servedTenants } from "../../../apps/api/src/join-rules/send-now-queue.js";
import { requireDatabaseName } from "../../../apps/api/src/db-name.js";
import { currentOrNextOccurrence } from "../../../apps/api/src/standing-meetings/occurrence.js";
import { StandingMeetingStore } from "../../../apps/api/src/standing-meetings/store.js";

/** Queue this far ahead of the start. Must exceed the bot loop interval, or a tick could miss the window's start. */
export const STANDING_LEAD_MS = 10 * 60_000;
/** The job is claimable from 2 min before the start (the bot needs a moment to reach the door). */
export const STANDING_EARLY_MS = 2 * 60_000;

export function parseTickArgs(argv: readonly string[]): { once: true } {
  if (argv.length !== 1 || argv[0] !== "--once") throw new Error("usage: standing-tick.ts --once");
  return { once: true };
}

export interface StandingTickOptions {
  queue: CaptureJobQueue; store: Pick<StandingMeetingStore, "listEnabled" | "get">; tenants: readonly string[];
  log?: (line: string) => void; leadMs?: number;
}

export async function runStandingTick(o: StandingTickOptions): Promise<{ created: string[] }> {
  const log = o.log ?? (line => console.log(line));
  const lead = o.leadMs ?? STANDING_LEAD_MS;
  const created: string[] = [];
  if (!o.tenants.length) return { created };
  const entries = await o.store.listEnabled(o.tenants);
  if (!entries.length) return { created };
  await o.queue.ensureIndexes();   // the occurrence key's unique index must exist before the first insert
  for (const entry of entries) {
    if (!o.tenants.includes(entry.tenantId)) continue;
    const now = o.queue.now(), t = now.getTime();
    const occ = currentOrNextOccurrence(entry, now);
    if (!occ || t < occ.start.getTime() - lead || t >= occ.end.getTime()) continue;
    const link = checkHostedLink(entry.meetingUrl);
    if (!link.ok) { log(`[standing] ${entry._id} link refused (${link.reason}); no job`); continue; }
    const occurrenceStart = occ.start.toISOString(), rev = entry.rev ?? 0, linkRev = entry.linkRev ?? 0;
    const key = `${entry._id}:${rev}:${occurrenceStart}`;
    // Fix cycle 2: an edit's cancel may not have landed yet; take back this entry's older-revision queued jobs ourselves.
    await o.queue.cancelQueuedStanding(entry.tenantId, entry._id, "standing", rev);
    const earlier = (await o.queue.standingOccurrenceJobs(entry.tenantId, entry._id, occurrenceStart)).filter(j => j.standingKey !== key);
    // Never two live jobs for one occurrence, even when a new link gives the new job a different activeKey.
    if (earlier.some(j => !terminalCaptureState(j.state))) { log(`[standing] ${entry._id} an earlier job for ${occurrenceStart} is still live; waiting`); continue; }
    // The bot already went (a job was claimed, then ended): only a corrected link earns a retry, not a length/title/pause edit.
    if (earlier.some(j => j.claimedAt && (j.source?.linkRev ?? 0) === linkRev)) {
      log(`[standing] ${entry._id} already attended ${occurrenceStart} with this link; no re-join`);
      continue;
    }
    try {
      const job = await o.queue.create(entry.tenantId, link, occ.end.toISOString(), {
        actor: "standing", notBefore: new Date(occ.start.getTime() - STANDING_EARLY_MS).toISOString(),
        source: { kind: "standing", standingId: entry._id, occurrenceStart, title: entry.title, rev, linkRev }, standingKey: key,
      });
      // Race: an admin may have deleted, paused or edited the entry between our read and this insert.
      const now2 = await o.store.get(entry.tenantId, entry._id);
      if (!now2 || !now2.enabled || (now2.rev ?? 0) !== rev) {
        await o.queue.cancel(entry.tenantId, job._id, "standing");
        log(`[standing] ${entry._id} changed while queuing; cancelled ${job._id}`);
        continue;
      }
      created.push(job._id);
      log(`[standing] ${entry._id} queued ${job._id} for ${occurrenceStart}`);
    } catch (error) {
      if (error instanceof StandingOccurrenceExists) continue;
      if (error instanceof CaptureJobDuplicate) { log(`[standing] ${entry._id} meeting already has a live job; retrying next tick`); continue; }
      throw error;
    }
  }
  return { created };
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
type QueueDb = ConstructorParameters<typeof CaptureJobQueue>[0];
type MongoClientCtor = new (url: string, options?: Record<string, number>) => { connect(): Promise<{ db(name: string): QueueDb; close(): Promise<void> }> };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    parseTickArgs(process.argv.slice(2));
    const url = process.env.MONGODB_URL;
    if (!url) throw new Error("MONGODB_URL is required");
    const resolved = createRequire(path.join(root, "apps", "api", "package.json")).resolve("mongodb");
    const { MongoClient } = await import(pathToFileURL(resolved).href) as { MongoClient: MongoClientCtor };
    // Bounded: a stalled server must not hold the bot loop (the entrypoint also wraps this process in a timeout). timeoutMS is the
    // driver's per-operation limit (it sets maxTimeMS on every command).
    const client = await new MongoClient(url, { serverSelectionTimeoutMS: 15_000, connectTimeoutMS: 15_000, socketTimeoutMS: 60_000, timeoutMS: 60_000 }).connect();
    try {
      const db = client.db(requireDatabaseName(process.env));
      const result = await runStandingTick({ queue: new CaptureJobQueue(db), store: new StandingMeetingStore(db), tenants: servedTenants(process.env) });
      if (result.created.length) console.log(`[standing] queued ${result.created.length} job(s)`);
    } finally { await client.close(); }
  })().catch(error => { console.error(`[standing] ${error instanceof Error ? error.message.slice(0, 200) : "failed"}`); process.exitCode = 1; });
}
