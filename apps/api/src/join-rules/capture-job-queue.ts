/**
 * apps/api/src/join-rules/capture-job-queue.ts - the hosted "send bot now" queue (unit `hosted-send-now`).
 *
 * The Cloud Run API and the Cloud Run recorder container share no disk, so the file store of
 * packages/meeting-bot/src/manual-jobs/store.ts cannot carry a job between them. This is the same lifecycle
 * (queued -> launching -> running -> completed | failed | cancelled, with cancel intent) in ONE Mongo collection,
 * `capture_jobs`, written by two parties:
 *   - the API: create (queued), cancel intent, reads;
 *   - the recorder's queue worker (scripts/webinar/send-now/queue-worker.ts): claim, progress, terminal state.
 * One live job per (tenant, meeting): a unique index over `activeKey`, a field that exists only while the job is live,
 * so the guard is atomic and survives restarts. A live job whose owner stopped writing for STALE_OWNER_MS is reaped
 * to `failed` (never restarted: one job never starts a second recorder). No URL or passcode leaves `summary`,
 * and a terminal row keeps none (meetingUrl is blanked on every terminal transition).
 * D-266: `notBefore` holds a queued job back until its time (standing meetings queue a few minutes ahead); `source`
 * says a standing entry made it and `standingKey` (unique, kept after the job ends) makes one job per occurrence;
 * `actor` is who sent it (`user:<id>` for a website session, the key id for a key, "standing" for the schedule) and
 * `cancelledBy` the first canceller. None of these is in the public summary.
 */
import { randomBytes } from "node:crypto";
import type { Collection, Db } from "mongodb";

export const CAPTURE_JOBS = "capture_jobs";
export const CAPTURE_JOB_ID = /^send-now-\d{14}-[0-9a-f]{6}$/;
export const CAPTURE_STATES = ["queued", "launching", "running", "cancel-requested", "cancel-acknowledged", "cancelled", "completed", "failed", "unknown"] as const;
export type CaptureState = typeof CAPTURE_STATES[number];
export const terminalCaptureState = (state: CaptureState) => state === "cancelled" || state === "completed" || state === "failed";
/** A claimed job whose worker has not written for this long is shown as `unknown`. */
export const OWNER_SILENT_MS = 30_000;
/** ...and after this long it is reaped to `failed`, freeing the meeting for a new request. */
export const STALE_OWNER_MS = 120_000;

export interface CaptureJobDoc {
  _id: string; tenantId: string; nonce: string; meetingUrl: string; meetingKey: string; platform: string;
  until: string; requestedAt: string; updatedAt: string; state: CaptureState; cancelRequested: boolean;
  recorderReady?: boolean; ownerId?: string; claimedAt?: string; failure?: string;
  /** Worker admission evidence (2026-11-28): "pending" until the recorder printed its admitted line. Absent on rows from older workers. */
  joined?: "pending" | "yes" | "assumed"; joinedAt?: string;
  /** D-265 W2 timeline: first "recording until" line (the bot is at the meeting door), and the terminal transition. */
  waitingAt?: string; endedAt?: string;
  /** `${tenantId}\u0000${meetingKey}` while live; absent once terminal. Unique (sparse). */
  activeKey?: string;
  /** D-266: not claimable before this ISO instant. Absent on send-now rows and on rows from older APIs (claimable at once). */
  notBefore?: string;
  /** D-266 R2: made by a standing meeting entry, for the occurrence starting at occurrenceStart. */
  source?: StandingJobSource;
  /** D-266 R2: `${standingId}:${occurrenceStart}`; unique (sparse) and never unset, so an occurrence gets one job ever. */
  standingKey?: string;
  /** D-266: who sent the job / who first asked to cancel it (actor ids only, never an email). */
  actor?: string; cancelledBy?: string;
}
/** `rev` / `linkRev`: the entry's revision and link revision the job was queued from (absent on R2-era rows: read as 0). */
export interface StandingJobSource { kind: "standing"; standingId: string; occurrenceStart: string; title: string; rev?: number; linkRev?: number }
export interface CaptureJobCreateOptions { actor?: string; notBefore?: string; source?: StandingJobSource; standingKey?: string }
/** yes = seen in the call; assumed = D-167 (no lobby signal on a non-Meet platform); no = ended with NO admission evidence recorded
 * (it includes reaped and cancelled jobs, so it means "never confirmed inside", not proof of refusal); unknown = not reported. */
