/**
 * D-266 R2: the standing tick against a REAL Mongo (LKB_TEST_MONGO_URL; skipped without it): entries in
 * standing_meetings become ONE capture_jobs row per occurrence, a few minutes ahead, never twice.
 * Run: LKB_TEST_MONGO_URL=mongodb://127.0.0.1:27099 node --test --import tsx scripts/webinar/send-now/standing-tick.test.ts
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CAPTURE_JOBS, CaptureJobQueue } from "../../../apps/api/src/join-rules/capture-job-queue.js";
import { editStanding, StandingMeetingStore } from "../../../apps/api/src/standing-meetings/store.js";
import { parseTickArgs, runStandingTick, STANDING_EARLY_MS, STANDING_LEAD_MS } from "./standing-tick.js";

type Db = ConstructorParameters<typeof CaptureJobQueue>[0];
type MongoClient = { connect(): Promise<MongoClient>; db(name: string): Db; close(): Promise<void> };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const URL_ENV = process.env.LKB_TEST_MONGO_URL;
const skip = URL_ENV ? false : "LKB_TEST_MONGO_URL not set";
let client: MongoClient | undefined;
before(async () => {
  if (!URL_ENV) return;
  const { MongoClient: Client } = await import(pathToFileURL(createRequire(path.join(root, "apps/api/package.json")).resolve("mongodb")).href) as { MongoClient: new (url: string) => MongoClient };
  client = await new Client(URL_ENV).connect();
});
after(async () => { await client?.close(); });

const LINK = "https://meet.google.com/abc-defg-hij?pwd=secretcode";
// Tuesday 2026-12-01, 19:00 IST = 13:30Z, 60 min.
const START = Date.parse("2026-12-01T13:30:00.000Z"), END = START + 60 * 60_000;
const fields = { title: "TOC weekly group", weekdays: [2], time: "19:00", timeZone: "Asia/Kolkata", lengthMinutes: 60, enabled: true };
const link = { meetingUrl: LINK, meetingKey: "meet:abc-defg-hij", platform: "meet" };

async function withDb(fn: (ctx: { db: Db; clock: { t: number }; queue: CaptureJobQueue; store: StandingMeetingStore; logs: string[]; tick: (tenants?: string[]) => Promise<{ created: string[] }> }) => Promise<void>) {
  const db = client!.db(`lkb_standing_tick_${randomBytes(4).toString("hex")}`), clock = { t: START - 9 * 60_000 }, logs: string[] = [];
  const now = () => new Date(clock.t);
  const queue = new CaptureJobQueue(db, now), store = new StandingMeetingStore(db, now);
  const tick = (tenants = ["a"]) => runStandingTick({ queue, store, tenants, log: l => logs.push(l) });
  try { await fn({ db, clock, queue, store, logs, tick }); } finally { await db.dropDatabase(); }
}

test("args: --once only", () => {
  assert.deepEqual(parseTickArgs(["--once"]), { once: true });
  for (const bad of [[], ["--twice"], ["--once", "x"]]) assert.throws(() => parseTickArgs(bad), /usage/);
  assert.ok(STANDING_LEAD_MS > 5 * 60_000, "the lead must exceed the bot loop interval");
  assert.equal(STANDING_EARLY_MS, 2 * 60_000);
});

test("inside the lead window: one job, notBefore = start - 2 min, until = end, source + actor + occurrence key recorded", { skip }, () => withDb(async ({ db, store, tick, logs }) => {
  const entry = await store.create("a", fields, link, "user:u1");
  const r = await tick();
  assert.equal(r.created.length, 1);
  const job = await db.collection(CAPTURE_JOBS).findOne({ _id: r.created[0] as never });
  assert.equal(job?.notBefore, new Date(START - STANDING_EARLY_MS).toISOString());
  assert.equal(job?.until, new Date(END).toISOString());
  assert.equal(job?.actor, "standing");
  assert.deepEqual(job?.source, { kind: "standing", standingId: entry._id, occurrenceStart: new Date(START).toISOString(), title: "TOC weekly group" });
  assert.equal(job?.standingKey, `${entry._id}:0:${new Date(START).toISOString()}`, "entry id, revision, occurrence start");
  assert.equal(job?.meetingUrl, LINK);
  assert.ok(!logs.join("\n").includes("abc-defg-hij") && !logs.join("\n").includes("secretcode"), logs.join("\n"));
}));

test("reruns never make a second job for the occurrence, also after the first one ended", { skip }, () => withDb(async ({ db, clock, queue, store, tick }) => {
  await store.create("a", fields, link);
  const [id] = (await tick()).created;
  assert.deepEqual((await tick()).created, []);
  clock.t = START + 5 * 60_000;
  await queue.cancel("a", id!);
  assert.deepEqual((await tick()).created, [], "ended job: the occurrence stays taken");
  assert.equal(await db.collection(CAPTURE_JOBS).countDocuments(), 1);
}));

test("timing: nothing before start - LEAD; a late tick inside the meeting still creates; nothing once it ended", { skip }, () => withDb(async ({ clock, store, tick }) => {
  await store.create("a", fields, link);
  clock.t = START - STANDING_LEAD_MS - 1000;
  assert.deepEqual((await tick()).created, []);
  clock.t = END;
  assert.deepEqual((await tick()).created, [], "at the end: the next occurrence is a week away");
  clock.t = START + 30 * 60_000;
  assert.equal((await tick()).created.length, 1, "bot came back mid-meeting");
}));

test("paused entries, unserved tenants and a tampered link create nothing; a live send-now job on the meeting is logged, not thrown", { skip }, () => withDb(async ({ db, queue, store, tick, logs }) => {
  const paused = await store.create("a", { ...fields, enabled: false }, link);
  await store.create("b", fields, link);
  const tampered = await store.create("a", fields, { ...link, meetingUrl: "http://evil.example.org/?pwd=secretcode" });
  assert.deepEqual((await tick()).created, []);
  assert.ok(logs.some(l => l.includes(tampered._id) && l.includes("refused")), logs.join("\n"));
  assert.ok(!logs.join("\n").includes("secretcode") && !logs.join("\n").includes("evil"), logs.join("\n"));
  await db.collection("standing_meetings").deleteOne({ _id: tampered._id as never });
  await queue.create("a", link, new Date(END).toISOString(), { actor: "user:u1" });
  await store.update("a", paused._id, { enabled: true }, undefined);
  assert.deepEqual((await tick()).created, []);
  assert.ok(logs.some(l => l.includes(paused._id) && l.includes("already has a live job")), logs.join("\n"));
}));

test("DST zone: a New York entry is queued against its local time on the far side of the change", { skip }, () => withDb(async ({ db, clock, store, tick }) => {
  // Sunday 2026-11-01 09:00 America/New_York is EST (UTC-5) = 14:00Z.
  await store.create("a", { ...fields, weekdays: [0], time: "09:00", timeZone: "America/New_York" }, link);
  clock.t = Date.parse("2026-11-01T13:55:00.000Z");
  const [id] = (await tick()).created;
  assert.equal((await db.collection(CAPTURE_JOBS).findOne({ _id: id as never }))?.source?.occurrenceStart, "2026-11-01T14:00:00.000Z");
}));

type JobRow = { _id: string; state: string; meetingUrl: string; notBefore?: string; standingKey?: string };
/** Oldest first by revision, then occurrence: the fixed test clock gives every job the same requestedAt, and _id ends in random hex. */
const jobsOf = async (db: Db) => ((await db.collection(CAPTURE_JOBS).find({}).toArray()) as unknown as JobRow[])
  .sort((x, y) => { const k = (j: JobRow) => (j.standingKey ?? "").split(":").slice(1).join(":"); return k(x) < k(y) ? -1 : k(x) > k(y) ? 1 : 0; });

