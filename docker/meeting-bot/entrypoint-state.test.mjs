// B4 (D-233, D-231): the entrypoint keeps the recorder's state outside the container. These tests run the REAL
// docker/meeting-bot/entrypoint.sh with `sh` (Git Bash on Windows, any POSIX sh elsewhere) in a temp folder, with stub
// executables first on PATH: gcloud (a local folder is the bucket; it honours --if-generation-match and logs every
// call), tar (only in the tar-failure test), pulseaudio, pactl, Xvfb, xdpyinfo and a node stub that records its argv
// and environment. No bucket, network or Docker daemon is reachable. Run: node --test docker/meeting-bot/entrypoint-state.test.mjs
// LKB_ENTRYPOINT_UNDER_TEST points the tests at another copy of the script (the falsification runs use it); LKB_TEST_SH names the shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, chmodSync, copyFileSync, symlinkSync} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname, join, delimiter} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync, gunzipSync} from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const ENTRY = process.env.LKB_ENTRYPOINT_UNDER_TEST || join(root, 'docker/meeting-bot/entrypoint.sh');
const SH = process.env.LKB_TEST_SH || 'sh';
const posix = (p) => process.platform === 'win32' ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase()) : p;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shAvailable = spawnSync(SH, ['-c', 'echo ok'], {encoding: 'utf8'}).stdout?.trim() === 'ok';
const T = {skip: shAvailable ? false : 'no POSIX sh on PATH (set LKB_TEST_SH)'};
const BUCKET = 'testbucket', PFX = 'recorder';

// ---- stubs ----------------------------------------------------------------------------------------------------------
const GCLOUD = String.raw`#!/bin/sh
# stub gcloud: a local folder is the bucket; generations are integers; --if-generation-match is honoured atomically.
echo "gcloud $*" >> "$STUB_LOG"
R="$STUB_BUCKET_DIR"
# a hung call: either every call once the hang file exists, or the calls that match STUB_HANG_MATCH once the pipeline stub is up
if [ -e "$STUB_DIR/hang-gcloud" ]; then sleep 20; exit 1; fi
if [ -n "\${STUB_HANG_MATCH:-}" ] && [ -e "$STUB_DIR/ready" ]; then case "$*" in *"$STUB_HANG_MATCH"*) if [ -n "\${STUB_HANG_IGNORE_TERM:-}" ]; then trap "" TERM; fi; sleep 20; exit 1 ;; esac; fi
[ "$1" = storage ] || { echo "stub gcloud: only 'storage' is supported: $*" >&2; exit 2; }
shift; sub="$1"; shift
if [ "$sub" = objects ]; then sub="$1"; shift; fi
match=""; a1=""; a2=""
for x in "$@"; do
  case "$x" in
    --if-generation-match=*) match="\${x#*=}" ;;
    --*) : ;;
    *) if [ -z "$a1" ]; then a1="$x"; else a2="$x"; fi ;;
  esac
done
obj() { echo "$R/\${1#gs://}"; }
gen_of() { if [ -f "$1.gen" ]; then cat "$1.gen"; else echo 0; fi; }
missing() { echo "ERROR: (gcloud.storage) HTTPError 404: No such object: \${1#gs://}" >&2; exit 1; }
precond() { echo "ERROR: (gcloud.storage) HTTPError 412: At least one of the pre-conditions you specified did not hold." >&2; exit 1; }
if [ "$sub" = describe ] && [ -n "\${STUB_BARRIER:-}" ] && [ ! -f "$(obj "$a1")" ]; then
  : > "$R/.barrier.$$"; n=0
  while [ "$(ls "$R"/.barrier.* 2>/dev/null | wc -l)" -lt "$STUB_BARRIER" ] && [ "$n" -lt 100 ]; do n=$((n+1)); sleep 0.05; done
fi
n=0; until mkdir "$R/.lock" 2>/dev/null; do n=$((n+1)); [ "$n" -gt 500 ] && { echo "stub lock timeout" >&2; exit 2; }; sleep 0.02; done
trap 'rmdir "$R/.lock" 2>/dev/null' EXIT
next_gen() { c=$(cat "$R/.counter" 2>/dev/null || echo 1000); c=$((c+1)); echo "$c" > "$R/.counter"; echo "$c"; }
case "$sub" in
  describe) f="$(obj "$a1")"; [ -f "$f" ] || missing "$a1"; gen_of "$f" ;;
  cat) f="$(obj "$a1")"; [ -f "$f" ] || missing "$a1"; cat "$f" ;;
  rm) f="$(obj "$a1")"; [ -f "$f" ] || missing "$a1"
      echo "stub rm $(basename "$f") actual-gen=$(gen_of "$f") match=\${match:-none}" >> "$STUB_LOG"
      if [ -n "\${STUB_FAIL_RM:-}" ]; then echo "ERROR: (gcloud.storage) HTTPError 503: backend error" >&2; exit 1; fi
      if [ -n "$match" ] && [ "$match" != "$(gen_of "$f")" ]; then precond; fi
      rm -f "$f" "$f.gen" ;;
  cp)
    case "$a1" in
      gs://*) f="$(obj "$a1")"
        case "$a2" in
          gs://*) [ -f "$f" ] || missing "$a1"   # server-side copy, bucket to bucket
            d="$(obj "$a2")"; mkdir -p "$(dirname "$d")"; cp "$f" "$d.tmp"; mv "$d.tmp" "$d"; g="$(next_gen)"; echo "$g" > "$d.gen" ;;
          *) if [ -n "\${STUB_FAIL_DOWNLOAD:-}" ]; then echo "ERROR: (gcloud.storage) HTTPError 503: backend error" >&2; exit 1; fi
             [ -f "$f" ] || missing "$a1"; cp "$f" "$a2" ;;
        esac ;;
      *) case "$a2" in *"\${STUB_FAIL_UPLOAD:-@@none@@}"*) echo "ERROR: stub upload failure" >&2; exit 1 ;; esac
         case "$a2" in */state.tar.gz) if [ -f "$STUB_DIR/grandchild.pid" ]; then
           if kill -0 "$(cat "$STUB_DIR/grandchild.pid")" 2>/dev/null; then echo "GRANDCHILD alive-at-upload" >> "$STUB_LOG"; else echo "GRANDCHILD gone-at-upload" >> "$STUB_LOG"; fi; fi ;; esac
         f="$(obj "$a2")"
         if [ -n "$match" ] && [ "$match" != "$(gen_of "$f")" ]; then precond; fi
         mkdir -p "$(dirname "$f")"; cp "$a1" "$f.tmp"; mv "$f.tmp" "$f"; g="$(next_gen)"; echo "$g" > "$f.gen"
         case "$f" in */state.tar.gz) cp "$f" "$f.hist-$g"
           if [ -n "\${STUB_RENEW_AFTER_UPLOAD:-}" ]; then echo "$(next_gen)" > "$R/testbucket/recorder/lease.gen"; fi   # a renewal: same body, new generation
           if [ -n "\${STUB_STEAL_AFTER_UPLOAD:-}" ]; then   # another instance takes the lease right after the final upload
             printf 'holder=intruder
expires=%s
' "$(( $(date +%s) + 3600 ))" > "$R/testbucket/recorder/lease"; echo 99999 > "$R/testbucket/recorder/lease.gen"
           fi ;; esac ;;
    esac ;;
  *) echo "stub gcloud: unsupported subcommand $sub" >&2; exit 2 ;;
esac
`.replaceAll('\\${', '${');

const NODE = String.raw`#!/bin/sh
# stub node: logs argv and the environment it was given, then behaves as STUB_NODE_* say.
S="$STUB_DIR"
echo "node $*" >> "$STUB_LOG"
{ echo "args=$*"; echo "LKB_TRANSCRIPT_QA=\${LKB_TRANSCRIPT_QA-<unset>}"; echo "WEBINAR_VISION_MODEL=\${WEBINAR_VISION_MODEL-<unset>}"
  echo "GEMINI_STT_MODEL=\${GEMINI_STT_MODEL-<unset>}"; echo "VNC_PASSWORD=\${VNC_PASSWORD-<unset>}"; } >> "$S/node-env.log"
case "$*" in
  *setup.mjs*)
    m=no; [ -e "$LKB_BOT_PROFILE_DIR/marker.txt" ] && m=yes; p=no; [ -e "$LKB_RELEASE_DIR/live-proof.json" ] && p=yes
    echo "DOCTOR marker=$m live-proof=$p" >> "$STUB_LOG"
    if [ -n "\${STUB_DOCTOR_STEAL_LEASE:-}" ]; then   # another instance takes the lease while the doctor gate runs
      printf 'holder=intruder
expires=%s
' "$(( $(date +%s) + 3600 ))" > "$STUB_BUCKET_DIR/testbucket/recorder/lease"; echo 99999 > "$STUB_BUCKET_DIR/testbucket/recorder/lease.gen"
    fi
    echo "\${STUB_DOCTOR_OUT:-DOCTOR OK}"; exit "\${STUB_DOCTOR_RC:-0}" ;;
esac
n=$(cat "$S/ticks" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$S/ticks"
now() { date +%s%N | cut -c1-13; }
echo "START $n $(now)" >> "$S/ticks.log"
if ! mkdir "$S/running" 2>/dev/null; then echo "OVERLAP at tick $n" >> "$STUB_LOG"; fi
SP=""
mode="\${STUB_NODE_MODE:-exit}"
if [ "$mode" = ignore-term ]; then
  trap 'echo "node ignoring TERM" >> "$STUB_LOG"' TERM
else
  trap 'echo "node got TERM" >> "$STUB_LOG"; if [ -n "\${STUB_STEAL_ON_TERM:-}" ]; then printf "holder=intruder
expires=%s
" "$(( $(date +%s) + 3600 ))" > "$STUB_BUCKET_DIR/testbucket/recorder/lease"; echo 99999 > "$STUB_BUCKET_DIR/testbucket/recorder/lease.gen"; fi; if [ -n "\${STUB_HANG_ON_TERM:-}" ]; then : > "$S/hang-gcloud"; fi; [ -n "$SP" ] && kill "$SP" 2>/dev/null; rmdir "$S/running" 2>/dev/null; exit 143' TERM
fi
if [ -n "\${STUB_STANDING_HANG:-}" ]; then case "$*" in *standing-tick.ts*) sleep 30 & SP=$!; wait "$SP" ;; esac; fi
: > "$S/ready"
if [ -n "\${STUB_GRANDCHILD:-}" ]; then   # a process the pipeline starts (as Chrome is started) that ignores SIGTERM
  sh -c 'trap "" TERM; while :; do sleep 1; done' &
  echo $! > "$S/grandchild.pid"
fi
if [ -n "\${STUB_TOUCH_LOCKS:-}" ]; then
  : > "$LKB_RELEASE_DIR/poller.lock"; : > "$LKB_BOT_PROFILE_DIR/.lkb-tab-capture.lock"; : > "$LKB_BOT_PROFILE_DIR/.lkb-recovery.lock"
fi
if [ -n "\${STUB_TICK_WRITE:-}" ]; then
  mkdir -p "$LKB_RECORD_DIR"; printf 'video%s' "$n" > "$LKB_RECORD_DIR/rec-$n.webm"; : > "$LKB_RECORD_DIR/empty-$n.webm"
fi
if [ -n "\${STUB_WRITE_ZERO_ONLY:-}" ]; then mkdir -p "$LKB_RECORD_DIR"; : > "$LKB_RECORD_DIR/zero.webm"; fi
if [ -n "\${STUB_WRITE_WEBM:-}" ]; then
  mkdir -p "$LKB_RECORD_DIR"; printf 'recorded-bytes' > "$LKB_RECORD_DIR/meeting.webm"; : > "$LKB_RECORD_DIR/zero.webm"
fi
rc="\${STUB_NODE_RC:-0}"
for t in \${STUB_FAIL_TICKS:-}; do [ "$t" = "$n" ] && rc=3; done
case "$mode" in
  hang) i=0; while [ "$i" -lt 150 ]; do i=$((i+1)); sleep 0.2 & SP=$!; wait "$SP"; done ;;
  ignore-term) i=0; while [ "$i" -lt 100 ]; do i=$((i+1)); sleep 0.2; done ;;
  *) if [ -n "\${STUB_NODE_SLEEP:-}" ]; then sleep "$STUB_NODE_SLEEP" & SP=$!; wait "$SP"; fi ;;
esac
echo "node end rc=$rc" >> "$STUB_LOG"; echo "END $n $(now)" >> "$S/ticks.log"
rmdir "$S/running" 2>/dev/null
exit "$rc"
`.replaceAll('\\${', '${');

const TAR_STUB = String.raw`#!/bin/sh
case " $* " in *" -czf "*)
  if [ -n "\${STUB_TAR_FAIL:-}" ]; then echo "tar: stub failure" >&2; exit 2; fi
  if [ -n "\${STUB_TAR_EXIT1:-}" ]; then "$REAL_TAR" "$@"; echo "tar: stub: a file changed as we read it" >&2; exit 1; fi
  if [ -n "\${STUB_TAR_CORRUPT:-}" ]; then "$REAL_TAR" "$@"; printf 'this is not a gzip archive' > "$2"; exit 0; fi ;; esac
exec "$REAL_TAR" "$@"
`.replaceAll('\\${', '${');
const CP_STUB = String.raw`#!/bin/sh
if [ -n "\${STUB_CP_FAIL:-}" ] && [ "$1" = "-a" ]; then echo "cp: stub failure (no space left on device)" >&2; exit 1; fi
exec "$REAL_CP" "$@"
`.replaceAll('\\${', '${');
const FIND_STUB = String.raw`#!/bin/sh
case " $* " in *" -mindepth "*) if [ -n "\${STUB_FIND_FAIL:-}" ]; then echo "find: stub failure" >&2; exit 1; fi ;; esac
exec "$REAL_FIND" "$@"
`.replaceAll('\\${', '${');

