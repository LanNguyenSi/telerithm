#!/usr/bin/env bash
# Telerithm stdin pipe — ships stdin lines to Telerithm ingest API
#
# Supported shells: bash 3.2 (the macOS system bash) and bash 5. Other shells
# are not supported.
#
# Usage:
#   my-app 2>&1 | ./logforge-pipe.sh
#   tail -f /var/log/app.log | TELERITHM_URL=http://localhost:4000 TELERITHM_SOURCE_ID=xxx TELERITHM_API_KEY=lf_xxx ./logforge-pipe.sh
#
# Environment variables:
#   TELERITHM_URL       - Telerithm backend URL (default: http://localhost:4000)
#   TELERITHM_SOURCE_ID - Source ID to ingest into (required)
#   TELERITHM_API_KEY   - API key for the source (required)
#   BATCH_SIZE         - Max lines per batch (default: 50)
#   FLUSH_INTERVAL     - Seconds between flushes (default: 5)
#   FAILURE_REPORT_INTERVAL
#                      - Seconds between two reports of the same kind of
#                        failure (default: 60, at most 9 digits; 0 reports
#                        every failed batch)
#
# Lines go to the source's raw ingest route (POST
# /api/v1/ingest/:sourceId/raw) as a text/plain body on curl's stdin, one line
# per entry and as they were read, so the server needs that route. Nothing is
# escaped or re-encoded, and no log content is in curl's argv or in a file. Blank
# lines (empty or only ASCII white space) are left out before the send and do not
# count towards BATCH_SIZE. NUL bytes are removed: a shell variable cannot hold
# one. A line of only non-ASCII white space (U+00A0, U+2028, U+FEFF and the
# like) is sent, but the server does not store it, and a batch of only such
# lines is refused and reported.
#
# A host name with non-ASCII letters in TELERITHM_URL is given in its xn-- form:
# the script runs curl in the C locale when the caller exports LC_ALL.
#
# Delivery is at-most-once: a batch the ingest endpoint refuses, or one that
# never reaches it, is dropped. The pipe never retries and never blocks the
# app, so it says so on stderr instead. A kind of failure is a status code or
# a curl exit code, and each kind is limited on its own: its first failure
# prints one line naming the kind, the endpoint and how much was lost, and
# while it keeps failing another line of that kind comes at most once per
# FAILURE_REPORT_INTERVAL seconds with what that kind lost since its last
# line, also when kinds alternate. The exit adds one summary line per kind for
# anything dropped after that kind's last line, the last of them with the
# totals of the run.
#
# Stderr that stays open while nobody reads it does not stop the pipe: a
# report is written by a process of its own, and the pipe waits about a second
# for it at most. While that write is still waiting, no further report is
# started and the dropped batches stay in the count. At the exit a waiting
# write gets a few more seconds and is then ended, so the pipe ends and what
# nobody read is lost.
#
# No line carries the API key, any credentials embedded in TELERITHM_URL or
# any log content; if the process reading stderr has gone away a report is
# silently dropped instead of killing the pipe (it keeps posting every batch);
# and the exit status stays 0.

# This script handles an API key and a trace would print it, so tracing is
# switched off first (also covers SHELLOPTS=xtrace); the redirect keeps the
# trace of this command itself out of stderr.
{ set +x; } 2>/dev/null

set -euo pipefail

# The whole script works on bytes, not on the caller's characters: read and the
# blank test take any line as it is (bash 3.2 under a UTF-8 locale takes a lone
# 0xA0 byte, a line of invalid UTF-8, for white space). Set once, never per
# line: with a caller's LC_ALL that names a locale which is not installed,
# bash 5 warns on stderr every time that value comes back, and a warning per
# line can block the pipe or kill it. A caller's exported LC_ALL reaches curl,
# sed and date as C too.
LC_ALL=C

: "${TELERITHM_URL:=http://localhost:4000}"
: "${TELERITHM_SOURCE_ID:?TELERITHM_SOURCE_ID is required}"
: "${TELERITHM_API_KEY:?TELERITHM_API_KEY is required}"
: "${BATCH_SIZE:=50}"
: "${FLUSH_INTERVAL:=5}"

