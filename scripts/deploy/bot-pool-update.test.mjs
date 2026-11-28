// D-265 W4: idle decision + deploy flow for scripts/deploy/bot-pool-update.sh, and the shape of cloudbuild.bot.yaml.
// gcloud is a stub on PATH (never the real one). Run: node --test scripts/deploy/bot-pool-update.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const SCRIPT = new URL("./bot-pool-update.sh", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const YAML = readFileSync(new URL("../../cloudbuild.bot.yaml", import.meta.url), "utf8");
const fwd = (p) => p.split("\\").join("/");
const IMG = "asia-south1-docker.pkg.dev/vidysea-prod/cloud-run-source-deploy/lkb-bot:abc123";
const L = (t, msg) => `2026-11-28T${t}Z\t${msg}`;
const claimed = (id, t = "10:00:00") => L(t, `[send-now-queue] claimed ${id} (meet)`);
const finished = (id, t = "11:00:00") => L(t, `[send-now-queue] ${id} finished: completed`);

function decide(lines) {
  const r = spawnSync("bash", [SCRIPT, "--decide"], { input: lines.join("\n") + (lines.length ? "\n" : ""), encoding: "utf8" });
  return { out: r.stdout.trim(), code: r.status };
}

test("idle when there are no log lines", () => assert.deepEqual(decide([]), { out: "idle", code: 0 }));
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
  assert.equal(decide([L("10:00:00", "[send-now-queue] queue step failed (exit 2); the loop continues"), L("10:01:00", "[bot-state] attendance tick finished (exit 0)")]).code, 0);
});

function withStub(logLines, fn) {
  const dir = mkdtempSync(join(tmpdir(), "botdeploy-"));
  const calls = join(dir, "calls.log");
  const stub = `#!/usr/bin/env bash
echo "$*" >> "${fwd(calls)}"
case "$*" in
  "logging read"*) printf '%s\n' ${logLines.map(l => `'${l}'`).join(" ")} ;;
  *"worker-pools describe"*) printf '${IMG}\tlkb-bot-00004\tlkb-bot-00004\n' ;;
esac
exit 0
`;
  writeFileSync(join(dir, "gcloud"), stub); chmodSync(join(dir, "gcloud"), 0o755);
  try {
    const run = (env = {}) => spawnSync("bash", [SCRIPT, IMG], { encoding: "utf8", env: { ...process.env, PATH: fwd(dir) + delimiter + process.env.PATH, BOT_DEPLOY_POLL_S: "1", ...env } });
    return fn(run, () => { try { return readFileSync(calls, "utf8"); } catch { return ""; } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("busy bot: waits, then exits 75 at the cap and never updates the pool", () => {
  withStub([claimed("job-1")], (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "2" });
    assert.equal(r.status, 75, r.stdout + r.stderr);
    assert.match(r.stderr, /NOT updating/);
    assert.doesNotMatch(calls(), /worker-pools update/);
  });
});

test("idle bot: updates only the image of lkb-bot and verifies the revision", () => {
  withStub([claimed("job-1"), finished("job-1")], (run, calls) => {
    const r = run({ BOT_DEPLOY_MAX_WAIT_S: "2" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const upd = calls().split("\n").filter(l => l.includes("worker-pools update"));
    assert.equal(upd.length, 1);
    assert.match(upd[0], new RegExp(`beta run worker-pools update lkb-bot --image ${IMG} --project vidysea-prod --region asia-south1`));
    assert.match(r.stdout, /OK: lkb-bot is on .* revision lkb-bot-00004 is ready/);
  });
});

test("DRY_RUN=1 prints the commands and calls nothing", () => {
  withStub([claimed("job-1")], (run, calls) => {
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
    const r = spawnSync("bash", [SCRIPT, IMG], { encoding: "utf8", env: { ...process.env, PATH: fwd(dir) + delimiter + process.env.PATH, BOT_DEPLOY_POLL_S: "1", BOT_DEPLOY_MAX_WAIT_S: "1" } });
    assert.equal(r.status, 75);
    assert.doesNotMatch(readFileSync(join(dir, "c"), "utf8"), /worker-pools update/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cloudbuild.bot.yaml: shape", () => {
  assert.match(YAML, /machineType: E2_HIGHCPU_8/);
  assert.match(YAML, /^timeout: 3600s$/m);
  assert.match(YAML, /logging: CLOUD_LOGGING_ONLY/);
  assert.match(YAML, /docker\/meeting-bot\/Dockerfile/);
  assert.match(YAML, /\$COMMIT_SHA/);
  assert.match(YAML, /scripts\/deploy\/bot-pool-update\.sh/);
  assert.match(YAML, /gcr\.io\/google\.com\/cloudsdktool\/cloud-sdk/);
  assert.match(YAML, /_BOT_IMAGE_NAME: lkb-bot/);
  const code = YAML.split(/\r?\n/).filter(l => !l.trim().startsWith("#")).join(" ");
  assert.doesNotMatch(code, /worker-pools update/, "the update lives only in the idle-gated script");
  assert.doesNotMatch(code, /--set-env-vars|--set-secrets|--update-env-vars/);
});
