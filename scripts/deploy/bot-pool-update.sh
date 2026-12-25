#!/usr/bin/env bash
# D-265 W4: roll the lkb-bot worker pool to a new image, but ONLY when the bot is idle (no capture running).
#
#   COMMIT_SHA=<sha> scripts/deploy/bot-pool-update.sh <image>   wait for idle (never force), update, verify the revision is ready
#   scripts/deploy/bot-pool-update.sh --decide                   read log lines on stdin (oldest first), print "idle" or "busy <why>"
#                                                                exit 0 = idle, 1 = busy. Pure: no gcloud, used by the test.
#
# Idle signal (read-only Cloud Logging, worker pool lkb-bot, last BOT_DEPLOY_LOOKBACK_MIN minutes). Lines the bot already writes:
#   "[send-now-queue] claimed <id> (<platform>)"                   scripts/webinar/send-now/queue-worker.ts:97
#   "[send-now-queue] <id> finished: <state>"                      queue-worker.ts:113 (always runs, in a finally)
#   "[send-now-queue] <id> interrupted by shutdown"                queue-worker.ts:100 (counts as ended; "finished" follows)
#   "[bot-state] attendance tick started"                          calendar/scheduler capture start (W3 adds this to entrypoint.sh)
#   "[bot-state] attendance tick finished (exit 0)"                entrypoint.sh:876, or "[bot-attendance] tick failed (exit N)" for N != 0
# Busy = a claim whose last event is "claimed" (matched per id, so another job's "finished" never frees it), OR a tick whose last event
# is "started". FAIL CLOSED: no bot line at all in the window (any [bot-state]/[bot-attendance]/[send-now-queue]) = "cannot see the bot" =
# busy; a log read error = busy; a read that hits BOT_DEPLOY_LOG_LIMIT lines = busy (the oldest lines were cut off).
# Until the W3 "tick started" line is deployed, a calendar capture writes no start line and cannot be seen: then only the entrypoint's
# SIGTERM drain protects it. The idle verdict must hold on 2 consecutive reads BOT_DEPLOY_CONFIRM_S apart before anything is updated.
#
# Time: a wall-clock deadline (from script start, not summed sleeps). The idle wait ends at min(BOT_DEPLOY_MAX_WAIT_S,
# BOT_DEPLOY_STEP_BUDGET_S - BOT_DEPLOY_RESERVE_S); the update is refused (exit 75) if less than RESERVE_S (default 900) of the step budget
# would remain for update + verify. docker/meeting-bot/cloudbuild.yaml gives the Deploy step a 3300s timeout = 2400 wait + 900 reserve.
#
# Older-SHA race: before updating, the deployed image tag is read; if it is a commit that has COMMIT_SHA as an ancestor (or equals it)
# the update is SKIPPED (exit 0), so a slow older build cannot overwrite a newer one. Needs git history of the checkout; if git or the
# commits are unavailable the check is skipped with a warning and the race is NOT closed (last build to reach idle wins).
#
# Env: COMMIT_SHA (required; a manual `gcloud builds submit` has none: pass --substitutions=COMMIT_SHA=<git sha>) | BOT_DEPLOY_MAX_WAIT_S (10800)
# BOT_DEPLOY_POLL_S (60) | BOT_DEPLOY_CONFIRM_S (45) | BOT_DEPLOY_LOOKBACK_MIN (360, longer than any meeting) | BOT_DEPLOY_LOG_LIMIT (5000)
# BOT_DEPLOY_STEP_BUDGET_S (default MAX_WAIT+RESERVE) | BOT_DEPLOY_RESERVE_S (900) | BOT_DEPLOY_READY_WAIT_S (600) | BOT_DEPLOY_READY_POLL_S (10)
# GCP_PROJECT (vidysea-prod) | GCP_REGION (asia-south1) | BOT_POOL (lkb-bot) | DRY_RUN=1 prints the gcloud commands and runs nothing.
set -u

