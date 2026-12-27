#!/bin/bash
# Docker Log Collector for Telerithm
# Collects logs from specified Docker containers and sends to Telerithm ingest API
#
# Remembers, per source and container, the last log line that was accepted by
# the ingest API, so a one-shot (cron) run only sends new lines and a follow
# (systemd) run resumes where it stopped instead of replaying the container
# history. The contract is at-least-once: the state only moves to a timestamp
# all of whose lines were accepted, and once a send for a container fails that
# container's state is frozen for the rest of its processing, so its next run
# re-reads from the last good timestamp (a failure costs duplicates, never
# loss); a failure for one container never freezes another container's state. A
# batch the API keeps rejecting therefore stalls that container's state and its
# later lines are re-sent on every run until the cause is fixed. A one-shot run
# exits non-zero if any send in it failed (after all containers were processed),
# so cron mail or monitoring notices; a follow run exits non-zero right after a
# failed send, so a Restart=always unit restarts into the last good state.

# This script handles an API key and a trace would print it, so tracing is
# switched off first (also covers SHELLOPTS=xtrace); the redirect keeps the
# trace of this command itself out of stderr.
{ set +x; } 2>/dev/null

set -euo pipefail

# Timestamps are compared as plain strings (the fixed-width RFC3339Nano form
# docker prints with --timestamps), which needs a byte-wise collation.
export LC_ALL=C

# Configuration
TELERITHM_API="${TELERITHM_API:-http://localhost:4000/api/v1}"
SOURCE_ID="${TELERITHM_SOURCE_ID:-}"
API_KEY="${TELERITHM_API_KEY:-}"
CONTAINERS="${TELERITHM_CONTAINERS:-}"
TAIL_LINES="${TELERITHM_TAIL_LINES:-100}"
FOLLOW="${TELERITHM_FOLLOW:-false}"
# An empty TELERITHM_STATE_DIR or XDG_STATE_HOME counts as unset (same style as
# the variables above); the state never goes anywhere near the API key.
STATE_DIR="${TELERITHM_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/telerithm-collector}"
# Largest number of log entries one ingest request may carry. It must equal
# MAX_INGEST_BATCH in backend/src/validation/schemas.ts: the ingest API answers
# 400 to a request with more entries, and a batch the API keeps refusing
# freezes that container's state and re-sends the same window on every later
# run. scripts/collect-docker-logs.test.sh pins the two values against each
# other, so a cap change on either side fails that test until both are moved.
MAX_INGEST_BATCH=1000
# A second cap, on the request body. The ingest route in
# backend/src/api/rest/router.ts parses it with express.json({ limit: "10mb" }),
# so a body over 10 MiB (10 x 1024 x 1024 bytes) is refused, and a batch past it would
# fail every run and freeze that container's state like one past the entry
# cap. Long lines reach that limit with far fewer than 1000 entries. The
# batch loop tracks the exact byte size of the body jq prints for the batch
# and sends the batch before an entry would take it past MAX_INGEST_BYTES (8
# MiB, below the limit with room for the wrapper). The count cap and this cap
# are independent; whichever is reached first sends the batch.
# scripts/collect-docker-logs.test.sh pins this value below the limit parsed
# from backend/src/api/rest/router.ts.
MAX_INGEST_BYTES=8388608
# One log line is cut to this many raw bytes plus a marker before it is
# batched, so a single line can never be a request the backend refuses (a
# fully escaped control-byte message grows up to six times). The cut is
# byte-wise (LC_ALL=C above); a cut inside a multi-byte UTF-8 sequence is
# replaced with U+FFFD when jq escapes the message.
MAX_MESSAGE_BYTES=1048576
# Test-only overrides: scripts/collect-docker-logs.test.sh sets these so its
# large-line cases reach the same branches with small fixtures. They are not a
# user setting. Only a positive decimal integer (at most 15 digits) that does
# not exceed the default is taken, so an override can lower a cap but never
# raise it past the backend limits; an empty, non-numeric, zero, oversized or
# larger-than-default value leaves the default above.
if [[ "${COLLECTOR_TEST_MAX_INGEST_BYTES:-}" =~ ^[1-9][0-9]{0,14}$ ]] \
  && [ "${COLLECTOR_TEST_MAX_INGEST_BYTES}" -le "${MAX_INGEST_BYTES}" ]; then
  MAX_INGEST_BYTES="${COLLECTOR_TEST_MAX_INGEST_BYTES}"