const QUIET = (name, body = 'exit 0') => `#!/bin/sh\n${body}\n`;

// ---- ustar helpers (so hostile archives need no symlink support from the host) ---------------------------------------
const oct = (n, w) => n.toString(8).padStart(w, '0');
function member({name, type = '0', content = Buffer.alloc(0), linkname = '', mode = 0o644}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100); h.write(oct(mode, 7) + '\0', 100); h.write(oct(0, 7) + '\0', 108); h.write(oct(0, 7) + '\0', 116);
  h.write(oct(content.length, 11) + '\0', 124); h.write(oct(0, 11) + '\0', 136); h.fill(0x20, 148, 156); h.write(type, 156);
  h.write(linkname, 157, 100); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(oct(sum, 6) + '\0 ', 148);
  const pad = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([h, content, pad]);
}
const makeTgz = (members) => gzipSync(Buffer.concat([...members.map(member), Buffer.alloc(1024)]));
function readTgz(buf) {
  const t = gunzipSync(buf), out = [];
  let off = 0, longName = null;
  while (off + 512 <= t.length && t[off] !== 0) {
    const h = t.subarray(off, off + 512);
    const str = (a, l) => { const s = h.subarray(a, a + l); const z = s.indexOf(0); return s.subarray(0, z < 0 ? l : z).toString('utf8'); };
    const size = parseInt(str(124, 12).trim() || '0', 8), type = str(156, 1) || '0';
    let name = str(0, 100); const prefix = str(345, 155); if (prefix) name = prefix + '/' + name;
    const content = t.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = content.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (longName) { name = longName; longName = null; }
    out.push({name, type, content: Buffer.from(content), linkname: str(157, 100)});
  }
  return out;
}

// ---- the world one test runs in ---------------------------------------------------------------------------------------
function world(extraStubs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'b4state-'));
  const w = {dir};
  for (const d of ['bin', 'bucket/' + BUCKET + '/' + PFX, 'app', 'prof/bot-profile', 'rel/webinar-release', 'rec', 'tmp', 'xdg', 'stub', 'outside']) mkdirSync(join(dir, d), {recursive: true});
  const put = (name, text) => { const p = join(dir, 'bin', name); writeFileSync(p, text); chmodSync(p, 0o755); };
  put('gcloud', GCLOUD); put('node', NODE);
  put('pulseaudio', QUIET()); put('Xvfb', QUIET()); put('xdpyinfo', QUIET());
  put('pactl', QUIET('pactl', 'case "$1 $2 $3" in "list short sinks") echo "0 botsink" ;; esac; exit 0'));
  for (const [n, t] of Object.entries(extraStubs)) put(n, t);
  w.posix = (...p) => posix(join(dir, ...p));
  w.bucketFile = (key) => join(dir, 'bucket', BUCKET, PFX, key);
  w.seed = (key, buf, gen = 5) => { const f = w.bucketFile(key); mkdirSync(dirname(f), {recursive: true}); writeFileSync(f, buf); writeFileSync(f + '.gen', String(gen)); };
  w.log = () => existsSync(join(dir, 'stub.log')) ? readFileSync(join(dir, 'stub.log'), 'utf8').split('\n').filter(Boolean) : [];
  w.nodeEnv = () => existsSync(join(dir, 'stub/node-env.log')) ? readFileSync(join(dir, 'stub/node-env.log'), 'utf8') : '';
  w.profile = (f) => join(dir, 'prof/bot-profile', f);
  w.release = (f) => join(dir, 'rel/webinar-release', f);
  w.env = (extra = {}) => {
    const e = {...process.env};
    for (const k of Object.keys(e)) if (/^(LKB_|BOT_|STUB_|VNC_|WEBINAR_|GEMINI_|MONGO|GOOGLE_WORKSPACE_)/.test(k)) delete e[k];
    // D-273: a stub exported gws sign-in, so calendar runs with a bucket pass the start-up check; the D-273 test removes it.
    if (!existsSync(join(dir, 'gws-creds.json'))) writeFileSync(join(dir, 'gws-creds.json'), '{"type":"authorized_user"}');
    return {...e, ...SETTINGS, GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE: w.posix('gws-creds.json'), PATH: join(dir, 'bin') + delimiter + (process.env.PATH ?? ''), TMPDIR: w.posix('tmp'), XDG_RUNTIME_DIR: w.posix('xdg'),
      LKB_APP_DIR: w.posix('app'), LKB_BOT_PROFILE_DIR: w.posix('prof/bot-profile'), LKB_RELEASE_DIR: w.posix('rel/webinar-release'),
      LKB_RECORD_DIR: w.posix('rec'), LKB_STATE_PREFIX: PFX, LKB_SNAPSHOT_INTERVAL_S: '60', LKB_LEASE_RENEW_S: '30', LKB_STOP_WAIT_S: '3',
      STUB_LOG: w.posix('stub.log'), STUB_DIR: w.posix('stub'), STUB_BUCKET_DIR: w.posix('bucket'), ...extra};
  };
  w.bucketEnv = (extra = {}) => w.env({LKB_STATE_BUCKET: BUCKET, ...extra});
  w.run = (env, timeout = 60000) => {
    const r = spawnSync(SH, [posix(ENTRY)], {env, encoding: 'utf8', timeout});
    return {status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), signal: r.signal};
  };
  w.runAsync = (env) => new Promise((resolve) => {
    const c = spawn(SH, [posix(ENTRY)], {env}); let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('close', (status) => resolve({status, out}));
  });
  // Starts the entrypoint, waits for the pipeline stub to signal readiness, sends SIGTERM (optionally twice), reports exit status and delay.
  w.runWithTerm = (env, {second = false, pre = '0.3', timeout = 90000, waitEnds = 0} = {}) => {
    const drv = join(dir, 'driver.sh');
    writeFileSync(drv, `#!/bin/sh
sh "$1" >"$OUTFILE" 2>&1 &
EP=$!
i=0; while [ ! -e "$READY" ] && [ "$i" -lt 300 ]; do sleep 0.1; i=$((i+1)); done
sleep "$PRE"
if [ "\${WAITENDS:-0}" -gt 0 ]; then   # wait for N finished node runs (a loaded machine runs fewer ticks in a fixed time)
  i=0; while [ "$(grep -c '^node end rc=' "$STUB_LOG" 2>/dev/null || true)" -lt "$WAITENDS" ] && [ "$i" -lt 900 ]; do sleep 0.1; i=$((i+1)); done
fi
t0=$(date +%s%N); kill -TERM "$EP"
if [ -n "\${SECOND:-}" ]; then sleep 0.3; kill -TERM "$EP" 2>/dev/null; fi
rc=0; wait "$EP" || rc=$?
t1=$(date +%s%N)
echo "$rc" > "$RCFILE"; echo $(( (t1 - t0) / 1000000 )) > "$MSFILE"
`);
    const e = {...env, OUTFILE: w.posix('driver.out'), READY: w.posix('stub/ready'), PRE: pre, WAITENDS: String(waitEnds), RCFILE: w.posix('driver.rc'), MSFILE: w.posix('driver.ms'), ...(second ? {SECOND: '1'} : {})};
    const r = spawnSync(SH, [posix(drv), posix(ENTRY)], {env: e, encoding: 'utf8', timeout});
    const rd = (f) => existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '';
    return {driverStatus: r.status, status: Number(rd('driver.rc').trim()), ms: Number(rd('driver.ms').trim()), out: rd('driver.out')};
  };
  w.cleanup = () => { try { rmSync(dir, {recursive: true, force: true, maxRetries: 3}); } catch {} };
  return w;
}
const seedLocal = (w) => {
  writeFileSync(w.profile('marker.txt'), 'local-profile-marker');
  writeFileSync(w.release('local.json'), '{"local":true}');
};
const noPublicOrIam = (lines) => {
  const bad = lines.filter((l) => /\b(acl|iam)\b|--canned-acl|--predefined-acl|allUsers|allAuthenticatedUsers|-a (public|private)/i.test(l));
  assert.deepEqual(bad, [], 'a stub call sets an ACL, a public object or IAM');
};
// plan A4: the settings the start-up check asks for, as harmless stubs; the A4 test removes them one at a time.
const SETTINGS = {MONGODB_URL: 'mongodb://stub.invalid:27017', MONGODB_DB: 'lkb_work_test', MONGO_WORK_DB: 'lkb_work_test', GEMINI_API_KEY: 'stub-gemini-key', OLLAMA_API_KEY: 'stub-ollama-key',
  LKB_API_URL: 'http://stub.invalid', LKB_API_KEY: 'stub-api-key', LKB_TENANT_ID: 'toc', LKB_CALENDAR_WORKER_HOST_ID: 'kb-bot-1', LKB_CAPTURE_SLOTS: 'career-a',
  LKB_ALLOW_NO_BUCKET: '1'};
const nodeCalls = (w) => w.log().filter((l) => /^node (scripts|--import)/.test(l));
const calls = (w, re) => w.log().filter((l) => l.startsWith('gcloud ') && re.test(l));
const stateUploads = (w) => calls(w, /^gcloud storage cp \S+ gs:\/\/testbucket\/recorder\/state\.tar\.gz/);
const stateDownloads = (w) => calls(w, /^gcloud storage cp gs:\/\/testbucket\/recorder\/state\.tar\.gz (?!gs:)/);
const statePrevCopies = (w) => calls(w, /^gcloud storage cp gs:\/\/testbucket\/recorder\/state\.tar\.gz gs:\/\/testbucket\/recorder\/state\.prev\.tar\.gz/);
const histories = (w) => readdirSync(join(w.dir, 'bucket', BUCKET, PFX)).filter((n) => n.startsWith('state.tar.gz.hist-'))
  .sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1])).map((n) => readTgz(readFileSync(join(w.dir, 'bucket', BUCKET, PFX, n))));
const names = (members) => members.map((m) => m.name.replace(/\/$/, '')).sort();
const sleepSecs = (s) => spawnSync(SH, ['-c', `sleep ${s}`]);

const stateTar = (extra = []) => makeTgz([
  {name: 'bot-profile/', type: '5', mode: 0o700},
  {name: 'bot-profile/marker.txt', content: Buffer.from('marker-from-bucket')},
  {name: 'bot-profile/Default/', type: '5', mode: 0o700},
  {name: 'bot-profile/Default/Cookies', content: Buffer.from([0, 1, 2, 255, 254, 10, 13, 0])},
  {name: 'bot-profile/.lkb-recovery.lock', content: Buffer.from('needs inspection')},
  {name: 'bot-profile/.lkb-tab-capture.lock', content: Buffer.from('999')},
  {name: 'bot-profile/SingletonSocket', type: '2', linkname: '/tmp/.org.chromium.Chromium.abc/SingletonSocket'},
  {name: 'webinar-release/', type: '5', mode: 0o700},
  {name: 'webinar-release/live-proof.json', content: Buffer.from('{"status":"passed"}')},
  {name: 'webinar-release/poller.lock', content: Buffer.from('4242')},
  ...extra]);

// =========================================================================================================================
test('B4-C1 restore: the bucket tar is extracted before the doctor gate; bytes match; the sequence is otherwise the old one', T, () => {
  const w = world();
  try {
    w.seed('state.tar.gz', stateTar());
    const r = w.run(w.bucketEnv());
    assert.equal(r.status, 0, r.out);
    const log = w.log();
    const iDown = log.findIndex((l) => l.startsWith('gcloud storage cp gs://testbucket/recorder/state.tar.gz')), iDoc = log.findIndex((l) => l.includes('setup.mjs'));
    assert.ok(iDown >= 0 && iDown < iDoc, 'restore must come before the doctor gate');
    assert.ok(log.includes('DOCTOR marker=yes live-proof=yes'), 'the doctor must already see the restored files');
    assert.ok(iDoc < log.findIndex((l) => l.includes('run-pipeline.mjs')), 'doctor gate before the pipeline');
    assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'marker-from-bucket');
    assert.deepEqual([...readFileSync(w.profile('Default/Cookies'))], [0, 1, 2, 255, 254, 10, 13, 0]);
    assert.equal(readFileSync(w.release('live-proof.json'), 'utf8'), '{"status":"passed"}');
    assert.equal(existsSync(w.profile('SingletonSocket')), false, 'Chrome Singleton* files are host-bound and never restored');
    noPublicOrIam(log);
  } finally { w.cleanup(); }
});

test('B4-C1(a)/B4-I3 no bucket variable: no stub bucket command is called and the pipeline is exec-ed as before', T, () => {
  const w = world();
  try {
    const r = w.run(w.env({STUB_NODE_RC: '4'}));
    assert.equal(r.status, 4, r.out);
    assert.equal(calls(w, /.*/).length, 0, 'no gcloud call at all');
    const lines = nodeCalls(w);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /setup\.mjs --doctor/);
    assert.equal(lines[1], 'node scripts/webinar/run-pipeline.mjs --run --watch');
  } finally { w.cleanup(); }
});

test('B4-C1(b) bucket set, no object: first boot starts with whatever state is local and says so', T, () => {
  const w = world();
  try {
    seedLocal(w);
    const r = w.run(w.bucketEnv());
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /first boot/);
    assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'local-profile-marker');
    assert.ok(w.log().some((l) => l.includes('run-pipeline.mjs')));
  } finally { w.cleanup(); }
});

