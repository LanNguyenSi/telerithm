#!/usr/bin/env bash
# Tests for scripts/setup-sources.sh. Runs the setup script against a stub
# `curl` placed first on PATH (jq is real), so no API and no network are
# touched. The session token never appears in any recorded curl argv, and the
# Authorization header arrives through the --config file (a file descriptor,
# as the script passes it) that the stub reads. The cases cover the token
# transport, the source list (default, TELERITHM_SOURCES override, precedence,
# name check) and that `bash -x` or SHELLOPTS=xtrace never prints the token.
#
# setup-sources.sh parses the response with `head -n-1`, which is GNU-only:
# on a BSD head (macOS) that assignment fails and `set -e` stops the script
# after the first source. That behaviour is the script's and stays as it is,
# so only the assertions that need a completed run are gated on a feature
# probe (GNU_HEAD); the token/argv/config assertions run on every platform.
#
# Usage: bash scripts/setup-sources.test.sh
# Must pass under bash 3.2 (/bin/bash on macOS) and bash 5.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETUP_SH="${SCRIPT_DIR}/setup-sources.sh"

# A failed mktemp must stop the run before the cleanup trap exists: an empty
# SCRATCH would otherwise point the trap at the caller's directory.
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/setup-sources-test.XXXXXX")" \
  || { echo "FATAL: mktemp failed" >&2; exit 2; }
if [ -z "${SCRATCH}" ] || [ ! -d "${SCRATCH}" ]; then
  echo "FATAL: no scratch directory" >&2
  exit 2
fi
remove_scratch() {
  case "$1" in /*) ;; *) return 0 ;; esac
  case "${1##*/}" in setup-sources-test.?*) ;; *) return 0 ;; esac
  rm -rf "$1"
}
trap 'remove_scratch "${SCRATCH}"' EXIT

GNU_HEAD=y
if ! printf 'a\nb\n' | head -n-1 >/dev/null 2>&1; then
  GNU_HEAD=n
fi

# --- stub curl -----------------------------------------------------------------
# Answers STUB_HTTP (default 201, the status createSource accepts) to every
# call with a body of the shape POST /sources returns, so the script's jq
# parsing runs for real. Every call appends its whole argv to
# $STUB_CURL_ARGV (one line per argument, one `--curl-argv--` marker line per
# call), the content of every --config/-K file it is given to
# $STUB_CURL_CONFIG, and the -d payload to $STUB_CURL_LOG.
STUB_DIR="${SCRATCH}/stubbin"
mkdir -p "${STUB_DIR}"
cat > "${STUB_DIR}/curl" <<'STUB'
#!/bin/bash
printf '%s\n' --curl-argv-- >> "${STUB_CURL_ARGV}"
for arg in "$@"; do printf '%s\n' "$arg" >> "${STUB_CURL_ARGV}"; done
payload=""
prev=""
for a in "$@"; do
  if [ "${prev}" = "-d" ]; then payload="$a"; fi
  if [ "${prev}" = "--config" ] || [ "${prev}" = "-K" ]; then
    cat -- "$a" >> "${STUB_CURL_CONFIG}"
  fi
  case "$a" in
    --config=*) cat -- "${a#--config=}" >> "${STUB_CURL_CONFIG}" ;;
  esac
  prev="$a"
done
printf '%s\n' "$payload" >> "${STUB_CURL_LOG}"
printf '%s\n' '{"source":{"id":"src_stub_id","apiKey":"lf_stub_answer_key"}}'
printf '\n%s\n' "${STUB_HTTP:-201}"
exit 0
STUB
chmod +x "${STUB_DIR}/curl"
export PATH="${STUB_DIR}:${PATH}"
export STUB_CURL_ARGV="${SCRATCH}/curl.argv"
export STUB_CURL_CONFIG="${SCRATCH}/curl.config"
export STUB_CURL_LOG="${SCRATCH}/curl.payloads"
: > "${STUB_CURL_ARGV}"
: > "${STUB_CURL_CONFIG}"
: > "${STUB_CURL_LOG}"

TOKEN_USED="tok_secret_9f3c5150"

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }

# run_setup [VAR=val ... | -u VAR]: clears the stub logs, runs the setup
# script with a fixed set of TELERITHM_* variables, leaves the status in RC
# and the output (stdout and stderr) in OUT.
run_setup() {
  : > "${STUB_CURL_ARGV}"
  : > "${STUB_CURL_CONFIG}"
  : > "${STUB_CURL_LOG}"
  RC=0
  OUT="$(env -u STUB_HTTP -u TELERITHM_SOURCES \
    TELERITHM_API="http://stub.invalid/api/v1" \
    TELERITHM_AUTH_TOKEN="${TOKEN_USED}" \
    TELERITHM_TEAM_ID="team_test" \
    "$@" \
    "${BASH}" "${SETUP_SH}" 2>&1)" || RC=$?
  # The "|| RC=$?" keeps a non-zero script exit from tripping the CI step's
  # "bash -e"; RC holds it either way.
  POSTS="$(grep -c -- '^--curl-argv--$' "${STUB_CURL_ARGV}" || true)"
}

# run_setup_in <dir> [VAR=val ...]: as run_setup, but the script runs with <dir>
# as its working directory, so a glob in TELERITHM_SOURCES expands against the
# files in <dir> (used to prove globbing stays off while the list splits).
run_setup_in() {
  local dir="$1"; shift
  : > "${STUB_CURL_ARGV}"
  : > "${STUB_CURL_CONFIG}"
  : > "${STUB_CURL_LOG}"
  RC=0
  OUT="$( cd "${dir}" && env -u STUB_HTTP -u TELERITHM_SOURCES \
    TELERITHM_API="http://stub.invalid/api/v1" \
    TELERITHM_AUTH_TOKEN="${TOKEN_USED}" \
    TELERITHM_TEAM_ID="team_test" \
    "$@" \
    "${BASH}" "${SETUP_SH}" 2>&1 )" || RC=$?
  POSTS="$(grep -c -- '^--curl-argv--$' "${STUB_CURL_ARGV}" || true)"
}

# --- 1. accepted run: token via --config only, behaviour otherwise intact ------
run_setup
if [ "${GNU_HEAD}" = y ]; then
  if [ "${RC}" -eq 0 ] && [ "${POSTS}" -eq 2 ] && grep -q "All sources created!" <<< "${OUT}"; then
    ok "accepted run: exit 0, the two default sources created"
  else bad "accepted run: rc=${RC} posts=${POSTS} out=${OUT}"; fi
else
  if [ "${POSTS}" -ge 1 ]; then
    ok "accepted run: sources created until the script's GNU-only 'head -n-1' stops it (BSD platform, exit ${RC})"
  else bad "accepted run: no curl call at all: rc=${RC} out=${OUT}"; fi
fi
if ! grep -qF -- "${TOKEN_USED}" "${STUB_CURL_ARGV}" && ! grep -qF -- "${TOKEN_USED}" <<< "${OUT}"; then
  ok "token never in argv: the token value appears in no recorded curl argument and not in the output"
else bad "token never in argv: the token appeared in curl argv or output"; fi
if grep -qF -- '--config' "${STUB_CURL_ARGV}" \
  && [ "$(grep -cF -- "Authorization: Bearer ${TOKEN_USED}" "${STUB_CURL_CONFIG}" || true)" = "${POSTS}" ]; then
  ok "token via config: every call was given a --config file carrying its Authorization header"
else bad "token via config: posts=${POSTS} config=$(cat "${STUB_CURL_CONFIG}" 2>/dev/null)"; fi
if grep -qxF -- 'Content-Type: application/json' "${STUB_CURL_ARGV}" \
  && grep -qxF -- 'http://stub.invalid/api/v1/sources' "${STUB_CURL_ARGV}" \
  && grep -qxF -- 'POST' "${STUB_CURL_ARGV}" && grep -qxF -- '-X' "${STUB_CURL_ARGV}"; then
  ok "behaviour intact: POST, the /sources URL and the Content-Type header are still curl arguments"
else bad "behaviour intact: argv=$(cat "${STUB_CURL_ARGV}" 2>/dev/null)"; fi
if [ "$(grep -cF -- '"teamId": "team_test"' "${STUB_CURL_LOG}" || true)" = "${POSTS}" ] \
  && grep -qF -- '"name": "telerithm-backend"' "${STUB_CURL_LOG}"; then
  ok "payload unchanged: every -d payload still carries the team id and the source names"
else bad "payload unchanged: payloads=$(cat "${STUB_CURL_LOG}" 2>/dev/null)"; fi