test("fix cycle 1: editing the link while queued cancels the old job and the next tick queues the corrected one", { skip }, () => withDb(async ({ db, queue, store, tick }) => {
  const entry = await store.create("a", fields, link);
  await tick();
  const NEW = "https://meet.google.com/xyz-abcd-efg?pwd=other";
  await editStanding({ store, queue }, "a", entry._id, {}, { meetingUrl: NEW, meetingKey: "meet:xyz-abcd-efg", platform: "meet" }, "user:u1");
  assert.equal((await tick()).created.length, 1);
  const [old, fresh] = await jobsOf(db);
  assert.equal(old!.state, "cancelled"); assert.equal(fresh!.state, "queued"); assert.equal(fresh!.meetingUrl, NEW);
  assert.equal(fresh!.standingKey, `${entry._id}:1:${new Date(START).toISOString()}`);
}));

test("fix cycle 1: moving the time 19:00 -> 23:00 cancels the queued job; the new occurrence is queued at ITS lead window", { skip }, () => withDb(async ({ db, clock, queue, store, tick }) => {
  const entry = await store.create("a", fields, link);
  await tick();
  await editStanding({ store, queue }, "a", entry._id, { ...fields, time: "23:00" }, undefined);
  assert.deepEqual((await tick()).created, [], "23:00 IST = 17:30Z is not inside the lead window yet");
  clock.t = Date.parse("2026-12-01T17:25:00.000Z");
  assert.equal((await tick()).created.length, 1);
  const [old, fresh] = await jobsOf(db);
  assert.equal(old!.state, "cancelled");
  assert.equal(fresh!.notBefore, "2026-12-01T17:28:00.000Z");
}));