test('B4-C1(c) a truncated tar, or an unreadable bucket object: exit non-zero, local state untouched, pipeline never started', T, () => {
  for (const mode of ['truncated', 'unreadable']) {
    const w = world();
    try {
      seedLocal(w);
      const tgz = stateTar();
      if (mode === 'truncated') w.seed('state.tar.gz', tgz.subarray(0, Math.floor(tgz.length / 2)));
      else w.seed('state.tar.gz', tgz);
      const r = w.run(w.bucketEnv(mode === 'unreadable' ? {STUB_FAIL_DOWNLOAD: '1'} : {}));
      assert.notEqual(r.status, 0, `${mode}: ${r.out}`);
      assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'local-profile-marker', `${mode}: local state must be untouched`);
      assert.equal(readFileSync(w.release('local.json'), 'utf8'), '{"local":true}');
      assert.ok(!w.log().some((l) => l.includes('run-pipeline.mjs') || l.includes('setup.mjs')), `${mode}: nothing may run`);
      assert.equal(stateUploads(w).length, 0, `${mode}: a failed restore must not overwrite the bucket object`);
    } finally { w.cleanup(); }
  }
});

test('B4-C1(d) a tar with a ../ member, an absolute member, an outside symlink or a member outside both trees is refused; nothing is written outside', T, () => {
  const attacks = {
    parent: [{name: 'bot-profile/../../escape.txt', content: Buffer.from('x')}],
    absolute: [{name: '/tmp/b4-abs-escape.txt', content: Buffer.from('x')}],
    symlinkOut: [{name: 'bot-profile/evil', type: '2', linkname: '../../outside'}],
    symlinkAbs: [{name: 'webinar-release/evil', type: '2', linkname: '/etc'}],
    hardlinkOut: [{name: 'bot-profile/hard', type: '1', linkname: '../outside/target'}],
    outsideTrees: [{name: 'other/dir/file.txt', content: Buffer.from('x')}],
  };
  for (const [label, members] of Object.entries(attacks)) {
    const w = world();
    try {
      seedLocal(w);
      w.seed('state.tar.gz', stateTar(members));
      const r = w.run(w.bucketEnv());
      assert.notEqual(r.status, 0, `${label}: ${r.out}`);
      assert.match(r.out, /refused/i, label);
      assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'local-profile-marker', `${label}: local state must be untouched`);
      for (const p of [join(w.dir, 'escape.txt'), join(w.dir, 'prof', 'escape.txt'), join(w.dir, 'outside', 'target'), '/tmp/b4-abs-escape.txt', join(w.dir, 'prof/bot-profile/evil'), join(w.release('evil'))])
        assert.equal(existsSync(p), false, `${label}: ${p} must not exist`);
      assert.ok(!w.log().some((l) => l.includes('run-pipeline.mjs')), `${label}: pipeline must not start`);
    } finally { w.cleanup(); }
  }
});

test('B4-C2 locks: poller.lock and .lkb-tab-capture.lock are gone after restore; .lkb-recovery.lock stays; a snapshot drops the first two and keeps the third', T, () => {
  const w = world();
  try {
    w.seed('state.tar.gz', stateTar());
    const r = w.run(w.bucketEnv({STUB_TOUCH_LOCKS: '1'}));   // the pipeline stub (re)creates all three locks, as the real one does
    assert.equal(r.status, 0, r.out);
    const log = w.log();
    assert.ok(log.some((l) => l === 'DOCTOR marker=yes live-proof=yes'));
    const final = histories(w).at(-1), n = names(final);
    assert.ok(n.includes('bot-profile/.lkb-recovery.lock'), 'the snapshot keeps .lkb-recovery.lock');
    assert.ok(!n.some((x) => x.endsWith('poller.lock')) && !n.some((x) => x.endsWith('.lkb-tab-capture.lock')), `locks must not be in the snapshot: ${n}`);
    // restore alone (pipeline exits at once and leaves no locks): the locks the tar carried are absent, the recovery lock is in place
    const w2 = world();
    try {
      w2.seed('state.tar.gz', stateTar());
      assert.equal(w2.run(w2.bucketEnv()).status, 0);
      assert.equal(existsSync(w2.release('poller.lock')), false);
      assert.equal(existsSync(w2.profile('.lkb-tab-capture.lock')), false);
      assert.equal(readFileSync(w2.profile('.lkb-recovery.lock'), 'utf8'), 'needs inspection');
    } finally { w2.cleanup(); }
  } finally { w.cleanup(); }
});

test('B4-C3 lease: an unexpired lease of another holder blocks restore and pipeline, is never overwritten, and exits non-zero', T, () => {
  const w = world();
  try {
    seedLocal(w);
    const body = `holder=someone-else\nexpires=${Math.floor(Date.now() / 1000) + 3600}\n`;
    w.seed('lease', Buffer.from(body), 7); w.seed('state.tar.gz', stateTar());
    const r = w.run(w.bucketEnv());
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /lease is held by someone-else/);
    assert.equal(readFileSync(w.bucketFile('lease'), 'utf8'), body, 'the other holder\'s lease must not change');
    assert.equal(stateDownloads(w).length, 0, 'no restore');
    assert.equal(nodeCalls(w).length, 0, 'no doctor, no pipeline');
    assert.equal(calls(w, /storage (cp \S+ gs:\/\/\S*lease|rm)/).length, 0, 'no write to the lease');
    assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'local-profile-marker');
  } finally { w.cleanup(); }
});

test('B4-C3 lease: an expired lease is taken over (replace only if unchanged), renewed while the pipeline runs, and deleted on clean shutdown', T, () => {
  const w = world();
  try {
    w.seed('lease', Buffer.from('holder=dead-instance\nexpires=100\n'), 7);
    const r = w.run(w.bucketEnv({LKB_LEASE_RENEW_S: '1', LKB_LEASE_TTL_S: '30', STUB_NODE_SLEEP: '9'}));
    assert.equal(r.status, 0, r.out);
    const writes = calls(w, /^gcloud storage cp \S+ gs:\/\/testbucket\/recorder\/lease /);
    assert.match(writes[0], /--if-generation-match=7$/, 'takeover is conditional on the generation that was read');
    assert.ok(writes.length >= 3, `taken once and renewed at least twice, got ${writes.length}`);
    assert.ok(writes.slice(1).every((l) => /--if-generation-match=\d+$/.test(l) && !/match=0$/.test(l)), 'every renewal is conditional too');
    assert.equal(existsSync(w.bucketFile('lease')), false, 'a clean shutdown deletes the lease it holds');
    assert.ok(calls(w, /^gcloud storage rm gs:\/\/testbucket\/recorder\/lease --if-generation-match=\d+/).length === 1);
  } finally { w.cleanup(); }
});

test('B4-C3(d) two entrypoints started together against one bucket (barrier at the first lease read): exactly one proceeds', T, async () => {
  const w = world();
  try {
    const env = w.bucketEnv({STUB_BARRIER: '2', STUB_NODE_SLEEP: '4'});
    const [a, b] = await Promise.all([w.runAsync(env), w.runAsync(env)]);
    const codes = [a.status, b.status].sort();
    assert.deepEqual(codes, [0, 75], `${a.out}\n---\n${b.out}`);
    assert.equal(w.log().filter((l) => l.includes('run-pipeline.mjs')).length, 1, 'only one pipeline');
    assert.equal(stateDownloads(w).length, 1, 'only one restore attempt');
    assert.equal(calls(w, /recorder\/lease --if-generation-match=0$/).length, 2, 'both tried create-if-absent');
  } finally { w.cleanup(); }
});