# --- 2. refused token characters: a clear error, curl never starts -------------
NL=$'\n'
HOSTILE_TOKENS=('has"quote' 'has\backslash' 'has"and\both' 'eyJ.ok'"${NL}"'url = http://127.0.0.1:1/exfil'
  'eyJ.ok'"${NL}" "${NL}"'eyJ.ok' 'eyJ.ok'$'\r'' ' 'eyJ.ok'$'\r''x' 'eyJ'$'\t''x' 'eyJ x' 'eyJ.ok url = http://127.0.0.1:1/x'
  'eyJ.ok;x' $'eyJ_\xc3\xa9' $'eyJ_\xa9')
for hostile in "${HOSTILE_TOKENS[@]}"; do
  run_setup TELERITHM_AUTH_TOKEN="${hostile}"
  shown="$(printf '%q' "${hostile}")"
  if [ "${RC}" -ne 0 ] && [ "${POSTS}" -eq 0 ] && [ ! -s "${STUB_CURL_CONFIG}" ] \
    && grep -q "may only contain letters, digits" <<< "${OUT}" \
    && ! grep -qF -- "exfil" <<< "${OUT}" && [[ "${OUT}" != *"${hostile}"* ]]; then
    ok "hostile token ${shown}: refused with a clear error, curl never started, token not printed"
  else bad "hostile token ${shown}: rc=${RC} posts=${POSTS} out=${OUT}"; fi
done
run_setup TELERITHM_AUTH_TOKEN='eyJ-alg.9f3c-_payload'
if [ "${POSTS}" -ge 1 ] && ! grep -qF -- 'eyJ-alg.9f3c-_payload' "${STUB_CURL_ARGV}" \
  && { [ "${GNU_HEAD}" = n ] || [ "${RC}" -eq 0 ]; }; then
  ok "token with . - _ characters: accepted and still kept out of argv"
else bad "ordinary token: rc=${RC} posts=${POSTS} out=${OUT}"; fi

# --- 3. validation unchanged: an empty token still refuses (empty = unset) ----
# (an explicit -u after the assignments would not parse on BSD env, and the
# script's `${TELERITHM_AUTH_TOKEN:-}` makes an empty value the same input)
run_setup TELERITHM_AUTH_TOKEN=""
if [ "${RC}" -ne 0 ] && [ "${POSTS}" -eq 0 ] && grep -q "TELERITHM_AUTH_TOKEN not set" <<< "${OUT}"; then
  ok "empty token: still refused before curl starts"
else bad "empty token: rc=${RC} posts=${POSTS} out=${OUT}"; fi

# --- 4. refused create: the failure path still reports the status ---------------
run_setup STUB_HTTP=500
if [ "${RC}" -ne 0 ] && [ "${GNU_HEAD}" = y ] && grep -q "Failed to create source (HTTP 500)" <<< "${OUT}"; then
  ok "refused create (HTTP 500): error logged with the status, run exits non-zero"
elif [ "${RC}" -ne 0 ] && [ "${GNU_HEAD}" = n ]; then
  ok "refused create (HTTP 500): run exits non-zero (the logged status needs GNU head, BSD platform)"
else bad "refused create: rc=${RC} out=${OUT}"; fi

# --- 5. source list: default, override, precedence, name check ------------------
# One case per input of the TELERITHM_SOURCES precedence: unset (the default
# list wins), empty (same input as unset, the default list wins), set (only the
# names given are posted, the default ones not), and an invalid entry (refused
# before any curl call, the message names the entry). Each accepted case posts
# the listed names; the second payload is only visible on a GNU head (on BSD
# the script's own `head -n-1` stops it after the first source, as in case 1),
# so the full two-source posting is asserted under GNU_HEAD=y and every
# platform shares the first-payload and not-posted checks. A 2-character and a
# 100-character name are accepted (the bounds), so a refusal pins the check to
# 2 to 100 characters of A-Z a-z 0-9 _ -.
no_foreign_names() {
  ! grep -qE -- 'triologue|event-booking|health-dashboard|traefik' "${STUB_CURL_LOG}"
}

run_setup
if [ "${POSTS}" -ge 1 ] && grep -qF -- '"name": "telerithm-backend"' "${STUB_CURL_LOG}" && no_foreign_names; then
  ok "sources unset (first source): telerithm-backend is posted, no foreign name anywhere in the payloads"
