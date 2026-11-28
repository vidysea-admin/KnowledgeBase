/**
 * unit `hosted-send-now`: the recorder-side queue worker against a REAL Mongo (LKB_TEST_MONGO_URL; skipped without it).
 * The recorder itself is faked at the manual worker's `launch` seam; everything between the API's queued row and the
 * terminal state is real: claim, the mirror's coalesced writes and cancel polling, runManualWorker's lifecycle.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CAPTURE_JOBS, CaptureJobQueue } from "../../../apps/api/src/join-rules/capture-job-queue.js";
import { createQueuedSendNowDeps } from "../../../apps/api/src/join-rules/send-now-queue.js";
import type { ManualWorkerDeps } from "../../../packages/meeting-bot/src/manual-jobs/worker.js";
import { defaultJobMailer, doorWaitMail, istClock, jobSummaryMail, parseArgs, recordArgsFor, redactRecorderLine, runQueueOnce, STANDING_ADMISSION_TIMEOUT_S, testContextMailer, type JobMailer } from "./queue-worker.js";
import { QueueJobMirror } from "./queue-store.js";

/** Typed from the queue, so the test never resolves a second `mongodb` copy for types. */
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

const until = () => new Date(Date.now() + 3600_000).toISOString();
async function withQueued(fn: (ctx: { db: Db; queue: CaptureJobQueue; jobId: string }) => Promise<void>, tenant = "a") {
  const db = client!.db(`lkb_sendnow_worker_${randomBytes(4).toString("hex")}`);
  try {
    const api = createQueuedSendNowDeps({ db, env: { LKB_SEND_NOW_TENANTS: tenant } });
    const checked = await api.plan(tenant, { meetingUrl: "https://meet.google.com/abc-defg-hij?pwd=secret", until: until() });
    assert.equal(checked.ok, true); if (!checked.ok) return;
    const { jobId } = await api.launch(tenant, checked, until());
    await fn({ db, queue: new CaptureJobQueue(db), jobId });
  } finally { await db.dropDatabase(); }
}
/** `mailer` is always injected: no test here may reach the real gws, whatever the developer shell exports. */
const quiet = { log: () => {}, sleep: async () => {}, mailer: (async () => {}) as JobMailer };
const noTicks = { schedule: () => () => {} };

test("args and record flags: --index only on explicit opt-in", () => {
  assert.deepEqual(parseArgs(["--once"]), { maxWaitS: 0 });
  assert.deepEqual(parseArgs(["--once", "--max-wait-s", "240"]), { maxWaitS: 240 });
  for (const bad of [[], ["--once", "--max-wait-s"], ["--once", "--max-wait-s", "-1"], ["--loop"]]) assert.throws(() => parseArgs(bad));
  assert.deepEqual(recordArgsFor({}), ["--transcribe"]);
  assert.deepEqual(recordArgsFor({ LKB_SEND_NOW_INDEX: "1" }), ["--transcribe", "--process-video", "--index"]);
  assert.deepEqual(recordArgsFor({ LKB_SEND_NOW_TRANSCRIBE: "0", LKB_SEND_NOW_INDEX: "1" }), []);
});

test("a queued job is claimed, recorded with the fixed flags and ends completed; the meeting is free again", { skip }, () => withQueued(async ({ queue, jobId }) => {
  let argv: string[] = [], seenRunning = "";
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, args, env, onLine) {
    argv = args; assert.equal(env.LKB_TENANT_ID, "a");
    onLine("[bot] recording until 11:00");
    // Poll (not a fixed 50 ms): under machine load the coalesced "running" write can take longer to land.
    for (let i = 0; i < 60 && seenRunning !== "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      seenRunning = (await queue.detail("a", jobId))!.state;
    }
  } };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: ["--transcribe"], deps, ...quiet });
  assert.deepEqual(result, { job: jobId, state: "completed" });
  assert.equal(seenRunning, "running");
  assert.equal(argv[0], "record"); assert.equal(argv[1], "https://meet.google.com/abc-defg-hij?pwd=secret");
  assert.deepEqual(argv.slice(-1), ["--transcribe"]); assert.ok(argv.includes(jobId));
  assert.equal(await queue.hasLiveJob("a", "meet:abc-defg-hij"), false);
}));