# How long a failure kind must stay silent before it may report again (see
# report_drop). Unset or empty takes the default. Anything that is not a whole
# number of seconds is refused here, before a single line of stdin is read, so
# a typo in the variable fails the start instead of quietly changing how often
# the pipe talks. At most 9 digits: a longer value is out of range for the
# integer comparisons in report_drop, where it would fail as "integer
# expression expected" and silently skip the rate limit, so it is refused here
# like a non-number instead.
: "${FAILURE_REPORT_INTERVAL:=60}"
if ! [[ $FAILURE_REPORT_INTERVAL =~ ^[0-9]{1,9}$ ]]; then
  echo "FAILURE_REPORT_INTERVAL must be a whole number of seconds, 0 or more." >&2
  exit 1
fi

# True only for a non-empty string made of A-Z a-z 0-9 . _ ~ + / = -
# (the ^ and $ in the pattern anchor it to the whole string; bash does not
# use REG_NEWLINE, so $ does not match before a trailing newline). The same
# allow-list as scripts/collect-docker-logs.sh: the key reaches curl through
# a config on a file descriptor (see flush), curl's config syntax is line
# based and quotes strings with " and escapes with \, so a key holding a
# newline, a quote, a backslash or any other character outside a plain
# token alphabet could end the quoted value and make curl parse what
# follows as further options (a second url, a write-out, a file:// read).
# A key that fails this check is refused before curl ever starts, with an
# error that does not print the key.
is_plain_secret() {
  local LC_ALL=C re='^[A-Za-z0-9._~+/=-]+$'
  [[ $1 =~ $re ]]
}

if ! is_plain_secret "$TELERITHM_API_KEY"; then
  echo "TELERITHM_API_KEY may only contain letters, digits and . _ ~ + / = - (refused, value not shown)." >&2
  exit 1
fi

# The source's ingest endpoint, which the reports name. flush posts to its raw
# route (ENDPOINT/raw).
ENDPOINT="${TELERITHM_URL}/api/v1/ingest/${TELERITHM_SOURCE_ID}"
# ENDPOINT as the report lines print it: TELERITHM_URL may carry credentials
# as userinfo (http://user:pass@host) and those must never reach stderr, so
# the userinfo part between :// and the host is stripped for display. The
# pattern cannot cross a /, ? or #, so only a real userinfo@ is removed and
# an @ later in the URL is left alone; inside the userinfo it runs to the last
# @ before the host, as curl does, so a password holding an @ is removed whole. The request itself still uses the
# untouched ENDPOINT.
REPORT_ENDPOINT=$(printf '%s' "$ENDPOINT" | sed -E 's#^([^:/?#]+://)[^/?#]*@#\1#')
BUFFER=()

# Sub-second-safe elapsed-time tracking for the periodic (idle) flush below.
#
# Bash 5+ exposes $EPOCHREALTIME as "<seconds>.<microseconds>" without
# forking `date`; we use that microsecond counter when available. On bash
# builds without it (e.g. macOS's system /bin/bash 3.2) we fall back to
# whole-second timestamps from `date +%s`. Those are floor-rounded, so
# naively comparing elapsed time with ">=" can report a full FLUSH_INTERVAL
# as having passed after only a few milliseconds, whenever the process
# happens to straddle a wall-clock second boundary between two checks. That
# was the root cause of a flaky CLI test: a fresh batch could get split into
# two POSTs before BATCH_SIZE lines had even been read. On the fallback path
# we therefore compare with strict ">" instead of ">=", which can delay a
# time-based flush by up to ~1-2 extra seconds but never fires it early.
HAVE_SUBSECOND_CLOCK=0
[ -n "${EPOCHREALTIME:-}" ] && HAVE_SUBSECOND_CLOCK=1
FLUSH_INTERVAL_US=$(( FLUSH_INTERVAL * 1000000 ))

now_us() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    # $EPOCHREALTIME honors the locale's radix character, which is "." under
    # the LC_ALL=C set above; the split below also takes a ",": on comma-decimal
    # locales (e.g. LC_NUMERIC=de_DE.UTF-8) it is "<sec>,<usec>", not
    # "<sec>.<usec>". Normalize the separator to '.' before splitting, or a
    # literal-dot pattern silently fails to split and the resulting
    # concatenation is parsed as garbage.
    local ert="${EPOCHREALTIME/,/.}"
    local whole="${ert%%[.,]*}"
    local frac="${ert#*[.,]}"
    printf '%d\n' "$((10#${whole}${frac}))"
  else
    printf '%d\n' "$(( $(date +%s) * 1000000 ))"
  fi
}

