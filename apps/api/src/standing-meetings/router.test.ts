/**
 * D-266 R2: the standing-meetings API through the REAL createServer (auth, scope, router) and a REAL Mongo store
 * (LKB_TEST_MONGO_URL, each test its own database, dropped after). Tenant filtering lives in the queries, so a fake
 * store would prove nothing about isolation. Without the variable the Mongo tests are skipped and say so.
 * Run: LKB_TEST_MONGO_URL=mongodb://127.0.0.1:27099 node --test --import tsx apps/api/src/standing-meetings/router.test.ts
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { startTestServer } from "../testUtils.js";
import { buildTestDeps, fakeCalendarReadDeps, fakeKeyStore } from "../fixtures.js";
import { CAPTURE_JOBS, CaptureJobQueue } from "../join-rules/capture-job-queue.js";
import type { SendNowDeps } from "../join-rules/send-now.js";
import { createStandingMeetingsDeps, MAX_STANDING_PER_TENANT, STANDING_MEETINGS } from "./store.js";

const URL_ENV = process.env.LKB_TEST_MONGO_URL;
const skip = URL_ENV ? false : "LKB_TEST_MONGO_URL not set (tenant filtering is in the Mongo queries)";
let client: MongoClient | undefined;
before(async () => { if (URL_ENV) client = await new MongoClient(URL_ENV).connect(); });
after(async () => { await client?.close(); });

const KEYS = {
  "admin-a": { tenantId: "tenant-a", scopes: ["send-now", "calendar"], keyId: "key-admin-a" },
  "admin-b": { tenantId: "tenant-b", scopes: ["send-now"], keyId: "key-admin-b" },
  "admin-x": { tenantId: "tenant-x", scopes: ["send-now"], keyId: "key-admin-x" },
  // The member role's scopes (docs/user-accounts/roles.md): no send-now.
  "member-a": { tenantId: "tenant-a", scopes: ["ingest", "whatsapp", "whatsapp-link", "calendar"], keyId: "key-member-a" },
};
const LINK = "https://meet.google.com/abc-defg-hij?pwd=secretcode";
const entry = { title: "TOC weekly group", meetingUrl: LINK, weekdays: [2, 4], time: "19:00", timeZone: "Asia/Kolkata", lengthMinutes: 60 };
const NOW = Date.parse("2026-12-01T10:00:00.000Z");   // a Tuesday
const SECRETS = ["abc-defg-hij", "pwd", "secretcode", "https://"];
const noLeak = (value: unknown) => { const text = JSON.stringify(value); for (const s of SECRETS) assert.ok(!text.includes(s), `response leaks ${s}: ${text}`); };

async function serve(fn: (ctx: { call: (key: string | null, method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>; db: Db; clock: { t: number } }) => Promise<void>, standing = true) {
  const db = client!.db(`lkb_standing_test_${randomBytes(4).toString("hex")}`), clock = { t: NOW };
  const sendNow: SendNowDeps = {
    plan: () => ({ ok: false, kind: "invalid", reason: "x", message: "x" }), launch: async () => { throw new Error("unused"); },
    ...(standing ? { standingMeetings: createStandingMeetingsDeps({ db, tenants: ["tenant-a", "tenant-b"], now: () => new Date(clock.t) }) } : {}),
  };
  const s = await startTestServer(buildTestDeps({ keyStore: fakeKeyStore(KEYS), calendar: { ...fakeCalendarReadDeps(), sendNow } }));
  const call = async (key: string | null, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${s.baseUrl}${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };
  try { await fn({ call, db, clock }); } finally { await s.close(); await db.dropDatabase(); }
}
const BASE = "/calendar/standing-meetings";

test("scope: a member (no send-now) and an unauthenticated caller are refused; nothing is written", { skip }, () => serve(async ({ call, db }) => {
  for (const [method, path, body] of [["GET", BASE], ["POST", BASE, entry], ["PUT", `${BASE}/standing-0123456789ab`, entry], ["POST", `${BASE}/standing-0123456789ab/pause`, {}], ["DELETE", `${BASE}/standing-0123456789ab`]] as const) {
    assert.equal((await call("member-a", method, path, body)).status, 403, `${method} ${path}`);
    assert.equal((await call(null, method, path, body)).status, 401, `${method} ${path}`);
  }
  assert.equal(await db.collection(STANDING_MEETINGS).countDocuments(), 0);
}));

test("create and list: the response never carries the join link (B10); the store keeps it; createdBy is the actor", { skip }, () => serve(async ({ call, db }) => {
  const created = await call("admin-a", "POST", BASE, entry);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  noLeak(created.json);
  assert.match(created.json.id, /^standing-[0-9a-f]{12}$/);
  assert.deepEqual({ ...created.json, id: undefined, createdAt: undefined, updatedAt: undefined }, {
    id: undefined, createdAt: undefined, updatedAt: undefined, title: "TOC weekly group", platform: "meet", linkHost: "meet.google.com", weekdays: [2, 4], time: "19:00",
    timeZone: "Asia/Kolkata", lengthMinutes: 60, enabled: true, nextStart: "2026-12-01T13:30:00.000Z", nextEnd: "2026-12-01T14:30:00.000Z" });
  const list = await call("admin-a", "GET", BASE);
  assert.equal(list.status, 200); noLeak(list.json);
  assert.equal(list.json.meetings.length, 1);
  const row = await db.collection(STANDING_MEETINGS).findOne({ _id: created.json.id });
  assert.equal(row?.meetingUrl, LINK); assert.equal(row?.tenantId, "tenant-a"); assert.equal(row?.createdBy, "key-admin-a");
}));

test("validation: weekdays, HH:MM, IANA zone, length 5-480, title 1-120 (no link, no control characters), link via the send-now checks, no extra fields", { skip }, () => serve(async ({ call, db }) => {
  const bad: Record<string, unknown>[] = [
    { weekdays: [] }, { weekdays: [7] }, { weekdays: [-1] }, { weekdays: [1, 1] }, { weekdays: ["1"] }, { weekdays: 1 },
    { time: "7:00" }, { time: "24:00" }, { time: "19:60" }, { time: 1900 },
    { timeZone: "Mars/Olympus" }, { timeZone: "" }, { timeZone: "Asia/Kolkata\n" },
    { lengthMinutes: 4 }, { lengthMinutes: 481 }, { lengthMinutes: 30.5 }, { lengthMinutes: "60" },
    { title: "" }, { title: "   " }, { title: "x".repeat(121) }, { title: "Join https://zoom.us/j/123" }, { title: "see zoom.us/j/1" }, { title: "line\nbreak" }, { title: "ask a@example.org" },
    { meetingUrl: "http://meet.google.com/abc-defg-hij" }, { meetingUrl: "https://user:pw@meet.google.com/abc-defg-hij" }, { meetingUrl: "https://example.org/not-a-meeting" },
    { meetingUrl: "https://meet.google.com/abc-defg-hij?redirect=https://evil.example.org" }, { enabled: "yes" },
    { tenantId: "tenant-b" }, { extra: 1 },
  ];
  for (const patch of bad) {
    const r = await call("admin-a", "POST", BASE, { ...entry, ...patch });
    assert.equal(r.status, 400, JSON.stringify(patch)); noLeak(r.json);
  }
  for (const missing of ["title", "meetingUrl", "weekdays", "time", "timeZone", "lengthMinutes"]) {
    const body: Record<string, unknown> = { ...entry }; delete body[missing];
    assert.equal((await call("admin-a", "POST", BASE, body)).status, 400, missing);
  }
  assert.equal(await db.collection(STANDING_MEETINGS).countDocuments(), 0);
  for (const ok of [{ lengthMinutes: 5 }, { lengthMinutes: 480 }, { title: "x".repeat(120) }, { timeZone: "America/New_York" }, { timeZone: "UTC" }, { weekdays: [0, 6] }, { enabled: false }]) {
    assert.equal((await call("admin-a", "POST", BASE, { ...entry, ...ok })).status, 201, JSON.stringify(ok));
  }
}));

test("tenant isolation: another tenant cannot see, edit, pause or delete an entry; an unserved tenant is 403", { skip }, () => serve(async ({ call, db }) => {
  const a = (await call("admin-a", "POST", BASE, entry)).json;
  assert.deepEqual((await call("admin-b", "GET", BASE)).json, { meetings: [] });
  assert.equal((await call("admin-b", "PUT", `${BASE}/${a.id}`, entry)).status, 404);
  assert.equal((await call("admin-b", "POST", `${BASE}/${a.id}/pause`, {})).status, 404);
  assert.equal((await call("admin-b", "DELETE", `${BASE}/${a.id}`)).status, 404);
  const row = await db.collection(STANDING_MEETINGS).findOne({ _id: a.id });
  assert.equal(row?.enabled, true); assert.equal(row?.title, entry.title);
  assert.equal((await call("admin-x", "GET", BASE)).status, 403);
  assert.equal((await call("admin-x", "POST", BASE, entry)).status, 403);
  assert.equal((await call("admin-a", "GET", `${BASE}/../send-now`)).status, 404);
  assert.equal((await call("admin-a", "PUT", `${BASE}/not-an-id`, entry)).status, 400);
}));

test("edit, pause, resume, delete; edit without a link keeps the stored link; pause and delete cancel the queued occurrence", { skip }, () => serve(async ({ call, db, clock }) => {
  const a = (await call("admin-a", "POST", BASE, entry)).json;
  const edited = await call("admin-a", "PUT", `${BASE}/${a.id}`, { title: "Renamed", weekdays: [1], time: "08:30", timeZone: "UTC", lengthMinutes: 45 });
  assert.equal(edited.status, 200, JSON.stringify(edited.json)); noLeak(edited.json);
  assert.equal(edited.json.title, "Renamed"); assert.equal(edited.json.linkHost, "meet.google.com"); assert.equal(edited.json.enabled, true);
  let row = await db.collection(STANDING_MEETINGS).findOne({ _id: a.id });
  assert.equal(row?.meetingUrl, LINK); assert.equal(row?.updatedBy, "key-admin-a");
  const relinked = await call("admin-a", "PUT", `${BASE}/${a.id}`, { ...entry, meetingUrl: "https://us02web.zoom.us/j/86151605223?pwd=secretcode" });
  assert.equal(relinked.status, 200); assert.equal(relinked.json.platform, "zoom"); assert.equal(relinked.json.linkHost, "us02web.zoom.us");
  noLeak(relinked.json); assert.ok(!JSON.stringify(relinked.json).includes("86151605223"));

  const queue = new CaptureJobQueue(db, () => new Date(clock.t)); await queue.ensureIndexes();
  const job = await queue.create("tenant-a", { meetingUrl: LINK, meetingKey: "meet:abc-defg-hij", platform: "meet" }, "2026-12-01T14:30:00.000Z",
    { source: { kind: "standing", standingId: a.id, occurrenceStart: "2026-12-01T13:30:00.000Z", title: "Renamed" }, standingKey: `${a.id}:2026-12-01T13:30:00.000Z`, actor: "standing", notBefore: "2026-12-01T13:28:00.000Z" });
  const paused = await call("admin-a", "POST", `${BASE}/${a.id}/pause`, {});
  assert.equal(paused.status, 200); assert.equal(paused.json.enabled, false); assert.equal(paused.json.nextStart, undefined);
  assert.equal((await queue.detail("tenant-a", job._id))?.state, "cancelled");
  assert.equal((await db.collection(CAPTURE_JOBS).findOne({ _id: job._id as never }))?.cancelledBy, "key-admin-a");
  const resumed = await call("admin-a", "POST", `${BASE}/${a.id}/resume`, {});
  assert.equal(resumed.status, 200); assert.equal(resumed.json.enabled, true);
  assert.equal((await call("admin-a", "POST", `${BASE}/${a.id}/pause`, { x: 1 })).status, 400);
  const del = await call("admin-a", "DELETE", `${BASE}/${a.id}`); assert.equal(del.status, 200); assert.deepEqual(del.json, { id: a.id, deleted: true });
  assert.equal((await call("admin-a", "DELETE", `${BASE}/${a.id}`)).status, 404);
  assert.equal(await db.collection(STANDING_MEETINGS).countDocuments(), 0);
  row = null;
}));

test(`at most ${MAX_STANDING_PER_TENANT} entries per tenant; another tenant is not counted`, { skip }, () => serve(async ({ call, db }) => {
  const now = new Date().toISOString();
  await db.collection(STANDING_MEETINGS).insertMany(Array.from({ length: MAX_STANDING_PER_TENANT }, (_, i) => ({
    _id: `standing-${i.toString(16).padStart(12, "0")}` as never, tenantId: "tenant-a", title: `t${i}`, meetingUrl: LINK, meetingKey: "meet:abc-defg-hij", platform: "meet",
    weekdays: [1], time: "10:00", timeZone: "UTC", lengthMinutes: 30, enabled: true, createdAt: now, updatedAt: now })));
  const r = await call("admin-a", "POST", BASE, entry);
  assert.equal(r.status, 409); assert.equal(r.json.error, "standing_limit");
  assert.equal((await call("admin-b", "POST", BASE, entry)).status, 201);
}));

test("no standing deps injected: a scoped caller gets 503, a member 403", { skip }, () => serve(async ({ call }) => {
  assert.equal((await call("admin-a", "GET", BASE)).status, 503);
  assert.equal((await call("admin-a", "POST", BASE, entry)).status, 503);
  assert.equal((await call("member-a", "GET", BASE)).status, 403);
}, false));

/** Queues the entry's 19:00 IST occurrence as the tick would, so an edit has something to take back. */
async function queueOccurrence(db: Db, clock: { t: number }, id: string, rev = 0) {
  const queue = new CaptureJobQueue(db, () => new Date(clock.t)); await queue.ensureIndexes();
  return queue.create("tenant-a", { meetingUrl: LINK, meetingKey: "meet:abc-defg-hij", platform: "meet" }, "2026-12-01T14:30:00.000Z",
    { source: { kind: "standing", standingId: id, occurrenceStart: "2026-12-01T13:30:00.000Z", title: "t" }, standingKey: `${id}:${rev}:2026-12-01T13:30:00.000Z`, actor: "standing", notBefore: "2026-12-01T13:28:00.000Z" });
}
const stateOf = async (db: Db, jobId: string) => (await db.collection(CAPTURE_JOBS).findOne({ _id: jobId as never }))?.state;
const revOf = async (db: Db, id: string) => (await db.collection(STANDING_MEETINGS).findOne({ _id: id as never }))?.rev ?? 0;