test("fix cycle 1: enabled:false cancels the queued job and no tick queues it; an unchanged edit never makes a second job", { skip }, () => withDb(async ({ db, queue, store, tick }) => {
  const off = await store.create("a", fields, link);
  await tick();
  await editStanding({ store, queue }, "a", off._id, { ...fields, enabled: false }, undefined);
  assert.deepEqual((await tick()).created, []);
  assert.deepEqual((await jobsOf(db)).map(j => j.state), ["cancelled"]);
  await db.collection(CAPTURE_JOBS).deleteMany({});
  const same = await store.create("a", fields, link);
  await tick();
  await editStanding({ store, queue }, "a", same._id, { ...fields, title: "Renamed" }, { ...link });
  assert.deepEqual((await tick()).created, []);
  assert.deepEqual((await jobsOf(db)).map(j => j.state), ["queued"]);
}));

test("fix cycle 1: pause then resume inside the lead window gives the occurrence back (resume bumps the revision)", { skip }, () => withDb(async ({ db, queue, store, tick }) => {
  const entry = await store.create("a", fields, link);
  await tick();
  await editStanding({ store, queue }, "a", entry._id, { enabled: false }, undefined);
  await editStanding({ store, queue }, "a", entry._id, { enabled: true }, undefined);
  assert.equal((await tick()).created.length, 1);
  assert.deepEqual((await jobsOf(db)).map(j => j.state), ["cancelled", "queued"]);
}));

test("fix cycle 1: tick race - an entry deleted or paused while its job was being created gets that job cancelled at once", { skip }, () => withDb(async ({ db, queue, store, logs }) => {
  for (const change of ["delete", "pause"] as const) {
    await db.collection(CAPTURE_JOBS).deleteMany({});
    const entry = await store.create("a", fields, link);
    const racing = {
      listEnabled: (t: readonly string[]) => store.listEnabled(t),
      get: async (tenantId: string, id: string) => {
        // The admin's request lands between the tick's list and its re-read.
        if (change === "delete") await store.remove(tenantId, id); else await store.update(tenantId, id, { enabled: false }, undefined, undefined, true);
        return store.get(tenantId, id);
      },
    };
    const r = await runStandingTick({ queue, store: racing, tenants: ["a"], log: l => logs.push(l) });
    assert.deepEqual(r.created, [], change);
    assert.deepEqual((await jobsOf(db)).map(j => j.state), ["cancelled"], change);
    assert.ok(logs.some(l => l.includes(entry._id) && l.includes("changed while queuing")), logs.join("\n"));
    await store.remove("a", entry._id);
  }
}));