test('B4-C3(e) a lost lease stops the pipeline and nothing more is uploaded (no snapshot, no recording copy)', T, async () => {
  const w = world();
  try {
    const env = w.bucketEnv({LKB_LEASE_RENEW_S: '1', LKB_SNAPSHOT_INTERVAL_S: '2', LKB_LEASE_TTL_S: '30', STUB_NODE_MODE: 'hang', STUB_WRITE_WEBM: '1'});
    const p = w.runAsync(env);
    for (let i = 0; i < 100 && !existsSync(join(w.dir, 'stub/ready')); i++) await sleep(100);
    // another instance replaces the lease (new generation, other holder)
    writeFileSync(w.bucketFile('lease'), `holder=intruder\nexpires=${Math.floor(Date.now() / 1000) + 3600}\n`);
    writeFileSync(w.bucketFile('lease') + '.gen', '99999');
    const r = await p;
    assert.equal(r.status, 75, r.out);
    assert.ok(w.log().includes('node got TERM'), 'the pipeline was stopped');
    assert.equal(stateUploads(w).length, 0, 'no snapshot upload at all, neither periodic nor final');
    assert.equal(calls(w, /recordings\//).length, 0, 'no recording copy');
    assert.match(readFileSync(w.bucketFile('lease'), 'utf8'), /holder=intruder/, 'the other holder\'s lease is left alone');
    assert.match(r.out, /lease lost/);
  } finally { w.cleanup(); }
});

test('B4-C4 periodic snapshots: at least two while the pipeline runs, each a complete tar of exactly the profile and release trees', T, () => {
  const w = world();
  try {
    writeFileSync(w.profile('marker.txt'), 'm'); mkdirSync(w.profile('Default'), {recursive: true}); writeFileSync(w.profile('Default/Cookies'), 'c');
    writeFileSync(w.release('live-proof.json'), '{}'); writeFileSync(w.release('state.json'), '{"a":1}');
    const r = w.run(w.bucketEnv({LKB_SNAPSHOT_INTERVAL_S: '1', STUB_NODE_SLEEP: '9', LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 0, r.out);
    const tars = histories(w);
    assert.ok(tars.length >= 3, `two periodic + one final expected, got ${tars.length}`);
    const expect = ['bot-profile', 'bot-profile/Default', 'bot-profile/Default/Cookies', 'bot-profile/marker.txt', 'webinar-release', 'webinar-release/live-proof.json', 'webinar-release/state.json'];
    for (const t of tars) assert.deepEqual(names(t), expect);
    assert.equal(tars[0].find((m) => m.name === 'bot-profile/Default/Cookies').content.toString(), 'c');
    noPublicOrIam(w.log());
  } finally { w.cleanup(); }
});

test('B4-C4 a failing upload leaves the previous object byte-identical and does not stop the pipeline', T, () => {
  const w = world();
  try {
    const previous = stateTar();
    w.seed('state.tar.gz', previous);
    const r = w.run(w.bucketEnv({LKB_SNAPSHOT_INTERVAL_S: '1', STUB_NODE_SLEEP: '3', STUB_FAIL_UPLOAD: 'state.tar.gz', LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 0, 'the pipeline status is the exit status: ' + r.out);
    assert.ok(w.log().includes('node end rc=0'), 'the pipeline ran to its end');
    assert.ok(stateUploads(w).length >= 2, 'uploads were attempted');
    assert.ok(readFileSync(w.bucketFile('state.tar.gz')).equals(previous), 'the previous bucket object is byte-identical');
    assert.match(r.out, /upload failed/);
  } finally { w.cleanup(); }
});

test('B4-C4 a failed tar creation uploads nothing', T, () => {
  const realTar = spawnSync(SH, ['-c', 'command -v tar'], {encoding: 'utf8'}).stdout.trim();
  const w = world({tar: TAR_STUB});
  try {
    const previous = stateTar();
    w.seed('state.tar.gz', previous);
    const r = w.run(w.bucketEnv({LKB_SNAPSHOT_INTERVAL_S: '1', STUB_NODE_SLEEP: '3', STUB_TAR_FAIL: '1', REAL_TAR: realTar, LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 0, r.out);
    assert.equal(stateUploads(w).length, 0, 'no upload when tar fails');
    assert.ok(readFileSync(w.bucketFile('state.tar.gz')).equals(previous));
    assert.match(r.out, /tar failed/);
  } finally { w.cleanup(); }
});

test('B4-C5 SIGTERM: forwarded to the pipeline, one final snapshot after it exits, lease released, exit within the bound; a second SIGTERM adds nothing', T, () => {
  const w = world();
  try {
    writeFileSync(w.profile('marker.txt'), 'm');
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', LKB_LEASE_TTL_S: '60'}), {second: true});
    assert.equal(r.status, 143, r.out);
    assert.ok(r.ms < 8000, `exit took ${r.ms} ms`);
    const log = w.log();
    const iTerm = log.indexOf('node got TERM');
    assert.ok(iTerm >= 0, 'the pipeline got SIGTERM');
    const afterUploads = log.slice(iTerm).filter((l) => /^gcloud storage cp \S+ gs:\/\/testbucket\/recorder\/state\.tar\.gz/.test(l));
    assert.equal(afterUploads.length, 1, 'exactly one final snapshot, taken after the pipeline exited');
    assert.equal(existsSync(w.bucketFile('lease')), false, 'lease released');
    assert.ok(names(histories(w).at(-1)).includes('bot-profile/marker.txt'));
  } finally { w.cleanup(); }
});

test('B4-C5 a pipeline that ignores SIGTERM is killed after the bound; the final snapshot IS taken and the lease is released', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'ignore-term', LKB_STOP_WAIT_S: '2', LKB_LEASE_TTL_S: '60'}));
    assert.ok(r.status !== 0, `${r.status}: ${r.out}`);
    assert.ok(r.ms >= 1800 && r.ms < 10000, `exit took ${r.ms} ms (bound is 2 s)`);
    assert.ok(w.log().includes('node ignoring TERM'));
    assert.match(r.out, /ignored SIGTERM/);
    assert.equal(stateUploads(w).length, 1, 'one final snapshot after the forced kill');
    assert.equal(existsSync(w.bucketFile('lease')), false, 'lease released');
  } finally { w.cleanup(); }
});

test('B4-C6 record-once: doctor gate, ONE record command (never run-pipeline), non-empty .webm copied, final snapshot, lease released, record exit status', T, () => {
  const w = world();
  try {
    const r = w.run(w.bucketEnv({BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://meet.example.com/abc-defg', LKB_RECORD_UNTIL: '18:30',
      LKB_RECORD_ARGS: '--title Standup --transcribe', STUB_WRITE_WEBM: '1', STUB_NODE_RC: '7', LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 7, r.out);
    const nodes = nodeCalls(w);
    assert.equal(nodes.length, 2, nodes.join('\n'));
    assert.match(nodes[0], /setup\.mjs --doctor/);
    assert.equal(nodes[1], 'node --import tsx packages/meeting-bot/src/cli.ts record https://meet.example.com/abc-defg --until 18:30 --title Standup --transcribe');
    assert.ok(!w.log().some((l) => l.includes('run-pipeline.mjs')));
    assert.equal(readFileSync(w.bucketFile('recordings/meeting.webm'), 'utf8'), 'recorded-bytes');
    assert.equal(existsSync(w.bucketFile('recordings/zero.webm')), false, 'a zero-byte recording is skipped');
    assert.match(r.out, /skipping empty recording/);
    const log = w.log(), iEnd = log.indexOf('node end rc=7');
    const iCopy = log.findIndex((l) => l.includes('recordings/meeting.webm')), iSnap = log.findIndex((l, i) => i > iEnd && /state\.tar\.gz/.test(l)), iRm = log.findIndex((l) => l.startsWith('gcloud storage rm'));
    assert.ok(iEnd < iCopy && iCopy < iSnap && iSnap < iRm, `order: record end, copy, final snapshot, lease release (${[iEnd, iCopy, iSnap, iRm]})`);
    assert.equal(existsSync(w.bucketFile('lease')), false);
    noPublicOrIam(log);
    // without a bucket: exec, status passes through
    const w2 = world();
    try {
      const r2 = w2.run(w2.env({BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://x.example/y', LKB_RECORD_UNTIL: '10:00', STUB_NODE_RC: '9'}));
      assert.equal(r2.status, 9);
      assert.equal(calls(w2, /.*/).length, 0);
      // review A3: with no bucket an empty record-once is failed too (D-257), still without any bucket command
      const r2b = w2.run(w2.env({BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://x.example/y', LKB_RECORD_UNTIL: '10:00'}));
      assert.equal(r2b.status, 73, r2b.out); assert.match(r2b.out, /nothing was recorded; exiting 73/);
      assert.equal(calls(w2, /.*/).length, 0);
      const r2c = w2.run(w2.env({BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://x.example/y', LKB_RECORD_UNTIL: '10:00', STUB_WRITE_WEBM: '1'}));
      assert.equal(r2c.status, 0, r2c.out); assert.equal(calls(w2, /.*/).length, 0);
    } finally { w2.cleanup(); }
    // missing variables: refuses before touching anything
    const w3 = world();
    try {
      const r3 = w3.run(w3.bucketEnv({BOT_MODE: 'record-once'}));
      assert.notEqual(r3.status, 0); assert.match(r3.out, /LKB_RECORD_URL/); assert.equal(w3.log().length, 0);
    } finally { w3.cleanup(); }
  } finally { w.cleanup(); }
});

test('B4-C7 attendance loop: one tick per interval, never --watch, ticks never overlap, a failing tick is logged and the loop goes on, recordings copied once each, SIGTERM stops it', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_ATTENDANCE_INTERVAL_S: '1', STUB_NODE_SLEEP: '1', STUB_FAIL_TICKS: '2',
      STUB_TICK_WRITE: '1', LKB_LEASE_TTL_S: '60'}), {pre: '0.5', waitEnds: 3, timeout: 150000});
    assert.ok(r.status === 0 || r.status === 143, `exit ${r.status}: ${r.out}`);
    assert.ok(r.ms < 14000, `stopped within the bound: ${r.ms} ms`);
    const log = w.log();
    const ticks = nodeCalls(w).filter((l) => l.includes('run-pipeline.mjs'));
    assert.ok(ticks.length >= 3, `expected 3+ ticks, got ${ticks.length}`);
    for (const t of ticks) assert.equal(t, 'node scripts/webinar/run-pipeline.mjs --run --calendar-attendance-account bot@example.org');
    assert.ok(!log.some((l) => /--watch/.test(l)), 'never --watch');
    assert.ok(!log.some((l) => l.startsWith('OVERLAP')), 'ticks never overlap');
    assert.match(r.out, /tick failed \(exit 3\)/, 'the failing tick is logged with its exit code');
    // D-265 W4 deploy script reads these: a start marker before each tick, mirrored by the finish line
    const marks = r.out.split(/\r?\n/).filter((l) => /^\[bot-state\] attendance tick (started|finished \(exit \d+\))$/.test(l));
    assert.ok(marks.length >= 6, `three ticks, each with both markers: ${marks.join(' | ')}`);
    assert.ok(marks.every((l, k) => (k % 2 === 0) === (l === '[bot-state] attendance tick started')), `started and finished strictly alternate: ${marks.join(' | ')}`);
    assert.equal(marks.length % 2, 0, 'every started has its finished (also for a tick ended by SIGTERM)');
    assert.ok(marks.includes('[bot-state] attendance tick finished (exit 0)'), 'a clean tick');
    assert.ok(marks.includes('[bot-state] attendance tick finished (exit 3)'), 'a failing tick is paired too');
    assert.ok(marks.filter((l) => l.endsWith('started')).length >= ticks.length - 1, 'one start marker per tick');
    const startsAfterFail = ticks.length >= 3;
    assert.ok(startsAfterFail, 'the loop continued after the failing tick');
    const rec = calls(w, /recordings\/rec-1\.webm/);
    assert.equal(rec.length, 1, 'each recording is copied once');
    assert.equal(existsSync(w.bucketFile('recordings/empty-1.webm')), false, 'zero-byte skipped');
    assert.ok(existsSync(w.bucketFile('recordings/rec-2.webm')) || ticks.length < 2);
    const countAtStop = ticks.length;
    sleepSecs(2);
    assert.equal(w.log().filter((l) => l.includes('run-pipeline.mjs')).length, countAtStop, 'no tick after SIGTERM');
  } finally { w.cleanup(); }
});

test('B4-C7 attendance loop works without a bucket (no bucket command), and an overlong tick is never joined by a second one', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_ATTENDANCE_INTERVAL_S: '1', STUB_NODE_SLEEP: '3'}), {pre: '4'});
    assert.ok(r.status === 0 || r.status === 143, `exit ${r.status}: ${r.out}`);
    assert.equal(calls(w, /.*/).length, 0);
    assert.ok(!w.log().some((l) => l.startsWith('OVERLAP')));
    const starts = readFileSync(join(w.dir, 'stub/ticks.log'), 'utf8').split('\n').filter((l) => l.startsWith('START')).map((l) => Number(l.split(' ')[2]));
    assert.ok(starts.length >= 2, `at least two ticks, got ${starts.length}`);
    assert.ok(starts[1] - starts[0] >= 2800, `a tick that outlives the interval is not run twice at once (gap ${starts[1] - starts[0]} ms)`);
  } finally { w.cleanup(); }
});

test('hosted-send-now: LKB_SEND_NOW_QUEUE=1 alone loops the queue worker (never --watch), copies recordings, stops on SIGTERM', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({LKB_SEND_NOW_QUEUE: '1', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_SLEEP: '1', STUB_TICK_WRITE: '1', LKB_LEASE_TTL_S: '60'}),
      {pre: '0.5', waitEnds: 6, timeout: 150000});   // each loop is now two node runs (D-266 standing tick, then the worker)
    assert.ok(r.status === 0 || r.status === 143, `exit ${r.status}: ${r.out}`);
    const calls_ = nodeCalls(w);
    const queue = calls_.filter((l) => l.includes('queue-worker.ts'));
    assert.ok(queue.length >= 3, `expected 3+ queue steps, got ${queue.length}: ${calls_.join(' | ')}`);
    for (const q of queue) assert.match(q, /^node --import tsx scripts\/webinar\/send-now\/queue-worker\.ts --once --max-wait-s \d+$/);
    assert.ok(!calls_.some((l) => l.includes('run-pipeline.mjs')), 'no calendar tick without an attendance account, and never --watch');
    assert.ok(!w.log().some((l) => l.startsWith('OVERLAP')), 'one step at a time');
    assert.equal(calls(w, /recordings\/rec-1\.webm/).length, 1, 'a recording made by a job is copied once');
    const countAtStop = queue.length;
    sleepSecs(2);
    assert.equal(nodeCalls(w).filter((l) => l.includes('queue-worker.ts')).length, countAtStop, 'no queue step after SIGTERM');
  } finally { w.cleanup(); }
});

test('hosted-send-now: with an attendance account the queue step follows each tick; a queue error (exit 1) naps, it does not spin', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_SEND_NOW_QUEUE: '1', LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_RC: '1'}), {pre: '5'});
    assert.ok(r.status === 0 || r.status === 143 || r.status === 1, `exit ${r.status}: ${r.out}`);
    const seq = nodeCalls(w).filter((l) => !l.includes('setup.mjs') && !l.includes('standing-tick.ts')).map((l) => l.includes('queue-worker.ts') ? 'Q' : l.includes('--calendar-attendance-account') ? 'T' : '?');
    assert.ok(seq.length >= 4 && seq.length <= 8, `bounded by the interval, not a spin: ${seq.join('')}`);
    assert.match(seq.join(''), /^(TQ)+T?$/, `tick then queue, alternating: ${seq.join('')}`);
    assert.match(r.out, /queue step failed \(exit 1\)/);
  } finally { w.cleanup(); }
});

test('hosted-send-now: a queue step that crashes (exit 137) naps like a config error; only 0 and 2 re-poll at once', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_SEND_NOW_QUEUE: '1', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_RC: '137'}), {pre: '5'});
    assert.ok([0, 1, 137, 143].includes(r.status), `exit ${r.status}: ${r.out}`);
    const queue = nodeCalls(w).filter((l) => l.includes('queue-worker.ts'));
    assert.ok(queue.length >= 1 && queue.length <= 4, `bounded by the interval, not a spin: ${queue.length} queue steps`);
  } finally { w.cleanup(); }
});

test('hosted-send-now: LKB_SEND_NOW_QUEUE is ignored outside run mode', T, () => {
  const w = world();
  try {
    const r = w.run(w.env({BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://x.example/y', LKB_RECORD_UNTIL: '10:00', LKB_SEND_NOW_QUEUE: '1', STUB_WRITE_WEBM: '1'}));   // a recording is made: an empty record-once exits 73 (plan A3)
    assert.equal(r.status, 0, r.out);
    assert.ok(!nodeCalls(w).some((l) => l.includes('queue-worker.ts')));
  } finally { w.cleanup(); }
});

test('B4-C8 LKB_TRANSCRIPT_QA, WEBINAR_VISION_MODEL and GEMINI_STT_MODEL reach node unchanged in run, record-once and doctor; VNC_PASSWORD never does', T, () => {
  const base = {LKB_TRANSCRIPT_QA: '1', WEBINAR_VISION_MODEL: 'vision-a', GEMINI_STT_MODEL: 'stt-b', VNC_PASSWORD: 'hunter2'};
  for (const [mode, extra, nodeCalls] of [['run', {}, 2], ['record-once', {LKB_RECORD_URL: 'https://x.example/y', LKB_RECORD_UNTIL: '10:00', STUB_WRITE_WEBM: '1'}, 2], ['doctor', {}, 1]]) {
    for (const bucket of [false, true]) {
      if (mode === 'doctor' && bucket) continue;
      const w = world();
      try {
        const e = bucket ? w.bucketEnv({BOT_MODE: mode, ...base, ...extra}) : w.env({BOT_MODE: mode, ...base, ...extra});
        const r = w.run(e);
        assert.equal(r.status, 0, `${mode} bucket=${bucket}: ${r.out}`);
        const blocks = w.nodeEnv().split('args=').slice(1);
        assert.equal(blocks.length, nodeCalls, `${mode}: node calls`);
        for (const b of blocks) {
          assert.match(b, /LKB_TRANSCRIPT_QA=1\n/); assert.match(b, /WEBINAR_VISION_MODEL=vision-a\n/); assert.match(b, /GEMINI_STT_MODEL=stt-b\n/);
          assert.match(b, /VNC_PASSWORD=<unset>\n/, 'VNC_PASSWORD must not reach node');
        }
      } finally { w.cleanup(); }
    }
  }
});

test('B4-I2 the doctor gate still fails closed, and doctor mode exits after it without a pipeline or any bucket call', T, () => {
  for (const [env, label] of [[{STUB_DOCTOR_RC: '3'}, 'rc'], [{STUB_DOCTOR_OUT: 'MISSING gws'}, 'MISSING']]) {
    for (const bucket of [false, true]) {
      const w = world();
      try {
        const r = w.run(bucket ? w.bucketEnv(env) : w.env(env));
        assert.equal(r.status, 1, `${label} bucket=${bucket}: ${r.out}`);
        assert.match(r.out, /doctor failed/);
        assert.ok(!w.log().some((l) => l.includes('run-pipeline.mjs')));
        if (bucket) assert.equal(existsSync(w.bucketFile('lease')), false, 'a refused start releases the lease it took');
      } finally { w.cleanup(); }
    }
  }
  const w = world();
  try {
    const r = w.run(w.bucketEnv({BOT_MODE: 'doctor'}));
    assert.equal(r.status, 0, r.out);
    assert.equal(calls(w, /.*/).length, 0, 'doctor mode never touches the bucket');
    assert.equal(nodeCalls(w).length, 1);
  } finally { w.cleanup(); }
});

test('B4-I3 with no bucket SIGTERM still reaches the pipeline and the container exits with its status', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({STUB_NODE_MODE: 'hang'}));
    assert.equal(r.status, 143, r.out);
    assert.ok(w.log().includes('node got TERM'));
    assert.equal(calls(w, /.*/).length, 0);
  } finally { w.cleanup(); }
});

