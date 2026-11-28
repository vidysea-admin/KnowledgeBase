/**
 * scripts/webinar/send-now/queue-worker.ts - unit `hosted-send-now`. The recorder container's consumer of the hosted
 * "send bot now" queue (`capture_jobs`, apps/api/src/join-rules/capture-job-queue.ts).
 *
 *   node --import tsx scripts/webinar/send-now/queue-worker.ts --once [--max-wait-s N]
 *
 * Waits up to N seconds (default 0: one look) for a queued job of a served tenant, claims it atomically, and runs it
 * to the end with the manual worker (join, record, then the finalize chain), then exits. One job per call: the
 * entrypoint loop calls it between calendar ticks, so a meeting is never recorded by two pipelines at once (D-231).
 * Record flags: --transcribe (unless LKB_SEND_NOW_TRANSCRIBE=0); --process-video --index only with LKB_SEND_NOW_INDEX=1,
 * because --index writes the knowledge base and that is the operator's decision per deployment.
 * Env: MONGODB_URL, MONGODB_DB (same guard as the API), LKB_SEND_NOW_TENANTS / LKB_TENANT_ID.
 * Exit: 0 no job or job completed/cancelled; 2 the job failed; 1 configuration or database error. Never prints the
 * meeting URL (it can carry a passcode); only the job id and states.
 * Mail (D-265 W2): the committed config/autojoin.json has email ON, so a deployment mails the alert mailbox unless
 * LKB_ALERT_EMAIL=0; under `node --test` (NODE_TEST_CONTEXT set) the default mailer is a no-op. The door mail and the
 * summary share one mail budget (MAIL_TIMEOUT_MS) at the end of a job. KNOWN GAPS (no reaper-side mail by design for
 * now): a job reaped after a worker crash, and a queued job cancelled while no worker runs, get no mail; and on SIGTERM
 * the summary usually cannot finish inside LKB_STOP_WAIT_S (default 3 s) before the entrypoint kills the group.
 */
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { CAPTURE_JOB_ID, CAPTURE_STATES, CaptureJobQueue, type CaptureJobDoc, type CaptureJobSummary } from "../../../apps/api/src/join-rules/capture-job-queue.js";
import { requireDatabaseName } from "../../../apps/api/src/db-name.js";
import { servedTenants } from "../../../apps/api/src/join-rules/send-now-queue.js";
import { redactSecrets } from "../../../packages/meeting-bot/src/capture/record-finalize.js";
import { defaultManualWorkerDeps, runManualWorker, type ManualWorkerDeps } from "../../../packages/meeting-bot/src/manual-jobs/worker.js";
import { assertCaptureHostIdSetting } from "../../../packages/meeting-bot/src/capture/workspace/capture-slot-readiness.js";
import { loadAutojoinConfig } from "../../../packages/meeting-bot/src/autojoin/config.js";
import { createGwsRunner, sendAlertEmail, type AutojoinGwsRunner } from "../../../packages/meeting-bot/src/autojoin/gws-channels.js";
import { QueueJobMirror } from "./queue-store.js";

/** The slice of the driver used here, typed from the queue's own Db so no second `mongodb` copy is resolved for types. */
type QueueDb = ConstructorParameters<typeof CaptureJobQueue>[0];
type MongoClientCtor = new (url: string) => { connect(): Promise<{ db(name: string): QueueDb; close(): Promise<void> }> };

export function recordArgsFor(env: Record<string, string | undefined>): string[] {
  if (env.LKB_SEND_NOW_TRANSCRIBE === "0") return [];
  return env.LKB_SEND_NOW_INDEX === "1" ? ["--transcribe", "--process-video", "--index"] : ["--transcribe"];
}

/**
 * Masterclass 2026-11-28: a hosted job failed and nothing said why, because no recorder line reached Cloud Logging.
 * Lines now do, after this: links in any form (scheme, bare host, host:port, percent-encoded) become [link]; passcode, pwd,
 * tk, token, secret and API-key values (also JSON-quoted or "is ...") and bearer/lv_ keys become ***; Zoom meeting ids and
 * Meet codes become [id]. Over-redaction (a file name read as a host) is accepted; a leak is not. 400 chars max.
 */
