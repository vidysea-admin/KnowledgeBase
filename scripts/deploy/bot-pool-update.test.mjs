// D-265 W4: idle decision + deploy flow for scripts/deploy/bot-pool-update.sh, and the shape of docker/meeting-bot/cloudbuild.yaml.
// gcloud is a stub on PATH (never the real one). Run: node --test scripts/deploy/bot-pool-update.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const fwd = (p) => p.split("\\").join("/");
const SCRIPT = fwd(new URL("./bot-pool-update.sh", import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1");
const YAML = readFileSync(new URL("../../docker/meeting-bot/cloudbuild.yaml", import.meta.url), "utf8");
const REPO = "asia-south1-docker.pkg.dev/vidysea-prod/cloud-run-source-deploy/lkb-bot";
const L = (t, msg) => `2026-11-28T${t}Z\t${msg}`;
const claimed = (id, t = "10:00:00") => L(t, `[send-now-queue] claimed ${id} (meet)`);
const finished = (id, t = "11:00:00") => L(t, `[send-now-queue] ${id} finished: completed`);
const tickStart = (t = "10:00:00") => L(t, "[bot-state] attendance tick started");
const tickEnd = (t = "10:20:00") => L(t, "[bot-state] attendance tick finished (exit 0)");
const alive = (t = "09:00:00") => L(t, "[bot-state] lease renewed before the pipeline starts");

function decide(lines) {
  const r = spawnSync("bash", [SCRIPT, "--decide"], { input: lines.join("\n") + (lines.length ? "\n" : ""), encoding: "utf8" });
  return { out: r.stdout.trim(), code: r.status };
}

test("busy when there are no log lines at all (cannot see the bot)", () => {
  const r = decide([]);
  assert.equal(r.code, 1); assert.match(r.out, /^busy no-log-lines/);
});
test("idle when the bot is visible and nothing is running", () => assert.deepEqual(decide([alive()]), { out: "idle", code: 0 }));
test("busy when a job was claimed and never finished", () => assert.deepEqual(decide([claimed("job-1")]), { out: "busy job-1", code: 1 }));
test("idle when the claimed job finished", () => assert.deepEqual(decide([claimed("job-1"), finished("job-1")]), { out: "idle", code: 0 }));
test("busy when the finish line belongs to another job", () => {
  assert.deepEqual(decide([claimed("job-1"), claimed("job-2", "10:05:00"), finished("job-2")]), { out: "busy job-1", code: 1 });
});
test("a shutdown interruption ends the job", () => {
  assert.equal(decide([claimed("job-1"), L("10:30:00", "[send-now-queue] job-1 interrupted by shutdown")]).code, 0);
});
test("a later re-claim of the same id is busy again", () => {
  assert.equal(decide([claimed("job-1"), finished("job-1"), claimed("job-1", "12:00:00")]).code, 1);
});
test("unrelated bot lines never make it busy", () => {
  assert.equal(decide([L("10:00:00", "[send-now-queue] queue step failed (exit 2); the loop continues"), tickEnd("10:01:00")]).code, 0);
});
test("calendar capture: an attendance tick started without a later finish is busy", () => {
  const r = decide([alive(), tickStart()]);
  assert.equal(r.code, 1); assert.match(r.out, /^busy attendance-tick/);
});
test("calendar capture: started then finished is idle", () => assert.equal(decide([tickStart(), tickEnd()]).code, 0));
test("calendar capture: a failed tick (bot-attendance line) also ends the tick", () => {
  assert.equal(decide([tickStart(), L("10:20:00", "[bot-attendance] tick failed (exit 1); the loop continues")]).code, 0);
});
test("a second tick started after a finish is busy again", () => assert.equal(decide([tickStart(), tickEnd(), tickStart("10:30:00")]).code, 1));

// ---- deploy flow with a stub gcloud (and the real git, in a throwaway repo) ----
function withStub({ logLines, deployedTag = "69081281", updateRc = 0, neverReady = false }, fn) {
  const dir = mkdtempSync(join(tmpdir(), "botdeploy-"));
  const calls = join(dir, "calls.log");
  const old = `${REPO}:${deployedTag}`;
  const stub = `#!/usr/bin/env bash
echo "$*" >> "${fwd(calls)}"
updated=0; grep -q "worker-pools update" "${fwd(calls)}" && updated=1
case "$*" in
  "logging read"*) printf '%s\\n' ${logLines.slice().reverse().map(l => `'${l}'`).join(" ")} ;;
  *"worker-pools update"*) exit ${updateRc} ;;
  *"worker-pools describe"*)
    if [ "$updated" = 1 ]; then
      if [ "${neverReady ? 1 : 0}" = 1 ]; then printf '%s\\t%s\\t%s\\n' "$NEWIMG" lkb-bot-00004 lkb-bot-00003
      else printf '%s\\t%s\\t%s\\n' "$NEWIMG" lkb-bot-00004 lkb-bot-00004; fi
    else printf '%s\\t%s\\t%s\\n' "${old}" lkb-bot-00003 lkb-bot-00003; fi ;;
esac
exit 0
`;
  writeFileSync(join(dir, "gcloud"), stub); chmodSync(join(dir, "gcloud"), 0o755);
  try {
    const run = (env = {}) => {
      const commit = env.COMMIT_SHA ?? "abc1234";
      return spawnSync("bash", [SCRIPT, `${REPO}:${commit}`], {
        encoding: "utf8", cwd: dir,
        env: { ...process.env, PATH: fwd(dir) + delimiter + process.env.PATH, BOT_DEPLOY_POLL_S: "1", BOT_DEPLOY_CONFIRM_S: "1", COMMIT_SHA: commit,
          NEWIMG: `${REPO}:${commit}`, ...env } });
    };
    return fn(run, () => { try { return readFileSync(calls, "utf8"); } catch { return ""; } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const updates = (c) => c.split("\n").filter(l => l.includes("worker-pools update"));

test("busy bot: waits, then exits 75 at the cap and never updates the pool", () => {
  withStub({ logLines: [alive(), claimed("job-1")] }, (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "2" });
    assert.equal(r.status, 75, r.stdout + r.stderr);
    assert.match(r.stderr, /NOT updating/);
    assert.equal(updates(calls()).length, 0);
  });
});

test("empty logs: the bot cannot be seen, so no update (exit 75)", () => {
  withStub({ logLines: [] }, (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "2" });
    assert.equal(r.status, 75, r.stdout + r.stderr);
    assert.match(r.stdout, /no-log-lines/);
    assert.equal(updates(calls()).length, 0);
  });
});

test("calendar capture running: no update", () => {
  withStub({ logLines: [alive(), tickStart()] }, (run, calls) => {
    assert.equal(run({ BOT_DEPLOY_MAX_WAIT_S: "2" }).status, 75);
    assert.equal(updates(calls()).length, 0);
  });
});

test("idle bot: needs two idle polls, prints the last claim, updates only the image, verifies the revision", () => {
  withStub({ logLines: [claimed("job-1", "10:00:00"), finished("job-1")] }, (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "20" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(calls().split("\n").filter(l => l.startsWith("logging read")).length, 2, "two consecutive idle reads");
    assert.match(r.stdout, /last claim: 2026-11-28T10:00:00Z/);
    const upd = updates(calls());
    assert.equal(upd.length, 1);
    assert.equal(upd[0], `beta run worker-pools update lkb-bot --image ${REPO}:abc1234 --project vidysea-prod --region asia-south1 --quiet`);
    assert.match(r.stdout, /OK: lkb-bot is on .* revision lkb-bot-00004 is ready/);
  });
});

test("log lines are read newest-first and re-ordered: a finish before a claim stays busy", () => {
  withStub({ logLines: [finished("job-1", "10:00:00"), claimed("job-1", "11:00:00")] }, (run, calls) => {
    assert.equal(run({ BOT_DEPLOY_MAX_WAIT_S: "2" }).status, 75);
    assert.match(calls(), /--order desc/);
    assert.equal(updates(calls()).length, 0);
  });
});

test("hitting the log limit fails closed (busy)", () => {
  withStub({ logLines: [alive(), alive("09:01:00")] }, (run, calls) => {
    assert.equal(run({ BOT_DEPLOY_MAX_WAIT_S: "2", BOT_DEPLOY_LOG_LIMIT: "2" }).status, 75);
    assert.equal(updates(calls()).length, 0);
  });
});

test("DRY_RUN=1 prints the commands and calls nothing", () => {
  withStub({ logLines: [claimed("job-1")] }, (run, calls) => {
    const r = run({ DRY_RUN: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /DRY_RUN: gcloud beta run worker-pools update lkb-bot --image /);
    assert.equal(calls(), "");
  });
});

test("log read failure is treated as busy, never as idle", () => {
  const dir = mkdtempSync(join(tmpdir(), "botdeploy-"));
  writeFileSync(join(dir, "gcloud"), "#!/usr/bin/env bash\necho \"$*\" >> \"" + fwd(join(dir, "c")) + "\"\necho denied >&2\nexit 1\n"); chmodSync(join(dir, "gcloud"), 0o755);
  try {
    const r = spawnSync("bash", [SCRIPT, `${REPO}:abc1234`], { encoding: "utf8", env: { ...process.env, PATH: fwd(dir) + delimiter + process.env.PATH, COMMIT_SHA: "abc1234", BOT_DEPLOY_POLL_S: "1", BOT_DEPLOY_MAX_WAIT_S: "1" } });
    assert.equal(r.status, 75);
    assert.doesNotMatch(readFileSync(join(dir, "c"), "utf8"), /worker-pools update/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("update exits non-zero: exit 1 and no verify loop", () => {
  withStub({ logLines: [alive()], updateRc: 1 }, (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "20" });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /update failed/);
    const c = calls().split("\n");
    const after = c.slice(c.findIndex(l => l.includes("worker-pools update")) + 1);
    assert.equal(after.filter(l => l.includes("worker-pools describe")).length, 0);
  });
});

test("new revision never becomes ready: exit 1 and the previous revision is named for manual rollback", () => {
  withStub({ logLines: [alive()], neverReady: true }, (run) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "20", BOT_DEPLOY_READY_WAIT_S: "1", BOT_DEPLOY_READY_POLL_S: "1" });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /previous revision lkb-bot-00003/);
    assert.match(r.stderr, /update-traffic|instance-split|manual/i);
  });
});