fi
if [[ "${COLLECTOR_TEST_MAX_MESSAGE_BYTES:-}" =~ ^[1-9][0-9]{0,14}$ ]] \
  && [ "${COLLECTOR_TEST_MAX_MESSAGE_BYTES}" -le "${MAX_MESSAGE_BYTES}" ]; then
  MAX_MESSAGE_BYTES="${COLLECTOR_TEST_MAX_MESSAGE_BYTES}"
fi

# SEND_FAILED freezes ONE container's state for the rest of its processing once
# one of its sends has failed, because a later accepted batch for the same
# container says nothing about the failed batch's lines (they sit at older
# timestamps the state would move past). process_container_logs resets it at the
# start of every container, so a failure for one container cannot freeze the
# state of the containers processed after it.
SEND_FAILED=0
# Remembers that some send failed anywhere in this run, so a one-shot (cron) run
# can exit non-zero at the end even though the freeze above is only per
# container. Never reset during the run.
RUN_SEND_FAILED=0

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

log_info() {
  echo -e "${GREEN}[INFO]${NC} $1"
}

log_warn() {
  echo -e "${YELLOW}[WARN]${NC} $1"
}

log_error() {
  echo -e "${RED}[ERROR]${NC} $1"
}

# Validate environment variables
if [ -z "$SOURCE_ID" ]; then
  log_error "TELERITHM_SOURCE_ID not set. Please set it to the source ID from Telerithm."
  log_info "Example: export TELERITHM_SOURCE_ID=src_abc123"
  exit 1
fi

if [ -z "$API_KEY" ]; then
  log_error "TELERITHM_API_KEY not set. Please set it to your Telerithm API key."
  log_info "Example: export TELERITHM_API_KEY=lf_abc123..."
  exit 1
fi

# True only for a non-empty string made of A-Z a-z 0-9 . _ ~ + / = -
# (the ^ and $ in the pattern anchor it to the whole string; bash does not
# use REG_NEWLINE, so $ does not match before a trailing newline). A
# pure bash test in the C locale with no external helper: if the test itself
# errors, the caller refuses, so the check cannot fail open.
is_plain_secret() {
  local LC_ALL=C re='^[A-Za-z0-9._~+/=-]+$'
  [[ $1 =~ $re ]]
}

# The key reaches curl through a config on a file descriptor (see send_logs).
# curl's config syntax is line based and quotes strings with " and escapes with
# \, so a key holding a newline, a quote, a backslash or any other character
# outside a plain token alphabet could end the quoted value and make curl
# parse what follows as further options (a second url, a write-out, a file://
# read). The key is therefore checked against an allow-list, not a deny-list:
# only A-Z a-z 0-9 and . _ ~ + / = - pass (ingest keys are lf_ plus 24 hex
# characters; the rest is headroom for base64), anything else, an empty key
# included, is refused with an error that does not print the key.
if ! is_plain_secret "$API_KEY"; then
  log_error "TELERITHM_API_KEY may only contain letters, digits and . _ ~ + / = - (refused, value not shown)."
  exit 1
fi

if [ -z "$CONTAINERS" ]; then
  log_error "TELERITHM_CONTAINERS not set. Please specify containers to monitor."
  log_info "Example: export TELERITHM_CONTAINERS='telerithm-backend-1 telerithm-frontend-1' (names from: docker ps --format '{{.Names}}')"
  exit 1
fi

INGEST_URL="${TELERITHM_API}/ingest/${SOURCE_ID}"

# Parse log level from message (heuristic)
parse_level() {
  local msg="$1"
  local msg_lower
  msg_lower=$(echo "$msg" | tr '[:upper:]' '[:lower:]')
  
  if [[ "$msg_lower" =~ (fatal|critical) ]]; then
    echo "fatal"
  elif [[ "$msg_lower" =~ error ]]; then
    echo "error"
  elif [[ "$msg_lower" =~ (warn|warning) ]]; then
    echo "warn"
  elif [[ "$msg_lower" =~ debug ]]; then
    echo "debug"
  else
    echo "info"
  fi
}