test("cancel from the API while recording reaches the recorder through the poll and ends cancelled", { skip }, () => withQueued(async ({ queue, jobId }) => {
  let tick!: () => void, stops = 0;
  const deps: ManualWorkerDeps = {
    schedule: fn => { tick = fn; const t = setInterval(fn, 100); return () => clearInterval(t); },
    async launch(_root, _args, _env, onLine, onControl) {
      let finish!: () => void; const done = new Promise<void>(resolve => { finish = resolve; });
      onControl({ generation: "g", stop: async () => { stops++; setTimeout(finish, 20); return "accepted"; } });
      onLine("[bot] recording until 11:00");
      setTimeout(() => { void queue.cancel("a", jobId); }, 100);
      await done;
    },
  };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, ...quiet });
  assert.ok(tick); assert.equal(stops, 1);
  assert.deepEqual(result, { job: jobId, state: "cancelled" });
}));

test("a recorder that fails ends the job failed, with no URL or passcode in the worker log", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const lines: string[] = [];
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], mailer: quiet.mailer, log: line => lines.push(line), sleep: async () => {},
    deps: { ...noTicks, launch: async () => { throw new Error("https://meet.google.com/abc-defg-hij?pwd=secret"); } } });
  assert.deepEqual(result, { job: jobId, state: "failed" });
  assert.ok(lines.length >= 2 && !lines.join("\n").includes("secret") && !lines.join("\n").includes("meet.google"));
}));

test("nothing queued for a served tenant: waits until the deadline, claims nothing", { skip }, () => withQueued(async ({ queue, db }) => {
  let sleeps = 0;
  const result = await runQueueOnce({ queue, tenants: ["other"], root, maxWaitS: 1, recordArgs: [], mailer: quiet.mailer, pollMs: 300,
    log: () => {}, sleep: ms => { sleeps++; return new Promise(resolve => setTimeout(resolve, ms)); }, deps: { ...noTicks, launch: async () => { throw new Error("must not launch"); } } });
  assert.deepEqual(result, { job: null });
  assert.ok(sleeps >= 2);
  assert.equal((await db.collection(CAPTURE_JOBS).findOne({}))?.state, "queued");
}));

test("a link the worker's own planSendNow refuses is failed without launching", { skip }, () => withQueued(async ({ queue, db, jobId }) => {
  await db.collection(CAPTURE_JOBS).updateOne({ _id: jobId as never }, { $set: { meetingKey: "meet:zzz-zzzz-zzz" } });
  let launches = 0;
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps: { ...noTicks, launch: async () => { launches++; } }, ...quiet });
  assert.equal(launches, 0);
  assert.deepEqual(result, { job: jobId, state: "failed" });
}));

test("review B1: container shutdown mid-recording ends the job failed at once and frees the meeting", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const stop = new AbortController();
  let stateAtAbort = "";
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00");
    await new Promise(resolve => setTimeout(resolve, 50));
    stop.abort();
    await new Promise(resolve => setTimeout(resolve, 200));   // the recorder is still being killed
    stateAtAbort = (await queue.detail("a", jobId))!.state;
    throw new Error("recorder killed");
  } };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, stop: stop.signal, ...quiet });
  assert.equal(stateAtAbort, "failed", "written while the recorder was still dying, not at reap time");
  assert.deepEqual(result, { job: jobId, state: "failed" });
  assert.equal(await queue.hasLiveJob("a", "meet:abc-defg-hij"), false);
}));

test("review B1: a shutdown before any claim claims nothing", { skip }, () => withQueued(async ({ queue, db }) => {
  const stop = new AbortController(); stop.abort();
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 5, recordArgs: [], stop: stop.signal,
    deps: { ...noTicks, launch: async () => { throw new Error("must not launch"); } }, ...quiet });
  assert.deepEqual(result, { job: null });
  assert.equal((await db.collection(CAPTURE_JOBS).findOne({}))?.state, "queued");
}));