test('B4-I1/I4/I5/I6 login mode, Dockerfile and the script text: the VNC handling is unchanged, no secret in ENV, no ACL or IAM word in any bucket call', T, () => {
  const e = readFileSync(ENTRY, 'utf8'), d = readFileSync(join(root, 'docker/meeting-bot/Dockerfile'), 'utf8');
  assert.match(e, /^  trap 'rm -f "\$VNC_PASSFILE"' EXIT$/m);
  assert.match(e, /^  \( umask 077; printf '%s\\n' "\$VNC_PASSWORD" > "\$VNC_PASSFILE" \)$/m);
  assert.match(e, /-passwdfile "rm:\$VNC_PASSFILE"/);
  assert.ok(e.indexOf('unset VNC_PASSWORD') < e.indexOf('\npulseaudio -D'));
  assert.ok(e.indexOf('unset VNC_PASSWORD') < e.indexOf('\nXvfb :99'));
  assert.doesNotMatch(e, /gcloud storage [^\n]*(acl|iam|allUsers)/i);
  assert.doesNotMatch(e, /gsutil|set-iam|--canned-acl|--predefined-acl|-a public/);
  assert.match(d, /^USER node$/m);
  assert.match(d, /^ARG GWS_VERSION=0\.22\.5$/m);
  assert.match(d, /ENTRYPOINT \["\/usr\/bin\/tini", "-s", "--", "\/usr\/local\/bin\/bot-entrypoint"\]/);
  assert.doesNotMatch(d, /(API_KEY|TOKEN|PASSWORD|SECRET|MONGODB_URL|PRIVATE_KEY)\s*=\s*\S/);
  assert.match(d, /google-cloud-cli/, 'the image installs the bucket client the entrypoint calls');
  assert.match(d, /if-generation-match/, 'the build fails if the client lacks the generation precondition');
  const lastUser = d.lastIndexOf('USER '); assert.equal(d.slice(lastUser, d.indexOf('\n', lastUser)), 'USER node');
});

// =========================================================================================================================
// Pre-check repair (review findings, fix cycle 0): restore failures, snapshot validation and previous copy, generation
// precondition on the state object, record-once copy failure, shutdown bounds, process group, lease renewal before start.
const shOut = (cmd) => spawnSync(SH, ['-c', cmd], {encoding: 'utf8'}).stdout.trim();
const alive = (pid) => spawnSync(SH, ['-c', `kill -0 ${Number(pid)}`]).status === 0;
const prevTar = () => makeTgz([
  {name: 'bot-profile/', type: '5', mode: 0o700}, {name: 'bot-profile/marker.txt', content: Buffer.from('marker-from-previous')},
  {name: 'webinar-release/', type: '5', mode: 0o700}, {name: 'webinar-release/live-proof.json', content: Buffer.from('{"status":"prev"}')}]);
const lastMatch = (line) => Number(/--if-generation-match=(\d+)$/.exec(line)?.[1]);
const histCount = (w) => readdirSync(join(w.dir, 'bucket', BUCKET, PFX)).filter((n) => n.startsWith('state.tar.gz.hist-')).length;

test('B4-C1 repair: a failing cp or a failing clear during restore ends the container non-zero; "state restored" is never logged, nothing runs, the lease is released', T, () => {
  const realCp = shOut('command -v cp'), realFind = shOut('command -v find');
  for (const [label, extra] of [['cp -a', {STUB_CP_FAIL: '1'}], ['clear (find)', {STUB_FIND_FAIL: '1'}]]) {
    const w = world({cp: CP_STUB, find: FIND_STUB});
    try {
      seedLocal(w);
      w.seed('state.tar.gz', stateTar());
      const r = w.run(w.bucketEnv({REAL_CP: realCp, REAL_FIND: realFind, ...extra}));
      assert.notEqual(r.status, 0, `${label}: the container must not run on a half-restored profile: ${r.out}`);
      assert.match(r.out, /state restore failed/, label);
      assert.doesNotMatch(r.out, /state restored/, label);
      assert.ok(!w.log().some((l) => l.includes('setup.mjs') || l.includes('run-pipeline.mjs')), `${label}: nothing may run`);
      assert.equal(existsSync(w.bucketFile('lease')), false, `${label}: the lease is released`);
      assert.equal(stateUploads(w).length, 0, `${label}: nothing is snapshotted from a half-restored profile`);
    } finally { w.cleanup(); }
  }
});

test('B4-C1 repair: a corrupt or missing current archive falls back to state.prev.tar.gz and says so; both unusable, or a hostile current archive, is refused', T, () => {
  const prev = prevTar(), whole = stateTar();
  const truncated = whole.subarray(0, Math.floor(whole.length / 2));
  { // current truncated, previous good
    const w = world();
    try {
      seedLocal(w); w.seed('state.tar.gz', truncated, 5); w.seed('state.prev.tar.gz', prev, 6);
      const r = w.run(w.bucketEnv());
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /failed validation/); assert.match(r.out, /state restored from gs:\/\/testbucket\/recorder\/state\.prev\.tar\.gz/);
      assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'marker-from-previous');
      assert.equal(readFileSync(w.release('live-proof.json'), 'utf8'), '{"status":"prev"}');
      assert.ok(readFileSync(w.bucketFile('state.prev.tar.gz')).equals(prev), 'the corrupt current object is never copied over the good previous one');
      const up = stateUploads(w);
      assert.equal(up.length, 1); assert.equal(lastMatch(up[0]), 5, 'the replacement is conditional on the generation of the object it replaces');
      assert.equal(statePrevCopies(w).length, 0);
    } finally { w.cleanup(); }
  }
  { // current missing, previous good
    const w = world();
    try {
      w.seed('state.prev.tar.gz', prev, 6);
      const r = w.run(w.bucketEnv());
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /state restored from gs:\/\/testbucket\/recorder\/state\.prev\.tar\.gz/);
      assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'marker-from-previous');
      assert.equal(lastMatch(stateUploads(w)[0]), 0, 'the current object did not exist: create-if-absent');
    } finally { w.cleanup(); }
  }
  { // both unusable
    const w = world();
    try {
      seedLocal(w); w.seed('state.tar.gz', truncated, 5); w.seed('state.prev.tar.gz', truncated, 6);
      const r = w.run(w.bucketEnv());
      assert.notEqual(r.status, 0, r.out); assert.match(r.out, /refused/);
      assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'local-profile-marker');
      assert.ok(!w.log().some((l) => l.includes('run-pipeline.mjs')));
    } finally { w.cleanup(); }
  }
  { // hostile current archive: refused, never papered over by the previous one
    const w = world();
    try {
      seedLocal(w); w.seed('state.tar.gz', stateTar([{name: 'bot-profile/../../escape.txt', content: Buffer.from('x')}]), 5); w.seed('state.prev.tar.gz', prev, 6);
      const r = w.run(w.bucketEnv());
      assert.notEqual(r.status, 0, r.out); assert.match(r.out, /refused/);
      assert.equal(readFileSync(w.profile('marker.txt'), 'utf8'), 'local-profile-marker');
      assert.equal(existsSync(join(w.dir, 'escape.txt')), false);
    } finally { w.cleanup(); }
  }
  { // the previous archive gets the same containment check
    const w = world();
    try {
      seedLocal(w); w.seed('state.prev.tar.gz', stateTar([{name: 'bot-profile/evil', type: '2', linkname: '../../outside'}]), 6);
      const r = w.run(w.bucketEnv());
      assert.notEqual(r.status, 0, r.out); assert.match(r.out, /refused/);
      assert.equal(existsSync(w.profile('evil')), false);
    } finally { w.cleanup(); }
  }
});

test('B4-C4 repair: a tar that exits 1 is logged as a warning and its checked archive is used; an archive that fails tar -t is not uploaded', T, () => {
  const realTar = shOut('command -v tar');
  { // exit 1
    const w = world({tar: TAR_STUB});
    try {
      writeFileSync(w.profile('marker.txt'), 'm');
      const r = w.run(w.bucketEnv({STUB_TAR_EXIT1: '1', REAL_TAR: realTar, LKB_LEASE_TTL_S: '60'}));
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /tar exited 1 \(a file changed while it was read\)/);
      assert.equal(stateUploads(w).length, 1, 'the checked archive is uploaded');
      assert.ok(names(histories(w).at(-1)).includes('bot-profile/marker.txt'));
    } finally { w.cleanup(); }
  }
  { // corrupt output with exit 0
    const w = world({tar: TAR_STUB});
    try {
      const previous = stateTar(); w.seed('state.tar.gz', previous, 5);
      const r = w.run(w.bucketEnv({STUB_TAR_CORRUPT: '1', REAL_TAR: realTar, LKB_LEASE_TTL_S: '60'}));
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /new archive failed validation; nothing uploaded/);
      assert.equal(stateUploads(w).length, 0, 'no upload of an archive that does not list');
      assert.equal(statePrevCopies(w).length, 0, 'and the previous copy is not touched either');
      assert.ok(readFileSync(w.bucketFile('state.tar.gz')).equals(previous));
    } finally { w.cleanup(); }
  }
});

