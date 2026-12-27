#!/usr/bin/env bash
# Tests for scripts/collect-docker-logs.sh. Runs the collector against a stub
# `docker` and a stub `curl` placed first on PATH (jq is real), so no Docker
# daemon, no ingest API and no network are touched. HOME, XDG_STATE_HOME and
# any explicit TELERITHM_STATE_DIR point into a scratch directory made by
# mktemp, so the real HOME is never written to.
#
# Usage: bash scripts/collect-docker-logs.test.sh
# Must pass under bash 3.2 (/bin/bash on macOS) and bash 5.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COLLECT_SH="${SCRIPT_DIR}/collect-docker-logs.sh"

# A failed mktemp must stop the run before the cleanup trap exists: an empty
# SCRATCH would otherwise point the trap at the caller's directory.
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/collect-docker-logs-test.XXXXXX")" \
  || { echo "FATAL: mktemp failed" >&2; exit 2; }
if [ -z "${SCRATCH}" ] || [ ! -d "${SCRATCH}" ]; then
  echo "FATAL: no scratch directory" >&2
  exit 2
fi
remove_scratch() {
  case "$1" in /*) ;; *) return 0 ;; esac
  case "${1##*/}" in collect-docker-logs-test.?*) ;; *) return 0 ;; esac
  rm -rf "$1"
}
trap 'remove_scratch "${SCRATCH}"' EXIT