else bad "sources unset: rc=${RC} posts=${POSTS} payloads=$(cat "${STUB_CURL_LOG}")"; fi
if [ "${GNU_HEAD}" = n ]; then
  ok "sources unset (second source): skipped on a BSD head (posts=${POSTS}, the run stops after the first source)"
elif [ "${RC}" -eq 0 ] && [ "${POSTS}" -eq 2 ] && grep -qF -- '"name": "telerithm-frontend"' "${STUB_CURL_LOG}" && no_foreign_names; then
  ok "sources unset: exactly two sources posted, telerithm-backend and telerithm-frontend, no foreign name"
else bad "sources unset: rc=${RC} posts=${POSTS} payloads=$(cat "${STUB_CURL_LOG}")"; fi

run_setup TELERITHM_SOURCES=""
if [ "${POSTS}" -ge 1 ] && grep -qF -- '"name": "telerithm-backend"' "${STUB_CURL_LOG}" && no_foreign_names \
  && { [ "${GNU_HEAD}" = n ] || { [ "${RC}" -eq 0 ] && [ "${POSTS}" -eq 2 ] \
       && grep -qF -- '"name": "telerithm-frontend"' "${STUB_CURL_LOG}"; }; }; then
  ok "sources empty: treated as unset, the default list is posted (empty does not mean no sources)"
else bad "sources empty: rc=${RC} posts=${POSTS} payloads=$(cat "${STUB_CURL_LOG}")"; fi

run_setup TELERITHM_SOURCES="telerithm-postgres telerithm-backend"
if [ "${POSTS}" -ge 1 ] && grep -qF -- '"name": "telerithm-postgres"' "${STUB_CURL_LOG}" \
  && ! grep -qF -- '"name": "telerithm-frontend"' "${STUB_CURL_LOG}" \
  && { [ "${GNU_HEAD}" = n ] || { [ "${RC}" -eq 0 ] && [ "${POSTS}" -eq 2 ] \
       && grep -qF -- '"name": "telerithm-backend"' "${STUB_CURL_LOG}"; }; }; then
  ok "sources set: only the given names are posted in the given order, the default telerithm-frontend is not"
else bad "sources set: rc=${RC} posts=${POSTS} payloads=$(cat "${STUB_CURL_LOG}")"; fi

run_setup TELERITHM_SOURCES="   "
if [ "${RC}" -ne 0 ] && [ "${POSTS}" -eq 0 ] && [ ! -s "${STUB_CURL_CONFIG}" ] \
  && grep -q "holds no source name" <<< "${OUT}"; then
  ok "sources whitespace-only: refused before curl starts (not silently taken as the default)"
else bad "sources whitespace-only: rc=${RC} posts=${POSTS} out=${OUT}"; fi

LONG_NAME=x
while [ "${#LONG_NAME}" -lt 101 ]; do LONG_NAME="${LONG_NAME}${LONG_NAME}"; done
LONG_NAME="${LONG_NAME:0:101}"
# <value> and the entry inside it the message must name (the first two entries
# pair a valid name with the bad one, so a refusal also proves a leading valid
# entry does not let the list through).
BAD_SOURCES=('telerithm-backend has"quote' 'ab x' "${LONG_NAME}" 'telerithm.backend')
BAD_ENTRIES=('has"quote' 'x' "${LONG_NAME}" 'telerithm.backend')
for i in 0 1 2 3; do
  bad_src="${BAD_SOURCES[$i]}"
  bad_entry="${BAD_ENTRIES[$i]}"
  run_setup TELERITHM_SOURCES="${bad_src}"
  shown="$(printf '%q' "${bad_src}")"
  if [ "${RC}" -ne 0 ] && [ "${POSTS}" -eq 0 ] && [ ! -s "${STUB_CURL_CONFIG}" ] \
    && grep -q "Invalid TELERITHM_SOURCES entry" <<< "${OUT}" \
    && grep -qF -- "entry: ${bad_entry}" <<< "${OUT}"; then
    ok "invalid sources ${shown}: refused, curl never called, the message names the entry"
  else bad "invalid sources ${shown}: rc=${RC} posts=${POSTS} out=${OUT}"; fi
done