test("fix cycle 1: a PUT that changes link, time, weekdays, zone, length or turns it off cancels the queued occurrence and bumps rev", { skip }, () => serve(async ({ call, db, clock }) => {
  const changes: Record<string, unknown>[] = [
    { meetingUrl: "https://meet.google.com/xyz-abcd-efg" }, { time: "23:00" }, { weekdays: [2] }, { timeZone: "UTC" }, { lengthMinutes: 90 }, { enabled: false },
  ];
  for (const change of changes) {
    const a = (await call("admin-a", "POST", BASE, entry)).json;
    const job = await queueOccurrence(db, clock, a.id);
    const r = await call("admin-a", "PUT", `${BASE}/${a.id}`, { ...entry, ...change });
    assert.equal(r.status, 200, JSON.stringify(change)); noLeak(r.json);
    assert.equal(await stateOf(db, job._id), "cancelled", JSON.stringify(change));
    assert.equal(await revOf(db, a.id), 1, JSON.stringify(change));
    await call("admin-a", "DELETE", `${BASE}/${a.id}`);
  }
}));

test("fix cycle 1: an unchanged PUT, or a title-only PUT, keeps the queued occurrence and the revision", { skip }, () => serve(async ({ call, db, clock }) => {
  const a = (await call("admin-a", "POST", BASE, entry)).json;
  const job = await queueOccurrence(db, clock, a.id);
  assert.equal((await call("admin-a", "PUT", `${BASE}/${a.id}`, entry)).status, 200);
  const { meetingUrl: _drop, ...noLink } = entry;
  assert.equal((await call("admin-a", "PUT", `${BASE}/${a.id}`, { ...noLink, title: "Renamed", weekdays: [4, 2] })).status, 200);
  assert.equal(await stateOf(db, job._id), "queued");
  assert.equal(await revOf(db, a.id), 0);
}));

test("fix cycle 1: pause and resume each bump rev (resume inside the lead window gives the occurrence back to the tick)", { skip }, () => serve(async ({ call, db }) => {
  const a = (await call("admin-a", "POST", BASE, entry)).json;
  await call("admin-a", "POST", `${BASE}/${a.id}/pause`, {});
  assert.equal(await revOf(db, a.id), 1);
  await call("admin-a", "POST", `${BASE}/${a.id}/resume`, {});
  assert.equal(await revOf(db, a.id), 2);
  await call("admin-a", "POST", `${BASE}/${a.id}/resume`, {});
  assert.equal(await revOf(db, a.id), 2, "resuming an entry that is already on changes nothing");
}));
