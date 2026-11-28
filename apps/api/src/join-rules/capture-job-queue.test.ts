/**
 * Real-Mongo tests of the hosted capture queue (unit `hosted-send-now`). The duplicate guard IS a unique index, so a
 * fake would prove nothing. Runs when LKB_TEST_MONGO_URL is set (e.g. a throwaway `docker run mongo:7`); each test
 * uses its own database and drops it. Without the variable the suite is skipped and says so.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { CAPTURE_JOBS, CaptureJobDuplicate, CaptureJobQueue, STALE_OWNER_MS, OWNER_SILENT_MS, StandingOccurrenceExists } from "./capture-job-queue.js";
import { createQueuedSendNowDeps } from "./send-now-queue.js";

const URL_ENV = process.env.LKB_TEST_MONGO_URL;
const skip = URL_ENV ? false : "LKB_TEST_MONGO_URL not set (needs a real Mongo for the unique-index guard)";
let client: MongoClient | undefined;
before(async () => { if (URL_ENV) client = await new MongoClient(URL_ENV).connect(); });
after(async () => { await client?.close(); });

const plan = { meetingUrl: "https://meet.google.com/abc-defg-hij", meetingKey: "meet:abc-defg-hij", platform: "meet" };
async function withDb(fn: (db: Db, clock: { t: number }) => Promise<void>) {
  const db = client!.db(`lkb_sendnow_test_${randomBytes(4).toString("hex")}`), clock = { t: Date.parse("2026-11-26T10:00:00.000Z") };
  try { await fn(db, clock); } finally { await db.dropDatabase(); }
}
const queueOf = async (db: Db, clock: { t: number }) => { const q = new CaptureJobQueue(db, () => new Date(clock.t)); await q.ensureIndexes(); return q; };

test("one live job per tenant and meeting; a second create is a duplicate, another tenant is not", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const first = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  assert.match(first._id, /^send-now-\d{14}-[0-9a-f]{6}$/);
  await assert.rejects(q.create("a", plan, "2026-11-26T11:00:00.000Z"), CaptureJobDuplicate);
  await q.create("b", plan, "2026-11-26T11:00:00.000Z");
  assert.equal(await q.hasLiveJob("a", plan.meetingKey), true);
}));

test("concurrent creates for one meeting: exactly one wins", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => q.create("a", plan, "2026-11-26T11:00:00.000Z")));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.ok(results.filter(r => r.status === "rejected").every(r => (r as PromiseRejectedResult).reason instanceof CaptureJobDuplicate));
}));

test("claim takes the oldest queued job of a served tenant, once; terminal progress frees the meeting", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  assert.equal(await q.claimNext("w1", ["other"]), null);
  const claimed = await q.claimNext("w1", ["a"]);
  assert.equal(claimed?._id, job._id); assert.equal(claimed?.state, "launching");
  assert.equal(await q.claimNext("w2", ["a"]), null);
  assert.equal(await q.writeProgress(job, "w2", "running"), false, "a non-owner cannot write");
  assert.equal(await q.writeProgress(job, "w1", "running", true), true);
  assert.equal((await q.detail("a", job._id))?.state, "running");
  assert.equal(await q.writeProgress(job, "w1", "completed"), true);
  assert.equal(await q.hasLiveJob("a", plan.meetingKey), false);
  assert.equal(await q.writeProgress(job, "w1", "running"), false, "terminal is final");
  await q.create("a", plan, "2026-11-26T12:00:00.000Z");
}));

test("cancel: a queued job ends cancelled and is never claimed; a claimed job gets cancel intent", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const queued = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  assert.equal((await q.cancel("a", queued._id))?.state, "cancelled");
  assert.equal(await q.claimNext("w1", ["a"]), null);
  assert.equal(await q.cancel("b", queued._id), null, "another tenant cannot see or cancel it");
  const other = { ...plan, meetingUrl: "https://meet.google.com/xyz-wxyz-xyz", meetingKey: "meet:xyz-wxyz-xyz" };
  const live = await q.create("a", other, "2026-11-26T11:00:00.000Z");
  await q.claimNext("w1", ["a"]);
  assert.equal(await q.cancelRequested(live), false);
  assert.equal((await q.cancel("a", live._id))?.state, "cancel-requested");
  assert.equal(await q.cancelRequested(live), true);
}));

test("a silent owner shows unknown, then is reaped to failed and the meeting is free again", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  await q.claimNext("w1", ["a"]);
  clock.t += OWNER_SILENT_MS + 1000;
  assert.equal((await q.detail("a", job._id))?.state, "unknown");
  clock.t += STALE_OWNER_MS;
  await q.create("a", plan, "2026-11-26T11:30:00.000Z");
  assert.equal((await q.detail("a", job._id))?.state, "failed");
  assert.equal(await q.writeProgress(job, "w1", "running"), false, "the reaped owner lost the job");
}));

test("a queued job whose window passed is reaped, not claimed", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T10:30:00.000Z");
  clock.t = Date.parse("2026-11-26T10:31:00.000Z");
  assert.equal(await q.claimNext("w1", ["a"]), null);
  assert.equal((await q.detail("a", job._id))?.state, "failed");
}));

test("summaries carry no URL, meeting key, nonce or owner", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  await q.create("a", { ...plan, meetingUrl: "https://meet.google.com/abc-defg-hij?pwd=secret" }, "2026-11-26T11:00:00.000Z");
  await q.claimNext("owner-xyz", ["a"]);
  const text = JSON.stringify(await q.list("a"));
  for (const leak of ["meet.google", "abc-defg-hij", "secret", "owner-xyz", "nonce"]) assert.ok(!text.includes(leak), leak);
  assert.equal((await db.collection(CAPTURE_JOBS).countDocuments()), 1);
}));

test("hosted deps: queue end to end through plan, launch, list, status and cancel", { skip }, () => withDb(async (db, clock) => {
  const deps = createQueuedSendNowDeps({ db, env: { LKB_SEND_NOW_TENANTS: "a" }, now: () => new Date(clock.t) });
  const until = "2026-11-26T17:00:00+05:30";
  assert.deepEqual(await deps.plan("b", { meetingUrl: plan.meetingUrl, until }), { ok: false, kind: "forbidden", reason: "tenant-not-served", message: "the server bot does not capture for your tenant" });
  const checked = await deps.plan("a", { meetingUrl: plan.meetingUrl, until });
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  const { jobId } = await deps.launch("a", checked, until);
  const dup = await deps.plan("a", { meetingUrl: "https://meet.google.com/ABC-DEFG-HIJ?authuser=1", until });
  assert.equal(dup.ok ? "ok" : dup.kind, "duplicate");
  await assert.rejects(deps.launch("a", checked, until), (e: { code?: string }) => e.code === "manual_duplicate");
  assert.deepEqual(await deps.status!("a", jobId), { ok: true, status: "launching", startedAt: new Date(clock.t).toISOString(), joined: "unknown" });
  assert.equal((await deps.manualJobs!.list("a"))[0]?.state, "queued");
  await assert.rejects(Promise.resolve().then(() => deps.manualJobs!.list("b")), (e: { code?: string }) => e.code === "tenant_not_served");
  assert.equal((await deps.manualJobs!.cancel("a", jobId))?.state, "cancelled");
  const job = await db.collection(CAPTURE_JOBS).findOne({ _id: jobId as never });
  assert.equal(job?.until, "2026-11-26T11:30:00.000Z");
}));

test("review A1: an expired queued job reads failed from detail and list, with no claim or create in between", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T10:30:00.000Z");
  clock.t = Date.parse("2026-11-26T12:00:00.000Z");
  assert.equal((await q.detail("a", job._id))?.state, "failed");
  assert.deepEqual((await q.list("a")).map(j => j.state), ["failed"]);
  const deps = createQueuedSendNowDeps({ db, env: { LKB_SEND_NOW_TENANTS: "a" }, now: () => new Date(clock.t) });
  const status = await deps.status!("a", job._id);
  assert.equal(status.ok && status.status, "not-running");
}));

test("review A2: another tenant cannot cancel or list a LIVE claimed job, even with both tenants served", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  await q.claimNext("w1", ["a", "b"]);
  assert.equal(await q.cancel("b", job._id), null);
  assert.equal(await q.cancelRequested(job), false);
  assert.equal((await q.detail("a", job._id))?.state, "launching");
  assert.deepEqual(await q.list("b"), []);
  const queued = await q.create("a", { ...plan, meetingUrl: "https://meet.google.com/xyz-wxyz-xyz", meetingKey: "meet:xyz-wxyz-xyz" }, "2026-11-26T11:00:00.000Z");
  assert.equal(await q.cancel("b", queued._id), null);
  assert.equal((await q.detail("a", queued._id))?.state, "queued");
}));

test("review B-low: a terminal row no longer holds the meeting URL (it can carry a passcode)", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const secret = { ...plan, meetingUrl: "https://meet.google.com/abc-defg-hij?pwd=s3cret" };
  const done = await q.create("a", secret, "2026-11-26T11:00:00.000Z");
  await q.claimNext("w1", ["a"]); await q.writeProgress(done, "w1", "completed");
  const cancelled = await q.create("a", secret, "2026-11-26T11:00:00.000Z"); await q.cancel("a", cancelled._id);
  const expired = await q.create("a", secret, "2026-11-26T10:30:00.000Z");
  clock.t = Date.parse("2026-11-26T10:45:00.000Z"); await q.reap();
  const raw = await db.collection(CAPTURE_JOBS).find({}).toArray();
  assert.equal(raw.length, 3);
  for (const row of raw) assert.ok(!JSON.stringify(row).includes("s3cret"), `${row._id} ${row.state}`);
  void expired;
}));

test("joined status: unknown before any evidence, yes with the FIRST joinedAt, no when it ends still pending", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  assert.equal((await q.detail("a", job._id))!.joined, "unknown", "a queued job has no evidence");
  await q.claimNext("w1", ["a"]);
  await q.writeProgress(job, "w1", "running", true, "pending");
  assert.equal((await q.detail("a", job._id))!.joined, "unknown", "pending while live is not a no");
  clock.t += 1000; await q.writeProgress(job, "w1", "running", true, "yes");
  const firstAt = new Date(clock.t).toISOString();
  clock.t += 5000; await q.writeProgress(job, "w1", "running", true, "yes");
  const live = (await q.detail("a", job._id))!;
  assert.equal(live.joined, "yes"); assert.equal(live.joinedAt, firstAt, "heartbeats never move joinedAt");
  await q.writeProgress(job, "w1", "completed", true, "yes");
  assert.equal((await q.detail("a", job._id))!.joined, "yes");

  const other = await q.create("a", { ...plan, meetingUrl: "https://meet.google.com/zzz-zzzz-zzz", meetingKey: "meet:zzz-zzzz-zzz" }, "2026-11-26T11:00:00.000Z");
  await q.claimNext("w1", ["a"]);
  await q.writeProgress(other, "w1", "running", true, "pending");
  await q.writeProgress(other, "w1", "failed", true, "pending");
  const ended = (await q.detail("a", other._id))!;
  assert.equal(ended.joined, "no"); assert.equal(ended.joinedAt, undefined);
}));

test("joined status: a row from an older worker (no joined field) stays unknown even when terminal", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  await q.claimNext("w1", ["a"]); await q.writeProgress(job, "w1", "completed", true);
  assert.equal((await q.detail("a", job._id))!.joined, "unknown");
}));

test("joined status: hosted status route reports joined; summaries still carry no URL or nonce", { skip }, () => withDb(async (db, clock) => {
  const deps = createQueuedSendNowDeps({ db, env: { LKB_SEND_NOW_TENANTS: "a" }, now: () => new Date(clock.t) });
  const checked = await deps.plan("a", { meetingUrl: plan.meetingUrl, until: "2026-11-26T11:00:00Z" });
  assert.ok(checked.ok);
  const { jobId } = await deps.launch("a", checked as Extract<typeof checked, { ok: true }>, "2026-11-26T11:00:00Z");
  const q = new CaptureJobQueue(db, () => new Date(clock.t));
  const claimed = (await q.claimNext("w1", ["a"]))!;
  await q.writeProgress(claimed, "w1", "running", true, "assumed");
  const status = await deps.status!("a", jobId);
  assert.deepEqual(status.ok && status.joined, "assumed");
  const listed = JSON.stringify(await deps.manualJobs!.list("a"));
  assert.ok(listed.includes('"joined":"assumed"')); assert.ok(!listed.includes("meet.google.com")); assert.ok(!listed.includes(claimed.nonce));
}));

test("D-265 W2 timeline: waitingAt is the FIRST door write, endedAt the terminal transition (also reap and queued cancel); neither carries a URL", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z");
  assert.equal((await q.detail("a", job._id))!.waitingAt, undefined);
  await q.claimNext("w1", ["a"]);
  clock.t += 1000; await q.writeProgress(job, "w1", "launching", false, "pending");
  assert.equal((await q.detail("a", job._id))!.waitingAt, undefined, "no door evidence yet");
  clock.t += 1000; await q.writeProgress(job, "w1", "running", true, "pending", true);
  const door = new Date(clock.t).toISOString();
  clock.t += 5000; await q.writeProgress(job, "w1", "running", true, "pending", true);
  const live = (await q.detail("a", job._id))!;
  assert.equal(live.waitingAt, door, "heartbeats never move waitingAt"); assert.equal(live.endedAt, undefined);
  clock.t += 5000; await q.writeProgress(job, "w1", "completed", true, "yes", true);
  const endedAt = new Date(clock.t).toISOString();
  const done = (await q.detail("a", job._id))!;
  assert.equal(done.endedAt, endedAt); assert.equal(done.waitingAt, door); assert.equal(done.joinedAt, endedAt);
  assert.ok(!JSON.stringify(done).includes("meet.google.com"));

  const stale = await q.create("a", { ...plan, meetingUrl: "https://meet.google.com/zzz-zzzz-zzz", meetingKey: "meet:zzz-zzzz-zzz" }, "2026-11-26T12:00:00.000Z");
  await q.claimNext("w1", ["a"]);
  clock.t += STALE_OWNER_MS + 1000;
  const reaped = (await q.detail("a", stale._id))!;
  assert.equal(reaped.state, "failed"); assert.equal(reaped.endedAt, new Date(clock.t).toISOString());

  const queued = await q.create("a", { ...plan, meetingUrl: "https://meet.google.com/yyy-yyyy-yyy", meetingKey: "meet:yyy-yyyy-yyy" }, "2026-11-26T14:00:00.000Z");
  const cancelled = (await q.cancel("a", queued._id))!;
  assert.equal(cancelled.state, "cancelled"); assert.equal(cancelled.endedAt, new Date(clock.t).toISOString());
}));

test("D-266 R2: notBefore holds a queued job back until its time; rows without notBefore (older API) claim as before", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const later = await q.create("a", plan, "2026-11-26T12:00:00.000Z", { notBefore: "2026-11-26T10:30:00.000Z" });
  // An old row written before notBefore existed: no field at all.
  const other = { ...plan, meetingUrl: "https://meet.google.com/zzz-zzzz-zzz", meetingKey: "meet:zzz-zzzz-zzz" };
  clock.t += 1000;
  const old = await q.create("a", other, "2026-11-26T12:00:00.000Z");
  await db.collection(CAPTURE_JOBS).updateOne({ _id: old._id as never }, { $unset: { notBefore: "", source: "", actor: "", standingKey: "" } });
  assert.equal((await q.claimNext("w", ["a"]))?._id, old._id, "the older-but-not-yet-due job is skipped, the due one claimed");
  assert.equal(await q.claimNext("w", ["a"]), null, "nothing else is due");
  clock.t = Date.parse("2026-11-26T10:30:00.000Z");
  assert.equal((await q.claimNext("w", ["a"]))?._id, later._id, "due at notBefore");
}));

test("D-266 R2: a standing occurrence key is unique forever: a rerun after the first job ended creates nothing", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const source = { kind: "standing" as const, standingId: "standing-0123456789ab", occurrenceStart: "2026-11-26T10:10:00.000Z", title: "Weekly" };
  const opts = { notBefore: "2026-11-26T10:08:00.000Z", source, actor: "standing", standingKey: `${source.standingId}:${source.occurrenceStart}` };
  const first = await q.create("a", plan, "2026-11-26T11:10:00.000Z", opts);
  await assert.rejects(q.create("a", plan, "2026-11-26T11:10:00.000Z", opts), StandingOccurrenceExists, "while live");
  await q.cancel("a", first._id);
  await assert.rejects(q.create("a", plan, "2026-11-26T11:10:00.000Z", opts), StandingOccurrenceExists, "after it ended");
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => q.create("a", plan, "2026-11-26T11:10:00.000Z", { ...opts, standingKey: `${source.standingId}:2026-11-27T10:10:00.000Z` })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1, "concurrent ticks: one wins");
  const row = await db.collection(CAPTURE_JOBS).findOne({ _id: first._id as never });
  assert.deepEqual(row?.source, source); assert.equal(row?.actor, "standing"); assert.equal(row?.notBefore, "2026-11-26T10:08:00.000Z");
  // A send-now job on the same meeting while a standing one is live is still the ordinary duplicate.
  await assert.rejects(q.create("a", plan, "2026-11-26T11:10:00.000Z", { actor: "user:u1" }), CaptureJobDuplicate);
}));

test("D-266 actor: recorded on create, first canceller recorded as cancelledBy; neither in the public summary", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const job = await q.create("a", plan, "2026-11-26T11:00:00.000Z", { actor: "user:u1" });
  const claimed = await q.claimNext("w", ["a"]);
  assert.equal(claimed?.actor, "user:u1");
  await q.cancel("a", job._id, "key-123");
  await q.cancel("a", job._id, "user:u2");
  const row = await db.collection(CAPTURE_JOBS).findOne({ _id: job._id as never });
  assert.equal(row?.actor, "user:u1"); assert.equal(row?.cancelledBy, "key-123");
  const queued = await q.create("a", { ...plan, meetingUrl: "https://meet.google.com/yyy-yyyy-yyy", meetingKey: "meet:yyy-yyyy-yyy" }, "2026-11-26T11:00:00.000Z", { actor: "key-9" });
  await q.cancel("a", queued._id, "user:u3");
  assert.equal((await db.collection(CAPTURE_JOBS).findOne({ _id: queued._id as never }))?.cancelledBy, "user:u3");
  const text = JSON.stringify(await q.list("a"));
  for (const leak of ["user:u", "key-"]) assert.ok(!text.includes(leak), leak);
}));

test("D-266 R2: pausing or deleting an entry cancels its queued (unclaimed) occurrence only, in its own tenant", { skip }, () => withDb(async (db, clock) => {
  const q = await queueOf(db, clock);
  const source = { kind: "standing" as const, standingId: "standing-0123456789ab", occurrenceStart: "2026-11-26T10:10:00.000Z", title: "W" };
  const a = await q.create("a", plan, "2026-11-26T11:10:00.000Z", { source, standingKey: "k1", actor: "standing", notBefore: "2026-11-26T10:08:00.000Z" });
  const b = await q.create("b", plan, "2026-11-26T11:10:00.000Z", { source, standingKey: "k2", actor: "standing", notBefore: "2026-11-26T10:08:00.000Z" });
  assert.equal(await q.cancelQueuedStanding("a", source.standingId, "user:u1"), 1);
  assert.equal((await q.detail("a", a._id))?.state, "cancelled");
  assert.equal((await q.detail("b", b._id))?.state, "queued");
}));