test('B4-C4 repair: before the state object is replaced, the current one is copied to state.prev.tar.gz (server side); the upload is conditional on the generation it replaces', T, () => {
  const w = world();
  try {
    const previous = stateTar();
    w.seed('state.tar.gz', previous, 5);
    writeFileSync(w.profile('marker.txt'), 'm');
    const r = w.run(w.bucketEnv({LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 0, r.out);
    const log = w.log();
    const iCopy = log.findIndex((l) => /state\.tar\.gz gs:\/\/testbucket\/recorder\/state\.prev\.tar\.gz$/.test(l)), iUp = log.findIndex((l) => /^gcloud storage cp \S+ gs:\/\/testbucket\/recorder\/state\.tar\.gz /.test(l));
    assert.ok(iCopy >= 0 && iCopy < iUp, `previous copy before the upload (${iCopy}, ${iUp})`);
    assert.ok(readFileSync(w.bucketFile('state.prev.tar.gz')).equals(previous), 'the previous archive is kept byte for byte');
    assert.ok(!readFileSync(w.bucketFile('state.tar.gz')).equals(previous), 'the current object is the new snapshot');
    assert.equal(lastMatch(stateUploads(w)[0]), 5);
  } finally { w.cleanup(); }
});

test('B4-C4 repair: the generation is remembered across uploads (each match is the generation the last upload produced); a precondition refusal is logged and not retried', T, async () => {
  const w = world();
  try {
    w.seed('state.tar.gz', stateTar(), 5);
    const r = w.run(w.bucketEnv({LKB_SNAPSHOT_INTERVAL_S: '1', STUB_NODE_SLEEP: '14', LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 0, r.out);
    const up = stateUploads(w).map(lastMatch);
    const gens = readdirSync(join(w.dir, 'bucket', BUCKET, PFX)).filter((n) => n.startsWith('state.tar.gz.hist-')).map((n) => Number(n.split('-')[1])).sort((a, b) => a - b);
    assert.ok(up.length >= 3, `at least two periodic and one final upload, got ${up.length}`);
    assert.equal(gens.length, up.length, 'every upload was accepted by the precondition');
    assert.deepEqual(up, [5, ...gens.slice(0, -1)], 'upload n is conditional on the generation upload n-1 produced');
  } finally { w.cleanup(); }
  const w2 = world();
  try {
    const seeded = stateTar();
    w2.seed('state.tar.gz', seeded, 5);
    const p = w2.runAsync(w2.bucketEnv({LKB_SNAPSHOT_INTERVAL_S: '2', STUB_NODE_SLEEP: '6', LKB_LEASE_TTL_S: '60'}));
    for (let i = 0; i < 100 && !existsSync(join(w2.dir, 'stub/ready')); i++) await sleep(100);
    writeFileSync(w2.bucketFile('state.tar.gz') + '.gen', '99999');   // another writer replaced the object since this instance read it
    const r2 = await p;
    assert.equal(r2.status, 0, r2.out);
    const up = stateUploads(w2);
    assert.ok(up.length >= 2, `a periodic and the final attempt, got ${up.length}`);
    assert.ok(up.every((l) => lastMatch(l) === 5), 'no attempt re-reads the generation and retries blindly');
    assert.ok(readFileSync(w2.bucketFile('state.tar.gz')).equals(seeded), 'the other writer object is untouched');
    assert.match(r2.out, /generation precondition/);
    assert.equal(histCount(w2), 0, 'nothing was accepted');
  } finally { w2.cleanup(); }
});

test('B4-C6 repair: record-once exits non-zero (74) when the recording was made but its copy failed, 73 when nothing was recorded; the record command own status wins; a clean copy still exits 0', T, () => {
  const base = {BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://meet.example.com/abc-defg', LKB_RECORD_UNTIL: '18:30', LKB_LEASE_TTL_S: '60'};
  for (const [label, extra, want] of [['upload fails', {STUB_FAIL_UPLOAD: 'recordings/', STUB_WRITE_WEBM: '1'}, 74], ['record failed too', {STUB_FAIL_UPLOAD: 'recordings/', STUB_WRITE_WEBM: '1', STUB_NODE_RC: '7'}, 7],
    ['upload works', {STUB_WRITE_WEBM: '1'}, 0], ['nothing recorded', {}, 73], ['only an empty file', {STUB_WRITE_ZERO_ONLY: '1'}, 73],
    ['nothing recorded, record failed', {STUB_NODE_RC: '7'}, 7], ['no recordings dir', {}, 73]]) {   // ledger ISS-B4RECORDERSTATE-003: no dir, no .webm, only 0-byte files
    const w = world();
    try {
      const env = w.bucketEnv({...base, ...extra});
      if (label === 'no recordings dir') env.LKB_RECORD_DIR = w.posix('no-such-dir');
      const r = w.run(env);
      assert.equal(r.status, want, `${label}: ${r.out}`);
      if (want === 73) {   // plan A3 / ISS-B4RECORDERSTATE-003 (D-257: an empty record-once is failed)
        assert.match(r.out, /nothing was recorded; exiting 73/);
        assert.equal(stateUploads(w).length, 1, 'the final snapshot is still taken');
        assert.equal(existsSync(w.bucketFile('lease')), false, 'and the lease released');
      }
      if (label === 'upload fails') {
        assert.match(r.out, /recording copy failed/); assert.match(r.out, /could not be copied/);
        assert.equal(existsSync(w.bucketFile('recordings/meeting.webm')), false);
        assert.equal(stateUploads(w).length, 1, 'the final snapshot is still taken');
        assert.equal(existsSync(w.bucketFile('lease')), false, 'and the lease released');
      }
    } finally { w.cleanup(); }
  }
});

test('B4-C5 repair: LKB_STOP_WAIT_S defaults to 3 seconds (a pipeline that ignores SIGTERM is killed after about 3 s)', T, () => {
  const w = world();
  try {
    const env = w.bucketEnv({STUB_NODE_MODE: 'ignore-term', LKB_LEASE_TTL_S: '60'});
    delete env.LKB_STOP_WAIT_S;
    const r = w.runWithTerm(env);
    assert.ok(r.ms >= 2500 && r.ms < 9000, `killed after the default bound, exit took ${r.ms} ms`);
    assert.match(r.out, /ignored SIGTERM for 3s/);
  } finally { w.cleanup(); }
});

test('B4-C5 repair: a hung gcloud call during shutdown cannot use up the window: calls are bounded and share one deadline', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', STUB_HANG_ON_TERM: '1', LKB_GCLOUD_TIMEOUT_S: '60', LKB_SHUTDOWN_BUDGET_S: '3', LKB_LEASE_TTL_S: '60'}), {timeout: 80000});
    assert.equal(r.status, 143, r.out);
    assert.ok(r.ms < 13000, `the shutdown ended in ${r.ms} ms although every bucket call hung`);
    assert.match(r.out, /shutdown time budget used up/);
  } finally { w.cleanup(); }
});

test('B4-C5 repair: a helper stuck in a hung upload at shutdown is ended after the bound, and so is its bucket call', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', STUB_HANG_MATCH: 'gs://testbucket/recorder/state.tar.gz', LKB_SNAPSHOT_INTERVAL_S: '1', LKB_GCLOUD_TIMEOUT_S: '60', LKB_SHUTDOWN_BUDGET_S: '3', LKB_LEASE_TTL_S: '60'}), {pre: '3', timeout: 80000});
    assert.equal(r.status, 143, r.out);
    assert.ok(r.ms < 14000, `the shutdown ended in ${r.ms} ms although a periodic upload was hung`);
    assert.match(r.out, /helper snap did not stop within 3s/);
  } finally { w.cleanup(); }
});

test('B4-C5 repair: a process the pipeline started and that ignores SIGTERM (as Chrome might) is stopped before the final snapshot, on SIGTERM and on a normal exit', T, () => {
  const runs = [['SIGTERM', (w) => w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', STUB_GRANDCHILD: '1', LKB_LEASE_TTL_S: '60'}))],
    ['normal exit', (w) => w.run(w.bucketEnv({STUB_NODE_SLEEP: '1', STUB_GRANDCHILD: '1', LKB_LEASE_TTL_S: '60'}))]];
  for (const [label, run] of runs) {
    const w = world();
    let pid = null;
    try {
      const r = run(w);
      const pf = join(w.dir, 'stub/grandchild.pid');
      assert.ok(existsSync(pf), `${label}: the stub started its helper process`);
      pid = readFileSync(pf, 'utf8').trim();
      const log = w.log();
      assert.ok(log.includes('GRANDCHILD gone-at-upload'), `${label}: it must be gone when the final snapshot is taken: ${log.filter((l) => l.startsWith('GRANDCHILD'))}\n${r.out}`);
      assert.equal(alive(pid), false, `${label}: it is gone when the container exits`);
      assert.match(r.out, /still running; stopping them/);
    } finally { if (pid && alive(pid)) spawnSync(SH, ['-c', `kill -KILL ${Number(pid)}`]); w.cleanup(); }
  }
});

test('B4-C3 repair: the lease is renewed once right before the pipeline starts (after the doctor gate); a lease lost by then stops the start (75)', T, () => {
  const w = world();
  try {
    const r = w.run(w.bucketEnv({LKB_LEASE_RENEW_S: '30', LKB_LEASE_TTL_S: '60'}));
    assert.equal(r.status, 0, r.out);
    const log = w.log();
    const iDoc = log.findIndex((l) => l.startsWith('DOCTOR ')), iPipe = log.findIndex((l) => l.includes('run-pipeline.mjs'));
    const iRenew = log.findIndex((l, i) => i > iDoc && /^gcloud storage cp \S+ gs:\/\/testbucket\/recorder\/lease --if-generation-match=[1-9]/.test(l));
    assert.ok(iDoc >= 0 && iRenew > iDoc && iRenew < iPipe, `doctor ${iDoc}, renewal ${iRenew}, pipeline ${iPipe}`);
  } finally { w.cleanup(); }
  const w2 = world();
  try {
    const r2 = w2.run(w2.bucketEnv({STUB_DOCTOR_STEAL_LEASE: '1', LKB_LEASE_TTL_S: '60'}));
    assert.equal(r2.status, 75, r2.out);
    assert.match(r2.out, /lease lost before the pipeline could start/);
    assert.ok(!w2.log().some((l) => l.includes('run-pipeline.mjs')));
    assert.match(readFileSync(w2.bucketFile('lease'), 'utf8'), /holder=intruder/, 'the other holder lease is left alone');
  } finally { w2.cleanup(); }
});

test('D-273: on the server (a bucket) the mail and calendar loop needs an exported gws sign-in file; the laptop run does not', T, () => {
  const cal = {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'};
  const refused = [
    ['bucket, no sign-in file setting', true, (w, e) => { delete e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE; }, /missing setting\(s\):.*GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE/],
    ['bucket, a blank sign-in file setting', true, (w, e) => { e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = '  '; }, /missing setting\(s\):.*GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE/],
    ['bucket, the file does not exist', true, (w, e) => { e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('nope.json'); }, /GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE does not name a readable, non-empty file/],
    ['bucket, the file is empty', true, (w, e) => { writeFileSync(join(w.dir, 'empty.json'), ''); e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('empty.json'); }, /does not name a readable, non-empty file/],
    ['bucket, the setting names a directory', true, (w, e) => { e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('outside'); }, /does not name a readable, non-empty file/],
    ['bucket, a link to nothing', true, (w, e) => { symlinkSync(join(w.dir, 'nope.json'), join(w.dir, 'dangling.json')); e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('dangling.json'); }, /does not name a readable, non-empty file/],
    ['no bucket, a setting that names a missing file', false, (w, e) => { e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('nope.json'); }, /does not name a readable, non-empty file/],
  ];
  for (const [label, bucket, edit, want] of refused) {
    const w = world();
    try {
      const env = (bucket ? w.bucketEnv : w.env)(cal);
      edit(w, env);
      const r = w.run(env);
      assert.equal(r.status, 78, `${label}: ${r.out}`);
      assert.match(r.out, want, label);
      assert.ok(!r.out.includes('authorized_user'), `${label}: file content printed`);
      assert.ok(!/nope\.json|empty\.json|dangling\.json|[\/]outside/.test(r.out), `${label}: the path was printed`);
      assert.equal(calls(w, /.*/).length, 0, `${label}: no bucket call`);
      assert.equal(nodeCalls(w).length, 0, `${label}: nothing started`);
    } finally { w.cleanup(); }
  }
  const allowed = [
    ['laptop (no bucket) with no sign-in file setting uses the gws volume', false, cal, (w, e) => { delete e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE; }],
    ['bucket, queue only (no calendar) needs no sign-in file', true, {LKB_SEND_NOW_QUEUE: '1'}, (w, e) => { delete e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE; }],
    ['bucket, calendar with a readable file', true, cal, () => {}],
    ['bucket, calendar with a link to a readable file', true, cal, (w, e) => { symlinkSync(join(w.dir, 'gws-creds.json'), join(w.dir, 'link.json')); e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('link.json'); }],
    ['bucket, queue only: a bad sign-in file setting is ignored when the calendar loop is off', true, {LKB_SEND_NOW_QUEUE: '1'}, (w, e) => { e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE = w.posix('nope.json'); }],
    ['doctor mode with a calendar account checks nothing', true, {...cal, BOT_MODE: 'doctor'}, (w, e) => { delete e.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE; }],
  ];
  for (const [label, bucket, extra, edit] of allowed) {
    const w = world();
    try {
      const env = (bucket ? w.bucketEnv : w.env)(extra);
      edit(w, env);
      // A run-mode loop runs until stopped: start it, let the pipeline stub signal ready, then stop it (as the other calendar tests do).
      const r = extra.BOT_MODE === 'doctor' ? w.run(env) : w.runWithTerm(env);
      assert.ok(!/\[bot-settings\] cannot start/.test(r.out), `${label}: ${r.out}`);
      assert.notEqual(r.status, 78, `${label}: ${r.out}`);
      if (extra.BOT_MODE !== 'doctor') assert.ok(nodeCalls(w).length > 0, `${label}: the loop did not start: ${r.out}`);
    } finally { w.cleanup(); }
  }
});

test('plan A4 (D-257): a missing or wrong setting stops the start with the setting named (never its value), before any bucket call or node', T, () => {
  const SECRET = 'do-not-print-this-value';
  const once = {BOT_MODE: 'record-once', LKB_RECORD_URL: 'https://x.example/y', LKB_RECORD_UNTIL: '10:00', STUB_WRITE_WEBM: '1'};
  const refused = [
    ['queue: Mongo URL', {LKB_SEND_NOW_QUEUE: '1'}, ['MONGODB_URL'], /MONGODB_URL/],
    ['queue: Mongo database', {LKB_SEND_NOW_QUEUE: '1'}, ['MONGODB_DB'], /MONGODB_DB/],
    ['queue: Gemini key', {LKB_SEND_NOW_QUEUE: '1'}, ['GEMINI_API_KEY'], /GEMINI_API_KEY/],
    ['queue + index: work database', {LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_INDEX: '1'}, ['MONGO_WORK_DB'], /MONGO_WORK_DB/],
    ['queue + index: the two names differ', {LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_INDEX: '1', MONGO_WORK_DB: 'lkb_other'}, [], /MONGODB_DB and MONGO_WORK_DB must be the same/],
    ['queue: no bucket', {LKB_SEND_NOW_QUEUE: '1'}, ['LKB_ALLOW_NO_BUCKET'], /LKB_STATE_BUCKET/],
    ['calendar: API URL', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['LKB_API_URL'], /LKB_API_URL/],
    ['calendar: API key', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['LKB_API_KEY'], /LKB_API_KEY/],
    ['calendar: tenant', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['LKB_TENANT_ID'], /LKB_TENANT_ID/],
    ['calendar: host binding', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['LKB_CALENDAR_WORKER_HOST_ID'], /LKB_CALENDAR_WORKER_HOST_ID/],
    ['calendar, operator sign-off mode: slots', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_SLOT_READINESS: ' Operator '}, ['LKB_CAPTURE_SLOTS'], /LKB_CAPTURE_SLOTS/],
    ['calendar: work database', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['MONGO_WORK_DB'], /MONGO_WORK_DB/],
    ['calendar: Gemini key', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['GEMINI_API_KEY'], /GEMINI_API_KEY/],
    ['calendar: no bucket', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['LKB_ALLOW_NO_BUCKET'], /LKB_STATE_BUCKET/],
    ['record-once --transcribe: Gemini key', {...once, LKB_RECORD_ARGS: '--transcribe'}, ['GEMINI_API_KEY'], /GEMINI_API_KEY/],
    ['record-once --index: Mongo URL', {...once, LKB_RECORD_ARGS: '--process-video --transcribe --index'}, ['MONGODB_URL'], /MONGODB_URL/],
    ['record-once --index: work database', {...once, LKB_RECORD_ARGS: '--process-video --transcribe --index'}, ['MONGO_WORK_DB'], /MONGO_WORK_DB/],
    ['record-once flags split by tabs and newlines', {...once, LKB_RECORD_ARGS: '--process-video\t--transcribe\n--index'}, ['MONGO_WORK_DB'], /MONGO_WORK_DB/],
    ['a value of only spaces is missing', {LKB_SEND_NOW_QUEUE: '1', MONGODB_URL: '  \t '}, [], /missing setting\(s\): MONGODB_URL/],
    ['calendar: a blank API key is missing', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_API_KEY: '   '}, [], /LKB_API_KEY/],
    ['production opt-in with a work database', {...once, LKB_INDEX_PRODUCTION: '1'}, [], /LKB_INDEX_PRODUCTION=1 needs MONGODB_DB and MONGO_WORK_DB both lkb_prod/],
    ...[['lkb_prod', {}], ['LKB', {}], ['global_university_db', {}], ['lkb_staging', {}], ['LKB_Staging', {LKB_ALLOW_STAGING: 'lkb_staging'}]].map(([db, more]) =>
      [`index into protected ${db} without the opt-in`, {LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_INDEX: '1', MONGODB_DB: db, MONGO_WORK_DB: db, ...more}, [], /MONGO_WORK_DB names a protected database/]),
    ['calendar: no Ollama key for KB notes and slide vision', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['OLLAMA_API_KEY'], /OLLAMA_API_KEY/],
    ['queue + index: no Ollama key', {LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_INDEX: '1'}, ['OLLAMA_API_KEY'], /OLLAMA_API_KEY/],
    ['record-once --process-video: no vision provider', {...once, LKB_RECORD_ARGS: '--process-video --transcribe'}, ['OLLAMA_API_KEY'], /OLLAMA_API_KEY/],
    ['record-once index: a vision model alone does not write KB notes', {...once, LKB_RECORD_ARGS: '--process-video --transcribe --index', WEBINAR_VISION_MODEL: 'gemini-x'}, ['OLLAMA_API_KEY'], /OLLAMA_API_KEY/],
    ['queue: staging database without its allow', {LKB_SEND_NOW_QUEUE: '1', MONGODB_DB: 'lkb_staging', MONGO_WORK_DB: 'lkb_staging'}, [], /MONGODB_DB=lkb_staging needs LKB_ALLOW_STAGING/],
    ['calendar, operator sign-off mode: one slot', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_SLOT_READINESS: 'operator', LKB_CAPTURE_SLOTS: 'career-a'}, [], /needs 2 to 8 capture slots/],
    ['calendar, operator sign-off mode: one slot named twice', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_SLOT_READINESS: 'operator', LKB_CAPTURE_SLOTS: 'a, a ,'}, [], /needs 2 to 8 capture slots/],
    ['queue + index: a work database name requireWorkDatabase refuses', {LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_INDEX: '1', MONGODB_DB: 'my work.db', MONGO_WORK_DB: 'my work.db'}, [], /MONGO_WORK_DB may hold only/],
    ['two wrong settings are both reported', {...once, LKB_RECORD_ARGS: '--process-video --transcribe --index', LKB_INDEX_PRODUCTION: '1', MONGODB_DB: 'lkb_prod', MONGO_WORK_DB: 'x'}, [], /must be the same database; .*both lkb_prod/],
    ['production opt-in, one name only', {...once, LKB_INDEX_PRODUCTION: '1', MONGODB_DB: 'lkb_prod'}, [], /both lkb_prod/],
  ];
  for (const [label, extra, drop, want] of refused) {
    for (const bucket of [false, true]) {
      if (drop.includes('LKB_ALLOW_NO_BUCKET') && bucket) continue;
      const w = world();
      try {
        const env = (bucket ? w.bucketEnv : w.env)({GEMINI_API_KEY: SECRET, LKB_API_KEY: SECRET, OLLAMA_API_KEY: SECRET, ...extra});
        for (const k of drop) delete env[k];
        const r = w.run(env);
        assert.equal(r.status, 78, `${label}: ${r.out}`);
        assert.match(r.out, want, label);
        assert.match(r.out, /\[bot-settings\] cannot start/, label);
        assert.ok(!r.out.includes(SECRET), `${label}: a value was printed`);
        assert.equal(calls(w, /.*/).length, 0, `${label}: no bucket call`);
        assert.equal(nodeCalls(w).length, 0, `${label}: nothing started`);
      } finally { w.cleanup(); }
    }
  }
  const allowed = [
    ['record-once with no index or transcribe flags needs no Mongo or Gemini', {...once}, ['MONGODB_URL', 'MONGODB_DB', 'MONGO_WORK_DB', 'GEMINI_API_KEY'], 0],
    ['production opt-in with both names lkb_prod', {...once, LKB_INDEX_PRODUCTION: '1', MONGODB_DB: ' lkb_prod', MONGO_WORK_DB: 'lkb_prod'}, [], 0],
    ['record-once --index without --process-video indexes nothing, so needs no work database', {...once, LKB_RECORD_ARGS: '--transcribe --index'}, ['MONGODB_URL', 'MONGO_WORK_DB'], 0],
    ['staging with its own allow passes the gate', {...once, LKB_RECORD_ARGS: '--process-video --transcribe --index', MONGODB_DB: 'lkb_staging', MONGO_WORK_DB: 'lkb_staging', LKB_ALLOW_STAGING: 'lkb_staging'}, [], 0],
    ['record-once --process-video with a Gemini vision model needs no Ollama key', {...once, LKB_RECORD_ARGS: '--process-video --transcribe', WEBINAR_VISION_MODEL: 'gemini-x'}, ['OLLAMA_API_KEY'], 0],
    ['doctor mode checks no setting', {BOT_MODE: 'doctor'}, Object.keys(SETTINGS), 0],
  ];
  for (const [label, extra, drop, want] of allowed) {
    const w = world();
    try {
      const env = w.env(extra);
      for (const k of drop) delete env[k];
      const r = w.run(env);
      assert.equal(r.status, want, `${label}: ${r.out}`);
      assert.doesNotMatch(r.out, /bot-settings/, label);
    } finally { w.cleanup(); }
  }
  const w = world();   // the queue with transcribe off needs no Gemini key: it starts (SIGTERM ends the loop)
  try {
    const env = w.env({LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_TRANSCRIBE: '0', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_SLEEP: '1'});
    delete env.GEMINI_API_KEY;
    const r = w.runWithTerm(env, {waitEnds: 2, timeout: 120000});   // the standing tick (D-266) runs first, then the worker
    assert.doesNotMatch(r.out, /bot-settings/, r.out);
    assert.ok(nodeCalls(w).some((l) => l.includes('queue-worker.ts')), 'the queue worker started');
  } finally { w.cleanup(); }
  for (const [label, extra, drop, worker] of [
    ['queue with index on and transcribe off indexes nothing, so needs no work database', {LKB_SEND_NOW_QUEUE: '1', LKB_SEND_NOW_INDEX: '1', LKB_SEND_NOW_TRANSCRIBE: '0'}, ['MONGO_WORK_DB', 'GEMINI_API_KEY'], 'queue-worker.ts'],
    ['one calendar meeting at a time needs no capture slots (A9, D-258)', {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org'}, ['LKB_CAPTURE_SLOTS'], 'run-pipeline.mjs'],
  ]) {
    const w2 = world();
    try {
      const env = w2.env({...extra, LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_SLEEP: '1'});
      for (const k of drop) delete env[k];
      const r = w2.runWithTerm(env, {waitEnds: 2, timeout: 120000});
      assert.doesNotMatch(r.out, /bot-settings/, `${label}: ${r.out}`);
      assert.ok(nodeCalls(w2).some((l) => l.includes(worker)), `${label}: ${worker} started`);
    } finally { w2.cleanup(); }
  }
});

// Healthcheck (docker/meeting-bot/healthcheck.sh): run for real with stub xdpyinfo and pgrep on PATH. The pgrep stub
// matches its -f pattern (extended regex, like procps) against the command lines in $STUB_PROCS, one per line.
test('healthcheck: healthy in every run-mode shape (exec pipeline, queue loop, calendar loop between ticks); unhealthy without one', T, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lkb-hc-'));
  try {
    const bin = join(dir, 'bin'); mkdirSync(bin);
    const profile = join(dir, 'profile'); mkdirSync(profile);
    const procs = join(dir, 'procs');
    writeFileSync(join(bin, 'xdpyinfo'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'xdpyinfo'), 0o755);
    writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\n[ "$1" = -f ] || exit 3\ngrep -E -q -- "$2" "$STUB_PROCS"\n'); chmodSync(join(bin, 'pgrep'), 0o755);
    const run = (lines, extra = {}) => {
      writeFileSync(procs, lines.join('\n') + '\n');
      return spawnSync(SH, [posix(join(root, 'docker/meeting-bot/healthcheck.sh'))], {encoding: 'utf8', env: {
        ...process.env, PATH: bin + delimiter + (process.env.PATH ?? ''),
        STUB_PROCS: posix(procs), LKB_BOT_PROFILE_DIR: posix(profile), BOT_MODE: 'run', ...extra}}).status;
    };
    const tini = '/usr/bin/tini -s -- /usr/local/bin/bot-entrypoint';
    assert.equal(run([tini, 'node scripts/webinar/run-pipeline.mjs --run --watch']), 0, 'exec-ed legacy pipeline');
    assert.equal(run([tini, '/bin/sh /usr/local/bin/bot-entrypoint', 'node --import tsx scripts/webinar/send-now/queue-worker.ts --once --max-wait-s 300']), 0, 'queue loop');
    assert.equal(run([tini, '/bin/sh /usr/local/bin/bot-entrypoint', 'sleep 120']), 0, 'calendar or queue loop between steps');
    assert.equal(run([tini, '/bin/sh /usr/local/bin/bot-healthcheck', 'Xvfb :99']), 1, 'neither the pipeline nor the entrypoint loop is alive');
    assert.equal(run([tini, 'sh -c /bin/sh /usr/local/bin/bot-entrypoint', 'Xvfb :99']), 1, 'only a command line that STARTS with the entrypoint shell counts');
    assert.equal(run(['Xvfb :99'], {BOT_MODE: 'doctor'}), 0, 'doctor mode: display only');
    assert.equal(run([tini, '/bin/sh /usr/local/bin/bot-entrypoint'], {LKB_BOT_PROFILE_DIR: posix(join(dir, 'missing'))}), 1, 'profile dir missing');
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

// ---- D-265 W3: release the bucket lease on shutdown so a redeployed instance starts at once -------------------------------
// The stub gcloud logs "stub rm <object> actual-gen=<generation in the bucket> match=<precondition sent>" for every rm.
const rmLines = (w, obj) => w.log().filter((l) => l.startsWith(`stub rm ${obj} `));
const leaseReadsAfter = (w, i) => w.log().slice(i + 1).filter((l) => /^gcloud storage (objects describe|cat) gs:\/\/testbucket\/recorder\/lease( |$)/.test(l));

test('D-265 W3 (a) SIGTERM: after the final state upload the lease is deleted with the generation precondition of the lease this instance holds, in one call', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', LKB_LEASE_TTL_S: '60', LKB_SHUTDOWN_BUDGET_S: '30'}));   // wide budget: a loaded machine must not decide this test
    assert.equal(r.status, 143, r.out);
    const log = w.log();
    const iUp = log.findLastIndex((l) => /^gcloud storage cp \S+ gs:\/\/testbucket\/recorder\/state\.tar\.gz/.test(l));
    assert.ok(iUp >= 0, 'a final state upload happened');
    const rms = rmLines(w, 'lease');
    assert.equal(rms.length, 1, `one delete of the lease: ${rms}`);
    const m = /actual-gen=(\d+) match=(\d+)$/.exec(rms[0]);
    assert.ok(m && m[1] === m[2] && m[1] !== '0', `the precondition is the generation the lease had: ${rms[0]}`);
    assert.ok(log.indexOf(rms[0]) > iUp, 'the delete comes after the final upload');
    assert.ok(log.some((l) => /^gcloud storage rm gs:\/\/testbucket\/recorder\/lease --if-generation-match=\d+$/.test(l)), 'the delete is conditional');
    assert.equal(leaseReadsAfter(w, iUp).length, 0, 'no lease re-read after the upload: the generation the snapshot saw is reused');
    assert.equal(existsSync(w.bucketFile('lease')), false, 'lease released');
    assert.match(r.out, /lease released in \d+s/, 'the release logs how long it took');
  } finally { w.cleanup(); }
});

test('D-265 W3 (a2) a slow final snapshot cannot use up the budget the release needs: the lease is still released inside the shutdown budget', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', STUB_HANG_MATCH: 'gs://testbucket/recorder/state.tar.gz', LKB_STOP_WAIT_S: '1',
      LKB_SHUTDOWN_BUDGET_S: '6', LKB_LEASE_RELEASE_S: '2', LKB_GCLOUD_TIMEOUT_S: '60', LKB_LEASE_TTL_S: '60'}), {timeout: 80000});
    assert.equal(r.status, 143, r.out);
    assert.ok(r.ms < 12000, `the shutdown ended in ${r.ms} ms`);
    assert.equal(existsSync(w.bucketFile('lease')), false, `the lease is released although the snapshot hung: ${r.out}`);
    assert.equal(rmLines(w, 'lease').length, 1);
  } finally { w.cleanup(); }
});