decide() {
  awk '
    function id_after(line, marker,   rest) { rest = substr(line, index(line, marker) + length(marker)); sub(/[ \t(].*$/, "", rest); return rest }
    /\[(bot-state|bot-attendance|send-now-queue)\]/ { alive = 1 }
    /\[bot-state\] attendance tick started/ { tick = 1; next }
    /\[bot-state\] attendance tick finished/ { tick = 0; next }
    /\[bot-attendance\] tick failed/ { tick = 0; next }
    /\[send-now-queue\] claimed / { id = id_after($0, "[send-now-queue] claimed "); if (id != "") { if (!(id in st)) order[++n] = id; st[id] = "busy" } next }
    /\[send-now-queue\] [^ ]+ (finished:|interrupted by shutdown)/ {
      rest = substr($0, index($0, "[send-now-queue] ") + 17); sub(/ .*$/, "", rest)
      if (rest in st) st[rest] = "done"; next }
    END { if (!alive) { print "busy no-log-lines (cannot see the bot)"; exit 1 }
          out = ""; if (tick) out = " attendance-tick"
          for (i = 1; i <= n; i++) if (st[order[i]] == "busy") out = out " " order[i]
          if (out == "") { print "idle"; exit 0 } print "busy" out; exit 1 }'
}

last_claim() { awk '/\[send-now-queue\] claimed / { t = $1 } END { print (t == "" ? "none in window" : t) }'; }

if [ "${1:-}" = "--decide" ]; then decide; exit $?; fi

IMAGE="${1:-}"
if [ -z "$IMAGE" ]; then echo "usage: COMMIT_SHA=<sha> $0 <image> | --decide" >&2; exit 64; fi
if [ -z "${COMMIT_SHA:-}" ]; then
  echo "[bot-deploy] ERROR: COMMIT_SHA is empty. A manual 'gcloud builds submit' has no commit; pass --substitutions=COMMIT_SHA=<git sha> (docker/meeting-bot/cloudbuild.yaml) or export COMMIT_SHA for a direct run." >&2
  exit 64
fi

PROJECT="${GCP_PROJECT:-vidysea-prod}"; REGION="${GCP_REGION:-asia-south1}"; POOL="${BOT_POOL:-lkb-bot}"
MAX_WAIT="${BOT_DEPLOY_MAX_WAIT_S:-10800}"; POLL="${BOT_DEPLOY_POLL_S:-60}"; CONFIRM="${BOT_DEPLOY_CONFIRM_S:-45}"
LOOKBACK="${BOT_DEPLOY_LOOKBACK_MIN:-360}"; LIMIT="${BOT_DEPLOY_LOG_LIMIT:-5000}"; RESERVE="${BOT_DEPLOY_RESERVE_S:-900}"
READY_WAIT="${BOT_DEPLOY_READY_WAIT_S:-600}"; READY_POLL="${BOT_DEPLOY_READY_POLL_S:-10}"; DRY="${DRY_RUN:-0}"
BUDGET="${BOT_DEPLOY_STEP_BUDGET_S:-$((MAX_WAIT + RESERVE))}"

posint() {  # name value min
  case "$2" in ''|*[!0-9]*) echo "[bot-deploy] ERROR: $1 must be an integer >= $3 (got '$2')" >&2; exit 64 ;; esac
  if [ "$2" -lt "$3" ]; then echo "[bot-deploy] ERROR: $1 must be an integer >= $3 (got '$2')" >&2; exit 64; fi
}
posint BOT_DEPLOY_POLL_S "$POLL" 1; posint BOT_DEPLOY_CONFIRM_S "$CONFIRM" 1; posint BOT_DEPLOY_MAX_WAIT_S "$MAX_WAIT" 0
posint BOT_DEPLOY_LOOKBACK_MIN "$LOOKBACK" 1; posint BOT_DEPLOY_LOG_LIMIT "$LIMIT" 1; posint BOT_DEPLOY_RESERVE_S "$RESERVE" 0
posint BOT_DEPLOY_STEP_BUDGET_S "$BUDGET" 0; posint BOT_DEPLOY_READY_WAIT_S "$READY_WAIT" 0; posint BOT_DEPLOY_READY_POLL_S "$READY_POLL" 1

# Newest LIMIT lines first from Cloud Logging, reversed here to oldest-first.
read_logs() {
  gcloud logging read "resource.type=\"cloud_run_worker_pool\" AND resource.labels.worker_pool_name=\"$POOL\" AND (textPayload:\"[send-now-queue]\" OR textPayload:\"[bot-state]\" OR textPayload:\"[bot-attendance]\")" \
    --project "$PROJECT" --freshness "${LOOKBACK}m" --order desc --limit "$LIMIT" --format 'value(timestamp,textPayload)' \
    | awk '{ a[NR] = $0 } END { for (i = NR; i >= 1; i--) print a[i] }'
}

# [ASSUMPTION] value() paths below (spec.template.spec.containers[0].image, status.latestCreatedRevisionName, status.latestReadyRevisionName)
# are from the JSON of one read-only describe; verify with one read-only describe --format=value(...) before trigger creation.
DESC_FMT='value(spec.template.spec.containers[0].image,status.latestCreatedRevisionName,status.latestReadyRevisionName)'
UPDATE=(gcloud beta run worker-pools update "$POOL" --image "$IMAGE" --project "$PROJECT" --region "$REGION" --quiet)

if [ "$DRY" = "1" ]; then
  echo "[bot-deploy] DRY_RUN: would read logs: gcloud logging read <bot lines of $POOL, newest ${LIMIT}, last ${LOOKBACK}m> --project $PROJECT"
  echo "[bot-deploy] DRY_RUN: would wait up to ${MAX_WAIT}s (poll ${POLL}s, budget ${BUDGET}s, reserve ${RESERVE}s) for idle on 2 reads ${CONFIRM}s apart, never forcing"
  echo "[bot-deploy] DRY_RUN: would read the deployed image and skip if it is a descendant of $COMMIT_SHA"
  echo "[bot-deploy] DRY_RUN: ${UPDATE[*]}"
  echo "[bot-deploy] DRY_RUN: would verify: gcloud beta run worker-pools describe $POOL --project $PROJECT --region $REGION (latest ready = latest created, image = $IMAGE)"
  exit 0