test("review A3/B-low: close() after a completed final write returns; ownership lost before close throws", { skip }, () => withQueued(async ({ queue, db, jobId }) => {
  const { QueueJobMirror } = await import("./queue-store.js");
  const job = (await queue.claimNext("w1", ["a"]))!;
  const timers = { every: () => () => {}, sleep: async () => {} };
  const m = new QueueJobMirror(queue, job, "w1", timers);
  m.writeProgress(m.request, "completed");
  await m.close();
  assert.equal((await queue.detail("a", jobId))?.state, "completed");
  await db.collection(CAPTURE_JOBS).updateOne({ _id: jobId as never }, { $set: { ownerId: "someone-else" } });
  const m2 = new QueueJobMirror(queue, job, "w1", timers);
  m2.writeProgress(m2.request, "failed");
  await assert.rejects(m2.close(), /ownership was lost/);
}));

test("ISS-B3HOSTID-001: a bad LKB_CAPTURE_HOST_ID refuses before any claim, so the job stays queued", { skip }, () => withQueued(async ({ queue, db }) => {
  await assert.rejects(runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], env: { LKB_CAPTURE_HOST_ID: "" },
    deps: { ...noTicks, launch: async () => { throw new Error("must not launch"); } }, ...quiet }), /LKB_CAPTURE_HOST_ID refused: empty/);
  assert.equal((await db.collection(CAPTURE_JOBS).findOne({}))?.state, "queued");
}));

test("joined status end to end: the recorder's admitted line reaches capture_jobs and the API reads yes", { skip }, () => withQueued(async ({ queue, jobId }) => {
  let seen = "";
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00");
    onLine("[bot] admitted to the meeting (seen in call)");
    for (let i = 0; i < 60 && seen !== "yes"; i++) { await new Promise(resolve => setTimeout(resolve, 50)); seen = (await queue.detail("a", jobId))!.joined; }
  } };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, deps, ...quiet });
  assert.deepEqual(result, { job: jobId, state: "completed" });
  assert.equal(seen, "yes");
  const done = (await queue.detail("a", jobId))!;
  assert.equal(done.joined, "yes"); assert.ok(done.joinedAt);
}));

test("joined status end to end: a recorder that never prints the admitted line ends with joined no", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) { onLine("[bot] recording until 11:00"); throw new Error("admission_timeout"); } };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, deps, ...quiet });
  assert.deepEqual(result, { job: jobId, state: "failed" });
  assert.equal((await queue.detail("a", jobId))!.joined, "no");
}));