test("time budget: refuses (75) when the step budget leaves no room for update+verify", () => {
  withStub({ logLines: [alive()] }, (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "20", BOT_DEPLOY_STEP_BUDGET_S: "100", BOT_DEPLOY_RESERVE_S: "900" });
    assert.equal(r.status, 75, r.stdout + r.stderr);
    assert.match(r.stderr, /budget/);
    assert.equal(updates(calls()).length, 0);
  });
});

test("older-SHA overwrite: skips (exit 0) when the new commit is an ancestor of the deployed one", () => {
  const dirless = (deployedOf, newOf, expectUpdate) => {
    // two-phase: create repo first to learn the shas, then stub with the deployed tag
    const probe = mkdtempSync(join(tmpdir(), "botsha-"));
    const g = (...a) => spawnSync("git", ["-C", probe, ...a], { encoding: "utf8" });
    g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    g("commit", "-q", "--allow-empty", "-m", "a"); const a = g("rev-parse", "HEAD").stdout.trim();
    g("commit", "-q", "--allow-empty", "-m", "b"); const b = g("rev-parse", "HEAD").stdout.trim();
    const stubDir = mkdtempSync(join(tmpdir(), "botdeploy-"));
    const calls = join(stubDir, "calls.log");
    const pick = { a, b };
    const deployed = `${REPO}:${pick[deployedOf]}`, fresh = `${REPO}:${pick[newOf]}`;
    writeFileSync(join(stubDir, "gcloud"), `#!/usr/bin/env bash
echo "$*" >> "${fwd(calls)}"
case "$*" in
  "logging read"*) printf '%s\\n' '${alive()}' ;;
  *"worker-pools describe"*) if grep -q "worker-pools update" "${fwd(calls)}"; then printf '%s\\t%s\\t%s\\n' "${fresh}" r2 r2; else printf '%s\\t%s\\t%s\\n' "${deployed}" r1 r1; fi ;;
esac
exit 0
`); chmodSync(join(stubDir, "gcloud"), 0o755);
    try {
      const r = spawnSync("bash", [SCRIPT, fresh], { encoding: "utf8", cwd: probe, env: { ...process.env, PATH: fwd(stubDir) + delimiter + process.env.PATH,
        COMMIT_SHA: pick[newOf], BOT_DEPLOY_POLL_S: "1", BOT_DEPLOY_CONFIRM_S: "1", BOT_DEPLOY_MAX_WAIT_S: "20" } });
      const c = (() => { try { return readFileSync(calls, "utf8"); } catch { return ""; } })();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.equal(updates(c).length, expectUpdate ? 1 : 0, r.stdout + r.stderr);
      return r;
    } finally { rmSync(probe, { recursive: true, force: true }); rmSync(stubDir, { recursive: true, force: true }); }
  };
  const skipped = dirless("b", "a", false);   // deployed b is newer than the build of a
  assert.match(skipped.stdout, /not updating|skipping/i);
  dirless("a", "b", true);                    // deployed a is older: roll forward
});