fi

now() { date +%s; }
START="$(now)"
eff=$((BUDGET - RESERVE)); if [ "$eff" -gt "$MAX_WAIT" ]; then eff="$MAX_WAIT"; fi
if [ "$eff" -lt 0 ]; then
  echo "[bot-deploy] ERROR: budget ${BUDGET}s is smaller than the ${RESERVE}s reserve for update+verify; NOT updating $POOL." >&2; exit 75
fi
DEADLINE=$((START + eff))
HARD_END=$((START + BUDGET))

streak=0; verdict=""; lastclaim="none in window"
while :; do
  rc=1
  if lines="$(read_logs)"; then
    n="$(printf '%s' "$lines" | grep -c '')"
    if [ "$n" -ge "$LIMIT" ]; then verdict="busy log-limit-reached (${n} lines; cannot rule out an older claim)"
    else verdict="$(printf '%s\n' "$lines" | decide)"; rc=$?; lastclaim="$(printf '%s\n' "$lines" | last_claim)"; fi
  else
    verdict="busy log-read-failed"
  fi
  if [ "$rc" -eq 0 ]; then
    streak=$((streak + 1))
    echo "[bot-deploy] idle read $streak of 2 (last claim: $lastclaim)"
    if [ "$streak" -ge 2 ]; then break; fi
    sleep_for="$CONFIRM"
  else
    streak=0
    echo "[bot-deploy] waiting: $verdict (last claim: $lastclaim; $(( $(now) - START ))s of ${eff}s used)"
    sleep_for="$POLL"
  fi
  left=$((DEADLINE - $(now)))
  if [ "$left" -le 0 ]; then
    echo "[bot-deploy] ERROR: no 2 consecutive idle reads within ${eff}s (last: $verdict); NOT updating $POOL. Re-run the build later." >&2
    exit 75
  fi
  if [ "$sleep_for" -gt "$left" ]; then sleep_for="$left"; fi
  sleep "$sleep_for"
done

if [ $(( $(now) + RESERVE )) -gt "$HARD_END" ]; then
  echo "[bot-deploy] ERROR: step budget ${BUDGET}s leaves less than ${RESERVE}s for update+verify; NOT updating $POOL." >&2; exit 75
fi

# What is deployed now (also the rollback point if the new revision never becomes ready).
if ! prev="$(gcloud beta run worker-pools describe "$POOL" --project "$PROJECT" --region "$REGION" --format "$DESC_FMT")"; then
  echo "[bot-deploy] ERROR: cannot read the current pool state; NOT updating $POOL." >&2; exit 1
fi
prev_img="$(printf '%s' "$prev" | cut -f1)"; prev_rev="$(printf '%s' "$prev" | cut -f3)"; prev_tag="${prev_img##*:}"
case "$prev_tag" in
  ''|*[!0-9a-fA-F]*) echo "[bot-deploy] WARNING: deployed tag '$prev_tag' is not a commit; the older-SHA check is skipped" >&2 ;;
  *)
    git merge-base --is-ancestor "$COMMIT_SHA" "$prev_tag" >/dev/null 2>&1; grc=$?
    if [ "$grc" -eq 0 ]; then
      echo "[bot-deploy] deployed $prev_tag already contains $COMMIT_SHA; not updating (an older or equal build never overwrites a newer one)."; exit 0
    elif [ "$grc" -ne 1 ]; then
      echo "[bot-deploy] WARNING: git cannot compare $COMMIT_SHA with $prev_tag (exit $grc: no history or unknown commit); older-SHA check skipped, the race is open" >&2
    fi ;;
esac

echo "[bot-deploy] ${UPDATE[*]}"
if ! "${UPDATE[@]}"; then
  echo "[bot-deploy] ERROR: worker-pools update failed; the pool may still serve $prev_rev (image $prev_img)" >&2; exit 1
fi

# Verify: the pool serves the new image and its latest revision is ready.
elapsed=0
while :; do
  desc="$(gcloud beta run worker-pools describe "$POOL" --project "$PROJECT" --region "$REGION" --format "$DESC_FMT")" || desc=""
  img="$(printf '%s' "$desc" | cut -f1)"; created="$(printf '%s' "$desc" | cut -f2)"; ready="$(printf '%s' "$desc" | cut -f3)"
  if [ "$img" = "$IMAGE" ] && [ -n "$created" ] && [ "$created" = "$ready" ]; then
    echo "[bot-deploy] OK: $POOL is on $IMAGE, revision $ready is ready"; exit 0
  fi
  if [ "$elapsed" -ge "$READY_WAIT" ]; then
    echo "[bot-deploy] ERROR: after ${READY_WAIT}s image=$img created=$created ready=$ready (wanted $IMAGE). previous revision $prev_rev (image $prev_img): manual rollback = redeploy that image with 'gcloud beta run worker-pools update $POOL --image $prev_img'." >&2
    exit 1
  fi
  sleep "$READY_POLL"; elapsed=$((elapsed + READY_POLL))
done