test("masterclass 2026-11-28: recorder lines are redacted (no link, host, token or passcode) before they reach the server log", () => {
  const cases: [string, string][] = [
    ["[bot] joining https://us06web.zoom.us/w/86151605223?tk=abc.def&pwd=xyz now", "[bot] joining [link] now"],
    ["[finalize] gemini failed: 429 quota", "[finalize] gemini failed: 429 quota"],
    ["passcode: 4242 pwd=998877 Password = opensesame token:abc", "passcode=***"],
  ];
  for (const [raw, want] of cases) assert.equal(redactRecorderLine(raw), want);
  assert.ok(redactRecorderLine("x".repeat(2000)).length <= 400);
  assert.equal(redactRecorderLine("meet.google.com/abc-defg-hij joined"), "[link] joined");
  // Review C (2026-11-28): each of these leaked through the first version.
  const leaks = ["Meeting ID: 861 5160 5223 Passcode 123456", "passcode is 778899", '{"pwd":"q1w2","tk":"zz9"}', '"password": "opensesame"',
    "https%3A%2F%2Fus06web.zoom.us%2Fj%2F861?pwd%3Dqq11", "[bot] joining abc-defg-hij", "us06web.zoom.us:443/j/1", "host zoom.us up", "meet.google.com",
    "token = Bearer abc.def", "key lv_0123456789abcdef0123"];
  const secrets = ["5160", "123456", "778899", "q1w2", "zz9", "opensesame", "zoom", "qq11", "abc-defg-hij", "google", "abc.def", "lv_0123"];
  for (const raw of leaks) { const out = redactRecorderLine(raw); for (const s of secrets) assert.ok(!out.includes(s), `${raw} -> ${out} leaks ${s}`); }
  // Review D (2026-11-28): key and URI shapes, via the shared redactSecrets.
  const d = ["GEMINI_API_KEY=gk111", "access_token=at222", "mypassword=mp333", "Authorization: Bearer ab444", "key=AIzaSyA5555555555555",
    "mongodb://u:pw666@host:27017/db", "postgres://u:pw777@h/db", "mongodb+srv://u:pw888@c0.abc.mongodb.net/db"];
  for (const raw of d) { const out = redactRecorderLine(raw); for (const s of ["gk111", "at222", "mp333", "ab444", "AIzaSyA5", "pw666", "pw777", "pw888"]) assert.ok(!out.includes(s), `${raw} -> ${out} leaks ${s}`); }
  // Review E (2026-11-28): ids without word boundaries, escaped JSON, prose and space-separated keys, cookies, opaque tokens.
  const e = ["zoom_86151605223_profile", "meeting_86151605223", '\\"pwd\\":\\"hun2ter\\"', "the passcode was hun2ter", "GEMINI_API_KEY hun3ter",
    "api key abc123def", "Cookie: session=ck1abc; sid=ck2xyz", "Set-Cookie: SID=ck3abc", "sessionid=ck4abcd",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig1234567", "AKIAIOSFODNN7EXAMPLE1234", "lv_ab12", "id 8615 1605 2234 5"];
  for (const raw of e) { const out = redactRecorderLine(raw); for (const s of ["86151605223", "hun2ter", "hun3ter", "abc123def", "ck1abc", "ck2xyz", "ck3abc", "ck4abcd", "eyJhbGci", "AKIAIOSF", "ab12", "1605 2234"]) assert.ok(!out.includes(s), `${raw} -> ${out} leaks ${s}`); }
  // Review F (2026-11-28): every cookie pair, Selenium cookie dicts, "is:" and multi-word values, colon bearer, pw/tkn, "gemini key".
  const f = ["[stderr] Cookie: SID=fa1; HSID=fa2; APISID=fa3", "driver.add_cookie({'name': 'zm_sid', 'value': 'fa4qwerty'})", "{'name':'SSID','value':'Fa5AbCd'}",
    "meeting passcode is: Fa6", "Meeting password: fa7 fa8", "Bearer: fa9", "gemini key is fb1", "pw: fb2", "tkn=fb3"];
  for (const raw of f) { const out = redactRecorderLine(raw); for (const s of ["fa1", "fa2", "fa3", "fa4", "Fa5", "Fa6", "fa7", "fa8", "fa9", "fb1", "fb2", "fb3"]) assert.ok(!out.includes(s), `${raw} -> ${out} leaks ${s}`); }
  assert.equal(redactRecorderLine("[finalize] gemini failed: 429 quota"), "[finalize] gemini failed: 429 quota");
  assert.equal(redactRecorderLine("[bot] recording until 11:00"), "[bot] recording until 11:00");
  const t = Date.now(); redactRecorderLine("a.".repeat(40_000)); assert.ok(Date.now() - t < 300, "long lines stay cheap");
});

test("masterclass 2026-11-28: the hosted worker logs the recorder's redacted lines, so a failed job shows why", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const lines: string[] = [];
  await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], mailer: quiet.mailer, log: line => lines.push(line), sleep: async () => {},
    deps: { ...noTicks, launch: async (_r, _a, _e, onLine) => { onLine("[finalize] transcript failed: https://x.example/?pwd=secret");
      throw Object.assign(new Error("exit 1"), { stderrTail: ["selenium TimeoutException: navigating to us06web.zoom.us/j/86151605223?pwd=secret", "lkb capture failed: no_audio"] }); } } });
  assert.ok(lines.includes(`[recorder ${jobId}] [failed] exit 1`), lines.join(" | "));
  assert.ok(lines.includes(`[recorder ${jobId}] [stderr] lkb capture failed: no_audio`), lines.join(" | "));
  assert.ok(lines.some(l => l.startsWith(`[recorder ${jobId}] [stderr] selenium TimeoutException: navigating to [link]`)), lines.join(" | "));
  assert.ok(lines.some(l => l === `[recorder ${jobId}] [finalize] transcript failed: [link]`), lines.join(" | "));
  assert.ok(!lines.join(" | ").includes("secret"));
}));

