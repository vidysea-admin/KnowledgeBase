import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ManualJobStore } from "./store.js";
import { runManualWorker, type ManualWorkerDeps } from "./worker.js";

const now = () => new Date("2026-10-14T10:00:00.000Z");
async function fixture(fn: (store: ManualJobStore, id: string) => Promise<void>, until = "2026-10-14T11:00:00.000Z") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "manual-worker-")), store = new ManualJobStore(dir, now);
  const req = store.create("a", { meetingUrl: "https://meet.google.com/abc-defg-hij", meetingKey: "meet:abc-defg-hij", platform: "meet" }, until);
  try { await fn(store, req.jobId); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
test("cancel before worker start records terminal cancellation without launching", async () => fixture(async (store, id) => {
  store.cancel("a", id);
  let launches = 0;
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async () => { launches++; } });
  assert.equal(launches, 0); assert.equal(store.summary("a", id)!.state, "cancelled");
}));
test("cancel before recorder readiness waits, then owned ACK is distinct from actual terminal exit", async () => fixture(async (store, id) => {
  let tick!: () => void, line!: (line: string) => void, finish!: () => void, stops = 0;
  const deps: ManualWorkerDeps = {
    schedule: fn => { tick = fn; return () => {}; },
    launch: async (_root, args, env, onLine, control) => {
      assert.equal(args[0], "record"); assert.equal(env.LKB_TENANT_ID, "a"); assert.ok(args.includes(id)); line = onLine;
      control({ generation: "owned-generation", stop: async reason => { assert.equal(reason, "cancelled"); stops++; return "accepted"; } });
      await new Promise<void>(resolve => { finish = resolve; });
    },
  };
  const running = runManualWorker("/root", store, "a", id, deps);
  store.cancel("a", id); tick(); await flush();
  assert.equal(stops, 0); assert.equal(store.summary("a", id)!.state, "cancel-requested");
  line("[bot] recording until 11:00"); await flush();
  assert.equal(stops, 1); assert.equal(store.summary("a", id)!.state, "cancel-acknowledged");
  assert.equal(store.summary("a", id)!.joined, "unknown");
  finish(); await running;
  assert.equal(store.summary("a", id)!.state, "cancelled");
}));
test("recorder exit before readiness stores failure without fabricating admission or cancellation", async () => fixture(async (store, id) => {
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async () => { throw new Error("private URL passcode"); } });
  assert.equal(store.summary("a", id)!.state, "failed");
  assert.ok(!JSON.stringify(store.list("a")).includes("passcode"));
}));
test("in-flight ACK completes before final state and cannot overwrite terminal cancellation", async () => fixture(async (store, id) => {
  let acknowledge!: (value: "accepted") => void, finish!: () => void, line!: (line: string) => void;
  const running = runManualWorker("/root", store, "a", id, {
    schedule: () => () => {},
    launch: async (_root, _args, _env, onLine, control) => {
      line = onLine; control({ generation: "owned", stop: () => new Promise(resolve => { acknowledge = resolve; }) });
      await new Promise<void>(resolve => { finish = resolve; });
    },
  });
  store.cancel("a", id); line("[bot] recording until 11:00"); await flush(); finish(); await flush();
  assert.equal(store.summary("a", id)!.state, "cancel-requested");
  acknowledge("accepted"); await running;
  assert.equal(store.summary("a", id)!.state, "cancelled");
}));
test("readiness callback storage error is contained and requests owned stop rather than throwing from EventEmitter", async () => fixture(async (store, id) => {
  const original = store.writeProgress.bind(store); let writes = 0, stops = 0;
  store.writeProgress = (req, state) => { if (++writes === 2) throw new Error("storage failed"); original(req, state); };
  await runManualWorker("/root", store, "a", id, {
    schedule: () => () => {},
    launch: async (_root, _args, _env, onLine, control) => {
      control({ generation: "owned", stop: async () => { stops++; return "accepted"; } });
      assert.doesNotThrow(() => onLine("[bot] recording until 11:00")); await flush();
    },
  });
  assert.equal(stops, 1); assert.equal(store.summary("a", id)!.state, "failed");
}));
test("private publication is attempted only with ready actual handle and disposed after recorder exit", async () => fixture(async (store, id) => {
  let finish!: () => void, line!: (line: string) => void, publications = 0, revocations = 0;
  const running = runManualWorker("/root", store, "a", id, {
    schedule: () => () => {},
    publishPrivate: async (owner, control) => {
      publications++; assert.deepEqual(owner, { tenantId: "a", sessionId: id }); assert.equal(control.generation, "owned");
      return async () => { revocations++; };
    },
    launch: async (_root, _args, _env, onLine, onControl) => {
      line = onLine; onControl({ generation: "owned", stop: async () => "accepted" });
      await new Promise<void>(resolve => { finish = resolve; });
    },
  });
  assert.equal(publications, 0); line("[bot] recording until 11:00"); await flush();
  assert.equal(publications, 1); assert.equal(revocations, 0);
  line("[bot] recording until 11:00"); await flush(); assert.equal(publications, 1);
  finish(); await running; assert.equal(revocations, 1);
  assert.ok(!JSON.stringify(store.list("a")).includes("owned"));
}));
test("late private publication after recorder exit is awaited and revoked before terminal evidence", async () => fixture(async (store, id) => {
  let finish!: () => void, publish!: (dispose: () => Promise<void>) => void, revoked = false;
  const running = runManualWorker("/root", store, "a", id, {
    schedule: () => () => {},
    publishPrivate: () => new Promise(resolve => { publish = resolve; }),
    launch: async (_root, _args, _env, onLine, onControl) => {
      onControl({ generation: "owned", stop: async () => "accepted" }); onLine("[bot] recording until 11:00");
      await new Promise<void>(resolve => { finish = resolve; });
    },
  });
  finish(); await flush(); assert.equal(store.summary("a", id)!.state, "running");
  publish(async () => { revoked = true; }); await running;
  assert.equal(revoked, true); assert.equal(store.summary("a", id)!.state, "completed");
}));
test("configured private capability failure requests only owned stop and never claims descriptor readiness", async () => fixture(async (store, id) => {
  let stops = 0;
  await runManualWorker("/root", store, "a", id, {
    schedule: () => () => {}, publishPrivate: async () => { throw new Error("private capability not verified"); },
    launch: async (_root, _args, _env, onLine, onControl) => {
      onControl({ generation: "owned", stop: async () => { stops++; return "accepted"; } });
      onLine("[bot] recording until 11:00"); await flush();
    },
  });
  assert.equal(stops, 1); assert.equal(store.summary("a", id)!.state, "failed");
}));
test("acknowledged operator cancellation remains cancelled if actual exit invalidates pending private publication", async () => fixture(async (store, id) => {
  let tick!: () => void, finish!: () => void, rejectPublication!: (error: Error) => void;
  const running = runManualWorker("/root", store, "a", id, {
    schedule: fn => { tick = fn; return () => {}; },
    publishPrivate: () => new Promise((_resolve, reject) => { rejectPublication = reject; }),
    launch: async (_root, _args, _env, onLine, onControl) => {
      onControl({ generation: "owned", stop: async () => "accepted" }); onLine("[bot] recording until 11:00");
      await new Promise<void>(resolve => { finish = resolve; });
    },
  });
  await flush(); store.cancel("a", id); tick(); await flush();
  assert.equal(store.summary("a", id)!.state, "cancel-acknowledged");
  finish(); rejectPublication(new Error("recorder exited during publication")); await running;
  assert.equal(store.summary("a", id)!.state, "cancelled");
}));
test("joined status: pending until the recorder's admitted line, then yes; a forged or late line never changes it", async () => fixture(async (store, id) => {
  const seen: (string | undefined)[] = [];
  const write = store.writeProgress.bind(store);
  store.writeProgress = (req, state, ready, joined) => { seen.push(joined); write(req, state, ready, joined); };
  let line!: (line: string) => void, finish!: () => void;
  const running = runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async (_r, _a, _e, onLine) => { line = onLine; await new Promise<void>(resolve => { finish = resolve; }); } });
  await flush();
  line("[bot] recording until 11:00");
  assert.equal(seen.at(-1), "pending", "recording-until is NOT admission evidence");
  line("[bot] admitted to the meeting (assumed: <script>)");
  assert.equal(seen.at(-1), "pending", "a malformed admitted line is ignored");
  line("[bot] admitted to the meeting (seen in call)");
  assert.equal(seen.at(-1), "yes");
  line("[bot] admitted to the meeting (assumed: no-lobby-signal)");
  assert.equal(seen.at(-1), "yes", "the first admission wins");
  finish(); await running;
  assert.equal(seen.at(-1), "yes"); assert.equal(store.summary("a", id)!.state, "completed");
}));
test("joined status: a non-Meet admission assumed by D-167 is reported as assumed", async () => fixture(async (store, id) => {
  const seen: (string | undefined)[] = [];
  const write = store.writeProgress.bind(store);
  store.writeProgress = (req, state, ready, joined) => { seen.push(joined); write(req, state, ready, joined); };
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async (_r, _a, _e, onLine) => {
    onLine("[bot] recording until 11:00"); onLine("[bot] admitted to the meeting (assumed: no-lobby-signal)");
  } });
  assert.equal(seen.at(-1), "assumed");
}));
test("masterclass 2026-11-28: a send-now job lets a real 'ended' stop it 5 min after launch, not only at --until", async () => fixture(async (store, id) => {
  let argv: string[] = [];
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async (_r, args) => { argv = args; } });
  const at = argv.indexOf("--end-not-before");
  assert.ok(at > 0, "the worker passes --end-not-before");
  assert.equal(argv[at + 1], new Date(now().getTime() + 5 * 60_000).toISOString());
  assert.ok(argv[at + 1]! < argv[argv.indexOf("--until") + 1]!, "earlier than --until");
}));
test("review D: --until under 5 min away is also the end-not-before", async () => fixture(async (store, id) => {
  let argv: string[] = [];
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async (_r, args) => { argv = args; } });
  assert.equal(argv[argv.indexOf("--end-not-before") + 1], "2026-10-14T10:03:00.000Z");
}, "2026-10-14T10:03:00.000Z"));
test("D-264: a failed recording tells the log sink why (message, then stderr tail); never the job record; a throwing sink is harmless", async () => fixture(async (store, id) => {
  const seen: string[] = [];
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, onRecorderLine: line => { seen.push(line); throw new Error("sink down"); },
    launch: async (_r, _a, _e, onLine) => { onLine("[bot] joining"); throw Object.assign(new Error("Recording pipeline exited 1"), { stderrTail: ["lkb capture failed: no audio", 7] }); } });
  assert.deepEqual(seen, ["[bot] joining", "[failed] Recording pipeline exited 1", "[stderr] lkb capture failed: no audio"]);
  assert.ok(!JSON.stringify(store.summary("a", id)).includes("no audio"), "the job record never carries stderr");
  assert.equal(store.summary("a", id)?.state, "failed");
}));
test("D-265 W2: waitingAt is stamped on the 'recording until' line (once), endedAt when the job finishes; the summary carries both", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "manual-worker-tl-"));
  let t = Date.parse("2026-10-14T10:00:00.000Z");
  const store = new ManualJobStore(dir, () => new Date(t));
  const req = store.create("a", { meetingUrl: "https://meet.google.com/abc-defg-hij", meetingKey: "meet:abc-defg-hij", platform: "meet" }, "2026-10-14T11:00:00.000Z");
  try {
    let line!: (line: string) => void, finish!: () => void;
    const running = runManualWorker("/root", store, "a", req.jobId, { schedule: () => () => {}, launch: async (_r, _a, _e, onLine) => { line = onLine; await new Promise<void>(resolve => { finish = resolve; }); } });
    await flush();
    assert.equal(store.summary("a", req.jobId)!.waitingAt, undefined, "before the door line there is no waitingAt");
    t += 5_000; line("[bot] recording until 11:00");
    assert.equal(store.summary("a", req.jobId)!.waitingAt, "2026-10-14T10:00:05.000Z");
    assert.equal(store.summary("a", req.jobId)!.endedAt, undefined);
    t += 60_000; line("[bot] admitted to the meeting (seen in call)");
    assert.equal(store.summary("a", req.jobId)!.waitingAt, "2026-10-14T10:00:05.000Z", "later writes never move waitingAt");
    t += 60_000; finish(); await running;
    const done = store.summary("a", req.jobId)!;
    assert.equal(done.state, "completed"); assert.equal(done.waitingAt, "2026-10-14T10:00:05.000Z"); assert.equal(done.endedAt, "2026-10-14T10:02:05.000Z");
    // The record keeps only timestamps: no URL, no nonce.
    assert.ok(!JSON.stringify(store.list("a")).includes("meet.google.com"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("D-265 W2: a job that fails before the door line has endedAt and no waitingAt", async () => fixture(async (store, id) => {
  await runManualWorker("/root", store, "a", id, { schedule: () => () => {}, launch: async () => { throw new Error("boom"); } });
  const s = store.summary("a", id)!;
  assert.equal(s.state, "failed"); assert.equal(s.waitingAt, undefined); assert.equal(s.endedAt, "2026-10-14T10:00:00.000Z");
}));
test("D-266 R2: deps.env is added to the recorder's environment (standing jobs: LKB_ADMISSION_TIMEOUT_S); without it the env is unchanged", async () => {
  const seen: NodeJS.ProcessEnv[] = [];
  const deps = (extra?: Record<string, string>): ManualWorkerDeps => ({ schedule: () => () => {}, launch: async (_r, _a, env) => { seen.push(env); }, ...(extra ? { env: extra } : {}) });
  await fixture(async (store, id) => { await runManualWorker("/root", store, "a", id, deps({ LKB_ADMISSION_TIMEOUT_S: "600", LKB_TENANT_ID: "evil" })); });
  await fixture(async (store, id) => { await runManualWorker("/root", store, "a", id, deps()); });
  assert.equal(seen[0]!.LKB_ADMISSION_TIMEOUT_S, "600");
  assert.equal(seen[0]!.LKB_TENANT_ID, "a", "the job's tenant always wins");
  assert.equal(seen[1]!.LKB_ADMISSION_TIMEOUT_S, process.env.LKB_ADMISSION_TIMEOUT_S);
});