export type CaptureJoined = "yes" | "assumed" | "no" | "unknown";
export const CAPTURE_JOINED: readonly CaptureJoined[] = ["yes", "assumed", "no", "unknown"];
export interface CaptureJobSummary { jobId: string; platform: string; state: CaptureState; requestedAt: string; updatedAt: string; joined: CaptureJoined; joinedAt?: string; waitingAt?: string; endedAt?: string }
export function joinedOf(doc: Pick<CaptureJobDoc, "joined" | "state">): CaptureJoined {
  if (doc.joined === "yes" || doc.joined === "assumed") return doc.joined;
  return doc.joined === "pending" && terminalCaptureState(doc.state) ? "no" : "unknown";
}
export interface CaptureJobPlan { meetingUrl: string; meetingKey: string; platform: string }

export class CaptureJobDuplicate extends Error { readonly code = "manual_duplicate"; constructor() { super("manual meeting already owned"); } }
/** D-266 R2: this standing occurrence already has (or had) its job. */
export class StandingOccurrenceExists extends Error { readonly code = "standing_occurrence_exists"; constructor() { super("standing occurrence already queued"); } }
const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;
/** Set on every terminal transition: an ended job keeps no meeting URL (it can carry a passcode). */
const ended = (at: string) => ({ meetingUrl: "", endedAt: at });
const activeKey = (tenantId: string, meetingKey: string) => `${tenantId}\u0000${meetingKey}`;

export class CaptureJobQueue {
  constructor(private readonly db: Db, readonly now: () => Date = () => new Date()) {}
  private get jobs(): Collection<CaptureJobDoc> { return this.db.collection<CaptureJobDoc>(CAPTURE_JOBS); }

  /** Idempotent. The unique sparse index is the duplicate guard; nothing else depends on index presence. */
  async ensureIndexes(): Promise<void> {
    await this.jobs.createIndex({ activeKey: 1 }, { unique: true, sparse: true, name: "one_live_job_per_meeting" });
    await this.jobs.createIndex({ state: 1, requestedAt: 1 }, { name: "claim_order" });
    await this.jobs.createIndex({ tenantId: 1, requestedAt: -1 }, { name: "tenant_recent" });
    await this.jobs.createIndex({ standingKey: 1 }, { unique: true, sparse: true, name: "one_job_per_standing_occurrence" });
  }

  private iso(): string { return this.now().toISOString(); }
  private staleBefore(ms: number): string { return new Date(this.now().getTime() - ms).toISOString(); }

  /** Live jobs that can no longer finish become `failed`: a silent owner, or a queued job whose window has passed. */
  async reap(): Promise<number> {
    const at = this.iso();
    const result = await this.jobs.updateMany(
      { activeKey: { $exists: true }, $or: [
        { state: { $ne: "queued" }, updatedAt: { $lt: this.staleBefore(STALE_OWNER_MS) } },
        { state: "queued", until: { $lte: at } },
      ] },
      { $set: { state: "failed", updatedAt: at, failure: "owner-lost-or-expired", ...ended(at) }, $unset: { activeKey: "" } },
    );
    return result.modifiedCount;
  }