// ---- D-265 W2: job timeline and mail ----
const SECRETS = ["abc-defg-hij", "pwd", "secret", "meet.google.com", "https://", "passcode"];
const noLeak = (text: string) => { for (const s of SECRETS) assert.ok(!text.toLowerCase().includes(s), `mail leaks ${s}: ${text}`); };

test("D-265 W2: IST clock and the summary mail are fixed-shape and carry no meeting data", () => {
  assert.equal(istClock("2026-11-28T11:40:45.000Z"), "17:10");
  assert.equal(istClock("2026-11-28T20:00:00.000Z"), "01:30", "wraps past midnight");
  const done = jobSummaryMail({ jobId: "send-now-20261128113536-abcdef", platform: "meet", state: "completed", requestedAt: "2026-11-28T11:35:36.000Z",
    waitingAt: "2026-11-28T11:36:10.000Z", joinedAt: "2026-11-28T11:40:45.000Z", endedAt: "2026-11-28T12:30:00.000Z" });
  assert.equal(done.subject, "[KB bot] meet job completed: admitted 17:10");
  assert.match(done.body, /send-now-20261128113536-abcdef/); assert.match(done.body, /17:05/); assert.match(done.body, /IST/); assert.match(done.body, /completed/);
  const no = jobSummaryMail({ jobId: "send-now-20261128113536-abcdef", platform: "zoom", state: "failed", requestedAt: "2026-11-28T11:35:36.000Z", endedAt: "2026-11-28T12:00:00.000Z" });
  assert.equal(no.subject, "[KB bot] zoom job failed: not admitted");
  // A hostile platform string (job data is not trusted) never reaches the subject.
  const hostile = jobSummaryMail({ jobId: "send-now-20261128113536-abcdef", platform: "https://meet.google.com/abc-defg-hij?pwd=secret", state: "failed", requestedAt: "2026-11-28T11:35:36.000Z" });
  noLeak(hostile.subject + hostile.body);
});

test("D-265 W2: the timeline reaches capture_jobs: waitingAt on the door line, joinedAt on admission, endedAt at the end", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00");
    await new Promise(resolve => setTimeout(resolve, 150));
    onLine("[bot] admitted to the meeting (seen in call)");
    await new Promise(resolve => setTimeout(resolve, 150));
  } };
  await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, ...quiet });
  const done = (await queue.detail("a", jobId))!;
  assert.ok(done.waitingAt && done.joinedAt && done.endedAt, JSON.stringify(done));
  assert.ok(done.waitingAt! <= done.joinedAt! && done.joinedAt! <= done.endedAt!);
  assert.ok(Date.parse(done.waitingAt!) >= Date.parse(done.requestedAt));
}));

function mailFixture() {
  const sent: { subject: string; body: string }[] = [], logs: string[] = [];
  const mailer: JobMailer = async (subject, body) => { sent.push({ subject, body }); };
  return { sent, logs, mailer, log: (l: string) => logs.push(l) };
}

test("D-265 W2: ONE summary mail when the job ends, no link, code or passcode even when job data and recorder errors carry them", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const m = mailFixture();
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00"); onLine("[bot] admitted to the meeting (seen in call)");
    throw Object.assign(new Error("https://meet.google.com/abc-defg-hij?pwd=secret"), { stderrTail: ["passcode secret abc-defg-hij"] });
  } };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: m.log, mailer: m.mailer });
  assert.deepEqual(result, { job: jobId, state: "failed" });
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0]!.subject, /^\[KB bot\] meet job failed: admitted \d\d:\d\d$/);
  assert.ok(m.sent[0]!.body.includes(jobId));
  noLeak(m.sent[0]!.subject + "\n" + m.sent[0]!.body);
  assert.ok(!/abc-defg|secret|meet\.google/.test(m.logs.join("\n")), "the worker log is redacted too");
}));