export function redactRecorderLine(line: string): string {
  // Review D: key=value, URI passwords, AIza/sk- keys and access_token first, with the shared index-log redactor.
  return redactSecrets(line.slice(0, 2000).replace(/\\+"/g, '"')) // bound the regex work (cut to 400 below); unescape \" JSON
    .replace(/\S*%(?:2F|3A)\S*/gi, "[link]")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "[link]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b(?::\d+)?(?:\/\S*)?/gi, "[link]")
    .replace(/\bbearer\b\s*:?\s*\S+/gi, "Bearer ***")
    .replace(/\blv_\w+/gi, "***")
    .replace(/(['"])value\1\s*:\s*(['"])[^'"]*\2/gi, "'value': '***'") // Selenium cookie dicts (review F)
    // Reviews E+F: once a secret key shows (also after "_", as "api key", "gemini key", cookies/sessions), the REST OF THE LINE
    // is masked: values with spaces, "is:", and every further cookie pair. Over-redaction is accepted, a leak is not.
    .replace(/(["']?)(?<![a-z0-9])((?:set-)?cookie|session(?:[_-]?id)?|sid|pass(?:code|word)?|pwd|pw|tkn?|token|secret|(?:api|gemini|google)[_\s-]?(?:api[_\s-]?)?key)(?![a-z]).*$/gim, "$2=***")
    .replace(/\d{3,4}(?:[\s-]\d{3,4}){2,}(?:[\s-]\d{1,4})?/g, "[id]") // grouped Zoom ids (3-4-4, 4-4-4-1, ...)
    .replace(/\d{6,}/g, "[id]")                                       // any long digit run, also inside zoom_86151605223_x
    .replace(/\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/gi, "[id]")
    .replace(/[A-Za-z0-9_+/=.-]{24,}/g, "***")                         // JWTs, provider keys, opaque tokens
    .slice(0, 400);
}

/** Sends one mail to the alert mailbox, or throws the reason it did not (the caller logs "mail skipped" and carries on). */
export type JobMailer = (subject: string, body: string) => Promise<void>;
/** The existing alert path (D-265 W2): LKB_ALERT_EMAIL=1 + LKB_ALERT_EMAIL_TO, sent through gws as the autojoin alerts are. */
/** Under node --test: never reach gws, whatever config/autojoin.json or the developer shell says. */
export const testContextMailer: JobMailer = async () => { throw new Error("mail is off under node --test"); };
export function defaultJobMailer(repoRoot: string, env: NodeJS.ProcessEnv = process.env): JobMailer {
  return env.NODE_TEST_CONTEXT ? testContextMailer : createAlertMailer(repoRoot, env);
}
export function createAlertMailer(repoRoot: string, env: NodeJS.ProcessEnv = process.env, gws?: AutojoinGwsRunner): JobMailer {
  return async (subject, body) => {
    const cfg = loadAutojoinConfig(repoRoot, env);
    if (!cfg.alerts.email || !cfg.alerts.emailTo) throw new Error("email alerts are off (needs LKB_ALERT_EMAIL=1 and LKB_ALERT_EMAIL_TO)");
    await sendAlertEmail(gws ?? createGwsRunner(repoRoot, env), cfg.alerts.emailTo, subject, body);
  };
}

/** Wall-clock time in India Standard Time (UTC+5:30, no daylight saving), computed by hand so it needs no ICU data. */
const ist = (iso: string) => { const t = Date.parse(iso) + 330 * 60_000, d = new Date(t); return Number.isFinite(d.getTime()) ? d.toISOString() : "0000-00-00T??:??"; };
export const istClock = (iso: string): string => ist(iso).slice(11, 16);
const istStamp = (iso: string): string => `${ist(iso).slice(0, 10)} ${ist(iso).slice(11, 16)} IST`;
const valid = (v: string | undefined): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)) && Number.isFinite(new Date(Date.parse(v) + 330 * 60_000).getTime());
const minutes = (from: string, to: string) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));

type Timeline = Pick<CaptureJobSummary, "jobId" | "platform" | "state" | "requestedAt" | "waitingAt" | "joinedAt" | "endedAt"> & { joined?: string };
/** The fields come from stored job data, which is not trusted: only values of a fixed shape reach a mail. Never the meeting URL, code, passcode or recorder output (B10). */
const safe = {
  platform: (v: string) => /^[a-z-]{1,32}$/.test(v) ? v : "unknown",
  state: (v: string) => (CAPTURE_STATES as readonly string[]).includes(v) ? v : "unknown",
  id: (v: string) => CAPTURE_JOB_ID.test(v) ? v : "(unrecognised id)",
};

/** D-266: who sent the job. Actor ids only (`user:<id>`, a key id), never an email; a standing entry by its admin-entered title,
 * one line, bounded, and hidden when it looks like a link or an address (titles are refused like that at entry; this is the second wall). */
export type JobSender = Pick<CaptureJobDoc, "actor" | "source">;
const LINKISH_TITLE = /[a-z][a-z0-9+.-]*:\/\/|www\.|[a-z0-9-]+\.[a-z]{2,24}(?![a-z])|@|passcode|pwd/i;
export function sentByText(sender: JobSender | undefined): string {
  if (sender?.source?.kind === "standing") {
    const title = typeof sender.source.title === "string" ? sender.source.title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 120) : "";
    return `standing: ${title && !LINKISH_TITLE.test(title) ? title : "(title not shown)"}`;
  }
  const actor = sender?.actor;
  if (typeof actor === "string" && /^user:[A-Za-z0-9_.-]{1,64}$/.test(actor)) return `website user (${actor})`;
  if (typeof actor === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(actor) && actor !== "standing") return `key (${actor})`;
  return "unknown";
}

/** The one mail sent when a job ends: the timeline in IST, the final state, the job id, who sent it. */
export function jobSummaryMail(job: Timeline, sender?: JobSender): { subject: string; body: string } {
  const platform = safe.platform(job.platform), state = safe.state(job.state);
  const admitted = (job.joined === undefined || job.joined === "yes" || job.joined === "assumed") && valid(job.joinedAt);
  const lines = [
    `Job: ${safe.id(job.jobId)}`, `Platform: ${platform}`, `Final state: ${state}`, `Sent by: ${sentByText(sender)}`,
    `Sent: ${valid(job.requestedAt) ? istStamp(job.requestedAt) : "unknown"}`,
    `Reached the door: ${valid(job.waitingAt) ? istStamp(job.waitingAt) : "never"}`,
    `Admitted: ${admitted ? istStamp(job.joinedAt!) : "not admitted"}`,
    `Ended: ${valid(job.endedAt) ? istStamp(job.endedAt) : "unknown"}`,
  ];
  const doorEnd = admitted ? job.joinedAt : job.endedAt;
  if (valid(job.waitingAt) && valid(doorEnd)) lines.push(`Waited at the door: ${minutes(job.waitingAt, doorEnd)} min`);
  return { subject: `[KB bot] ${platform} job ${state}: ${admitted ? `admitted ${istClock(job.joinedAt!)}` : "not admitted"}`, body: lines.join("\n") + "\n" };
}
export function doorWaitMail(job: { jobId: string; platform: string }, waitingSince: Date, now: Date): { subject: string; body: string } {
  return { subject: "[KB bot] waiting at the door for 10 min", body: [`Job: ${safe.id(job.jobId)}`, `Platform: ${safe.platform(job.platform)}`,
    `Reached the door: ${istStamp(waitingSince.toISOString())}`, `Now: ${istStamp(now.toISOString())}`, "Still not admitted; the host may need to let the bot in.", ""].join("\n") };
}
/** Door-watch cadence, the wait before the one door mail, and the cap on a hung mail transport. */
export const DOOR_WATCH_MS = 15_000;
export const DOOR_WAIT_MS = 10 * 60_000;
export const MAIL_TIMEOUT_MS = 45_000;
/** D-266 R2: a standing job gives up after 10 min at the door (the recorder default stays 900 s for send-now). */
export const STANDING_ADMISSION_TIMEOUT_S = "600";

export function parseArgs(argv: readonly string[]): { maxWaitS: number } {
  if (argv[0] !== "--once") throw new Error("usage: queue-worker.ts --once [--max-wait-s N]");
  if (argv.length === 1) return { maxWaitS: 0 };
  if (argv.length !== 3 || argv[1] !== "--max-wait-s" || !/^\d{1,5}$/.test(argv[2]!)) throw new Error("usage: queue-worker.ts --once [--max-wait-s N]");
  return { maxWaitS: Number(argv[2]) };
}

export interface QueueWorkerOptions {
  queue: CaptureJobQueue; tenants: readonly string[]; root: string; maxWaitS: number;
  recordArgs: readonly string[]; ownerId?: string; pollMs?: number;
  deps?: ManualWorkerDeps; log?: (line: string) => void; sleep?: (ms: number) => Promise<void>;
  mirror?: (job: CaptureJobDoc, ownerId: string) => QueueJobMirror;
  /** Aborted on container SIGTERM: stop waiting for a claim, or end a claimed job `failed` at once. */
  stop?: AbortSignal;
  /** The environment checked before any claim (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** D-265 W2: sends the door-wait and job-summary mails (tests inject a fake; default: the alert-mailbox path). */
  mailer?: JobMailer;
  /** Door-wait threshold (default 10 min). */
  doorWaitMs?: number;
  /** Runs `fn` every DOOR_WATCH_MS while the job runs (default setInterval); a test drives it by hand. */
  watch?: (fn: () => void, ms: number) => () => void;
  /** Cap on one hung mail transport (default MAIL_TIMEOUT_MS); the door mail and the summary run inside one such budget at the end. */
  mailTimeoutMs?: number;
}
export type QueueWorkerResult = { job: null } | { job: string; state: string };

export async function runQueueOnce(o: QueueWorkerOptions): Promise<QueueWorkerResult> {
  const log = o.log ?? (line => console.log(line));
  const sleep = o.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const ownerId = o.ownerId ?? `${os.hostname().slice(0, 40)}-${process.pid}-${randomBytes(4).toString("hex")}`;
  // ISS-B3HOSTID-001: a bad host id refuses before any claim, so a job is never taken and then burnt.
  assertCaptureHostIdSetting(o.env ?? process.env);
  const deadline = o.queue.now().getTime() + o.maxWaitS * 1000;
  let job: CaptureJobDoc | null = null;
  for (;;) {
    if (o.stop?.aborted) break;   // shutting down: never claim a job that would be killed at once
    job = await o.queue.claimNext(ownerId, o.tenants);
    if (job || o.queue.now().getTime() >= deadline) break;
    await sleep(o.pollMs ?? 5_000);
  }
  if (!job) return { job: null };
  log(`[send-now-queue] claimed ${job._id} (${job.platform})`);
  const mirror = o.mirror?.(job, ownerId) ?? new QueueJobMirror(o.queue, job, ownerId);
  mirror.start();
  // Mail never affects the job: any failure is one log line, and a hung transport is cut off.
  const mailer = o.mailer ?? defaultJobMailer(o.root, o.env ?? process.env);
  const mailTimeoutMs = o.mailTimeoutMs ?? MAIL_TIMEOUT_MS;
  const send = async (message: { subject: string; body: string }) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([mailer(message.subject, message.body), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("mail transport timed out")), mailTimeoutMs); timer.unref?.(); })]);
    } catch (error) {
      log(`[send-now-queue] mail skipped: ${redactRecorderLine(error instanceof Error ? error.message : "failed").slice(0, 120)}`);
    } finally { if (timer) clearTimeout(timer); }
  };
  let doorMail: Promise<void> | undefined;   // set once: the door mail goes out at most once per job
  const stopWatch = (o.watch ?? ((fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t); }))(() => {
    if (doorMail) return;
    const door = mirror.door(), now = o.queue.now();
    if (!door.waitingSince || door.admitted || now.getTime() - door.waitingSince.getTime() < (o.doorWaitMs ?? DOOR_WAIT_MS)) return;
    doorMail = send(doorWaitMail({ jobId: job!._id, platform: job!.platform }, door.waitingSince, now));
  }, DOOR_WATCH_MS);
  const onStop = () => { log(`[send-now-queue] ${job!._id} interrupted by shutdown`); void mirror.interrupt(); };
  if (o.stop?.aborted) onStop(); else o.stop?.addEventListener("abort", onStop, { once: true });
  let final = "failed";
  try {
    await runManualWorker(o.root, mirror, job.tenantId, job._id, { ...(o.deps ?? defaultManualWorkerDeps), recordArgs: o.recordArgs,
      onRecorderLine: line => log(`[recorder ${job!._id}] ${redactRecorderLine(line)}`),
      ...(job.source?.kind === "standing" ? { env: { LKB_ADMISSION_TIMEOUT_S: STANDING_ADMISSION_TIMEOUT_S } } : {}) });
  } catch {
    // runManualWorker only throws before launch (unreadable request): record that as a failure.
    mirror.writeProgress(mirror.request, "failed");
  } finally {
    o.stop?.removeEventListener("abort", onStop);
    stopWatch();
    // W2 review: a failed close (ownership lost, final write refused) or an unreadable row must not skip the summary mail.
    let endError: unknown;
    try { await mirror.close(); } catch (error) { endError = error; }
    let ended: CaptureJobSummary | null = null;
    try { ended = await o.queue.detail(job.tenantId, job._id); } catch (error) { endError ??= error; }
    final = ended?.state ?? "unknown";
    log(`[send-now-queue] ${job._id} finished: ${final}`);
    const summary = (async () => {
      let message: { subject: string; body: string };
      try { message = jobSummaryMail(ended ?? { jobId: job!._id, platform: job!.platform, state: "unknown", requestedAt: job!.requestedAt }, { actor: job!.actor, source: job!.source }); }
      catch { log("[send-now-queue] mail skipped: summary could not be built"); return; }
      await send(message);
    })();
    // Concurrent, not one after the other: a hung transport costs the exit one mail timeout, not two.
    await Promise.all([doorMail, summary]);
    if (endError) throw endError;
  }
  return { job: job._id, state: final };
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const { maxWaitS } = parseArgs(process.argv.slice(2));
    const url = process.env.MONGODB_URL;
    if (!url) throw new Error("MONGODB_URL is required");
    // pnpm does not hoist `mongodb` to the root: resolve it as apps/api does (the scripts/lib/shared-db.mjs pattern).
    const resolved = createRequire(path.join(root, "apps", "api", "package.json")).resolve("mongodb");
    const { MongoClient } = await import(pathToFileURL(resolved).href) as { MongoClient: MongoClientCtor };
    const client = await new MongoClient(url).connect();
    try {
      const queue = new CaptureJobQueue(client.db(requireDatabaseName(process.env)));
      // The entrypoint TERMs the whole process group on shutdown and SIGKILLs it after LKB_STOP_WAIT_S: end the job now.
      const stop = new AbortController();
      for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => stop.abort());
      const result = await runQueueOnce({ queue, tenants: servedTenants(process.env), root, maxWaitS, recordArgs: recordArgsFor(process.env), stop: stop.signal });
      process.exitCode = result.job === null || ["completed", "cancelled"].includes(result.state) ? 0 : 2;
    } finally { await client.close(); }
  })().catch(error => { console.error(`[send-now-queue] ${error instanceof Error ? error.message.slice(0, 200) : "failed"}`); process.exitCode = 1; });
}