test('D-265 W3 (b) another holder took the lease: nothing of theirs is deleted (taken before the snapshot, and taken after the final upload)', T, () => {
  for (const [label, env] of [['before the snapshot', {STUB_STEAL_ON_TERM: '1'}], ['after the final upload', {STUB_STEAL_AFTER_UPLOAD: '1'}]]) {
    const w = world();
    try {
      const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', LKB_LEASE_TTL_S: '60', LKB_SHUTDOWN_BUDGET_S: '30', ...env}));
      assert.equal(r.status, 143, `${label}: ${r.out}`);
      assert.equal(existsSync(w.bucketFile('lease')), true, `${label}: the other holder lease is still there`);
      assert.match(readFileSync(w.bucketFile('lease'), 'utf8'), /^holder=intruder/, `${label}: and unchanged`);
      assert.equal(readFileSync(w.bucketFile('lease') + '.gen', 'utf8').trim(), '99999', `${label}: same generation`);
      assert.match(r.out, /lease no longer ours; left in place/, label);
      for (const l of rmLines(w, 'lease')) {   // a delete may be attempted with a stale generation; the bucket refuses it
        const m = /actual-gen=(\d+) match=(\d+)$/.exec(l);
        assert.ok(m && m[1] !== m[2], `${label}: a delete of the lease only with a precondition that does not match the intruder: ${l}`);
      }
      assert.ok(rmLines(w, 'lease').length <= 1, `${label}: at most the one stale attempt`);
    } finally { w.cleanup(); }
  }
});