# Send log batch to Telerithm. The payload goes to curl on stdin
# (--data-binary @-), not as an argument: a large batch can exceed the argv
# size limit (ARG_MAX), which would fail the POST at exec time. --data-binary
# sends the bytes exactly as given (plain -d would also strip newlines).
# The ingest key is likewise kept out of curl's argv: a local process reads
# any command line through ps or /proc/<pid>/cmdline, so a key passed as a
# -H argument is world-readable on the machine for the whole request. It goes
# to curl through --config on a file descriptor instead: bash's process
# substitution hands curl a /dev/fd/N pipe, no file is written to disk, and
# the printf that builds the config line is a bash builtin, so the key never
# enters any process's argv. Only keys made of the allow-listed
# characters get here (see the validation above), so the config line needs no
# escaping.
send_logs() {
  local logs_json="$1"
  
  response=$(printf '%s' "$logs_json" | curl -s -w "\n%{http_code}" -X POST "$INGEST_URL" \
    --config <(printf 'header = "X-API-Key: %s"\n' "$API_KEY") \
    -H "Content-Type: application/json" \
    --data-binary @-)
  
  http_code=$(echo "$response" | tail -n1)
  # The body is everything but the last line: `sed '$d'` deletes that line on
  # both GNU and BSD sed, where a GNU-only negative-count `head` would fail
  # (the error body of a refused send would be lost on macOS).
  body=$(printf '%s\n' "$response" | sed '$d')
  
  # POST /ingest/:sourceId answers 202 Accepted
  if [ "$http_code" -eq 202 ]; then
    log_info "Sent batch successfully"
    return 0
  else
    log_error "Failed to send logs (HTTP $http_code): $body"
    return 1
  fi
}

# Remember that a send failed: that container's state is frozen for the rest of
# its processing (save_state refuses to write while SEND_FAILED is set), because
# a later accepted batch for the same container says nothing about the failed
# batch's lines, and saving past them would skip them for good. RUN_SEND_FAILED
# records the failure for the whole run so a one-shot run can exit non-zero at
# the end. A follow run has no next run of its own to lean on, so it exits
# non-zero right away instead of waiting for a stream that may never end:
# continuing could only send duplicates (the state cannot advance), and a
# systemd unit with Restart=always restarts the collector, which resumes from
# the last good timestamp. The follow run's `docker logs --follow` runs in a
# process substitution and is left running by this exit; killing it is not
# reliable across bash versions (see the README systemd section), so the unit
# must keep the default KillMode=control-group, which takes the child down too.
note_send_failure() {
  SEND_FAILED=1
  RUN_SEND_FAILED=1
  if [ "$FOLLOW" = "true" ]; then
    log_error "Follow mode exits after a failed send; the restart resumes from the last good state"
    exit 1
  fi
}

# Turn a state key (source id + container) into a safe file name: only
# A-Za-z0-9_.- survive, everything else becomes "_", so a container named
# "../x" can never put the state file outside the state directory.
sanitize_key() {
  local key="$1"
  printf '%s' "${key//[!A-Za-z0-9._-]/_}"
}

# Read the stored timestamp for a container into SINCE_TS ("" means no state).
# An empty, truncated or non-timestamp state file is treated as no state with
# a warning, never as a crash.
load_state() {
  local file="$1"
  SINCE_TS=""
  if [ ! -f "$file" ]; then
    return 0
  fi
  local ts
  ts=$(head -n 1 "$file" 2>/dev/null || true)
  if [[ "$ts" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]+Z$ ]]; then
    SINCE_TS="$ts"
  else
    log_warn "State file '$file' is empty or corrupt; treating it as no state (recent logs may be re-sent)"
  fi
}