  async create(tenantId: string, plan: CaptureJobPlan, untilIso: string, options: CaptureJobCreateOptions = {}): Promise<CaptureJobDoc> {
    await this.reap();
    const at = this.iso();
    const { standingKey } = options;
    const occurrenceTaken = async () => standingKey !== undefined && (await this.jobs.findOne({ standingKey }, { projection: { _id: 1 } })) !== null;
    if (await occurrenceTaken()) throw new StandingOccurrenceExists();
    const doc: CaptureJobDoc = {
      _id: `send-now-${at.replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`, tenantId,
      nonce: randomBytes(32).toString("hex"), meetingUrl: plan.meetingUrl, meetingKey: plan.meetingKey, platform: plan.platform,
      until: untilIso, requestedAt: at, updatedAt: at, state: "queued", cancelRequested: false, activeKey: activeKey(tenantId, plan.meetingKey),
      ...(options.actor ? { actor: options.actor } : {}), ...(options.notBefore ? { notBefore: options.notBefore } : {}),
      ...(options.source ? { source: options.source } : {}), ...(standingKey ? { standingKey } : {}),
    };
    try { await this.jobs.insertOne(doc); }
    catch (error) {
      if (!isDuplicateKey(error)) throw error;
      // Which unique index refused it: the occurrence key (a concurrent tick won) or the one-live-job-per-meeting guard.
      if (await occurrenceTaken()) throw new StandingOccurrenceExists();
      throw new CaptureJobDuplicate();
    }
    return doc;
  }

  async hasLiveJob(tenantId: string, meetingKey: string): Promise<boolean> {
    await this.reap();
    return (await this.jobs.findOne({ activeKey: activeKey(tenantId, meetingKey) }, { projection: { _id: 1 } })) !== null;
  }

  summary(doc: CaptureJobDoc): CaptureJobSummary {
    let state = doc.state;
    if (!terminalCaptureState(state) && state !== "queued" && doc.updatedAt < this.staleBefore(OWNER_SILENT_MS)) state = "unknown";
    else if (!terminalCaptureState(state) && state !== "cancel-acknowledged" && doc.cancelRequested) state = "cancel-requested";
    const joined = joinedOf(doc);
    return { jobId: doc._id, platform: doc.platform, state, requestedAt: doc.requestedAt, updatedAt: doc.updatedAt, joined,
      ...((joined === "yes" || joined === "assumed") && doc.joinedAt ? { joinedAt: doc.joinedAt } : {}),
      ...(doc.waitingAt ? { waitingAt: doc.waitingAt } : {}), ...(terminalCaptureState(doc.state) && doc.endedAt ? { endedAt: doc.endedAt } : {}) };
  }
  async detail(tenantId: string, jobId: string): Promise<CaptureJobSummary | null> {
    if (!CAPTURE_JOB_ID.test(jobId)) return null;
    await this.reap();   // readers reap too: an expired queued job must not read "queued" while no worker runs
    const doc = await this.jobs.findOne({ _id: jobId, tenantId });
    return doc ? this.summary(doc) : null;
  }
  async list(tenantId: string): Promise<CaptureJobSummary[]> {
    await this.reap();
    const docs = await this.jobs.find({ tenantId }).sort({ requestedAt: -1 }).limit(100).toArray();
    return docs.map(doc => this.summary(doc));
  }

  /** Cancel intent. A queued job nobody claimed ends here; a claimed one is stopped by its owner. */
  async cancel(tenantId: string, jobId: string, actor?: string): Promise<CaptureJobSummary | null> {
    if (!CAPTURE_JOB_ID.test(jobId)) return null;
    const at = this.iso(), by = actor ? { cancelledBy: actor } : {};
    await this.jobs.updateOne({ _id: jobId, tenantId, state: "queued", activeKey: { $exists: true } },
      { $set: { state: "cancelled", cancelRequested: true, updatedAt: at, ...by, ...ended(at) }, $unset: { activeKey: "" } });
    // Only the FIRST cancel request of a claimed job records its actor (a repeat finds cancelRequested already true).
    await this.jobs.updateOne({ _id: jobId, tenantId, activeKey: { $exists: true }, cancelRequested: false }, { $set: { cancelRequested: true, ...by } });
    return this.detail(tenantId, jobId);
  }