test("D-265 W2: a job that never got in is mailed as not admitted", { skip }, () => withQueued(async ({ queue }) => {
  const m = mailFixture();
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) { onLine("[bot] recording until 11:00"); throw new Error("admission_timeout"); } };
  await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: m.log, mailer: m.mailer });
  assert.equal(m.sent.length, 1); assert.equal(m.sent[0]!.subject, "[KB bot] meet job failed: not admitted");
}));

test("D-265 W2: 10 min at the door without admission sends ONE door mail (fake clock); the summary still follows once", { skip }, () => withQueued(async ({ db, jobId }) => {
  const clock = { t: Date.now() }, q = new CaptureJobQueue(db, () => new Date(clock.t)), m = mailFixture();
  let door!: () => void;
  const timers = { every: () => () => {}, sleep: async () => {} };
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00");
    clock.t += 9 * 60_000; door(); await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(m.sent.length, 0, "9 min is not yet 10");
    clock.t += 2 * 60_000; door(); door(); await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(m.sent.length, 1, "exactly one door mail");
    door(); await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(m.sent.length, 1, "never twice for one job");
  } };
  await runQueueOnce({ queue: q, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: m.log, mailer: m.mailer,
    mirror: (job, owner) => new QueueJobMirror(q, job, owner, timers), watch: fn => { door = fn; return () => {}; } });
  assert.equal(m.sent[0]!.subject, "[KB bot] waiting at the door for 10 min");
  assert.ok(m.sent[0]!.body.includes(jobId)); noLeak(m.sent[0]!.body);
  assert.equal(m.sent.length, 2); assert.equal(m.sent[1]!.subject, "[KB bot] meet job completed: not admitted");
}));

test("D-265 W2: no door mail once admitted, and none before the door line", { skip }, () => withQueued(async ({ db }) => {
  const clock = { t: Date.now() }, q = new CaptureJobQueue(db, () => new Date(clock.t)), m = mailFixture();
  let door!: () => void;
  const timers = { every: () => () => {}, sleep: async () => {} };
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    clock.t += 30 * 60_000; door();   // before the door line: nothing to report
    onLine("[bot] recording until 11:00"); onLine("[bot] admitted to the meeting (seen in call)");
    clock.t += 15 * 60_000; door(); await new Promise(resolve => setTimeout(resolve, 20));
  } };
  await runQueueOnce({ queue: q, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: m.log, mailer: m.mailer,
    mirror: (job, owner) => new QueueJobMirror(q, job, owner, timers), watch: fn => { door = fn; return () => {}; } });
  assert.equal(m.sent.length, 1, m.sent.map(x => x.subject).join(" | "));
  assert.match(m.sent[0]!.subject, /^\[KB bot\] meet job completed: admitted \d\d:\d\d$/);
}));

test("D-265 W2: a failing or throwing mailer never changes the job; one 'mail skipped' line says why, without a link", { skip }, () => withQueued(async ({ queue, jobId }) => {
  const logs: string[] = [];
  const mailer: JobMailer = async () => { throw new Error("gws failed (1): quota at https://mail.example/x?pwd=secret"); };
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) { onLine("[bot] recording until 11:00"); } };
  const result = await runQueueOnce({ queue, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: l => logs.push(l), mailer });
  assert.deepEqual(result, { job: jobId, state: "completed" });
  const skipped = logs.filter(l => l.startsWith("[send-now-queue] mail skipped: "));
  assert.equal(skipped.length, 1, logs.join(" | ")); assert.ok(!skipped[0]!.includes("secret") && !skipped[0]!.includes("https://"));
  assert.equal((await queue.detail("a", jobId))!.state, "completed");
}));