test("empty COMMIT_SHA fails with a clear message", () => {
  const r = spawnSync("bash", [SCRIPT, `${REPO}:`], { encoding: "utf8", env: { ...process.env, COMMIT_SHA: "" } });
  assert.equal(r.status, 64);
  assert.match(r.stderr, /COMMIT_SHA/);
});

test("invalid BOT_DEPLOY_POLL_S is refused", () => {
  for (const bad of ["0", "abc", "-5", "1.5"]) {
    const r = spawnSync("bash", [SCRIPT, `${REPO}:abc1234`], { encoding: "utf8", env: { ...process.env, COMMIT_SHA: "abc1234", BOT_DEPLOY_POLL_S: bad } });
    assert.equal(r.status, 64, bad);
    assert.match(r.stderr, /BOT_DEPLOY_POLL_S/);
  }
});

test("docker/meeting-bot/cloudbuild.yaml: shape", () => {
  assert.match(YAML, /machineType: E2_HIGHCPU_8/);
  assert.match(YAML, /^timeout: 5400s$/m);
  assert.match(YAML, /^ {4}timeout: 3300s$/m, "Deploy step: _MAX_WAIT_S 2400 + 900 reserve");
  assert.match(YAML, /_MAX_WAIT_S: '2400'/);
  assert.match(YAML, /logging: CLOUD_LOGGING_ONLY/);
  assert.match(YAML, /docker\/meeting-bot\/Dockerfile/);
  assert.match(YAML, /\$COMMIT_SHA/);
  assert.match(YAML, /scripts\/deploy\/bot-pool-update\.sh/);
  assert.match(YAML, /gcr\.io\/google\.com\/cloudsdktool\/cloud-sdk/);
  assert.match(YAML, /_BOT_IMAGE_NAME: lkb-bot/);
  assert.match(YAML, /BOT_DEPLOY_STEP_BUDGET_S=3300/);
  assert.match(YAML, /COMMIT_SHA=\$COMMIT_SHA/);
  const code = YAML.split(/\r?\n/).filter(l => !l.trim().startsWith("#")).join(" ");
  assert.doesNotMatch(code, /worker-pools update/, "the update lives only in the idle-gated script");
  assert.doesNotMatch(code, /--set-env-vars|--set-secrets|--update-env-vars/);
  assert.match(code, /COMMIT_SHA is empty/, "a guard step stops a manual submit without the commit substitution");
});