  /**
   * D-266 R2: a paused, edited or deleted standing entry takes back its queued occurrence; a claimed one is left to run
   * (cancel it by hand). `belowRev` (fix cycle 2): cancel only jobs queued from an OLDER entry revision, so a job the tick
   * already queued for the new revision survives the edit's own cancel. Absent (delete): every queued job of the entry.
   */
  async cancelQueuedStanding(tenantId: string, standingId: string, actor?: string, belowRev?: number): Promise<number> {
    const at = this.iso();
    const older = belowRev === undefined ? {} : { $or: [{ "source.rev": { $lt: belowRev } }, { "source.rev": { $exists: false } }] };
    const result = await this.jobs.updateMany({ tenantId, state: "queued", activeKey: { $exists: true }, "source.standingId": standingId, ...older },
      { $set: { state: "cancelled", cancelRequested: true, updatedAt: at, ...(actor ? { cancelledBy: actor } : {}), ...ended(at) }, $unset: { activeKey: "" } });
    return result.modifiedCount;
  }

  /** Fix cycle 2: every job ever queued for one occurrence of a standing entry (any revision), for the tick's one-live-job rule. */
  standingOccurrenceJobs(tenantId: string, standingId: string, occurrenceStart: string): Promise<Pick<CaptureJobDoc, "_id" | "state" | "claimedAt" | "source" | "standingKey">[]> {
    return this.jobs.find({ tenantId, "source.standingId": standingId, "source.occurrenceStart": occurrenceStart },
      { projection: { _id: 1, state: 1, claimedAt: 1, source: 1, standingKey: 1 } }).limit(100).toArray();
  }

  /** Worker side: atomically take the oldest DUE queued job of a served tenant (notBefore absent, or reached). */
  async claimNext(ownerId: string, tenants: readonly string[]): Promise<CaptureJobDoc | null> {
    await this.reap();
    const at = this.iso();
    return this.jobs.findOneAndUpdate(
      { state: "queued", activeKey: { $exists: true }, cancelRequested: false, tenantId: { $in: [...tenants] },
        $or: [{ notBefore: { $exists: false } }, { notBefore: { $lte: at } }] },
      { $set: { state: "launching", ownerId, claimedAt: at, updatedAt: at } },
      { sort: { requestedAt: 1 }, returnDocument: "after" },
    );
  }

  /** Worker side: write progress for a job this owner holds. False when ownership was lost (reaped). */
  async writeProgress(job: Pick<CaptureJobDoc, "_id" | "nonce">, ownerId: string, state: CaptureState, recorderReady?: boolean, joined?: CaptureJobDoc["joined"], waiting?: boolean): Promise<boolean> {
    const at = this.iso();
    const set: Partial<CaptureJobDoc> = { state, updatedAt: at, ...(recorderReady === undefined ? {} : { recorderReady }), ...(joined === undefined ? {} : { joined }) };
    // joinedAt is the FIRST admitted write ($min over ISO strings); repeated heartbeats never move it.
    // waitingAt (D-265 W2) is the first write that says the bot reached the meeting door, same $min rule.
    const first = joined === "yes" || joined === "assumed" || waiting ? { $min: { ...(joined === "yes" || joined === "assumed" ? { joinedAt: at } : {}), ...(waiting ? { waitingAt: at } : {}) } } : {};
    const update = terminalCaptureState(state) ? { $set: { ...set, ...ended(at) }, $unset: { activeKey: "" as const }, ...first } : { $set: set, ...first };
    const result = await this.jobs.updateOne({ _id: job._id, nonce: job.nonce, ownerId, activeKey: { $exists: true } }, update);
    return result.matchedCount === 1;
  }

  async cancelRequested(job: Pick<CaptureJobDoc, "_id" | "nonce">): Promise<boolean> {
    const doc = await this.jobs.findOne({ _id: job._id, nonce: job.nonce }, { projection: { cancelRequested: 1 } });
    return doc?.cancelRequested === true;
  }
}