LAST_FLUSH=$(now_us)

# Buffer one line for the next batch, unless it is blank: the raw route drops
# blank lines and answers 400 when a body holds no other. Blank is ASCII white
# space here (LC_ALL=C above).
buffer_line() {
  case $1 in
    *[![:space:]]*) BUFFER+=("$1") ;;
  esac
}

flush() {
  if [ ${#BUFFER[@]} -gt 0 ]; then
    # The ingest key is kept out of curl's argv: a local process reads any
    # command line through ps or /proc/<pid>/cmdline, so a key passed as a
    # -H argument would be world-readable on the machine for the whole
    # (long-running) life of this pipe. It goes to curl through --config on
    # a file descriptor instead, as in scripts/collect-docker-logs.sh:
    # bash's process substitution hands curl a /dev/fd/N pipe, no file is
    # written to disk, and the printf that builds the config line is a bash
    # builtin, so the key never enters any process's argv. Only keys made
    # of the allow-listed characters get here (see the validation above),
    # so the config line needs no escaping.
    #
    # -w '%{http_code}' is what separates a delivered batch from a refused
    # one (the ingest answers 202; 403 after a key rotation, 413 or 400 over
    # the entry cap), and curl's own exit status separates a request that
    # never left (6 DNS, 7 connection, 28 timeout) from both: on such a
    # failure curl writes 000 and exits non-zero. Any 2xx counts as
    # delivered; anything else is one dropped batch, reported by its kind.
    #
    # The batch goes to curl on stdin (--data-binary keeps the line breaks,
    # -d would strip them), from a process substitution and not from a pipe, so
    # that the status below is curl's alone: a printf that curl stops reading
    # early cannot turn a delivered batch into a failed one.
    local code="" rc=0
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$ENDPOINT/raw" \
      --config <(printf 'header = "X-API-Key: %s"\n' "$TELERITHM_API_KEY") \
      -H "Content-Type: text/plain" \
      --data-binary @- 2>/dev/null < <(printf '%s\n' "${BUFFER[@]}" 2>/dev/null)) || rc=$?

    if [ "$rc" -ne 0 ] || [ "${code:-000}" = "000" ]; then
      report_drop "curl exit $rc" "${#BUFFER[@]}"
    elif [[ ! $code =~ ^2[0-9][0-9]$ ]]; then
      report_drop "HTTP $code" "${#BUFFER[@]}"
    fi

    BUFFER=()
  fi

  # Always reset the flush clock, even when there was nothing to send, so a
  # long idle period never leaves a stale LAST_FLUSH that would force the
  # next freshly-arrived line to flush immediately.
  LAST_FLUSH=$(now_us)
}

# Drop accounting and the rate-limited failure report (called from flush).
#
# A batch that the endpoint refuses or that never gets there is gone: the pipe
# buffers nothing past the current batch, does not retry and must never block
# the app whose output it ships, so the only thing left is to tell the operator
# about it here, on stderr. To stay readable under a persistent failure the
# reports are limited per failure kind: the first one of a kind goes out at
# once, further ones of that same kind at most once per
# FAILURE_REPORT_INTERVAL seconds (0 means every one), and each line says how
# many lines and batches that kind lost since its previous line, so the silent
# ones are counted, not hidden. The totals since the start let the exit summary
# state the whole run. Neither the key, any credentials in TELERITHM_URL nor
# any part of the payload reaches these lines (report_drop and report_summary
# print REPORT_ENDPOINT, not ENDPOINT).

# Writing to stderr, never at the price of the pipe. Two things can go wrong
# with a write, and both are kept away from the main shell.
#
# The process reading our stderr may have gone away; a write to that dead pipe
# raises SIGPIPE, and a shell killed by it would stop shipping every later
# batch (the whole point of the pipe is to keep posting). So the write happens
# in a subshell: only the subshell can die from the signal and the text is
# silently dropped. A `trap '' PIPE` in the main shell is not enough on its
# own: measured under /bin/bash 3.2 the pipe still ended after the first
# failed report that way. A wrapper group `{ ...; } 2>/dev/null` is wrong too,
# because the inner >&2 resolves to /dev/null and no report would ever be seen.
#
# The reader may also be there and not read; once the pipe is full a write
# blocks, and bash cannot write without blocking. So the subshell runs in the
# background and the shell only waits for it for a limited time. It is started
# inside a process substitution that the shell reads on fd 3: first the pid of
# the writer, then "ended" once the writer has ended. A `read -t` on that line
# is the limited wait. The line is needed because bash 3.2 cannot tell a
# timeout from end of file by the status of read. That process substitution
# keeps its own messages (such as the notice about a killed writer) off the
# caller's stderr, which only the writer gets, on fd 4.
#
# Only one write may wait at a time, or an unread stderr would collect
# processes: WRITER_PID names the write that has not ended yet.
WRITER_PID=""
# Whole seconds (bash 3.2 has no fractional read -t): the wait for a report
# while stdin is being shipped, and for each of the two writes at the exit.
WRITE_WAIT=1
EXIT_WRITE_WAIT=2

# emit_stderr <text>: start writing <text> and a newline to stderr. Returns 1,
# and writes nothing, when the write before is still waiting.
emit_stderr() {
  if [ -n "$WRITER_PID" ] && kill -0 "$WRITER_PID" 2>/dev/null; then
    return 1
  fi
  exec 3< <(
    exec 4>&2 2>/dev/null
    printf '%s\n' "$1" >&4 &
    echo "$!"
    wait "$!" || :
    echo ended
  )
  IFS= read -r -u 3 WRITER_PID || WRITER_PID=""
}

# wait_write <seconds>: 0 once the last write has ended, 1 when it has not
# within that time.
wait_write() {
  [ -n "$WRITER_PID" ] || return 0
  IFS= read -r -t "$1" -u 3 _ || return 1
  WRITER_PID=""
  exec 3<&-
}

# end_write: give the last write the exit's time limit, then end it. A writer
# left behind would keep the stderr it inherited open, and with it the
# caller's pipeline.
end_write() {
  wait_write "$EXIT_WRITE_WAIT" && return 0
  kill -KILL "$WRITER_PID" 2>/dev/null || :
  wait_write "$WRITE_WAIT" || :
  WRITER_PID=""
}

TOTAL_LINES=0
TOTAL_BATCHES=0
# Indexed by failure kind: the curl exit code, or 1000 plus the HTTP code.
# Their size is bounded by the number of codes, however long the pipe runs.
KIND_NAMES=()
PENDING_LINES=()
PENDING_BATCHES=()
REPORTED_US=()

# report_drop <kind> <lines>: count one dropped batch and report it if due.
report_drop() {
  local kind="$1" lines="$2" now id code text
  code="${kind##* }"
  # curl prints three digits; anything else shares one slot instead of
  # failing the arithmetic below.
  [[ $code =~ ^[0-9]{1,3}$ ]] || code=999
  id=$(( 10#$code ))
  case "$kind" in
    "HTTP "*) id=$(( 1000 + id )) ;;
  esac
  KIND_NAMES[id]="$kind"
  PENDING_LINES[id]=$(( ${PENDING_LINES[id]:-0} + lines ))
  PENDING_BATCHES[id]=$(( ${PENDING_BATCHES[id]:-0} + 1 ))
  TOTAL_LINES=$(( TOTAL_LINES + lines ))
  TOTAL_BATCHES=$(( TOTAL_BATCHES + 1 ))
  now=$(now_us)
  if [ "$FAILURE_REPORT_INTERVAL" -gt 0 ] && [ -n "${REPORTED_US[id]:-}" ] &&
     [ $(( (now - ${REPORTED_US[id]:-0}) / 1000000 )) -lt "$FAILURE_REPORT_INTERVAL" ]; then
    return 0
  fi
  local hint="the batch is dropped, not retried"
  case "$kind" in
    "HTTP 401" | "HTTP 403")
      hint="check TELERITHM_API_KEY and TELERITHM_SOURCE_ID, the batch is dropped"
      ;;
  esac
  text=$(printf 'logforge-pipe: dropped %d lines in %d batches (%s) sending to %s; %s' \
    "${PENDING_LINES[id]}" "${PENDING_BATCHES[id]}" "$kind" "$REPORT_ENDPOINT" "$hint")
  # A report that finds the write before still waiting stays in the count.
  emit_stderr "$text" || return 0
  REPORTED_US[id]="$now"
  PENDING_LINES[id]=0
  PENDING_BATCHES[id]=0
  wait_write "$WRITE_WAIT" || :
}

# What the exit adds when something was dropped after the last report: one line
# per kind, the last one with the totals of the run. A kind that never had a
# line of its own (all its failures came while a write was waiting) is not
# told as "more" than one.
report_summary() {
  local id format text=""
  [ "$TOTAL_BATCHES" -gt 0 ] || return 0
  for id in "${!PENDING_BATCHES[@]}"; do
    [ "${PENDING_BATCHES[id]}" -gt 0 ] || continue
    [ -z "$text" ] || text+=$'\n'
    format='logforge-pipe: dropped %d lines in %d batches (%s) sending to %s'
    if [ -n "${REPORTED_US[id]:-}" ]; then
      format='logforge-pipe: dropped %d more lines in %d more batches (%s) sending to %s since the last report'
    fi
    text+=$(printf "$format" \
      "${PENDING_LINES[id]}" "${PENDING_BATCHES[id]}" "${KIND_NAMES[id]}" "$REPORT_ENDPOINT")
  done
  [ -n "$text" ] || return 0
  emit_stderr "$text; ${TOTAL_LINES} lines in ${TOTAL_BATCHES} batches dropped in total, not retried" || :
}

# On the way out: send whatever is still buffered, then state anything that
# was dropped after the last rate-limited report, and see the writes out. The
# exit status stays the script's own (0 on a normal run): a failed send is
# reported, never returned.
on_exit() {
  flush
  end_write
  report_summary
  end_write
}

# bash 3.2 ends a line at a NUL byte and loses the rest of it (a later bash only
# leaves the NUL out), so there the NULs are removed before bash reads them.
# command -p takes the system tr, whose -u writes each read on at once: without
# it a slow input would sit in tr's buffer.
if [ "${BASH_VERSINFO[0]}" -lt 4 ]; then
  exec < <(LC_ALL=C command -p tr -u -d '\000')
fi

trap on_exit EXIT

# Main read loop, restructured to avoid a busy-loop/flush-storm under a slow
# trickle of input that ends near a read timeout (agent-tasks 73da842f).
#
# The previous `while read -t ... || { flush; [ -n "$line" ]; }` structure
# could not tell a genuine timeout apart from EOF: both make `read` return
# non-zero. On a clean EOF (final line WAS newline-terminated) or a genuine
# mid-stream timeout (input still open, just idle), `read` itself DOES
# clear `line` to empty on failure - verified directly, not a stale value.
# The actual trigger was a `for line in "${BUFFER[@]}"` loop that `flush` had
# then (not declared `local`), which reused that same global `line`: whenever the
# `||` branch called `flush` and BUFFER still held un-sent lines at that
# exact moment, its loop silently overwrote `line` back to the buffer's
# last element right after `read` had cleared it, so `[ -n "$line" ]`
# read true again regardless of what `read` actually saw. Two ways that
# showed up in practice:
#   - Deterministic: an EOF where the final line has no trailing newline.
#     `read` assigns that pending partial content to `line` itself, before
#     `flush` ever runs, so the loop condition is true unconditionally on
#     the very first EOF hit, every time.
#   - Racy: a clean EOF or a plain idle timeout, where `line` starts out
#     correctly empty, but manifests only if BUFFER happens to be
#     non-empty right when that read fails (timing-dependent on when
#     earlier lines were last flushed).
# Either way, once BUFFER stays non-empty, every following pass re-clobbers
# `line` the same way, so the loop body keeps re-appending that value and
# re-flushing on every spin, as fast as the CPU can iterate (no read ever
# blocks again, since a closed fd returns immediately). That is the
# busy-loop/flush-storm.
#
# The fix needs to tell "genuine timeout, more input may still come" apart
# from "EOF/error, no more input is coming" without ever spinning. `read`'s
# own exit status is NOT a reliable way to do that: bash is documented to
# return > 128 for an expired -t timeout, but that is not honored
# consistently across builds. Measured directly on macOS's system bash 3.2,
# a genuine mid-stream timeout (input still open, just idle) and a true EOF
# both return plain status 1, indistinguishable by exit code alone.
#
# Instead this measures how long the failed `read` call itself actually
# took. A `read -t N` timeout is defined to cost at least N seconds of real
# wall time before it can fail that way; EOF (or another read error) on an
# already-exhausted/closed descriptor fails immediately, every time, since
# there is nothing left to wait for. That timing difference is a property
# of what `read -t` does, not of any version's exit-code convention, so it
# holds on bash 3.2 and bash 5 alike:
#   - read succeeds:              a line arrived; buffer it.
#   - failed, took >= FLUSH_INTERVAL: a genuine timeout. Flush (if there is
#     anything buffered) and loop back to another real, bounded read. This
#     cannot spin: every pass through this branch is preceded by an actual
#     wait of roughly FLUSH_INTERVAL seconds.
#   - failed, took far less than FLUSH_INTERVAL: can only happen once the
#     input is exhausted, since a genuine timeout always costs real time.
#     Buffer whatever partial final line `read` may have captured before
#     failing (see below), then eventually stop reading for good instead
#     of looping forever.
#
# On the whole-second fallback clock (no $EPOCHREALTIME, e.g. macOS's
# system bash), that per-read duration is floor-rounded like the periodic
# flush check below, so a near-instant EOF read can occasionally look like
# it took a full second if it happens to straddle a wall-clock second
# boundary. INSTANT_FAIL_CAP bounds how many consecutive near-instant
# failures get the benefit of the doubt before this concludes EOF anyway:
# each such retry is itself a real `read -t` call bounded by FLUSH_INTERVAL,
# so the loop can never take more than INSTANT_FAIL_CAP consecutive
# near-instant passes without either reading a line or hitting a genuine
# timeout, which rules out an unbounded spin regardless of clock
# resolution.
#
# `line` is reset before every read so a failed read never leaves a stale
# value behind to be misread as a pending partial line. `read` only
# populates `line` on a failed call at true EOF with a final,
# newline-less line; a genuine mid-stream timeout that catches a partial
# line never does (verified: bash silently drops those in-flight bytes
# instead, a separate pre-existing `read -t` limitation this fix does not
# change). So that partial content, whenever present, is captured
# immediately below, before the near-instant retry/backoff logic runs, or
# a later retry resetting `line` to empty would discard it.
INSTANT_FAIL_CAP=3
instant_fail_streak=0

while true; do
  line=""
  read_start_us=$(now_us)
  if IFS= read -r -t "$FLUSH_INTERVAL" line; then
    read_status=0
  else
    read_status=$?
  fi

  if [ "$read_status" -eq 0 ]; then
    instant_fail_streak=0
    buffer_line "$line"

    if [ ${#BUFFER[@]} -ge "$BATCH_SIZE" ]; then
      flush
    elif [ ${#BUFFER[@]} -gt 0 ]; then
      # Lines can keep trickling in faster than FLUSH_INTERVAL, so `read`
      # may never actually time out even though a full interval has passed
      # since the last flush. Only bother checking when there is something
      # buffered to flush.
      elapsed_us=$(( $(now_us) - LAST_FLUSH ))
      if [ "$HAVE_SUBSECOND_CLOCK" -eq 1 ]; then
        if (( elapsed_us >= FLUSH_INTERVAL_US )); then
          flush
        fi
      else
        if (( elapsed_us > FLUSH_INTERVAL_US )); then
          flush
        fi
      fi
    fi
    continue
  fi

  # `read` only ever populates `line` on a *failed* call when it has hit
  # true EOF with a final line that had no trailing newline (verified: a
  # genuine mid-stream timeout that catches a partial, not-yet-terminated
  # line does NOT populate `line` here - bash silently drops those partial
  # bytes instead, a separate pre-existing `read -t` limitation unrelated
  # to this fix). So a non-empty `line` at this point is buffered
  # immediately, before the retry/backoff logic below runs, or it would be
  # discarded the moment a following retry resets `line` to empty.
  if [ -n "$line" ]; then
    buffer_line "$line"
  fi

  read_elapsed_us=$(( $(now_us) - read_start_us ))

  if [ "$read_elapsed_us" -ge "$FLUSH_INTERVAL_US" ]; then
    # Genuine timeout: this read call just performed a real bounded wait.
    instant_fail_streak=0
    if [ ${#BUFFER[@]} -gt 0 ]; then
      flush
    fi
    continue
  fi

  instant_fail_streak=$((instant_fail_streak + 1))
  if [ "$instant_fail_streak" -lt "$INSTANT_FAIL_CAP" ]; then
    continue
  fi

  # Confirmed end of input: only a truly exhausted/closed stream can
  # produce this many consecutive near-instant read failures in a row.
  break
done

# Final flush
flush
