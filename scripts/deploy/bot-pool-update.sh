#!/usr/bin/env bash
# D-265 W4: roll the lkb-bot worker pool to a new image, but ONLY when the bot is idle (no capture running).
#
#   scripts/deploy/bot-pool-update.sh <image>          wait for idle (never force), update, verify the revision is ready
#   scripts/deploy/bot-pool-update.sh --decide         read log lines on stdin (oldest first), print "idle" or "busy <ids>"
#                                                      exit 0 = idle, 1 = busy. Pure: no gcloud, used by the test.
#
# Idle signal (read-only Cloud Logging, worker pool lkb-bot, last BOT_DEPLOY_LOOKBACK_MIN minutes). The bot already writes:
#   "[send-now-queue] claimed <id> (<platform>)"                   scripts/webinar/send-now/queue-worker.ts:97
#   "[send-now-queue] <id> finished: <state>"                      queue-worker.ts:113 (always runs, in a finally)
#   "[send-now-queue] <id> interrupted by shutdown"                queue-worker.ts:100 (counts as ended; "finished" follows)
# A job whose last event is "claimed" is busy. Events are matched per id, so a "finished" for another job never frees it.
# KNOWN GAP: a scheduler (attendance tick) capture writes no start line (docker/meeting-bot/entrypoint.sh logs only
# "[bot-state] attendance tick finished" at the end), so it cannot be seen from logs. Closing that needs a start marker in
# entrypoint.sh; until then the pool update relies on the entrypoint's SIGTERM drain for a scheduler capture in flight.
#
# Env: BOT_DEPLOY_MAX_WAIT_S (default 10800) total wait for idle; BOT_DEPLOY_POLL_S (60); BOT_DEPLOY_LOOKBACK_MIN (360, longer than
# any meeting so an old claim is not forgotten); BOT_DEPLOY_READY_WAIT_S (600); GCP_PROJECT (vidysea-prod); GCP_REGION
# (asia-south1); BOT_POOL (lkb-bot); DRY_RUN=1 prints the gcloud commands and runs nothing.
set -u

decide() {
  awk '
    function id_after(line, marker,   rest) { rest = substr(line, index(line, marker) + length(marker)); sub(/[ \t(].*$/, "", rest); return rest }
    /\[send-now-queue\] claimed / { id = id_after($0, "[send-now-queue] claimed "); if (id != "") { if (!(id in st)) order[++n] = id; st[id] = "busy" } next }
    /\[send-now-queue\] [^ ]+ (finished:|interrupted by shutdown)/ {
      rest = substr($0, index($0, "[send-now-queue] ") + 17); sub(/ .*$/, "", rest)
      if (rest in st) st[rest] = "done"; next }
    END { out = ""; for (i = 1; i <= n; i++) if (st[order[i]] == "busy") out = out " " order[i]
          if (out == "") { print "idle"; exit 0 } print "busy" out; exit 1 }'
}

if [ "${1:-}" = "--decide" ]; then decide; exit $?; fi

IMAGE="${1:-}"
if [ -z "$IMAGE" ]; then echo "usage: $0 <image> | --decide" >&2; exit 64; fi
PROJECT="${GCP_PROJECT:-vidysea-prod}"; REGION="${GCP_REGION:-asia-south1}"; POOL="${BOT_POOL:-lkb-bot}"
MAX_WAIT="${BOT_DEPLOY_MAX_WAIT_S:-10800}"; POLL="${BOT_DEPLOY_POLL_S:-60}"; LOOKBACK="${BOT_DEPLOY_LOOKBACK_MIN:-360}"
READY_WAIT="${BOT_DEPLOY_READY_WAIT_S:-600}"; DRY="${DRY_RUN:-0}"

read_logs() {  # oldest first: "<timestamp><TAB><textPayload>"
  gcloud logging read "resource.type=\"cloud_run_worker_pool\" AND resource.labels.worker_pool_name=\"$POOL\" AND textPayload:\"[send-now-queue]\"" \
    --project "$PROJECT" --freshness "${LOOKBACK}m" --order asc --limit 5000 --format 'value(timestamp,textPayload)'
}

UPDATE=(gcloud beta run worker-pools update "$POOL" --image "$IMAGE" --project "$PROJECT" --region "$REGION" --quiet)
if [ "$DRY" = "1" ]; then
  echo "[bot-deploy] DRY_RUN: would read logs: gcloud logging read <send-now-queue lines of $POOL, last ${LOOKBACK}m> --project $PROJECT"
  echo "[bot-deploy] DRY_RUN: would wait up to ${MAX_WAIT}s (poll ${POLL}s) for idle, never forcing"
  echo "[bot-deploy] DRY_RUN: ${UPDATE[*]}"
  echo "[bot-deploy] DRY_RUN: would verify: gcloud beta run worker-pools describe $POOL --project $PROJECT --region $REGION (latest ready = latest created, image = $IMAGE)"
  exit 0
fi

waited=0
while :; do
  if lines="$(read_logs 2>&1)"; then
    verdict="$(printf '%s\n' "$lines" | decide)"; rc=$?
    if [ "$rc" -eq 0 ]; then echo "[bot-deploy] bot is idle ($verdict)"; break; fi
    echo "[bot-deploy] waiting: $verdict (waited ${waited}s of ${MAX_WAIT}s)"
  else
    echo "[bot-deploy] cannot read logs, treating the bot as busy: $(printf '%s' "$lines" | head -c 300)" >&2
  fi
  if [ "$waited" -ge "$MAX_WAIT" ]; then
    echo "[bot-deploy] ERROR: the bot stayed busy for ${MAX_WAIT}s; NOT updating $POOL. Re-run the build later." >&2
    exit 75
  fi
  sleep "$POLL"; waited=$((waited + POLL))
done

echo "[bot-deploy] ${UPDATE[*]}"
"${UPDATE[@]}" || { echo "[bot-deploy] ERROR: worker-pools update failed" >&2; exit 1; }

# Verify: the pool serves the new image and its latest revision is ready.
elapsed=0
while :; do
  desc="$(gcloud beta run worker-pools describe "$POOL" --project "$PROJECT" --region "$REGION" \
    --format 'value(spec.template.spec.containers[0].image,status.latestCreatedRevisionName,status.latestReadyRevisionName)' 2>&1)"
  img="$(printf '%s' "$desc" | cut -f1)"; created="$(printf '%s' "$desc" | cut -f2)"; ready="$(printf '%s' "$desc" | cut -f3)"
  if [ "$img" = "$IMAGE" ] && [ -n "$created" ] && [ "$created" = "$ready" ]; then
    echo "[bot-deploy] OK: $POOL is on $IMAGE, revision $ready is ready"; exit 0
  fi
  if [ "$elapsed" -ge "$READY_WAIT" ]; then
    echo "[bot-deploy] ERROR: after ${READY_WAIT}s image=$img created=$created ready=$ready (wanted $IMAGE)" >&2; exit 1
  fi
  sleep 10; elapsed=$((elapsed + 10))
done