export HOME="${SCRATCH}/home"
mkdir -p "${HOME}"
case "${HOME}" in
  "${SCRATCH}"/*) ;;
  *) echo "FATAL: HOME is not inside the scratch directory" >&2; exit 2 ;;
esac

# --- stub docker --------------------------------------------------------------
# Steered by environment variables:
#   STUB_RUNNING    container names `ps --format {{.Names}}` lists (space separated)
#   STUB_LOG_FILE   file whose content `docker logs` prints (docker's own
#                   --timestamps format: fixed-width 9-digit fractions, the
#                   assumption that makes the collector's string comparison
#                   and docker's --since filtering agree)
# Every docker invocation is appended to $STUB_DOCKER_LOG as one argv line.
STUB_DIR="${SCRATCH}/stubbin"
mkdir -p "${STUB_DIR}"
cat > "${STUB_DIR}/docker" <<'STUB'
#!/bin/bash
echo "docker $*" >> "${STUB_DOCKER_LOG}"
case "${1:-}" in
  ps)
    # shellcheck disable=SC2086
    printf '%s\n' ${STUB_RUNNING:-} ;;
  logs)
    cat "${STUB_LOG_FILE:?stub docker: STUB_LOG_FILE not set}" ;;
  *) exit 98 ;;
esac
exit 0
STUB
# The curl stub answers STUB_HTTP (default 202) to every POST, except that
# STUB_FAIL_CALL=<n> makes the n-th POST alone answer 500 (a POST-numbered
# failure, so a scenario can fail one batch mid-run and accept the others).
# Every POST is appended to $STUB_CURL_LOG and every ACCEPTED payload to
# $STUB_CURL_OK (which is only reset when a scenario says so, so acceptance
# can be checked across runs); the call number is kept in $STUB_CURL_N
# (reset per run_collector). A POST whose arguments carry `--data-binary @-`
# reads its payload from stdin instead (one line appended to $STUB_CURL_STDIN
# per such POST, so a scenario can prove the payload came through stdin).
# Every call also appends its whole argv to $STUB_CURL_ARGV (one line per
# argument, one `--curl-argv--` marker line per call, so a scenario can
# search argv per call or as a whole) and the content of every --config/-K
# file it is given to $STUB_CURL_CONFIG (the collector passes the API key
# header through such a config on a file descriptor, never through argv).
cat > "${STUB_DIR}/curl" <<'STUB'
#!/bin/bash
printf '%s\n' --curl-argv-- >> "${STUB_CURL_ARGV}"
for arg in "$@"; do printf '%s\n' "$arg" >> "${STUB_CURL_ARGV}"; done
payload=""
prev=""
stdin_payload=0
for a in "$@"; do
  if [ "${prev}" = "-d" ]; then payload="$a"; fi
  if [ "${prev}" = "--data-binary" ] && [ "$a" = "@-" ]; then stdin_payload=1; fi
  if [ "${prev}" = "--config" ] || [ "${prev}" = "-K" ]; then
    cat -- "$a" >> "${STUB_CURL_CONFIG}"
  fi
  case "$a" in
    --config=*) cat -- "${a#--config=}" >> "${STUB_CURL_CONFIG}" ;;
  esac
  prev="$a"
done
if [ "${stdin_payload}" -eq 1 ]; then
  payload="$(cat)"
  printf '%s\n' stdin >> "${STUB_CURL_STDIN}"
fi
printf '%s\n' "$payload" >> "${STUB_CURL_LOG}"
n=1
if [ -s "${STUB_CURL_N}" ]; then n=$(($(cat "${STUB_CURL_N}") + 1)); fi
printf '%s\n' "$n" > "${STUB_CURL_N}"
code="${STUB_HTTP:-202}"
if [ -n "${STUB_FAIL_CALL:-}" ] && [ "$n" -eq "${STUB_FAIL_CALL}" ]; then code=500; fi
if [ "${code}" != "500" ]; then printf '%s\n' "$payload" >> "${STUB_CURL_OK}"; fi
printf 'accepted\n'
printf '\n%s\n' "$code"
exit 0
STUB
chmod +x "${STUB_DIR}/docker" "${STUB_DIR}/curl"
export PATH="${STUB_DIR}:${PATH}"
export STUB_DOCKER_LOG="${SCRATCH}/docker.log"
export STUB_CURL_LOG="${SCRATCH}/curl.log"
export STUB_CURL_N="${SCRATCH}/curl.n"
export STUB_CURL_OK="${SCRATCH}/curl-accepted.log"
export STUB_CURL_STDIN="${SCRATCH}/curl.stdin"
export STUB_CURL_ARGV="${SCRATCH}/curl.argv"
export STUB_CURL_CONFIG="${SCRATCH}/curl.config"
: > "${STUB_DOCKER_LOG}"
: > "${STUB_CURL_LOG}"
: > "${STUB_CURL_N}"
: > "${STUB_CURL_OK}"
: > "${STUB_CURL_STDIN}"
: > "${STUB_CURL_ARGV}"
: > "${STUB_CURL_CONFIG}"
export STUB_LOG_FILE="${SCRATCH}/logs.txt"
export STUB_RUNNING="c1"

API_KEY_USED="lf_secret_zzz999"

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }

# run_collector [VAR=val ...]: clears both stub logs, runs the collector with a
# clean set of TELERITHM_* variables, leaves the status in RC and the output
# (stdout and stderr) in OUT. Scenario toggles are passed as arguments so no
# scenario can inherit another one's environment.
run_collector() {
  : > "${STUB_DOCKER_LOG}"
  : > "${STUB_CURL_LOG}"
  : > "${STUB_CURL_N}"
  RC=0
  OUT="$(env -u XDG_STATE_HOME -u TELERITHM_STATE_DIR -u TELERITHM_FOLLOW \
    -u TELERITHM_TAIL_LINES -u STUB_HTTP -u STUB_FAIL_CALL \
    TELERITHM_API="http://stub.invalid/api/v1" \
    TELERITHM_SOURCE_ID="src_test" \
    TELERITHM_API_KEY="${API_KEY_USED}" \
    TELERITHM_CONTAINERS="c1" \
    COLLECTOR_TEST_MAX_INGEST_BYTES="${OVR_B:-}" \
    COLLECTOR_TEST_MAX_MESSAGE_BYTES="${OVR_M:-}" \
    "$@" \
    bash "${COLLECT_SH}" 2>&1)" || RC=$?
  # The "|| RC=$?" keeps a non-zero collector exit (follow mode stops on a
  # failed send) from tripping the CI step's "bash -e"; RC holds it either way.
}

# logs_lines <file> <ts1> <text1> [<ts2> <text2> ...]: write docker log output
logs_lines() {
  local f="$1"; shift
  : > "${f}"
  while [ "$#" -gt 0 ]; do
    printf '%s %s\n' "$1" "$2" >> "${f}"
    shift 2
  done
}

# messages: comma-joined message field of every payload received since reset
messages() {
  jq -s -r '[.[].logs[].message] | join(",")' "${STUB_CURL_LOG}" 2>/dev/null
}

# first_batch_len: number of log entries in the first POST payload received
first_batch_len() {
  jq -s '[.[0].logs[]] | length' "${STUB_CURL_LOG}" 2>/dev/null
}

batches() {
  grep -c '"logs"' "${STUB_CURL_LOG}" 2>/dev/null || true
}

mode_of() {
  if stat -c '%a' "$1" >/dev/null 2>&1; then
    stat -c '%a' "$1"
  else
    stat -f '%Lp' "$1"
  fi
}

TS1="2026-03-21T07:30:01.000000000Z"
TS2="2026-03-21T07:30:02.000000000Z"
TS3="2026-03-21T07:30:03.000000000Z"
TS4="2026-03-21T07:30:04.000000000Z"

# --- 1. first run, no state: today's behaviour, state written ------------------
logs_lines "${STUB_LOG_FILE}" "${TS1}" "first" "${TS2}" "second" "${TS3}" "third"
run_collector
if [ "${RC}" -eq 0 ]; then ok "first run: exit 0"; else bad "first run: rc=${RC} out=${OUT}"; fi
if grep -q '^docker logs --timestamps --tail 100 c1$' "${STUB_DOCKER_LOG}"; then
  ok "first run: --tail 100, no --since"
else bad "first run: docker argv: $(cat "${STUB_DOCKER_LOG}")"; fi
if ! grep -q -- '--since' "${STUB_DOCKER_LOG}"; then ok "first run: no --since at all"; else bad "first run: unexpected --since"; fi
if [ "$(messages)" = "first,second,third" ]; then ok "first run: all three lines sent"; else bad "first run: messages=$(messages) out=${OUT}"; fi
if [ "$(batches)" = "1" ]; then ok "first run: one batch"; else bad "first run: batches=$(batches)"; fi
STATE="${HOME}/.local/state/telerithm-collector"
if [ "$(cat "${STATE}/src_test__c1" 2>/dev/null)" = "${TS3}" ]; then
  ok "first run: default state file (XDG unset -> \$HOME/.local/state) holds the last timestamp"
else bad "first run: state=$(cat "${STATE}/src_test__c1" 2>/dev/null) state_dir=$(find "${HOME}" -type d 2>/dev/null)"; fi
if [ "$(mode_of "${STATE}")" = "700" ]; then ok "state dir created 0700"; else bad "state dir mode=$(mode_of "${STATE}")"; fi
if [ "$(mode_of "${STATE}/src_test__c1")" = "600" ]; then ok "state file created 0600"; else bad "state file mode=$(mode_of "${STATE}/src_test__c1")"; fi
if ! grep -q "${API_KEY_USED}" "${STATE}/src_test__c1" && ! grep -q "${API_KEY_USED}" <<< "${OUT}"; then
  ok "API key appears in neither the state file nor the output"
else bad "API key leaked"; fi

# --- 2. second run over the same stub output: nothing re-sent ------------------
run_collector
if grep -q "^docker logs --timestamps --since ${TS3} c1\$" "${STUB_DOCKER_LOG}"; then
  ok "second run: --since <state>"
else bad "second run: docker argv: $(cat "${STUB_DOCKER_LOG}")"; fi
if ! grep -q -- '--tail' "${STUB_DOCKER_LOG}"; then ok "second run: no --tail cap with state"; else bad "second run: --tail still applied"; fi
if [ "$(batches)" = "0" ]; then ok "second run: boundary and older lines not re-sent"; else bad "second run: batches=$(batches) messages=$(messages)"; fi
if [ "$(cat "${STATE}/src_test__c1")" = "${TS3}" ]; then ok "second run: state unchanged"; else bad "second run: state advanced to $(cat "${STATE}/src_test__c1")"; fi

# --- 3. third run with one new line: only the new line is sent -----------------
logs_lines "${STUB_LOG_FILE}" "${TS1}" "first" "${TS2}" "second" "${TS3}" "third" "${TS4}" "fourth"
run_collector
if [ "$(messages)" = "fourth" ]; then ok "new line only: just the fourth line sent"; else bad "new line only: messages=$(messages)"; fi
if [ "$(cat "${STATE}/src_test__c1")" = "${TS4}" ]; then ok "new line only: state advanced to the fourth timestamp"; else bad "new line only: state=$(cat "${STATE}/src_test__c1")"; fi
if grep -qE -- "--since [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{9}Z" "${STUB_DOCKER_LOG}"; then
  ok "new line only: --since value is RFC3339Nano with a 9-digit fraction"
else bad "new line only: since format: $(cat "${STUB_DOCKER_LOG}")"; fi

# --- 3a. exactly one batch: only the mid-loop send can advance the state --------
STATE3A="${SCRATCH}/state3a"
LOGS50="${SCRATCH}/logs50.txt"
: > "${LOGS50}"
i=0
while [ "$i" -lt 50 ]; do
  printf '2026-04-01T00:00:%02d.000000000Z line%d\n' "${i}" "${i}" >> "${LOGS50}"
  i=$((i + 1))
done
STUB_LOG_FILE="${LOGS50}" run_collector TELERITHM_STATE_DIR="${STATE3A}"
if [ "$(batches)" = "1" ] && [ "$(cat "${STATE3A}/src_test__c1" 2>/dev/null)" = "2026-04-01T00:00:49.000000000Z" ]; then
  ok "exactly 50 lines: batch sent in the loop, no second batch, state at line 50"
else bad "50 lines: batches=$(batches) state=$(cat "${STATE3A}/src_test__c1" 2>/dev/null) out=${OUT}"; fi

# --- 3b. more than one batch: the mid-loop send advances the state too ---------
STATE3B="${SCRATCH}/state3b"
LOGS60="${SCRATCH}/logs60.txt"
: > "${LOGS60}"
i=0
while [ "$i" -lt 60 ]; do
  printf '2026-04-01T00:00:%02d.000000000Z line%d\n' "${i}" "${i}" >> "${LOGS60}"
  i=$((i + 1))
done
STUB_LOG_FILE="${LOGS60}" run_collector TELERITHM_STATE_DIR="${STATE3B}"
if [ "$(batches)" = "2" ] \
  && [ "$(jq -s '[.[].logs[]] | length' "${STUB_CURL_LOG}" 2>/dev/null)" = "60" ] \
  && [ "$(cat "${STATE3B}/src_test__c1")" = "2026-04-01T00:00:59.000000000Z" ]; then
  ok "60 lines: two batches (50 + 10), state at the last accepted line"
else bad "60 lines: batches=$(batches) state=$(cat "${STATE3B}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
STATE3C="${SCRATCH}/state3c"
STUB_LOG_FILE="${LOGS60}" run_collector TELERITHM_STATE_DIR="${STATE3C}" STUB_HTTP=500
if [ ! -f "${STATE3C}/src_test__c1" ]; then
  ok "60 lines with a failed send: the mid-loop batch leaves no state behind"
else bad "60 lines failed send: state=$(cat "${STATE3C}/src_test__c1")"; fi

# --- 4. failed send: state must not advance, next run resends ------------------
STATE4="${SCRATCH}/state4"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "first" "${TS2}" "second" "${TS3}" "third"
run_collector TELERITHM_STATE_DIR="${STATE4}" STUB_HTTP=500
if [ "${RC}" -ne 0 ] && [ ! -d "${STATE4}/src_test__c1" ] && [ ! -f "${STATE4}/src_test__c1" ]; then
  ok "failed send (HTTP 500): cron run exits non-zero (so cron mail or monitoring notices), state not written"
else bad "failed send: rc=${RC} out=${OUT} files=$(find "${STATE4}" -type f 2>/dev/null)"; fi
if grep -q "Failed to send logs (HTTP 500)" <<< "${OUT}"; then
  ok "failed send: error is logged"
else bad "failed send: out=${OUT}"; fi
# The error line must also carry the response body of the refused send (the
# last line of curl's `-w "\n%{http_code}"` output is the status, the rest is
# the body; the stub's body is "accepted"), so the split works on a BSD head
# and on GNU coreutils alike.
if grep -qF -- "Failed to send logs (HTTP 500): accepted" <<< "${OUT}"; then
  ok "failed send: the logged error carries the response body of the refused send"
else bad "failed send body: out=${OUT}"; fi
run_collector TELERITHM_STATE_DIR="${STATE4}"
if [ "$(messages)" = "first,second,third" ] && [ "$(cat "${STATE4}/src_test__c1")" = "${TS3}" ]; then
  ok "failed send: next run resends everything and records the state"
else bad "failed send: messages=$(messages) state=$(cat "${STATE4}/src_test__c1" 2>/dev/null)"; fi
# a previously stored state survives a failed run untouched
printf '%s\n' "${TS2}" > "${STATE4}/src_test__c1"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "first" "${TS2}" "second" "${TS3}" "third"
run_collector TELERITHM_STATE_DIR="${STATE4}" STUB_HTTP=500
if [ "$(cat "${STATE4}/src_test__c1")" = "${TS2}" ]; then
  ok "failed send with existing state: old state kept (at-least-once)"
else bad "failed send with existing state: state=$(cat "${STATE4}/src_test__c1")"; fi
run_collector TELERITHM_STATE_DIR="${STATE4}"
if [ "$(messages)" = "third" ] && [ "$(cat "${STATE4}/src_test__c1")" = "${TS3}" ]; then
  ok "failed send with existing state: the skipped batch is resent once the send works"
else bad "recovery: messages=$(messages) state=$(cat "${STATE4}/src_test__c1")"; fi

# --- 5. per-container state ------------------------------------------------------
STATE5="${SCRATCH}/state5"
export STUB_RUNNING="c1 c2"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "alpha" "${TS2}" "beta"
run_collector TELERITHM_STATE_DIR="${STATE5}" TELERITHM_CONTAINERS="c1 c2"
if [ -f "${STATE5}/src_test__c1" ] && [ -f "${STATE5}/src_test__c2" ]; then
  ok "two containers: one state file each"
else bad "two containers: $(find "${STATE5}" -type f 2>/dev/null)"; fi
run_collector TELERITHM_STATE_DIR="${STATE5}" TELERITHM_CONTAINERS="c1 c2"
if grep -q "^docker logs --timestamps --since ${TS2} c1\$" "${STUB_DOCKER_LOG}" \
  && grep -q "^docker logs --timestamps --since ${TS2} c2\$" "${STUB_DOCKER_LOG}"; then
  ok "two containers: both resume with their own --since"
else bad "two containers: argv: $(cat "${STUB_DOCKER_LOG}")"; fi
# c1 fully sent, c2 reset to no state: only c1 may use --since
printf '%s\n' "${TS2}" > "${STATE5}/src_test__c1"
rm "${STATE5}/src_test__c2"
run_collector TELERITHM_STATE_DIR="${STATE5}" TELERITHM_CONTAINERS="c1 c2"
if grep -q "^docker logs --timestamps --since ${TS2} c1\$" "${STUB_DOCKER_LOG}" \
  && grep -q "^docker logs --timestamps --tail 100 c2\$" "${STUB_DOCKER_LOG}"; then
  ok "state of one container does not affect another without state"
else bad "mixed state: argv: $(cat "${STUB_DOCKER_LOG}")"; fi
export STUB_RUNNING="c1"

# --- 6. hostile container name cannot leave the state dir ------------------------
STATE6="${SCRATCH}/state6"
export STUB_RUNNING="../x"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "hostile"
run_collector TELERITHM_STATE_DIR="${STATE6}" TELERITHM_CONTAINERS="../x"
if [ "$(find "${STATE6}" -type f | wc -l | tr -d ' ')" = "1" ] \
  && [ "$(find "${STATE6}" -type f -name 'src_test__.._x' | wc -l | tr -d ' ')" = "1" ]; then
  ok "hostile name ../x: state stays inside the state dir, sanitised file name"
else bad "hostile name: $(find "${STATE6}" 2>/dev/null) out=${OUT}"; fi
if ! find "${SCRATCH}" -maxdepth 1 -name 'src_test*' | grep -q .; then
  ok "hostile name: nothing written outside the state dir"
else bad "hostile name: state file escaped to $(find "${SCRATCH}" -maxdepth 1 -name 'src_test*')"; fi
export STUB_RUNNING="c1"

# --- 7. corrupt, empty and truncated state: [WARN], treated as no state ----------
STATE7="${SCRATCH}/state7"
mkdir -p "${STATE7}"
for corrupt in "not a timestamp" "2026-03-21T07:30:0" ""; do
  printf '%s' "${corrupt}" > "${STATE7}/src_test__c1"
  [ -n "${corrupt}" ] || printf '\n' >> "${STATE7}/src_test__c1"
  logs_lines "${STUB_LOG_FILE}" "${TS1}" "first" "${TS2}" "second" "${TS3}" "third"
  run_collector TELERITHM_STATE_DIR="${STATE7}"
  label="corrupt state"
  [ -n "${corrupt}" ] || label="empty state"
  if grep -q "WARN" <<< "${OUT}" \
    && grep -q '^docker logs --timestamps --tail 100 c1$' "${STUB_DOCKER_LOG}" \
    && [ "$(messages)" = "first,second,third" ] \
    && [ "$(cat "${STATE7}/src_test__c1")" = "${TS3}" ]; then
    ok "${label}: [WARN], falls back to --tail, state rewritten"
  else bad "${label}: rc=${RC} out=${OUT} argv=$(cat "${STUB_DOCKER_LOG}") state=$(cat "${STATE7}/src_test__c1")"; fi
done

# --- 8. follow mode: first start uses --tail, restart resumes with --since -------
STATE8="${SCRATCH}/state8"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "live1" "${TS2}" "live2"
run_collector TELERITHM_STATE_DIR="${STATE8}" TELERITHM_FOLLOW=true
if grep -q '^docker logs --timestamps --follow --tail 100 c1$' "${STUB_DOCKER_LOG}"; then
  ok "follow, no state: --follow --tail (no history replay on first start)"
else bad "follow first: argv: $(cat "${STUB_DOCKER_LOG}") out=${OUT}"; fi
if [ "$(cat "${STATE8}/src_test__c1" 2>/dev/null)" = "${TS2}" ]; then
  ok "follow: state written after the accepted batch"
else bad "follow: state=$(cat "${STATE8}/src_test__c1" 2>/dev/null)"; fi
logs_lines "${STUB_LOG_FILE}" "${TS1}" "live1" "${TS2}" "live2" "${TS3}" "live3"
run_collector TELERITHM_STATE_DIR="${STATE8}" TELERITHM_FOLLOW=true
if grep -q "^docker logs --timestamps --follow --since ${TS2} c1\$" "${STUB_DOCKER_LOG}"; then
  ok "follow restart: --follow --since <state>, no --tail"
else bad "follow restart: argv: $(cat "${STUB_DOCKER_LOG}")"; fi
if [ "$(messages)" = "live3" ]; then ok "follow restart: only the new line is sent"; else bad "follow restart: messages=$(messages)"; fi

# --- 9. state dir precedence -------------------------------------------------------
# TELERITHM_STATE_DIR wins over XDG_STATE_HOME and is used as-is
P9A="${SCRATCH}/xdg9a"; P9B="${SCRATCH}/explicit9b"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "prec"
run_collector TELERITHM_STATE_DIR="${P9B}" XDG_STATE_HOME="${P9A}"
if [ -f "${P9B}/src_test__c1" ] && [ ! -d "${P9A}" ]; then
  ok "precedence: TELERITHM_STATE_DIR wins over XDG_STATE_HOME and gets no subdirectory"
else bad "precedence dir: files=$(find "${P9A}" "${P9B}" 2>/dev/null)"; fi
# an empty TELERITHM_STATE_DIR counts as unset: XDG_STATE_HOME wins
run_collector TELERITHM_STATE_DIR="" XDG_STATE_HOME="${P9A}"
if [ -f "${P9A}/telerithm-collector/src_test__c1" ]; then
  ok "precedence: empty TELERITHM_STATE_DIR falls back to XDG_STATE_HOME/telerithm-collector"
else bad "precedence empty override: $(find "${P9A}" 2>/dev/null)"; fi
# an empty XDG_STATE_HOME counts as unset: $HOME/.local/state wins
P9C="${SCRATCH}/home9c"
run_collector HOME="${P9C}" XDG_STATE_HOME=""
if [ -f "${P9C}/.local/state/telerithm-collector/src_test__c1" ]; then
  ok "precedence: empty XDG_STATE_HOME falls back to \$HOME/.local/state"
else bad "precedence empty xdg: $(find "${P9C}" 2>/dev/null)"; fi
# XDG_STATE_HOME wins over the \$HOME default
run_collector XDG_STATE_HOME="${P9A}"
if [ -f "${P9A}/telerithm-collector/src_test__c1" ]; then
  ok "precedence: XDG_STATE_HOME wins over \$HOME/.local/state"
else bad "precedence xdg: $(find "${P9A}" 2>/dev/null)"; fi

# --- 10. failed send mid-run: state frozen, next run resends -----------------
# 60 lines (two batches), the FIRST POST alone fails. If the accepted second
# batch still advanced the state, the lines of the failed first batch would be
# skipped for good; the state must stay where it was and the next run must
# resend everything (duplicates, never loss).
STATE10="${SCRATCH}/state10"
LOGS60C="${SCRATCH}/logs60c.txt"
: > "${LOGS60C}"
i=0
while [ "$i" -lt 60 ]; do
  printf '2026-04-01T00:%02d:%02d.000000000Z l%d\n' "$((i / 60))" "$((i % 60))" "${i}" >> "${LOGS60C}"
  i=$((i + 1))
done
STUB_LOG_FILE="${LOGS60C}" run_collector TELERITHM_STATE_DIR="${STATE10}" STUB_FAIL_CALL=1
if [ "$(batches)" = "2" ] && [ ! -f "${STATE10}/src_test__c1" ]; then
  ok "failed first batch, accepted second: the accepted batch saves no state (the run is frozen)"
else bad "failed first batch: rc=${RC} batches=$(batches) state=$(cat "${STATE10}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS60C}" run_collector TELERITHM_STATE_DIR="${STATE10}"
i=0; EXPECT10=""
while [ "$i" -lt 60 ]; do EXPECT10="${EXPECT10:+${EXPECT10},}l${i}"; i=$((i + 1)); done
if [ "$(messages)" = "${EXPECT10}" ] \
  && [ "$(cat "${STATE10}/src_test__c1")" = "2026-04-01T00:00:59.000000000Z" ]; then
  ok "failed first batch: next run re-sends all 60 lines (only duplicates, no loss) and records the state"
else bad "failed first batch recovery: first=$(messages | cut -d, -f1-3) state=$(cat "${STATE10}/src_test__c1" 2>/dev/null)"; fi

# --- 11. timestamp groups are never split by a batch border -------------------
# 60 lines: 59 distinct timestamps, m49 and m50 share one timestamp (the
# border of the first count-based batch). POST 2 fails: if the accepted first
# batch had saved the shared timestamp while leaving m50 for the failed one,
# the next run would skip m50 forever.
STATE11="${SCRATCH}/state11"
LOGS60D="${SCRATCH}/logs60d.txt"
: > "${LOGS60D}"
i=0
while [ "$i" -lt 60 ]; do
  if [ "${i}" -lt 50 ]; then s="${i}"; else s=$((i - 1)); fi
  printf '2026-04-01T00:00:%02d.000000000Z m%d\n' "${s}" "${i}" >> "${LOGS60D}"
  i=$((i + 1))
done
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS60D}" run_collector TELERITHM_STATE_DIR="${STATE11}" STUB_FAIL_CALL=2
if [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "51" ]; then
  ok "shared timestamp across the batch border: the group is held back, first batch has 51 lines"
else bad "shared timestamp: batches=$(batches) first_batch_len=$(first_batch_len) out=${OUT}"; fi
if [ "$(cat "${STATE11}/src_test__c1")" = "2026-04-01T00:00:49.000000000Z" ]; then
  ok "shared timestamp: state saved at the shared timestamp only because both lines were in the accepted batch"
else bad "shared timestamp: state=$(cat "${STATE11}/src_test__c1" 2>/dev/null)"; fi
STUB_LOG_FILE="${LOGS60D}" run_collector TELERITHM_STATE_DIR="${STATE11}"
# every line must end up ACCEPTED by some run (the stub logs a payload even
# when it answers 500, so only STUB_CURL_OK proves acceptance, not sending)
ACCEPTED11="$(jq -s -r '[.[].logs[].message] | unique | join(",")' "${STUB_CURL_OK}" 2>/dev/null)"
if printf '%s\n' "${ACCEPTED11}" | tr ',' '\n' | grep -qx "m50" \
  && [ "$(printf '%s\n' "${ACCEPTED11}" | tr ',' '\n' | grep -c '^m')" = "60" ]; then
  ok "shared timestamp with a failure between the batches: every line is accepted by some run, m50 included, nothing is lost"
else bad "shared timestamp recovery: accepted=${ACCEPTED11}"; fi
# the failure in the other order: the batch holding the shared group fails,
# the next run re-sends the 51st line (m50) and loses nothing either
: > "${STUB_CURL_OK}"
STATE11B="${SCRATCH}/state11b"
STUB_LOG_FILE="${LOGS60D}" run_collector TELERITHM_STATE_DIR="${STATE11B}" STUB_FAIL_CALL=1
STUB_LOG_FILE="${LOGS60D}" run_collector TELERITHM_STATE_DIR="${STATE11B}"
if messages | tr ',' '\n' | grep -qx "m50" \
  && [ "$(jq -s -r '[.[].logs[].message] | unique | length' "${STUB_CURL_OK}" 2>/dev/null)" = "60" ]; then
  ok "shared timestamp, failed first batch: the next run sends the 51st line (m50) and every line is accepted"
else bad "shared timestamp order B: messages=$(messages | cut -d, -f1-3) accepted=$(jq -s -r '[.[].logs[].message] | unique | length' "${STUB_CURL_OK}" 2>/dev/null)"; fi

# --- 12. follow mode exits non-zero on a failed send --------------------------
STATE12="${SCRATCH}/state12"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "live1" "${TS2}" "live2"
run_collector TELERITHM_STATE_DIR="${STATE12}" TELERITHM_FOLLOW=true STUB_HTTP=500
if [ "${RC}" -ne 0 ]; then
  ok "follow mode, failed send: exits non-zero so a Restart=always unit restarts into the last good state"
else bad "follow failed send: rc=${RC} out=${OUT}"; fi
if [ ! -f "${STATE12}/src_test__c1" ]; then ok "follow failed send: no state written"; else bad "follow failed send: state written"; fi
# exits right away: after the failed first batch of a 60-line stream no second
# batch is POSTed, the stream is abandoned, not drained
STUB_LOG_FILE="${LOGS60}" run_collector TELERITHM_STATE_DIR="${STATE12}" TELERITHM_FOLLOW=true STUB_FAIL_CALL=1
if [ "${RC}" -ne 0 ] && [ "$(batches)" = "1" ]; then
  ok "follow mode: exits at the first failed send without draining the stream"
else bad "follow immediate: rc=${RC} batches=$(batches)"; fi
# a follow run whose sends are all accepted still exits 0 (test 8 covers state
# advancement; this pins that the non-zero exit is tied to the failure only)
logs_lines "${STUB_LOG_FILE}" "${TS1}" "live1"
run_collector TELERITHM_STATE_DIR="${STATE12}" TELERITHM_FOLLOW=true
if [ "${RC}" -eq 0 ]; then ok "follow mode, accepted sends: exit stays 0"; else bad "follow ok run: rc=${RC} out=${OUT}"; fi

# --- 13. a pre-existing state dir is tightened on every run -------------------
STATE13="${SCRATCH}/state13"
mkdir -p "${STATE13}"
chmod 755 "${STATE13}"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "tight"
run_collector TELERITHM_STATE_DIR="${STATE13}"
if [ "$(mode_of "${STATE13}")" = "700" ]; then
  ok "pre-existing 0755 state dir is chmod 700 by the run"
else bad "pre-existing state dir: mode=$(mode_of "${STATE13}")"; fi

# --- 14. per-container freeze: one failed send does not freeze another container
# Two containers, the FIRST POST (c1's batch) fails and c2's is accepted. The
# freeze must be per container: c2's state advances even though c1's send failed
# in the same run, c1's state does not, and the run still exits non-zero so a
# failed send anywhere is reported. The second run (c1's send fails again, c2 has
# no new lines) must re-send c1 only; if c2 had been frozen too, c2 would replay
# a growing history on every run.
STATE14="${SCRATCH}/state14"
export STUB_RUNNING="c1 c2"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "one" "${TS2}" "two"
run_collector TELERITHM_STATE_DIR="${STATE14}" TELERITHM_CONTAINERS="c1 c2" STUB_FAIL_CALL=1
if [ "${RC}" -ne 0 ]; then
  ok "per-container freeze: run with a failed send exits non-zero"
else bad "per-container freeze rc: rc=${RC} out=${OUT}"; fi
if [ ! -f "${STATE14}/src_test__c1" ]; then
  ok "per-container freeze: the container whose send failed keeps no state (frozen)"
else bad "per-container freeze c1 state: $(cat "${STATE14}/src_test__c1")"; fi
if [ "$(cat "${STATE14}/src_test__c2" 2>/dev/null)" = "${TS2}" ]; then
  ok "per-container freeze: the accepted container's state advances despite the other's failure"
else bad "per-container freeze c2 state: $(cat "${STATE14}/src_test__c2" 2>/dev/null) out=${OUT}"; fi
run_collector TELERITHM_STATE_DIR="${STATE14}" TELERITHM_CONTAINERS="c1 c2" STUB_FAIL_CALL=1
if [ "$(messages)" = "one,two" ] && [ "$(cat "${STATE14}/src_test__c2")" = "${TS2}" ]; then
  ok "per-container freeze: next run re-sends only the failed container, the accepted container does not replay"
else bad "per-container freeze replay: messages=$(messages) c2state=$(cat "${STATE14}/src_test__c2") out=${OUT}"; fi
if [ ! -f "${STATE14}/src_test__c1" ]; then
  ok "per-container freeze: the container with the still-failing send stays frozen (no state)"
else bad "per-container freeze: c1 advanced while its send kept failing"; fi
export STUB_RUNNING="c1"

# --- 15. a batch larger than ARG_MAX: payload goes through stdin ---------------
# 51 lines of ~24 KiB messages: the first held-back batch (50 entries) is well
# over 256 KiB and over macOS' ARG_MAX (1 MiB; Linux limits one argument to
# 128 KiB), so a payload passed through argv (curl -d, jq --argjson, an entry
# baked into the jq program) could not be execed at all. Every message must
# arrive byte-exact, and both POSTs must have been read from stdin by the stub.
LOGSBIG="${SCRATCH}/logsbig.txt"
PAD="$(printf '%024000d' 0)"
: > "${LOGSBIG}"
i=0
EXPECT_BIG_TOTAL=0
EXPECT_BIG_FIRST=""
EXPECT_BIG_LAST=""
while [ "$i" -lt 51 ]; do
  msg="M${i}-${PAD}"
  EXPECT_BIG_TOTAL=$((EXPECT_BIG_TOTAL + ${#msg}))
  [ "$i" -eq 0 ] && EXPECT_BIG_FIRST="${msg}"
  EXPECT_BIG_LAST="${msg}"
  printf '2026-05-01T00:00:%02d.000000000Z %s\n' "${i}" "${msg}" >> "${LOGSBIG}"
  i=$((i + 1))
done
: > "${STUB_CURL_STDIN}"
STUB_LOG_FILE="${LOGSBIG}" run_collector
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ]; then
  ok "256 KiB+ batch: exit 0, two batches (50 + 1)"
else bad "256 KiB+ batch: rc=${RC} batches=$(batches) out=${OUT}"; fi
if [ "$(jq -s '[.[].logs[]] | length' "${STUB_CURL_LOG}" 2>/dev/null)" = "51" ] \
  && [ "$(jq -s '[.[].logs[].message | length] | add' "${STUB_CURL_LOG}" 2>/dev/null)" = "${EXPECT_BIG_TOTAL}" ]; then
  ok "256 KiB+ batch: all 51 lines received with the expected total message size (payload intact)"
else bad "256 KiB+ batch integrity: lines=$(jq -s '[.[].logs[]] | length' "${STUB_CURL_LOG}" 2>/dev/null) bytes=$(jq -s '[.[].logs[].message | length] | add' "${STUB_CURL_LOG}" 2>/dev/null) want=${EXPECT_BIG_TOTAL} out=${OUT}"; fi
if [ "$(jq -s -r '.[0].logs[0].message' "${STUB_CURL_LOG}" 2>/dev/null)" = "${EXPECT_BIG_FIRST}" ] \
  && [ "$(jq -s -r '.[-1].logs[-1].message' "${STUB_CURL_LOG}" 2>/dev/null)" = "${EXPECT_BIG_LAST}" ]; then
  ok "256 KiB+ batch: the first and the last message are byte-exact"
else bad "256 KiB+ batch: message endpoints differ"; fi
if [ "$(grep -c '^stdin$' "${STUB_CURL_STDIN}" 2>/dev/null)" = "2" ]; then
  ok "256 KiB+ batch: both POST payloads were read from stdin (--data-binary @-)"
else bad "256 KiB+ batch stdin: stdin-flag lines=$(grep -c '^stdin$' "${STUB_CURL_STDIN}" 2>/dev/null)"; fi

# --- 16. state write fails midway: the old state file survives -----------------
# A fake `mv` on PATH (first entry, mv is the last step of the atomic state
# write; the docker and curl stubs still resolve): the batch is accepted but
# the state cannot be renamed into place. The old state file must be unchanged
# (the write was atomic, not a truncation), the temp file must be gone, and the
# run must exit non-zero (a state that cannot be saved is a failure).
STATE16="${SCRATCH}/state16"
mkdir -p "${STATE16}"
printf '%s\n' "${TS2}" > "${STATE16}/src_test__c1"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "first" "${TS2}" "second" "${TS3}" "third"
MVFAIL="${SCRATCH}/mvfail"
mkdir -p "${MVFAIL}"
printf '#!/bin/bash\nexit 1\n' > "${MVFAIL}/mv"
chmod +x "${MVFAIL}/mv"
run_collector TELERITHM_STATE_DIR="${STATE16}" PATH="${MVFAIL}:${PATH}"
if [ "${RC}" -ne 0 ] && [ "$(cat "${STATE16}/src_test__c1")" = "${TS2}" ]; then
  ok "state write fails midway (mv refuses): the old state file is unchanged, the run exits non-zero"
else bad "state write midway: rc=${RC} state=$(cat "${STATE16}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
if [ "$(find "${STATE16}" -name 'src_test__c1.*' | wc -l | tr -d ' ')" = "0" ]; then
  ok "state write fails midway: no temp file left in the state directory"
else bad "state write midway: temp file left: $(find "${STATE16}")"; fi

# --- 17. the API key reaches curl through --config on a fd, not argv ----------
# A local process reads another process's command line through ps or
# /proc/<pid>/cmdline, so the X-API-Key header must never be an argument of
# curl. The stub records the full argv of every call ($STUB_CURL_ARGV) and
# the content of every --config/-K file it was given ($STUB_CURL_CONFIG).
STATE17="${SCRATCH}/state17"
logs_lines "${STUB_LOG_FILE}" "${TS1}" "argvsafe"
: > "${STUB_CURL_ARGV}"
: > "${STUB_CURL_CONFIG}"
run_collector TELERITHM_STATE_DIR="${STATE17}"
if [ "$(batches)" = "1" ]; then
  ok "key not in argv: the scenario POSTed one batch"
else bad "key not in argv: batches=$(batches) out=${OUT}"; fi
if ! grep -qF -- "${API_KEY_USED}" "${STUB_CURL_ARGV}"; then
  ok "key not in argv: the API key value appears in no recorded curl argument"
else bad "key not in argv: the API key appeared in curl argv"; fi
if grep -qF -- '--config' "${STUB_CURL_ARGV}" \
  && grep -qF -- "X-API-Key: ${API_KEY_USED}" "${STUB_CURL_CONFIG}"; then
  ok "key not in argv: curl was given a --config file whose content carries the X-API-Key header"
else bad "key not in argv: argv=$(cat "${STUB_CURL_ARGV}" 2>/dev/null) config=$(cat "${STUB_CURL_CONFIG}" 2>/dev/null)"; fi
# the header the key left behind is unchanged: Content-Type is still a plain -H
if grep -qxF -- 'Content-Type: application/json' "${STUB_CURL_ARGV}"; then
  ok "key not in argv: the Content-Type header is still passed to curl in argv"
else bad "key not in argv: Content-Type header missing from argv"; fi
# curl's config syntax is line based and quotes are structural, so only an
# allow-list of plain token characters goes through; anything else (a newline
# that would start an injected option line included) is refused before curl
# starts, and the refusal does not print the key.
NL=$'\n'
HOSTILE_KEYS=('has"quote' 'has\backslash' 'has"and\both' 'lf_ok'"${NL}"'url = http://127.0.0.1:1/exfil'
  'lf_ok'"${NL}" "${NL}"'lf_ok' 'lf_ok'$'\r'' ' 'lf_ok'$'\r''x' 'lf_a'$'\t''b' 'lf a b' 'lf_ok url = http://127.0.0.1:1/x'
  'lf_ok;x' $'lf_\xc3\xa9' $'lf_\xa9')
for hostile in "${HOSTILE_KEYS[@]}"; do
  : > "${STUB_CURL_ARGV}"
  : > "${STUB_CURL_CONFIG}"
  run_collector TELERITHM_STATE_DIR="${STATE17}" TELERITHM_API_KEY="${hostile}"
  shown="$(printf '%q' "${hostile}")"
  if [ "${RC}" -ne 0 ] && [ ! -s "${STUB_CURL_ARGV}" ] && [ ! -s "${STUB_CURL_CONFIG}" ] \
    && grep -q "may only contain letters, digits" <<< "${OUT}" \
    && ! grep -qF -- "exfil" <<< "${OUT}" && [[ "${OUT}" != *"${hostile}"* ]]; then
    ok "hostile key ${shown}: refused with a clear error, curl never started, key not printed"
  else bad "hostile key ${shown}: rc=${RC} argv_bytes=$(wc -c < "${STUB_CURL_ARGV}" | tr -d ' ') out=${OUT}"; fi
done
: > "${STUB_CURL_ARGV}"
run_collector TELERITHM_STATE_DIR="${SCRATCH}/state17b" TELERITHM_API_KEY='lf_pl-a1n._9key'
if [ "${RC}" -eq 0 ] && grep -qF -- '--curl-argv--' "${STUB_CURL_ARGV}" \
  && ! grep -qF -- 'lf_pl-a1n._9key' "${STUB_CURL_ARGV}"; then
  ok "ordinary key with . - _ characters: accepted and still kept out of argv"
else bad "ordinary key: rc=${RC} out=${OUT}"; fi

# --- 18. a timestamp group longer than MAX_INGEST_BATCH is split ---------------
# The ingest API answers 400 for a request with more than MAX_INGEST_BATCH
# entries (backend/src/validation/schemas.ts), so the hold-back that keeps one
# timestamp group inside one batch cannot be unbounded: a group longer than the
# cap goes out in several requests of at most the cap, and the state must not
# move to the group's timestamp before the request holding its last lines was
# accepted. The fixture: 10 lines with distinct timestamps, then <n> lines at
# one timestamp, then one trailing line; the messages are d0..d9, g0..g<n-1>,
# tail.
CAP_GROUP_TS="2026-06-01T00:01:00.000000000Z"
CAP_TAIL_TS="2026-06-01T00:02:00.000000000Z"

# cap_fixture <file> <group_lines>: write the fixture described above
cap_fixture() {
  local f="$1" n="$2" i=0
  : > "${f}"
  while [ "${i}" -lt 10 ]; do
    printf '2026-06-01T00:00:%02d.000000000Z d%d\n' "${i}" "${i}" >> "${f}"
    i=$((i + 1))
  done
  i=0
  while [ "${i}" -lt "${n}" ]; do
    printf '%s g%d\n' "${CAP_GROUP_TS}" "${i}" >> "${f}"
    i=$((i + 1))
  done
  printf '%s tail\n' "${CAP_TAIL_TS}" >> "${f}"
}

# cap_expect <group_lines>: the same fixture as the comma-joined message list
cap_expect() {
  local n="$1" i=0 e=""
  while [ "${i}" -lt 10 ]; do e="${e:+${e},}d${i}"; i=$((i + 1)); done
  i=0
  while [ "${i}" -lt "${n}" ]; do e="${e:+${e},}g${i}"; i=$((i + 1)); done
  printf '%s' "${e},tail"
}

# largest and smallest entry count over the POSTs received since the last reset
cap_max_len() { jq -s -r '[.[].logs | length] | max' "${STUB_CURL_LOG}" 2>/dev/null; }
cap_last_len() { jq -s -r '.[-1].logs | length' "${STUB_CURL_LOG}" 2>/dev/null; }
cap_entries() { jq -s '[.[].logs[]] | length' "${STUB_CURL_LOG}" 2>/dev/null; }
# ACCEPTED lines only (the stub keeps every payload it answered 202 to), so a
# scenario can prove acceptance rather than sending, across runs
cap_accepted() { jq -s -r '[.[].logs[].message] | join(",")' "${STUB_CURL_OK}" 2>/dev/null; }
cap_accepted_unique() {
  jq -s -r '[.[].logs[].message] | unique | length' "${STUB_CURL_OK}" 2>/dev/null
}

STATE18="${SCRATCH}/state18"
LOGS18="${SCRATCH}/logs18.txt"
cap_fixture "${LOGS18}" 1050
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS18}" run_collector TELERITHM_STATE_DIR="${STATE18}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "3" ]; then
  ok "1050-line group: one run, exit 0, three batches (1000 + 60 + 1)"
else bad "1050-line group: rc=${RC} batches=$(batches) out=${OUT}"; fi
if [ "$(cap_max_len)" -le 1000 ] && [ "$(first_batch_len)" = "1000" ]; then
  ok "1050-line group: no POST carries more entries than the cap, the split batch is full"
else bad "1050-line group sizes: max=$(cap_max_len) first=$(first_batch_len)"; fi
if [ "$(cap_entries)" = "1061" ] && [ "$(cap_accepted_unique)" = "1061" ] \
  && [ "$(cap_accepted)" = "$(cap_expect 1050)" ]; then
  ok "1050-line group: every line accepted exactly once, in order, nothing lost or duplicated"
else bad "1050-line group content: entries=$(cap_entries) unique=$(cap_accepted_unique) first3=$(cap_accepted | cut -d, -f1-3) out=${OUT}"; fi
if [ "$(cat "${STATE18}/src_test__c1" 2>/dev/null)" = "${CAP_TAIL_TS}" ]; then
  ok "1050-line group: the state holds the trailing line's timestamp (the group's timestamp only became savable once its last part was accepted)"
else bad "1050-line group state: $(cat "${STATE18}/src_test__c1" 2>/dev/null)"; fi

# --- 19. the forced send fails: no state past the group, next run resends ------
# POST 1 is the forced send (the group's first 990 lines with the 10 older
# lines). A batch that was not accepted must leave the state where it was, so
# the state stays absent and the next run re-reads the whole window: the lines
# of the accepted batches that come after the failure say nothing about the
# failed one, and saving any timestamp past them would skip them for good.
STATE19="${SCRATCH}/state19"
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS18}" run_collector TELERITHM_STATE_DIR="${STATE19}" STUB_FAIL_CALL=1
if [ "${RC}" -ne 0 ] && [ ! -f "${STATE19}/src_test__c1" ]; then
  ok "failed forced send: the one-shot run exits non-zero and no state is written (the state stays at or below the last fully accepted timestamp)"
else bad "failed forced send: rc=${RC} state=$(cat "${STATE19}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS18}" run_collector TELERITHM_STATE_DIR="${STATE19}"
if [ "${RC}" -eq 0 ] && [ "$(cap_accepted_unique)" = "1061" ] \
  && [ "$(cat "${STATE19}/src_test__c1")" = "${CAP_TAIL_TS}" ]; then
  ok "failed forced send: the next run has all 1061 lines accepted (duplicates, no loss) and records the state"
else bad "failed forced send recovery: rc=${RC} unique=$(cap_accepted_unique) state=$(cat "${STATE19}/src_test__c1" 2>/dev/null)"; fi

# --- 20. the forced send is accepted but the next send fails -------------------
# POST 2 holds the group's last 60 lines: with it refused, the group is not
# complete, so the state must never hold the group's timestamp (if the forced
# send had saved it, the next run's --since would skip those 60 lines for
# good). Nothing before the group was ever saved either, so the state stays
# absent.
STATE20="${SCRATCH}/state20"
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS18}" run_collector TELERITHM_STATE_DIR="${STATE20}" STUB_FAIL_CALL=2
if [ "${RC}" -ne 0 ] && [ ! -f "${STATE20}/src_test__c1" ]; then
  ok "accepted forced send, next send failed: the state holds neither the group's timestamp nor any other (nothing is savable yet)"
else bad "split group mid-failure: rc=${RC} state=$(cat "${STATE20}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS18}" run_collector TELERITHM_STATE_DIR="${STATE20}"
if [ "${RC}" -eq 0 ] && [ "$(cap_accepted_unique)" = "1061" ] \
  && [ "$(cat "${STATE20}/src_test__c1")" = "${CAP_TAIL_TS}" ]; then
  ok "split group with a failure between its parts: the recovery run gets every line accepted and records the state"
else bad "split group recovery: rc=${RC} unique=$(cap_accepted_unique) state=$(cat "${STATE20}/src_test__c1" 2>/dev/null)"; fi

# --- 21. lines without a docker timestamp obey the cap too ----------------------
# Such lines join the held batch but never advance the state, so the forced send
# is the only thing that can bound them: 1001 untimestamped lines must go out as
# 1000 + 1 and leave no state behind (there is no docker timestamp to save).
STATE21="${SCRATCH}/state21"
LOGS21="${SCRATCH}/logs21.txt"
: > "${LOGS21}"
i=0
while [ "$i" -lt 1001 ]; do
  printf 'u%d\n' "${i}" >> "${LOGS21}"
  i=$((i + 1))
done
STUB_LOG_FILE="${LOGS21}" run_collector TELERITHM_STATE_DIR="${STATE21}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "1000" ] \
  && [ "$(cap_last_len)" = "1" ] && [ "$(cap_entries)" = "1001" ]; then
  ok "1001 untimestamped lines: two POSTs (1000 + 1), every line sent once"
else bad "untimestamped cap: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) entries=$(cap_entries) out=${OUT}"; fi
if [ ! -f "${STATE21}/src_test__c1" ]; then
  ok "1001 untimestamped lines: no state file written"
else bad "untimestamped cap: state=$(cat "${STATE21}/src_test__c1")"; fi

# --- 22. a group that ends right after a forced send still advances the state ---
# 1001 lines at one timestamp: the forced send takes the first 1000 and the
# final send the last one, so the group's timestamp must be saved by that final
# send (keeping batch_last_ts across the forced send is what makes this
# possible: if the forced send cleared it, the state would never move and every
# run would re-send the whole group).
STATE22="${SCRATCH}/state22"
LOGS22="${SCRATCH}/logs22.txt"
: > "${LOGS22}"
i=0
while [ "$i" -lt 1001 ]; do
  printf '%s x%d\n' "${CAP_GROUP_TS}" "${i}" >> "${LOGS22}"
  i=$((i + 1))
done
STUB_LOG_FILE="${LOGS22}" run_collector TELERITHM_STATE_DIR="${STATE22}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(cap_max_len)" -le 1000 ] \
  && [ "$(cap_entries)" = "1001" ]; then
  ok "1001 lines at one timestamp: two POSTs of at most 1000, every line sent once"
else bad "one-timestamp cap: rc=${RC} batches=$(batches) max=$(cap_max_len) entries=$(cap_entries) out=${OUT}"; fi
if [ "$(cat "${STATE22}/src_test__c1" 2>/dev/null)" = "${CAP_GROUP_TS}" ]; then
  ok "1001 lines at one timestamp: the final send advances the state to the group's timestamp"
else bad "one-timestamp cap state: $(cat "${STATE22}/src_test__c1" 2>/dev/null)"; fi

# --- 23. drift pin: the script cap equals the API cap --------------------------
# The script sends at most MAX_INGEST_BATCH entries per request because the API
# refuses more; if the two numbers ever drift apart the collector stalls (the
# API's cap wins), so the test compares the two source values.
S23_API="${SCRIPT_DIR}/../backend/src/validation/schemas.ts"
S23_SCRIPT_CAP="$(grep -E '^MAX_INGEST_BATCH=[0-9]+$' "${COLLECT_SH}" | head -n 1 | cut -d= -f2)"
S23_API_CAP="$(grep -E '^export const MAX_INGEST_BATCH = [0-9]+;$' "${S23_API}" | head -n 1 | tr -dc '0-9')"
if [ -n "${S23_SCRIPT_CAP}" ] && [ -n "${S23_API_CAP}" ] \
  && [ "${S23_SCRIPT_CAP}" = "${S23_API_CAP}" ]; then
  ok "cap drift pin: the script's MAX_INGEST_BATCH (${S23_SCRIPT_CAP}) equals the API's MAX_INGEST_BATCH (${S23_API_CAP})"
else bad "cap drift pin: script='${S23_SCRIPT_CAP}' api='${S23_API_CAP}' (api source: ${S23_API})"; fi
# The byte cap must stay below the body limit of the ingest route's JSON parser
# in backend/src/api/rest/router.ts (a larger body is refused; the global parser
# of app.ts skips the ingest routes). The strict pattern is part of the pin: if
# the limit changes form (other unit, other call shape) the capture is empty and
# this case fails until both sides are reviewed. The route has to mount that
# parser. "10mb" is read as 10 x 1024 x 1024 bytes.
S23_ROUTER="${SCRIPT_DIR}/../backend/src/api/rest/router.ts"
S23_LIMIT_MB="$(grep -E '^const jsonIngestBodyParser = express\.json\(\{ limit: "[0-9]+mb" \}\);$' "${S23_ROUTER}" | head -n 1 | grep -oE '"[0-9]+mb"' | tr -dc '0-9')"
S23_BYTES="$(grep -E '^MAX_INGEST_BYTES=[0-9]+$' "${COLLECT_SH}" | head -n 1 | cut -d= -f2)"
S23_LIMIT_CALLS="$(grep -c 'express\.json(' "${S23_ROUTER}" || true)"
S23_MOUNTS="$(grep -c '^  jsonIngestBodyParser,$' "${S23_ROUTER}" || true)"
if [ -n "${S23_LIMIT_MB}" ] && [ -n "${S23_BYTES}" ] && [ "${S23_LIMIT_CALLS}" = "1" ] \
  && [ "${S23_MOUNTS}" = "1" ] && [ "${S23_BYTES}" -lt $((S23_LIMIT_MB * 1024 * 1024)) ]; then
  ok "byte cap drift pin: the script's MAX_INGEST_BYTES (${S23_BYTES}) is below the ingest route's express.json body limit (${S23_LIMIT_MB} MiB)"
else bad "byte cap drift pin: script='${S23_BYTES}' limit_mb='${S23_LIMIT_MB}' mounts='${S23_MOUNTS}' (limit not parsed as <n>mb from ${S23_ROUTER}, express.json( called ${S23_LIMIT_CALLS} times instead of once, or the parser not mounted once)"; fi

# --- 24. tracing never prints the API key ---------------------------------------
# The script handles an API key, so it switches xtrace off before expanding it:
# neither bash -x nor SHELLOPTS=xtrace may put the key into the output, and the
# run still sends its lines.
STATE24="${SCRATCH}/state24"
logs_lines "${STUB_LOG_FILE}" "2026-01-01T00:00:00.000000001Z" "trace line"
: > "${STUB_DOCKER_LOG}"; : > "${STUB_CURL_LOG}"; : > "${STUB_CURL_N}"
RC=0
OUT24="$(env -u XDG_STATE_HOME -u TELERITHM_FOLLOW -u TELERITHM_TAIL_LINES \
  -u STUB_HTTP -u STUB_FAIL_CALL \
  TELERITHM_STATE_DIR="${STATE24}" TELERITHM_API="http://stub.invalid/api/v1" \
  TELERITHM_SOURCE_ID="src_test" TELERITHM_API_KEY="${API_KEY_USED}" \
  TELERITHM_CONTAINERS="c1" bash -x "${COLLECT_SH}" 2>&1)" || RC=$?
case "${OUT24}" in
  *"${API_KEY_USED}"*) bad "bash -x printed the API key" ;;
  *) if [ "${RC}" -eq 0 ] && [ "$(batches)" = "1" ]; then
       ok "bash -x: the API key is absent from the output and the line was sent"
     else bad "bash -x run: rc=${RC} batches=$(batches)"; fi ;;
esac
STUB_LOG_FILE="${STUB_LOG_FILE}" run_collector TELERITHM_STATE_DIR="${STATE24}b" SHELLOPTS=xtrace
case "${OUT}" in
  *"${API_KEY_USED}"*) bad "SHELLOPTS=xtrace printed the API key" ;;
  *) if [ "${RC}" -eq 0 ] && [ "$(batches)" = "1" ]; then
       ok "SHELLOPTS=xtrace: the API key is absent from the output and the line was sent"
     else bad "SHELLOPTS=xtrace run: rc=${RC} batches=$(batches)"; fi ;;
esac

# --- 25. the byte cap: no request body passes MAX_INGEST_BYTES ------------------
# This case is also the "byte cap fires first" precedence case: 131 entries are
# far below the entry cap, so the one forced send comes from the bytes alone.
# backend/src/api/rest/router.ts refuses a body over the limit of its ingest
# parser before the ingest handler runs, so few but very long lines can freeze a container's state
# like too many entries did. The collector tracks the byte size of the body jq
# prints for the batch (18 bytes of wrapper, 96 bytes of braces, quotes, keys,
# indentation and separators per entry, plus the escaped field values) and
# sends the batch before an entry would pass MAX_INGEST_BYTES.
DBC="$(grep -E '^MAX_INGEST_BYTES=[0-9]+$' "${COLLECT_SH}" | head -n 1 | cut -d= -f2)"
DMC="$(grep -E '^MAX_MESSAGE_BYTES=[0-9]+$' "${COLLECT_SH}" | head -n 1 | cut -d= -f2)"
if [ -z "${DBC}" ] || [ -z "${DMC}" ]; then
  bad "byte cap fixtures: MAX_INGEST_BYTES or MAX_MESSAGE_BYTES not found in the script"
  DBC=8388608
  DMC=1048576
fi
# set_caps <ingest bytes|default> <message bytes|default>: the caps the next
# cases run with. BCAP and MCAP are what the fixtures are sized from; a value
# other than "default" is also handed to the collector through its test-only
# overrides (run_collector), so large-line cases can use small fixtures. The
# cases at the real default caps pass "default" and set no override.
BCAP="${DBC}"
MCAP="${DMC}"
OVR_B=""
OVR_M=""
set_caps() {
  if [ "$1" = default ]; then BCAP="${DBC}"; OVR_B=""; else BCAP="$1"; OVR_B="$1"; fi
  if [ "$2" = default ]; then MCAP="${DMC}"; OVR_M=""; else MCAP="$2"; OVR_M="$2"; fi
}
set_caps 500000 default
SUFFIX=' [truncated by collector]'

# body_sizes: byte size of every POST body the curl stub received since the
# last run_collector, one per line. The stub appends each body plus one newline;
# a pretty-printed body starts with a "{" line and ends with a "}" line, both
# in column 0 (every other line is indented, and no fixture message holds a
# brace or a newline), so the bodies split exactly; the stub's newline is not
# part of the size (the collector sends the body without a trailing newline).
body_sizes() {
  LC_ALL=C awk '
    inbody == 0 { if ($0 == "{") { inbody = 1; tot = length($0) + 1 }; next }
    { tot += length($0) + 1; if ($0 == "}") { print tot - 1; inbody = 0 } }
  ' "${STUB_CURL_LOG}"
}
max_body() { body_sizes | LC_ALL=C sort -n | tail -n 1; }
first_body() { body_sizes | head -n 1; }
# number of "(split batch)" log lines of the run in OUT
split_logs() { grep -c ' (split batch)$' <<< "${OUT}" || true; }
# first four characters of every message received, in order: unique per fixture
# line, so presence, order and count are checked without moving megabytes of
# message text through bash
msg_prefixes() { jq -s -r '[.[].logs[].message[0:4]] | join(",")' "${STUB_CURL_LOG}" 2>/dev/null; }
# smallest entry count over the POSTs received
min_batch_len() { jq -s -r '[.[].logs | length] | min' "${STUB_CURL_LOG}" 2>/dev/null; }
# a fixed-length message "<tag>" followed by padding up to <len> characters
pad_msg() { printf '%s%*s' "$1" "$(($2 - ${#1}))" ''; }

# 10 short lines at distinct timestamps, then 120 lines of 5700 bytes at one
# timestamp (a group no single request can hold under the 500000 byte cap this
# case runs with), then one trailing line.
LONGLEN=5700
LOGS25="${SCRATCH}/logs25.txt"
: > "${LOGS25}"
i=0
while [ "${i}" -lt 10 ]; do
  printf '2026-06-01T00:00:%02d.000000000Z d%d\n' "${i}" "${i}" >> "${LOGS25}"
  i=$((i + 1))
done
E25_PREFIXES=""
i=0
while [ "${i}" -lt 10 ]; do E25_PREFIXES="${E25_PREFIXES:+${E25_PREFIXES},}d${i}"; i=$((i + 1)); done
i=0
while [ "${i}" -lt 120 ]; do
  printf -v E25_TAG 'b%03d' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E25_TAG}" "${LONGLEN}")" >> "${LOGS25}"
  E25_PREFIXES="${E25_PREFIXES},${E25_TAG}"
  i=$((i + 1))
done
printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS25}"
E25_PREFIXES="${E25_PREFIXES},tail"
# entries that fit in the first request: 10 short lines (each 30 + 4 + 2 + 2
# bytes of values) plus as many long ones as stay at or under the cap
E25_BYTES=$((18 + 10 * (96 + 38)))
E25_FIRST=10
while [ $((E25_BYTES + 96 + 36 + LONGLEN)) -le "${BCAP}" ]; do
  E25_BYTES=$((E25_BYTES + 96 + 36 + LONGLEN))
  E25_FIRST=$((E25_FIRST + 1))
done

STATE25="${SCRATCH}/state25"
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS25}" run_collector TELERITHM_STATE_DIR="${STATE25}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "${E25_FIRST}" ] \
  && [ "$(cap_entries)" = "131" ]; then
  ok "byte cap: 131 lines (120 of 5700 bytes) go out as two POSTs, the first holding exactly the ${E25_FIRST} entries that fit"
else bad "byte cap run: rc=${RC} batches=$(batches) first=$(first_batch_len) want=${E25_FIRST} entries=$(cap_entries) out=${OUT}"; fi
if [ "$(max_body)" -le "${BCAP}" ] && [ "$(first_body)" = "${E25_BYTES}" ]; then
  ok "byte cap: no body is larger than MAX_INGEST_BYTES (${BCAP}) and the first body is exactly the tracked ${E25_BYTES} bytes"
else bad "byte cap body sizes: max=$(max_body) first=$(first_body) want_first=${E25_BYTES}"; fi
if [ "$(msg_prefixes)" = "${E25_PREFIXES}" ] && [ "$(cap_accepted_unique)" = "131" ]; then
  ok "byte cap: every line arrived exactly once and in order, none lost or duplicated"
else bad "byte cap content: prefixes=$(msg_prefixes | cut -c1-60) unique=$(cap_accepted_unique)"; fi
if [ "$(cat "${STATE25}/src_test__c1" 2>/dev/null)" = "${CAP_TAIL_TS}" ]; then
  ok "byte cap: the state holds the trailing line's timestamp once the last part of the group was accepted"
else bad "byte cap state: $(cat "${STATE25}/src_test__c1" 2>/dev/null)"; fi
if [ "$(split_logs)" = "1" ] && grep -q "Sent ${E25_FIRST} logs from c1 (split batch)" <<< "${OUT}"; then
  ok "byte cap: the byte-forced send logs 'Sent ${E25_FIRST} logs from c1 (split batch)'"
else bad "byte cap split log: split=$(split_logs) out=${OUT}"; fi

# --- 26. a failed byte-forced send freezes the state, the next run resends ------
set_caps 500000 65536
# 15 lines of MAX_MESSAGE_BYTES (65536) at one timestamp and a tail line: seven fit in a
# body, so POST 1 and POST 2 are byte-forced sends (seven entries each) and POST
# 3 carries the last line and the tail. A refused send must leave the state
# where it was (absent: nothing older was saved), and the next run re-reads the
# window.
LOGS26="${SCRATCH}/logs26.txt"
: > "${LOGS26}"
i=0
while [ "${i}" -lt 15 ]; do
  printf -v E26_TAG 'h%02d ' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E26_TAG}" "${MCAP}")" >> "${LOGS26}"
  i=$((i + 1))
done
printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS26}"
STATE26A="${SCRATCH}/state26a"
STUB_LOG_FILE="${LOGS26}" run_collector TELERITHM_STATE_DIR="${STATE26A}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "3" ] && [ "$(first_batch_len)" = "7" ] \
  && [ "$(cap_last_len)" = "2" ] && [ "$(max_body)" -le "${BCAP}" ] && [ "$(split_logs)" = "2" ]; then
  ok "64 KiB lines: 15 of them and a tail go out as 7 + 7 + 2, two split batches logged, no body past the cap"
else bad "64 KiB lines run: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) max=$(max_body) split=$(split_logs) out=${OUT}"; fi
STATE26="${SCRATCH}/state26"
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS26}" run_collector TELERITHM_STATE_DIR="${STATE26}" STUB_FAIL_CALL=1
if [ "${RC}" -ne 0 ] && [ ! -f "${STATE26}/src_test__c1" ]; then
  ok "failed byte-forced send: the run exits non-zero and no state is written"
else bad "failed byte-forced send: rc=${RC} state=$(cat "${STATE26}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS26}" run_collector TELERITHM_STATE_DIR="${STATE26}"
if [ "${RC}" -eq 0 ] && [ "$(cap_accepted_unique)" = "16" ] \
  && [ "$(cat "${STATE26}/src_test__c1")" = "${CAP_TAIL_TS}" ]; then
  ok "failed byte-forced send: the next run re-sends the whole window, every line accepted, state recorded"
else bad "failed byte-forced send recovery: rc=${RC} unique=$(cap_accepted_unique) state=$(cat "${STATE26}/src_test__c1" 2>/dev/null)"; fi
# POST 2 is the second byte-forced send: with POST 1 accepted and this one
# refused, the group's timestamp must not have been saved by POST 1 (a later
# --since would skip the group's remaining lines for good).
STATE26B="${SCRATCH}/state26b"
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS26}" run_collector TELERITHM_STATE_DIR="${STATE26B}" STUB_FAIL_CALL=2
if [ "${RC}" -ne 0 ] && [ ! -f "${STATE26B}/src_test__c1" ]; then
  ok "accepted byte-forced send, next send failed: the forced send did not save the group's timestamp"
else bad "split byte group mid-failure: rc=${RC} state=$(cat "${STATE26B}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS26}" run_collector TELERITHM_STATE_DIR="${STATE26B}"
if [ "${RC}" -eq 0 ] && [ "$(cap_accepted_unique)" = "16" ] \
  && [ "$(cat "${STATE26B}/src_test__c1")" = "${CAP_TAIL_TS}" ]; then
  ok "split byte group with a failure between its parts: the recovery run gets every line accepted"
else bad "split byte group recovery: rc=${RC} unique=$(cap_accepted_unique) state=$(cat "${STATE26B}/src_test__c1" 2>/dev/null)"; fi

# --- 27. the byte cap boundary: a body exactly at the cap is sent whole ---------
# This case and its one-byte-over twin run at the real default caps.
set_caps default default
# Ten entries are sized so that their body is exactly MAX_INGEST_BYTES bytes:
# the tenth must still join the batch (at the cap is allowed) and the eleventh,
# one entry over it, forces the split. A comparison that is too strict splits
# after nine entries.
M27=$(( (BCAP - 18) / 10 - 96 - 36 ))
if [ $((18 + 10 * (96 + 36 + M27))) -ne "${BCAP}" ]; then
  bad "byte cap boundary: MAX_INGEST_BYTES (${BCAP}) is not ten equal entries plus the wrapper (fixture sizing needs a review)"
else
  LOGS27="${SCRATCH}/logs27.txt"
  : > "${LOGS27}"
  E27_PREFIXES=""
  i=0
  while [ "${i}" -lt 11 ]; do
    printf -v E27_TAG 'c%02d ' "${i}"
    printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E27_TAG}" "${M27}")" >> "${LOGS27}"
    E27_PREFIXES="${E27_PREFIXES:+${E27_PREFIXES},}${E27_TAG}"
    i=$((i + 1))
  done
  printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS27}"
  STATE27="${SCRATCH}/state27"
  STUB_LOG_FILE="${LOGS27}" run_collector TELERITHM_STATE_DIR="${STATE27}"
  if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "10" ] \
    && [ "$(cap_last_len)" = "2" ]; then
    ok "byte cap boundary: ten entries stay in the first batch, the eleventh starts the next"
  else bad "byte cap boundary: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) out=${OUT}"; fi
  if [ "$(first_body)" = "${BCAP}" ] && [ "$(max_body)" = "${BCAP}" ]; then
    ok "byte cap boundary: the first body is exactly MAX_INGEST_BYTES bytes and none is larger"
  else bad "byte cap boundary sizes: first=$(first_body) max=$(max_body) cap=${BCAP}"; fi
  if [ "$(msg_prefixes)" = "${E27_PREFIXES},tail" ] \
    && [ "$(cat "${STATE27}/src_test__c1" 2>/dev/null)" = "${CAP_TAIL_TS}" ]; then
    ok "byte cap boundary: every line arrived once and in order, state at the tail"
  else bad "byte cap boundary content: prefixes=$(msg_prefixes | cut -c1-60) state=$(cat "${STATE27}/src_test__c1" 2>/dev/null)"; fi
fi

# One byte over: the same ten entries, the last one a character longer, build a
# body of MAX_INGEST_BYTES + 1 bytes, so the tenth entry must start the next
# request. A check that leaves the per-entry overhead out of the comparison
# lets it join the first batch.
if [ $((18 + 10 * (96 + 36 + M27))) -eq "${BCAP}" ]; then
  LOGS27B="${SCRATCH}/logs27b.txt"
  : > "${LOGS27B}"
  i=0
  while [ "${i}" -lt 10 ]; do
    printf -v E27B_TAG 'o%02d ' "${i}"
    if [ "${i}" -eq 9 ]; then E27B_LEN=$((M27 + 1)); else E27B_LEN="${M27}"; fi
    printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E27B_TAG}" "${E27B_LEN}")" >> "${LOGS27B}"
    i=$((i + 1))
  done
  printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS27B}"
  STUB_LOG_FILE="${LOGS27B}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state27b"
  if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "9" ] \
    && [ "$(cap_last_len)" = "2" ] && [ "$(max_body)" -le "${BCAP}" ]; then
    ok "byte cap one byte over: the tenth entry (body would be MAX_INGEST_BYTES + 1) starts the next request"
  else bad "byte cap one byte over: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) max=$(max_body) out=${OUT}"; fi
fi

# --- 28. the byte accounting counts the 96 bytes of per-entry overhead ----------
set_caps 500000 default
# Entries sized so that ten fit only WITH their overhead and eleven would fit
# without it: 18 + 11 * (36 + m) <= cap < 18 + 11 * (96 + 36 + m) while ten
# entries are at most the cap. A tracking that leaves the overhead out puts the
# eleventh entry into the first batch and sends a body over the cap.
M28=$(( (BCAP - 18) / 11 - 36 ))
if [ $((18 + 11 * (36 + M28))) -gt "${BCAP}" ] || [ $((18 + 10 * (96 + 36 + M28))) -gt "${BCAP}" ] \
  || [ $((18 + 11 * (96 + 36 + M28))) -le "${BCAP}" ]; then
  bad "byte cap overhead: unexpected cap/entry layout (cap=${BCAP} m=${M28}), fixture sizing needs a review"
else
  LOGS28="${SCRATCH}/logs28.txt"
  : > "${LOGS28}"
  i=0
  while [ "${i}" -lt 11 ]; do
    printf -v E28_TAG 'e%02d ' "${i}"
    printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E28_TAG}" "${M28}")" >> "${LOGS28}"
    i=$((i + 1))
  done
  printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS28}"
  STATE28="${SCRATCH}/state28"
  STUB_LOG_FILE="${LOGS28}" run_collector TELERITHM_STATE_DIR="${STATE28}"
  if [ "${RC}" -eq 0 ] && [ "$(first_batch_len)" = "10" ] && [ "$(max_body)" -le "${BCAP}" ] \
    && [ "$(first_body)" = "$((18 + 10 * (96 + 36 + M28)))" ]; then
    ok "byte cap overhead: ten entries fill the first body (exactly $((18 + 10 * (96 + 36 + M28))) bytes), the eleventh would have passed the cap"
  else bad "byte cap overhead: rc=${RC} first=$(first_batch_len) first_body=$(first_body) max=$(max_body) out=${OUT}"; fi
fi

# --- 29. one oversized line is truncated, its neighbours are untouched ----------
set_caps default 65536
# A 200000 byte message is a single entry far over MAX_MESSAGE_BYTES; it is cut to
# that many raw bytes plus the marker, so it is one request-sized entry again.
LOGS29="${SCRATCH}/logs29.txt"
{
  printf '%s before\n' "${TS1}"
  printf '%s %s\n' "${TS2}" "$(pad_msg "m" 200000)"
  printf '%s after\n' "${TS3}"
} > "${LOGS29}"
STATE29="${SCRATCH}/state29"
STUB_LOG_FILE="${LOGS29}" run_collector TELERITHM_STATE_DIR="${STATE29}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "1" ] && [ "$(cap_entries)" = "3" ]; then
  ok "truncation: a 200000 byte line and its two neighbours go out as one POST of three entries"
else bad "truncation run: rc=${RC} batches=$(batches) entries=$(cap_entries) out=${OUT}"; fi
if [ "$(jq -s -r '.[0].logs[1].message | length' "${STUB_CURL_LOG}")" = "$((MCAP + ${#SUFFIX}))" ] \
  && [ "$(jq -s -r --arg s "${SUFFIX}" '.[0].logs[1].message | endswith($s)' "${STUB_CURL_LOG}")" = "true" ] \
  && [ "$(jq -s -r --argjson n "${MCAP}" '.[0].logs[1].message[0:$n] | test("^m *$")' "${STUB_CURL_LOG}")" = "true" ]; then
  ok "truncation: the message is exactly MAX_MESSAGE_BYTES (${MCAP}) bytes of the original plus '${SUFFIX}'"
else bad "truncation size: len=$(jq -s -r '.[0].logs[1].message | length' "${STUB_CURL_LOG}") want=$((MCAP + ${#SUFFIX}))"; fi
if [ "$(jq -s -r '[.[0].logs[0].message, .[0].logs[2].message] | join(",")' "${STUB_CURL_LOG}")" = "before,after" ]; then
  ok "truncation: the neighbouring lines arrive untouched"
else bad "truncation neighbours: $(jq -s -r '[.[0].logs[0].message, .[0].logs[2].message] | join(",")' "${STUB_CURL_LOG}")"; fi
if [ "$(cat "${STATE29}/src_test__c1" 2>/dev/null)" = "${TS3}" ]; then
  ok "truncation: the state advances normally"
else bad "truncation state: $(cat "${STATE29}/src_test__c1" 2>/dev/null)"; fi

# A line of exactly MAX_MESSAGE_BYTES is not touched; a cut inside a multi-byte
# character leaves valid JSON (jq turns the broken tail into U+FFFD).
LOGS29B="${SCRATCH}/logs29b.txt"
{
  printf '%s %s\n' "${TS1}" "$(pad_msg "k" "${MCAP}")"
  # "x" plus 50000 two-byte characters: the cut at MCAP bytes lands inside one
  printf '%s x%s\n' "${TS2}" "$(printf 'é%.0s' $(seq 1 50000))"
} > "${LOGS29B}"
STUB_LOG_FILE="${LOGS29B}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state29b"
if [ "${RC}" -eq 0 ] && [ "$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}")" = "${MCAP}" ] \
  && [ "$(jq -s -r --arg s "${SUFFIX}" '.[0].logs[0].message | endswith($s)' "${STUB_CURL_LOG}")" = "false" ]; then
  ok "truncation: a message of exactly MAX_MESSAGE_BYTES is sent whole, unmarked"
else bad "truncation boundary: rc=${RC} len=$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}") out=${OUT}"; fi
if [ "$(jq -s -r --arg s "${SUFFIX}" '.[0].logs[1].message | (endswith($s) and contains("�"))' "${STUB_CURL_LOG}")" = "true" ]; then
  ok "truncation: a cut inside a multi-byte character is sent as valid JSON with U+FFFD and the marker"
else bad "truncation multibyte: $(jq -s -r '.[0].logs[1].message[-40:]' "${STUB_CURL_LOG}")"; fi

# --- 30. precedence: the count cap fires first (1001 short lines) ---------------
set_caps default default
LOGS30="${SCRATCH}/logs30.txt"
: > "${LOGS30}"
E30_PREFIXES=""
i=0
while [ "${i}" -lt 1001 ]; do
  printf '%s y%03d\n' "${CAP_GROUP_TS}" "${i}" >> "${LOGS30}"
  printf -v E30_TAG 'y%03d' "${i}"
  E30_PREFIXES="${E30_PREFIXES:+${E30_PREFIXES},}${E30_TAG:0:4}"
  i=$((i + 1))
done
printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS30}"
STATE30="${SCRATCH}/state30"
STUB_LOG_FILE="${LOGS30}" run_collector TELERITHM_STATE_DIR="${STATE30}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "1000" ] \
  && [ "$(cap_last_len)" = "2" ] && [ "$(msg_prefixes)" = "${E30_PREFIXES},tail" ]; then
  ok "count cap first: 1001 short lines and a tail go out as 1000 + 2, every line once and in order"
else bad "count cap first: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) out=${OUT}"; fi
if [ "$(split_logs)" = "1" ] && grep -q 'Sent 1000 logs from c1 (split batch)' <<< "${OUT}" \
  && [ "$(max_body)" -lt "${BCAP}" ] && [ "$(cat "${STATE30}/src_test__c1" 2>/dev/null)" = "${CAP_TAIL_TS}" ]; then
  ok "count cap first: one 'Sent 1000 logs ... (split batch)' line, bodies far below the byte cap, state at the tail"
else bad "count cap first logs/state: split=$(split_logs) max=$(max_body) state=$(cat "${STATE30}/src_test__c1" 2>/dev/null) out=${OUT}"; fi

# --- 31. precedence: both caps are met on the same line, one send ---------------
set_caps 600000 65536
# 993 short lines, 7 lines of exactly MAX_MESSAGE_BYTES (about 580 KB pending)
# and one more such line: at the last line the batch holds 1000 entries (count
# cap) and the line would also pass the byte cap. The count-cap send empties the
# batch, so the byte check finds nothing to send: one forced send, not two.
LOGS31="${SCRATCH}/logs31.txt"
: > "${LOGS31}"
E31_PREFIXES=""
i=0
while [ "${i}" -lt 993 ]; do
  printf -v E31_TAG 's%03d' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "${E31_TAG}" >> "${LOGS31}"
  E31_PREFIXES="${E31_PREFIXES:+${E31_PREFIXES},}${E31_TAG}"
  i=$((i + 1))
done
i=0
while [ "${i}" -lt 8 ]; do
  printf -v E31_TAG 'L%03d' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E31_TAG}" "${MCAP}")" >> "${LOGS31}"
  E31_PREFIXES="${E31_PREFIXES},${E31_TAG}"
  i=$((i + 1))
done
printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS31}"
E31_PENDING=$((18 + 993 * (96 + 40) + 7 * (96 + 36 + MCAP)))
if [ $((E31_PENDING + 96 + 36 + MCAP)) -le "${BCAP}" ]; then
  bad "both caps: the pending batch plus the last line (${E31_PENDING}) does not pass the byte cap (fixture sizing needs a review)"
else
  STATE31="${SCRATCH}/state31"
  STUB_LOG_FILE="${LOGS31}" run_collector TELERITHM_STATE_DIR="${STATE31}"
  if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "1000" ] \
    && [ "$(min_batch_len)" = "2" ] && [ "$(msg_prefixes)" = "${E31_PREFIXES},tail" ]; then
    ok "both caps on one line: exactly one forced send (1000 entries), then the last line and the tail, no empty request"
  else bad "both caps: rc=${RC} batches=$(batches) first=$(first_batch_len) min=$(min_batch_len) out=${OUT}"; fi
  if [ "$(split_logs)" = "1" ] && [ "$(max_body)" -le "${BCAP}" ] \
    && [ "$(cat "${STATE31}/src_test__c1" 2>/dev/null)" = "${CAP_TAIL_TS}" ]; then
    ok "both caps on one line: one split log line, no body past the cap, state at the tail"
  else bad "both caps logs/state: split=$(split_logs) max=$(max_body) state=$(cat "${STATE31}/src_test__c1" 2>/dev/null)"; fi
fi

# --- 32. a held send resets the byte tracking -----------------------------------
set_caps 550000 default
# 60 lines of 10000 bytes at distinct timestamps: the batch is full at 50 entries
# (about 507 KB, under the 550000 byte cap) and goes out when the 51st line shows a new
# timestamp; the 10 lines after it must start from an empty tracked size. A
# held send that keeps the old size splits the next lines early (about 608 KB
# would be tracked) and sends an extra request.
LOGS32="${SCRATCH}/logs32.txt"
: > "${LOGS32}"
i=0
while [ "${i}" -lt 60 ]; do
  printf -v E32_TAG 'w%02d ' "${i}"
  printf '2026-06-01T00:03:%02d.000000000Z %s\n' "${i}" "$(pad_msg "${E32_TAG}" 10000)" >> "${LOGS32}"
  i=$((i + 1))
done
STATE32="${SCRATCH}/state32"
STUB_LOG_FILE="${LOGS32}" run_collector TELERITHM_STATE_DIR="${STATE32}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "50" ] \
  && [ "$(cap_last_len)" = "10" ] && [ "$(max_body)" -le "${BCAP}" ] \
  && [ "$(cat "${STATE32}/src_test__c1" 2>/dev/null)" = "2026-06-01T00:03:59.000000000Z" ]; then
  ok "held send: 60 lines of 10000 bytes go out as 50 + 10 (the held send starts the next batch from an empty size), state at the last line"
else bad "held send byte reset: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) max=$(max_body) out=${OUT}"; fi

# --- 33. a byte-forced send at a timestamp boundary saves the state --------------
set_caps 500000 65536
# 15 lines of MAX_MESSAGE_BYTES at distinct timestamps: seven fit in a body, and
# the line that triggers each byte-forced send opens a new timestamp, so every
# line already in the batch is older and the send saves the batch's last
# timestamp like a held send (lines this long never fill a batch of 50, so
# nothing else would ever advance the state). POST 1 holds lines 1-7 and saves
# line 7's timestamp; POST 2 (lines 8-14) fails, which freezes the state there;
# the next run skips what the state covers and sends the rest, so every line
# arrives at least once.
LOGS33="${SCRATCH}/logs33.txt"
: > "${LOGS33}"
i=0
while [ "${i}" -lt 15 ]; do
  printf -v E33_TAG 'g%02d ' "${i}"
  printf '2026-06-01T00:04:%02d.000000000Z %s\n' "${i}" "$(pad_msg "${E33_TAG}" "${MCAP}")" >> "${LOGS33}"
  i=$((i + 1))
done
STATE33="${SCRATCH}/state33"
: > "${STUB_CURL_OK}"
STUB_LOG_FILE="${LOGS33}" run_collector TELERITHM_STATE_DIR="${STATE33}" STUB_FAIL_CALL=2
if [ "${RC}" -ne 0 ] && [ "$(first_batch_len)" = "7" ] \
  && [ "$(cat "${STATE33}/src_test__c1" 2>/dev/null)" = "2026-06-01T00:04:06.000000000Z" ]; then
  ok "boundary byte-forced send: the state sits at the last timestamp of the accepted batch when the next send fails"
else bad "boundary byte-forced send: rc=${RC} first=$(first_batch_len) state=$(cat "${STATE33}/src_test__c1" 2>/dev/null) out=${OUT}"; fi
if [ "$(split_logs)" = "0" ] && grep -q 'Sent 7 logs from c1$' <<< "${OUT}"; then
  ok "boundary byte-forced send: it logs like a held send, not as a split batch"
else bad "boundary byte-forced send log: split=$(split_logs) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS33}" run_collector TELERITHM_STATE_DIR="${STATE33}"
if [ "${RC}" -eq 0 ] && [ "$(cap_accepted_unique)" = "15" ] \
  && [ "$(cat "${STATE33}/src_test__c1")" = "2026-06-01T00:04:14.000000000Z" ] \
  && [ "$(jq -s '[.[].logs[]] | length' "${STUB_CURL_LOG}")" = "8" ]; then
  ok "boundary byte-forced send: the next run resumes after the saved timestamp (8 lines), every line was accepted at least once, state at the end"
else bad "boundary byte-forced send recovery: rc=${RC} unique=$(cap_accepted_unique) sent=$(jq -s '[.[].logs[]] | length' "${STUB_CURL_LOG}") state=$(cat "${STATE33}/src_test__c1" 2>/dev/null)"; fi

# --- 34. the byte accounting uses the escaped message length ---------------------
# jq grows a message when it escapes it (ESC becomes \u001b, a quote, a
# backslash and a tab take two bytes), so the body is larger than the raw text.
# The fixture is sized at run time from the jq on PATH, because jq versions do
# not escape every byte alike: a message is built, its escaped length is
# measured with the collector's own invocation (`jq -Rs .`), and the cap for
# this case is set to exactly the body that ten such entries make. The tenth
# must still join the first batch; with one more character on the last message
# (one byte over) it must not. Counting the raw message length instead lets
# the escaped body pass the cap.
ESC_UNIT="$(printf '\033[31m"a\\q\t\177é')"
esc_msg() {
  # esc_msg <tag4> <extra x>: tag, 3000 escape-heavy units, then <extra x> filler
  local fill
  fill="$(printf '%*s' "$2" '' | tr ' ' x)"
  printf '%s%s%s' "$1" "$(ESC_UNIT="${ESC_UNIT}" LC_ALL=C awk 'BEGIN { u = ENVIRON["ESC_UNIT"]; s = ""; for (i = 0; i < 3000; i++) s = s u; printf "%s", s }')" "${fill}"
}
# bytes jq prints for a message, without its two quotes (wc counts the newline
# jq ends its output with)
esc_len() { echo $(( $(printf '%s' "$1" | jq -Rs . | LC_ALL=C wc -c) - 3 )); }
JQV="$(jq --version 2>&1)"
E34_MSG="$(esc_msg 'k00 ' 0)"
E34_CONTENT="$(esc_len "${E34_MSG}")"
E34_RAW="$(printf '%s' "${E34_MSG}" | LC_ALL=C wc -c | tr -d ' ')"
E34_CAP=$(( 18 + 10 * (96 + 36 + E34_CONTENT) ))
set_caps "${E34_CAP}" default
LOGS34="${SCRATCH}/logs34.txt"
: > "${LOGS34}"
i=0
while [ "${i}" -lt 11 ]; do
  printf -v E34_TAG 'k%02d ' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(esc_msg "${E34_TAG}" 0)" >> "${LOGS34}"
  i=$((i + 1))
done
printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS34}"
STUB_LOG_FILE="${LOGS34}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state34"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "10" ] \
  && [ "$(first_body)" = "${E34_CAP}" ] && [ "$(max_body)" = "${E34_CAP}" ]; then
  ok "escaped byte cap: ten escape-heavy entries (${E34_RAW} raw bytes, ${E34_CONTENT} escaped each) make a body of exactly the cap (${E34_CAP}) and stay in one batch"
else bad "escaped byte cap: ${JQV} raw=${E34_RAW} escaped=${E34_CONTENT} cap=${E34_CAP} rc=${RC} batches=$(batches) first=$(first_batch_len) first_body=$(first_body) max=$(max_body) out=${OUT}"; fi
LOGS34B="${SCRATCH}/logs34b.txt"
: > "${LOGS34B}"
i=0
while [ "${i}" -lt 10 ]; do
  printf -v E34_TAG 'm%02d ' "${i}"
  if [ "${i}" -eq 9 ]; then E34_X=1; else E34_X=0; fi
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(esc_msg "${E34_TAG}" "${E34_X}")" >> "${LOGS34B}"
  i=$((i + 1))
done
printf '%s tail\n' "${CAP_TAIL_TS}" >> "${LOGS34B}"
STUB_LOG_FILE="${LOGS34B}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state34b"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "9" ] && [ "$(max_body)" -le "${E34_CAP}" ]; then
  ok "escaped byte cap one byte over: the tenth escape-heavy entry starts the next request, no body past the cap"
else bad "escaped byte cap one byte over: ${JQV} escaped=${E34_CONTENT} cap=${E34_CAP} rc=${RC} batches=$(batches) first=$(first_batch_len) max=$(max_body) out=${OUT}"; fi

# --- 35. the group's last line triggers the byte-forced send and ends the stream -
set_caps 500000 65536
# 8 lines of MAX_MESSAGE_BYTES at one timestamp, the last one the final line of
# the stream: the 8th would pass the cap, so the seven before it go out without
# saving state (the group continues), and the 8th goes out in the final send,
# which must save the group's timestamp. A byte-forced send that clears the
# kept batch timestamp leaves the final send nothing to save.
LOGS35="${SCRATCH}/logs35.txt"
: > "${LOGS35}"
i=0
while [ "${i}" -lt 8 ]; do
  printf -v E35_TAG 'n%02d ' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E35_TAG}" "${MCAP}")" >> "${LOGS35}"
  i=$((i + 1))
done
STATE35="${SCRATCH}/state35"
STUB_LOG_FILE="${LOGS35}" run_collector TELERITHM_STATE_DIR="${STATE35}"
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "7" ] && [ "$(cap_last_len)" = "1" ] \
  && [ "$(cat "${STATE35}/src_test__c1" 2>/dev/null)" = "${CAP_GROUP_TS}" ]; then
  ok "byte-forced send on the stream's last line: the final send saves the group's timestamp"
else bad "byte-forced send on the last line: rc=${RC} batches=$(batches) first=$(first_batch_len) last=$(cap_last_len) state=$(cat "${STATE35}/src_test__c1" 2>/dev/null) out=${OUT}"; fi

# --- 36. the test-only cap overrides take only a positive decimal integer --------
# The defaults stay pinned in case 23. The overrides (used by the cases above to
# keep their fixtures small) fall back to the default for an empty, non-numeric,
# zero, signed, zero-padded or oversized value. Three lines of 40000 bytes fit
# one request at the default byte cap, and split at a valid small one; a line of
# 5000 bytes is sent whole at the default message cap and cut at a valid small
# one.
set_caps default default
LOGS36="${SCRATCH}/logs36.txt"
: > "${LOGS36}"
i=0
while [ "${i}" -lt 3 ]; do
  printf -v E36_TAG 'p%02d ' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E36_TAG}" 40000)" >> "${LOGS36}"
  i=$((i + 1))
done
LOGS36B="${SCRATCH}/logs36b.txt"
printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "q" 5000)" > "${LOGS36B}"
STUB_LOG_FILE="${LOGS36}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36" COLLECTOR_TEST_MAX_INGEST_BYTES=100000
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "2" ]; then
  ok "byte cap override: a valid value (100000) splits three 40000 byte lines as 2 + 1"
else bad "byte cap override: rc=${RC} batches=$(batches) first=$(first_batch_len) out=${OUT}"; fi
STUB_LOG_FILE="${LOGS36B}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36m" COLLECTOR_TEST_MAX_MESSAGE_BYTES=1000
if [ "${RC}" -eq 0 ] && [ "$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}")" = "$((1000 + ${#SUFFIX}))" ]; then
  ok "message cap override: a valid value (1000) cuts a 5000 byte line to 1000 bytes plus the marker"
else bad "message cap override: rc=${RC} len=$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}") out=${OUT}"; fi
n36=0
for v36 in '' abc 0 -5 12x 007 1e6 ' 100000' 1000000000000000; do
  n36=$((n36 + 1))
  STUB_LOG_FILE="${LOGS36}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36i${n36}" COLLECTOR_TEST_MAX_INGEST_BYTES="${v36}"
  if [ "${RC}" -eq 0 ] && [ "$(batches)" = "1" ] && [ "$(first_batch_len)" = "3" ]; then
    ok "byte cap override '${v36}' is ignored: the default cap applies (one POST of three entries)"
  else bad "byte cap override '${v36}': rc=${RC} batches=$(batches) first=$(first_batch_len) out=${OUT}"; fi
  STUB_LOG_FILE="${LOGS36B}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36n${n36}" COLLECTOR_TEST_MAX_MESSAGE_BYTES="${v36}"
  if [ "${RC}" -eq 0 ] && [ "$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}")" = "5000" ]; then
    ok "message cap override '${v36}' is ignored: the default cap applies (the line is sent whole)"
  else bad "message cap override '${v36}': rc=${RC} len=$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}") out=${OUT}"; fi
done

# A non-numeric byte cap override must leave the real default in force, not just
# differ from a small cap: nine lines of 1 MiB do not fit one request at the
# default 8 MiB cap (seven per request), but a cap taken as the text "abc" would
# never split them.
LOGS36C="${SCRATCH}/logs36c.txt"
: > "${LOGS36C}"
i=0
while [ "${i}" -lt 9 ]; do
  printf -v E36_TAG 'r%02d ' "${i}"
  printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "${E36_TAG}" "${DMC}")" >> "${LOGS36C}"
  i=$((i + 1))
done
STUB_LOG_FILE="${LOGS36C}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36c" COLLECTOR_TEST_MAX_INGEST_BYTES=abc
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "7" ] && [ "$(max_body)" -le "${DBC}" ]; then
  ok "byte cap override 'abc' is ignored: nine 1 MiB lines still split 7 + 2 at the default cap"
else bad "byte cap override 'abc' at the default cap: rc=${RC} batches=$(batches) first=$(first_batch_len) max=$(max_body) out=${OUT}"; fi

# An override above the default must not raise a cap past the backend limits:
# a byte cap of 99999999 leaves the nine 1 MiB lines split 7 + 2, and a message
# cap of twice the default still cuts a line just over the default.
STUB_LOG_FILE="${LOGS36C}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36d" COLLECTOR_TEST_MAX_INGEST_BYTES=99999999
if [ "${RC}" -eq 0 ] && [ "$(batches)" = "2" ] && [ "$(first_batch_len)" = "7" ] && [ "$(max_body)" -le "${DBC}" ]; then
  ok "byte cap override above the default is ignored: nine 1 MiB lines still split 7 + 2"
else bad "byte cap override above the default: rc=${RC} batches=$(batches) first=$(first_batch_len) max=$(max_body) out=${OUT}"; fi
LOGS36E="${SCRATCH}/logs36e.txt"
printf '%s %s\n' "${CAP_GROUP_TS}" "$(pad_msg "s" $((DMC + 10)))" > "${LOGS36E}"
STUB_LOG_FILE="${LOGS36E}" run_collector TELERITHM_STATE_DIR="${SCRATCH}/state36e" COLLECTOR_TEST_MAX_MESSAGE_BYTES=$((DMC * 2))
if [ "${RC}" -eq 0 ] && [ "$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}")" = "$((DMC + ${#SUFFIX}))" ]; then
  ok "message cap override above the default is ignored: a line just over the default is still cut"
else bad "message cap override above the default: rc=${RC} len=$(jq -s -r '.[0].logs[0].message | length' "${STUB_CURL_LOG}") out=${OUT}"; fi

echo
echo "passed: ${PASS}, failed: ${FAIL}"
[ "${FAIL}" -eq 0 ]