# Record the timestamp for a container (file mode 0600). Only ever called
# after send_logs returned success, and only with a timestamp all of whose
# lines were accepted (see the batch loop). The state stays frozen for the rest
# of the container's processing once one of its sends has failed (see
# note_send_failure); this freeze is per container. Written atomically: the
# timestamp goes into a temp file made by mktemp in the state directory (same
# directory, so the mv is a rename), chmod 600 and then mv -f over the state
# file, so a reader never sees a truncated state and a write that fails midway
# leaves the previous state untouched. mktemp already creates 0600; the chmod
# re-applies it explicitly. A failed step removes the temp file and returns
# non-zero (set -e then ends the run: a state that cannot be saved must not
# look saved).
save_state() {
  if [ "$SEND_FAILED" -ne 0 ]; then
    return 0
  fi
  local file="$1"
  local ts="$2"
  local tmp
  if ! tmp=$(mktemp "$file.XXXXXX"); then
    return 1
  fi
  if ! printf '%s\n' "$ts" > "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  if ! chmod 600 "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  if ! mv -f "$tmp" "$file"; then
    rm -f "$tmp"
    return 1
  fi
}

# Process logs from a container
process_container_logs() {
  local container="$1"
  # Freeze is per container: a failed send for another container must not stop
  # this container's state from advancing (RUN_SEND_FAILED keeps the run-level
  # record for the end-of-run exit). See note_send_failure and save_state.
  SEND_FAILED=0
  local batch_size=50
  local logs_array="[]"
  local count=0
  # Exact byte size of the body `jq '{logs: .}'` prints for logs_array: 18
  # bytes for the empty batch, then 96 bytes of braces, quotes, keys,
  # indentation and separators per entry plus the entry's field values as jq
  # escaped them. scripts/collect-docker-logs.test.sh pins the figure against
  # the bodies the curl stub receives.
  local batch_bytes=18
  local entry_bytes=0
  # Last docker timestamp in the current batch; the state advances to it only
  # once the batch itself was accepted (per batch, not per line: the loop runs
  # in this shell, but a failed send must roll the whole batch back).
  local batch_last_ts=""
  # A batch may never end on a timestamp that has lines in a later batch:
  # batches are cut by count, but docker returns lines in (near) timestamp
  # order, so one timestamp can span the cut, and a state at that timestamp
  # would make the next run's --since skip the rest of the group for good. A
  # full batch is therefore held back until a timestamped line with a different
  # timestamp arrives (lines without a timestamp join the held batch; they are
  # not docker log lines and cannot split a group); at the stream end the last
  # group is complete by definition. This holds while timestamps do not
  # decrease: docker merges stdout and stderr and can interleave them slightly
  # out of order, so a saved timestamp guarantees all its lines accepted only
  # for non-decreasing timestamps. A group longer than MAX_INGEST_BATCH entries
  # or MAX_INGEST_BYTES bytes cannot be held back (the API refuses a request
  # over either cap), so a batch that reaches a cap is sent without saving any state: the group is not complete
  # yet, batch_last_ts is kept and the group's timestamp is saved by the next
  # held send or the final send, once the batch holding the group's last lines
  # was accepted. Such a group therefore goes out in several requests and the
  # state moves to its timestamp only after its last part was accepted; a
  # failure in between freezes the state like any other failed send, so the
  # group is re-sent whole (duplicates, never loss).
  local batch_full=0
  
  log_info "Collecting logs from: $container"
  
  # Check if container exists and is running
  if ! docker ps --format '{{.Names}}' | grep -q "^${container}$"; then
    log_warn "Container '$container' not found or not running. Skipping."
    return 0
  fi
  
  local state_file
  state_file="${STATE_DIR}/$(sanitize_key "${SOURCE_ID}__${container}")"
  load_state "$state_file"
  local since_ts="$SINCE_TS"
  
  # Build docker logs command. With state: --since that timestamp and no
  # --tail cap, so nothing between the last sent line and now is skipped.
  # Without state: the tail window (also in follow mode, so a first start
  # does not replay the whole container history).
  local docker_cmd="docker logs --timestamps"
  if [ "$FOLLOW" = "true" ]; then
    docker_cmd="$docker_cmd --follow"
  fi
  if [ -n "$since_ts" ]; then
    docker_cmd="$docker_cmd --since $since_ts"
  else
    docker_cmd="$docker_cmd --tail $TAIL_LINES"
  fi
  docker_cmd="$docker_cmd $container 2>&1"
  
  # Process logs line by line. The loop reads from a process substitution, not a
  # pipe: a piped loop runs in a subshell, so the batch left over after the loop
  # (fewer than $batch_size lines) would never be sent.
  local boundary_ts=""
  while IFS= read -r line; do
    # Set below only for a timestamped line that opens a new timestamp: then
    # every line in the pending batch is older, so that batch's last timestamp
    # is complete.
    boundary_ts=""
    # Parse timestamp (Docker format: 2026-03-21T07:30:00.123456789Z)
    if [[ "$line" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]+Z)\ (.*)$ ]]; then
      timestamp="${BASH_REMATCH[1]}"
      message="${BASH_REMATCH[2]}"
      # docker logs --since is inclusive, so the stored boundary line comes
      # back on every run; skip everything at or before the stored timestamp.
      if [ -n "$since_ts" ] && [[ ! "$timestamp" > "$since_ts" ]]; then
        continue
      fi
      if [ "$timestamp" != "$batch_last_ts" ]; then
        boundary_ts="$batch_last_ts"
      fi
      # A held-back full batch ends only here: this timestamped line has a
      # different timestamp, so the last timestamp of the batch is complete
      # and saving it cannot skip lines that belong to a later batch.
      if [ "$batch_full" -eq 1 ] && [ "$timestamp" != "$batch_last_ts" ]; then
        # The batch goes to jq on stdin (not as an argument: a large batch can
        # exceed ARG_MAX); the output is byte-identical to the old
        # `jq -n --argjson logs ... '{logs: $logs}'`.
        payload=$(printf '%s' "$logs_array" | jq '{logs: .}')
        if send_logs "$payload"; then
          log_info "Sent $count logs from $container"
          if [ -n "$batch_last_ts" ]; then
            save_state "$state_file" "$batch_last_ts"
          fi
        else
          note_send_failure
        fi
        logs_array="[]"
        count=0
        batch_bytes=18
        batch_last_ts=""
        batch_full=0
      fi
      batch_last_ts="$timestamp"
    else
      # No timestamp, use current time (such lines never advance the state:
      # this timestamp is not one docker would show for the line again)
      timestamp=$(date -u +"%Y-%m-%dT%H:%M:%S.%3NZ")
      message="$line"
    fi
    # Cap reached: the held send above cannot fire for this line (same
    # timestamp as the batch, or no docker timestamp at all), and a batch may
    # never grow past what the API accepts. Send it here WITHOUT saving state:
    # batch_last_ts is the group's timestamp and that group is not complete
    # (its remaining lines join the fresh batch below), so saving it now would
    # let a later --since skip them. The group's timestamp is saved by the next
    # held send or the final send instead, once the batch holding the group's
    # last lines was accepted. A failed forced send freezes this container's
    # state like every other failed send, so the group is re-sent whole.
    if [ "$count" -ge "$MAX_INGEST_BATCH" ]; then
      payload=$(printf '%s' "$logs_array" | jq '{logs: .}')
      if send_logs "$payload"; then
        log_info "Sent $count logs from $container (split batch)"
      else
        note_send_failure
      fi
      logs_array="[]"
      count=0
      batch_bytes=18
      batch_full=0
    fi
    
    # Parse log level (from the whole line, before any cut below)
    level=$(parse_level "$message")
    
    # One line must not be able to stall the container behind a body the
    # backend refuses: cut an over-long message (bytes, C locale) and mark it.
    if [ "${#message}" -gt "$MAX_MESSAGE_BYTES" ]; then
      message="${message:0:$MAX_MESSAGE_BYTES} [truncated by collector]"
    fi
    
    # Escape JSON
    message_escaped=$(printf '%s' "$message" | jq -Rs .)
    
    # Byte cap: when this entry would take the body past MAX_INGEST_BYTES, send
    # the batch first. If this line opens a new timestamp (boundary_ts, the
    # batch's last timestamp, is complete) the send saves it like a held send:
    # lines averaging over about 168 KB never fill a batch of 50, so without
    # this the state would never advance. Otherwise the line continues the
    # batch's last timestamp group (or has none) and the send is like the
    # count-cap send above: no state write, batch_last_ts kept, logged as a
    # split batch. A failure freezes this container's state either way. The
    # entry's own bytes are its escaped values (the quotes of message_escaped
    # are part of the 96) so batch_bytes + 96 + entry_bytes is the size the
    # body has with the entry in it. After a count-cap send the batch is empty
    # and nothing is sent twice; a truncated entry is far below the cap, so an
    # empty batch never needs a send of its own.
    entry_bytes=$(( ${#timestamp} + ${#level} + ${#container} + ${#message_escaped} - 2 ))
    if [ "$count" -gt 0 ] && [ $((batch_bytes + 96 + entry_bytes)) -gt "$MAX_INGEST_BYTES" ]; then
      payload=$(printf '%s' "$logs_array" | jq '{logs: .}')
      if send_logs "$payload"; then
        if [ -n "$boundary_ts" ]; then
          log_info "Sent $count logs from $container"
          save_state "$state_file" "$boundary_ts"
        else
          log_info "Sent $count logs from $container (split batch)"
        fi
      else
        note_send_failure
      fi
      logs_array="[]"
      count=0
      batch_bytes=18
      batch_full=0
    fi
    
    # Add to batch
    log_entry=$(cat <<EOF
{
  "timestamp": "$timestamp",
  "level": "$level",
  "service": "$container",
  "message": $message_escaped
}
EOF
)
    
    # Both values come from stdin (the entry is not baked into the program
    # string: a very long single log line could exceed ARG_MAX there); the
    # output matches the old `jq ". += [$log_entry]"`.
    logs_array=$(printf '%s\n%s' "$logs_array" "$log_entry" | jq -s '.[0] + [.[1]]')
    batch_bytes=$((batch_bytes + 96 + entry_bytes))
    count=$((count + 1))
    
    # The batch is full once the size is reached; it is sent when the next
    # timestamped line proves the trailing timestamp group complete (above),
    # so a saved timestamp never splits a group across batches.
    if [ $count -ge $batch_size ]; then
      batch_full=1
    fi
  done < <(eval "$docker_cmd")
  
  # Send remaining logs: the stream ended, so the last timestamp seen is
  # complete and safe to save.
  if [ $count -gt 0 ]; then
    # Batch to jq on stdin, as in the mid-loop send above.
    payload=$(printf '%s' "$logs_array" | jq '{logs: .}')
    if send_logs "$payload"; then
      log_info "Sent final $count logs from $container"
      if [ -n "$batch_last_ts" ]; then
        save_state "$state_file" "$batch_last_ts"
      fi
    else
      note_send_failure
    fi
  fi
}

# Main
main() {
  log_info "Starting Docker log collection"
  log_info "API: $TELERITHM_API"
  log_info "Source ID: $SOURCE_ID"
  log_info "Containers: $CONTAINERS"
  log_info "Follow mode: $FOLLOW"
  log_info "State dir: $STATE_DIR"
  
  # Check dependencies
  if ! command -v docker &> /dev/null; then
    log_error "docker command not found. Please install Docker."
    exit 1
  fi
  
  if ! command -v jq &> /dev/null; then
    log_error "jq command not found. Please install jq (sudo apt install jq)"
    exit 1
  fi
  
  if ! command -v curl &> /dev/null; then
    log_error "curl command not found. Please install curl."
    exit 1
  fi
  
  # State directory: 0700, it holds one small file per source and container.
  # A directory that already exists is tightened on every run (an older run
  # or a hand-made directory may have looser permissions); only when the
  # running user owns it, so a chmod that could not work is not attempted.
  if [ ! -d "$STATE_DIR" ]; then
    if ! mkdir -p "$STATE_DIR"; then
      log_error "Cannot create state directory $STATE_DIR"
      exit 1
    fi
    chmod 700 "$STATE_DIR"
  elif [ -O "$STATE_DIR" ]; then
    chmod 700 "$STATE_DIR"
  fi
  
  # Process each container
  for container in $CONTAINERS; do
    process_container_logs "$container"
  done
  
  log_info "Collection complete"
  
  # A one-shot (cron) run signals a failed send to cron mail or monitoring by
  # exiting non-zero, only after every container was processed (a follow run
  # already exited from note_send_failure). Each container whose send failed had
  # its own state frozen and will re-read from its last good timestamp next run;
  # containers whose sends were accepted kept their own state.
  if [ "$RUN_SEND_FAILED" -ne 0 ]; then
    log_error "One or more sends failed; the state of those containers did not advance (their lines are re-sent next run)"
    exit 1
  fi
}

# Run
main