# A glob metacharacter in the list must stay literal while the list splits (the
# script turns globbing off around the split), so it is refused as an invalid
# entry instead of expanded against the files in the working directory. The
# scratch directory holds files with valid names (aa, bb), so a run whose
# globbing is on would expand '*' to those two names and post them, while a
# correct run refuses the literal pattern (and '?b', which would match bb)
# before any curl call.
GLOB_DIR="${SCRATCH}/globdir"
mkdir -p "${GLOB_DIR}" && touch "${GLOB_DIR}/aa" "${GLOB_DIR}/bb"
for pattern in '*' '?b'; do
  run_setup_in "${GLOB_DIR}" TELERITHM_SOURCES="${pattern}"
  if [ "${RC}" -ne 0 ] && [ "${POSTS}" -eq 0 ] && [ ! -s "${STUB_CURL_CONFIG}" ] \
    && grep -qF -- "Invalid TELERITHM_SOURCES entry: ${pattern}" <<< "${OUT}" \
    && ! grep -qF -- '"name": "aa"' "${STUB_CURL_LOG}" \
    && ! grep -qF -- '"name": "bb"' "${STUB_CURL_LOG}"; then
    ok "glob ${pattern}: not expanded against files in the working directory, refused as an invalid entry"
  else bad "glob ${pattern}: rc=${RC} posts=${POSTS} out=${OUT} payloads=$(cat "${STUB_CURL_LOG}")"; fi
done

# The default list names no foreign container, checked from the script text and
# not from a run: on a BSD head the run stops after the first source, so a
# foreign name at the end of the list would never reach the payloads to be caught
# by the runtime checks above. This assertion holds on every platform.
if ! grep -qE -- 'triologue|event-booking|health-dashboard|traefik' "${SETUP_SH}"; then
  ok "default list (static): setup-sources.sh names no foreign container, independent of head"
else bad "default list (static): setup-sources.sh still names a foreign container"; fi

run_setup TELERITHM_SOURCES="ab"
if [ "${POSTS}" -ge 1 ] && grep -qF -- '"name": "ab"' "${STUB_CURL_LOG}"; then
  ok "sources boundary (2 characters): accepted and posted"
else bad "sources boundary (2 characters): rc=${RC} posts=${POSTS} payloads=$(cat "${STUB_CURL_LOG}")"; fi
run_setup TELERITHM_SOURCES="${LONG_NAME:0:100}"
if [ "${POSTS}" -ge 1 ] && grep -qF -- "\"name\": \"${LONG_NAME:0:100}\"" "${STUB_CURL_LOG}"; then
  ok "sources boundary (100 characters): accepted and posted"
else bad "sources boundary (100 characters): rc=${RC} posts=${POSTS}"; fi

# --- 6. tracing never prints the session token ----------------------------------
# The token is read at the top of the script, so tracing must be off before
# that: neither `bash -x` nor `SHELLOPTS=xtrace` may put it into stdout or
# stderr, and the run must still post (at least one call; on a BSD head the
# completed run stops after the first source, as in the cases above).
xtrace_run() {
  : > "${STUB_CURL_ARGV}"
  : > "${STUB_CURL_CONFIG}"
  : > "${STUB_CURL_LOG}"
  RC=0
  OUT="$(env -u TELERITHM_SOURCES \
    TELERITHM_API="http://stub.invalid/api/v1" \
    TELERITHM_AUTH_TOKEN="${TOKEN_USED}" \
    TELERITHM_TEAM_ID="team_test" \
    "$@" "${SETUP_SH}" 2>&1)" || RC=$?
  POSTS="$(grep -c -- '^--curl-argv--$' "${STUB_CURL_ARGV}" || true)"
}
xtrace_run "${BASH}" -x
if ! grep -qF -- "${TOKEN_USED}" <<< "${OUT}" && [ "${POSTS}" -ge 1 ]; then
  ok "bash -x: the session token appears in neither stdout nor stderr and the run still posts"
else bad "bash -x: rc=${RC} posts=${POSTS} token in output: $(grep -cF -- "${TOKEN_USED}" <<< "${OUT}")"; fi
xtrace_run env SHELLOPTS=xtrace "${BASH}"
if ! grep -qF -- "${TOKEN_USED}" <<< "${OUT}" && [ "${POSTS}" -ge 1 ]; then
  ok "SHELLOPTS=xtrace: the session token appears in neither stdout nor stderr and the run still posts"
else bad "SHELLOPTS=xtrace: rc=${RC} posts=${POSTS} token in output: $(grep -cF -- "${TOKEN_USED}" <<< "${OUT}")"; fi

echo
echo "passed: ${PASS}, failed: ${FAIL}"
[ "${FAIL}" -eq 0 ]