test("D-265 W2: the default mailer is off unless LKB_ALERT_EMAIL=1 and LKB_ALERT_EMAIL_TO are set, and says so; with both set it sends through gws", async () => {
  const { createAlertMailer } = await import("./queue-worker.js");
  // config/autojoin.json would switch email on, so the tests point the loader at a file that does not exist.
  const NO_FILE = { LKB_AUTOJOIN_CONFIG: path.join(root, "no-such-autojoin.json") };
  const off = createAlertMailer(root, NO_FILE);
  await assert.rejects(off("s", "b"), /email alerts are off/);
  const noTo = createAlertMailer(root, { ...NO_FILE, LKB_ALERT_EMAIL: "1" });
  await assert.rejects(noTo("s", "b"), /email alerts are off/);
  const calls: string[][] = [];
  const on = createAlertMailer(root, { ...NO_FILE, LKB_ALERT_EMAIL: "1", LKB_ALERT_EMAIL_TO: "ops@example.com" }, async args => { calls.push(args); return ""; });
  await on("[KB bot] x", "body");
  assert.equal(calls.length, 1); assert.deepEqual(calls[0]!.slice(0, 4), ["gmail", "users", "messages", "send"]);
});

const HOSTILE = "https://meet.google.com/abc-defg-hij?pwd=secret passcode";
test("W2 review: hostile jobId, state and platform never reach the summary or the door mail (the whitelists are load-bearing)", () => {
  const sum = jobSummaryMail({ jobId: HOSTILE, platform: HOSTILE, state: HOSTILE as never, requestedAt: "2026-11-28T11:35:36.000Z" });
  noLeak(sum.subject + "\n" + sum.body);
  assert.match(sum.body, /\(unrecognised id\)/); assert.match(sum.body, /Final state: unknown/);
  const door = doorWaitMail({ jobId: HOSTILE, platform: HOSTILE }, new Date("2026-11-28T11:36:00.000Z"), new Date("2026-11-28T11:46:00.000Z"));
  noLeak(door.subject + "\n" + door.body);
  assert.match(door.body, /\(unrecognised id\)/);
  // Extreme stamps never throw out of the mail builders (istStamp on an out-of-range date).
  assert.doesNotThrow(() => jobSummaryMail({ jobId: "send-now-20261128113536-abcdef", platform: "meet", state: "failed", requestedAt: "+275760-09-13T00:00:00.000Z", endedAt: "-271821-04-20T00:00:00.000Z" }));
});

test("W2 review: under node --test the default mailer is the no-op (config/autojoin.json mails by default)", () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, "node --test sets NODE_TEST_CONTEXT");
  assert.equal(defaultJobMailer(root, { NODE_TEST_CONTEXT: "child-v8" }), testContextMailer);
  assert.notEqual(defaultJobMailer(root, { LKB_AUTOJOIN_CONFIG: path.join(root, "no-such-autojoin.json") }), testContextMailer);
});

test("W2 review: ownership lost at close still sends exactly ONE summary mail, then the error propagates", { skip }, () => withQueued(async ({ db, jobId }) => {
  const q = new CaptureJobQueue(db), m = mailFixture();
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00");
    await new Promise(resolve => setTimeout(resolve, 50));
    // Another party reaps the job: the owner's final write is refused.
    await db.collection(CAPTURE_JOBS).updateOne({ _id: jobId as never }, { $set: { ownerId: "someone-else" } });
  } };
  await assert.rejects(runQueueOnce({ queue: q, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: m.log, mailer: m.mailer }), /ownership was lost/);
  assert.equal(m.sent.length, 1, m.sent.map(x => x.subject).join(" | "));
  assert.ok(m.sent[0]!.body.includes(jobId)); noLeak(m.sent[0]!.subject + m.sent[0]!.body);
}));