test('D-265 W3 (c) a failed release is logged and changes no exit status: SIGTERM still exits 143, a clean pipeline end still exits 0, the lease is left to expire', T, () => {
  for (const [label, run, want] of [['SIGTERM', (w, env) => w.runWithTerm(env), 143], ['normal end', (w, env) => w.run(env), 0]]) {
    const w = world();
    try {
      const r = run(w, w.bucketEnv({STUB_FAIL_RM: '1', LKB_LEASE_TTL_S: '60', LKB_SHUTDOWN_BUDGET_S: '30', ...(label === 'SIGTERM' ? {STUB_NODE_MODE: 'hang'} : {STUB_NODE_SLEEP: '1'})}));
      assert.equal(r.status, want, `${label}: ${r.out}`);
      assert.match(r.out, /lease release failed after \d+s \(it will expire\)/, label);
      assert.equal(existsSync(w.bucketFile('lease')), true, `${label}: the lease is still in the bucket`);
      assert.equal(rmLines(w, 'lease').length, 1, `${label}: one attempt, no retry loop`);
    } finally { w.cleanup(); }
  }
});

test('D-265 W3 invariant: no state restore without the lease (a lease held elsewhere stops the start before any state download)', T, () => {
  const w = world();
  try {
    w.seed('lease', Buffer.from(`holder=other\nexpires=${Math.floor(Date.now() / 1000) + 3600}\n`), 7); w.seed('state.tar.gz', stateTar());
    const r = w.run(w.bucketEnv());
    assert.equal(r.status, 75, r.out);
    assert.equal(stateDownloads(w).length, 0, 'no restore');
    assert.equal(rmLines(w, 'lease').length, 0, 'and the other holder lease is not deleted');
  } finally { w.cleanup(); }
});

// ---- D-265 W3 review fixes, D-266 wiring ---------------------------------------------------------------------------------
test('D-265 W3 (a3) a bucket call that IGNORES SIGTERM cannot eat the release reserve: its KILL grace is inside the window too', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', STUB_HANG_MATCH: 'gs://testbucket/recorder/state.tar.gz', STUB_HANG_IGNORE_TERM: '1',
      LKB_STOP_WAIT_S: '1', LKB_SHUTDOWN_BUDGET_S: '5', LKB_LEASE_RELEASE_S: '2', LKB_GCLOUD_TIMEOUT_S: '60', LKB_LEASE_TTL_S: '60'}), {timeout: 80000});
    assert.equal(r.status, 143, r.out);
    assert.equal(existsSync(w.bucketFile('lease')), false, `the lease is released although a call ignored TERM: ${r.out}`);
    assert.equal(rmLines(w, 'lease').length, 1);
    assert.match(r.out, /shutdown time budget used up/, 'the cut call is reported');
  } finally { w.cleanup(); }
});

test('D-265 W3 leading zeros: LKB_STOP_WAIT_S, LKB_SHUTDOWN_BUDGET_S and LKB_LEASE_RELEASE_S of 08 and 010 are decimal, they do not abort the shutdown', T, () => {
  for (const v of ['08', '010']) {
    const w = world();
    try {
      const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', LKB_LEASE_TTL_S: '60', LKB_STOP_WAIT_S: v, LKB_SHUTDOWN_BUDGET_S: v, LKB_LEASE_RELEASE_S: v}));
      assert.equal(r.status, 143, `${v}: ${r.out}`);
      assert.doesNotMatch(r.out, /too great|bad number|arithmetic|syntax error|not found/i, v);
      assert.equal(existsSync(w.bucketFile('lease')), false, `${v}: the lease is released`);
      assert.match(r.out, /lease released in \d+s/, v);
    } finally { w.cleanup(); }
  }
});

test('D-265 W3 the lease was renewed after the last read: the delete with the old generation is refused (412) and the second look deletes it with the new one', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'hang', STUB_RENEW_AFTER_UPLOAD: '1', LKB_LEASE_TTL_S: '60', LKB_SHUTDOWN_BUDGET_S: '30'}));
    assert.equal(r.status, 143, r.out);
    const rms = rmLines(w, 'lease').map((l) => /actual-gen=(\d+) match=(\d+)$/.exec(l));
    assert.equal(rms.length, 2, `refused once, then deleted: ${rms.length}`);
    assert.notEqual(rms[0][1], rms[0][2], 'the first delete used the stale generation');
    assert.equal(rms[1][1], rms[1][2], 'the second used the current one');
    assert.equal(existsSync(w.bucketFile('lease')), false, 'released');
    assert.match(r.out, /lease released in \d+s/);
  } finally { w.cleanup(); }
});

test('D-265 attendance markers: a tick ended by SIGTERM still prints its finished line', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.bucketEnv({LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', STUB_NODE_MODE: 'hang', LKB_LEASE_TTL_S: '60', LKB_SHUTDOWN_BUDGET_S: '30'}));
    const marks = r.out.split(/\r?\n/).filter((l) => /^\[bot-state\] attendance tick (started|finished \(exit \d+\))$/.test(l));
    assert.equal(marks.length, 2, marks.join(' | '));
    assert.equal(marks[0], '[bot-state] attendance tick started');
    assert.match(marks[1], /^\[bot-state\] attendance tick finished \(exit [1-9]\d*\)$/);
  } finally { w.cleanup(); }
});

test('D-266 R2 wiring: with LKB_SEND_NOW_QUEUE=1 the standing tick runs before the queue worker each loop; a failing tick is logged and the worker still runs', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_SEND_NOW_QUEUE: '1', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_FAIL_TICKS: '1'}), {pre: '0.3', waitEnds: 4, timeout: 120000});
    assert.ok([0, 143].includes(r.status), `exit ${r.status}: ${r.out}`);
    const found = nodeCalls(w).filter((l) => !l.includes('setup.mjs'));
    const seq = found.map((l) => l.includes('standing-tick.ts') ? 'S' : l.includes('queue-worker.ts') ? 'Q' : '?').join('');
    assert.match(seq, /^SQSQ/, `tick, worker, tick, worker...: ${seq}`);
    assert.doesNotMatch(seq, /SS|QQ|\?/, `strictly alternating, nothing else: ${seq}`);
    assert.ok(found.includes('node --import tsx scripts/webinar/send-now/standing-tick.ts --once'), 'the exact command');
    assert.match(r.out, /\[entrypoint\] standing tick failed \(exit 3\)/, 'the failing first tick is logged');
    assert.equal((r.out.match(/standing tick failed/g) ?? []).length, 1, 'only the first tick failed');
  } finally { w.cleanup(); }
});

test('D-266 R2 wiring: with LKB_SEND_NOW_QUEUE unset neither the standing tick nor the queue worker runs', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_MODE: 'hang'}));
    assert.ok([0, 143].includes(r.status), `exit ${r.status}: ${r.out}`);
    assert.ok(nodeCalls(w).some((l) => l.includes('--calendar-attendance-account')), 'the attendance tick ran');
    assert.ok(!nodeCalls(w).some((l) => l.includes('standing-tick.ts') || l.includes('queue-worker.ts')));
  } finally { w.cleanup(); }
});

test('D-266 R1 settings: LKB_ATTENDANCE_REGISTRATION=1 needs LKB_REGISTRATION_IDENTITY and, when a config path is named, an existing file; the flag unset changes nothing', T, () => {
  const IDENT = '{"firstName":"Do-not-print","lastName":"Me","email":"secret@example.org"}';
  const base = {LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_NODE_MODE: 'hang'};
  const refused = [
    ['identity missing', {LKB_ATTENDANCE_REGISTRATION: '1'}, /missing setting\(s\): LKB_REGISTRATION_IDENTITY/],
    ['identity blank', {LKB_ATTENDANCE_REGISTRATION: '1', LKB_REGISTRATION_IDENTITY: '   '}, /missing setting\(s\): LKB_REGISTRATION_IDENTITY/],
    ['config file missing', {LKB_ATTENDANCE_REGISTRATION: '1', LKB_REGISTRATION_IDENTITY: IDENT, LKB_WEBINAR_REGISTRATION_CONFIG: '/no/such/dir/secret-reg-config.json'}, /LKB_WEBINAR_REGISTRATION_CONFIG names a file that does not exist/],
  ];
  for (const [label, extra, want] of refused) {
    const w = world();
    try {
      const r = w.run(w.env({...base, ...extra}));
      assert.equal(r.status, 78, `${label}: ${r.out}`);
      assert.match(r.out, want, label);
      assert.ok(!r.out.includes('Do-not-print') && !r.out.includes('secret@example.org') && !r.out.includes('secret-reg-config'), `${label}: a value was printed`);
      assert.equal(nodeCalls(w).length, 0, `${label}: nothing started`);
    } finally { w.cleanup(); }
  }
  const started = [
    ['flag unset, no identity', {}],
    ['flag 0, no identity', {LKB_ATTENDANCE_REGISTRATION: '0'}],
    ['flag set, identity, no config', {LKB_ATTENDANCE_REGISTRATION: '1', LKB_REGISTRATION_IDENTITY: IDENT}],
    ['flag set, identity, inline JSON config', {LKB_ATTENDANCE_REGISTRATION: '1', LKB_REGISTRATION_IDENTITY: IDENT, LKB_WEBINAR_REGISTRATION_CONFIG: '{"python":"python3","profileDir":"/data/bot-profile"}'}],
    ['flag set, identity, config file that exists', {LKB_ATTENDANCE_REGISTRATION: '1', LKB_REGISTRATION_IDENTITY: IDENT, WANT_FILE: '1'}],
  ];
  for (const [label, extra] of started) {
    const w = world();
    try {
      const e = {...extra};
      if (e.WANT_FILE) { delete e.WANT_FILE; writeFileSync(join(w.dir, 'reg-config.json'), '{}'); e.LKB_WEBINAR_REGISTRATION_CONFIG = w.posix('reg-config.json'); }
      const r = w.runWithTerm(w.env({...base, ...e}));
      assert.ok([0, 143].includes(r.status), `${label}: exit ${r.status}: ${r.out}`);
      assert.doesNotMatch(r.out, /bot-settings/, label);
      assert.ok(nodeCalls(w).some((l) => l.includes('--calendar-attendance-account')), `${label}: the attendance tick ran`);
    } finally { w.cleanup(); }
  }
});

// ---- D-265 W3 fix cycle 2 ---------------------------------------------------------------------------------------------------
test('D-266 R2 wiring: a standing tick that hangs is ended after LKB_STANDING_TICK_TIMEOUT_S, logged, and the queue worker still runs', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_SEND_NOW_QUEUE: '1', LKB_ATTENDANCE_INTERVAL_S: '2', STUB_STANDING_HANG: '1', LKB_STANDING_TICK_TIMEOUT_S: '02'}), {pre: '6', timeout: 120000});
    assert.ok([0, 143].includes(r.status), `exit ${r.status}: ${r.out}`);
    assert.match(r.out, /\[entrypoint\] standing tick timed out \(2s\)/);
    const seq = nodeCalls(w).filter((l) => !l.includes('setup.mjs')).map((l) => l.includes('standing-tick.ts') ? 'S' : l.includes('queue-worker.ts') ? 'Q' : '?').join('');
    assert.match(seq, /^SQ/, `the worker ran after the hung tick: ${seq}`);
  } finally { w.cleanup(); }
});

test('D-266 R2 wiring: with an attendance account and the queue on, each loop is attendance tick, then standing tick, then queue worker', T, () => {
  const w = world();
  try {
    const r = w.runWithTerm(w.env({LKB_SEND_NOW_QUEUE: '1', LKB_ATTENDANCE_ACCOUNT: 'bot@example.org', LKB_ATTENDANCE_INTERVAL_S: '2'}), {pre: '0.3', waitEnds: 7, timeout: 120000});
    assert.ok([0, 143].includes(r.status), `exit ${r.status}: ${r.out}`);
    const seq = nodeCalls(w).filter((l) => !l.includes('setup.mjs')).map((l) => l.includes('--calendar-attendance-account') ? 'T' : l.includes('standing-tick.ts') ? 'S' : l.includes('queue-worker.ts') ? 'Q' : '?').join('');
    assert.ok(seq.length >= 7, seq);
    assert.match(seq, /^(TSQ)+(T|TS)?$/, `attendance, standing, queue, every loop: ${seq}`);
  } finally { w.cleanup(); }
});

test('D-265 W3 knob length guard: a value of 7+ digits (9223372036854775807) is ignored, so the shutdown deadline stays on (STOP_WAIT falls back to 3 s)', T, () => {
  const w = world();
  try {
    const big = '9223372036854775807';
    const r = w.runWithTerm(w.bucketEnv({STUB_NODE_MODE: 'ignore-term', LKB_LEASE_TTL_S: '60', LKB_STOP_WAIT_S: big, LKB_SHUTDOWN_BUDGET_S: big, LKB_LEASE_RELEASE_S: big}));
    assert.ok(r.status !== 0, `${r.status}: ${r.out}`);
    assert.match(r.out, /ignored SIGTERM for 3s/, 'STOP_WAIT defaulted');
    assert.ok(r.ms < 15000, `the shutdown ended in ${r.ms} ms`);
    assert.equal(existsSync(w.bucketFile('lease')), false, 'and the lease is released');
  } finally { w.cleanup(); }
});