test("W2 review: a hung transport delays the exit by ONE mail timeout, not two (door mail and summary share the budget)", { skip }, () => withQueued(async ({ db }) => {
  const clock = { t: Date.now() }, q = new CaptureJobQueue(db, () => new Date(clock.t)), logs: string[] = [];
  let door!: () => void, attempts = 0;
  const timers = { every: () => () => {}, sleep: async () => {} };
  const hung: JobMailer = () => { attempts++; return new Promise<void>(() => {}); };
  const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, _env, onLine) {
    onLine("[bot] recording until 11:00"); clock.t += 11 * 60_000; door();
  } };
  const started = Date.now();
  await runQueueOnce({ queue: q, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, sleep: async () => {}, log: l => logs.push(l), mailer: hung, mailTimeoutMs: 400,
    mirror: (job, owner) => new QueueJobMirror(q, job, owner, timers), watch: fn => { door = fn; return () => {}; } });
  const took = Date.now() - started;
  assert.equal(attempts, 2, "both mails were attempted");
  assert.ok(took < 750, `exit waited ${took} ms for two hung mails (sequential would be >= 800)`);
  assert.equal(logs.filter(l => l.includes("mail skipped")).length, 2);
}));

const T0 = { jobId: "send-now-20261128113536-abcdef", platform: "meet", state: "completed", requestedAt: "2026-11-28T11:35:36.000Z" } as const;
const sentBy = (sender: Parameters<typeof jobSummaryMail>[1]) => /^Sent by: (.*)$/m.exec(jobSummaryMail(T0, sender).body)?.[1];
test("D-266 actor: the summary mail says who sent the job, by actor id only (never an email), and the standing title safely", () => {
  assert.equal(sentBy({ actor: "user:6650a1b2c3" }), "website user (user:6650a1b2c3)");
  assert.equal(sentBy({ actor: "key-abc123" }), "key (key-abc123)");
  assert.equal(sentBy({ actor: "standing", source: { kind: "standing", standingId: "standing-0123456789ab", occurrenceStart: "2026-11-28T11:30:00.000Z", title: "TOC weekly group" } }), "standing: TOC weekly group");
  assert.equal(sentBy({}), "unknown");
  assert.equal(sentBy(undefined), "unknown");
  for (const actor of ["user:a@example.org", "a@example.org", "user:x\nBcc: y", "x".repeat(200)]) assert.equal(sentBy({ actor }), "unknown", actor);
  for (const title of ["Join https://meet.google.com/abc-defg-hij?pwd=secret", "zoom.us/j/1 passcode", "a\r\nBcc: evil@example.org", "x".repeat(500)]) {
    const mail = jobSummaryMail(T0, { actor: "standing", source: { kind: "standing", standingId: "standing-0123456789ab", occurrenceStart: "2026-11-28T11:30:00.000Z", title } });
    noLeak(mail.subject + mail.body);
    assert.ok(!/Bcc|example\.org/.test(mail.body), mail.body);
    const line = /^Sent by: (.*)$/m.exec(mail.body)![1]!;
    assert.ok(line.length <= 140, line);
  }
});

test("D-266 R2: a standing job runs the recorder with a 600 s admission timeout; a send-now job keeps today's value", { skip }, async () => {
  const db = client!.db(`lkb_sendnow_worker_${randomBytes(4).toString("hex")}`);
  try {
    const q = new CaptureJobQueue(db); await q.ensureIndexes();
    const envs: NodeJS.ProcessEnv[] = [];
    const deps: ManualWorkerDeps = { ...noTicks, async launch(_root, _args, env) { envs.push(env); } };
    const plan = { meetingUrl: "https://meet.google.com/abc-defg-hij", meetingKey: "meet:abc-defg-hij", platform: "meet" };
    await q.create("a", plan, until(), { actor: "standing", source: { kind: "standing", standingId: "standing-0123456789ab", occurrenceStart: new Date().toISOString(), title: "W" }, standingKey: "k", notBefore: new Date(Date.now() - 1000).toISOString() });
    await runQueueOnce({ queue: q, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, ...quiet });
    await q.create("a", plan, until(), { actor: "user:u1" });
    await runQueueOnce({ queue: q, tenants: ["a"], root, maxWaitS: 0, recordArgs: [], deps, ...quiet });
    assert.equal(STANDING_ADMISSION_TIMEOUT_S, "600");
    assert.equal(envs[0]!.LKB_ADMISSION_TIMEOUT_S, "600");
    assert.equal(envs[1]!.LKB_ADMISSION_TIMEOUT_S, process.env.LKB_ADMISSION_TIMEOUT_S);
  } finally { await db.dropDatabase(); }
});
