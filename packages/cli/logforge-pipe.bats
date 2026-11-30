#!/usr/bin/env bats
# Smoke tests for logforge-pipe.sh: env validation + happy-path ingest POST.

SCRIPT="$BATS_TEST_DIRNAME/logforge-pipe.sh"

setup() {
  FAKE_BIN_DIR="$(mktemp -d)"
  CAPTURE_FILE="$(mktemp)"
  CONFIG_FILE="$(mktemp)"
  export FAKE_CURL_CAPTURE="$CAPTURE_FILE"
  export FAKE_CURL_CONFIG="$CONFIG_FILE"

  # Fake `curl` that records every invocation (args, one per line) instead of
  # making a real network call. The real script redirects curl's own stdout
  # to /dev/null, so we record to a separate capture file instead. It also
  # copies the content of every --config/-K file it is given: the script
  # passes the API key header through such a config on a file descriptor,
  # never through argv.
  #
  # It also plays the role of the ingest endpoint for the failure-reporting
  # cases. Like the real curl it answers with a response body ($FAKE_CURL_BODY,
  # default non-empty) and, when the caller asked for a write-out (-w, which is
  # how the script asks for the status code), prints $FAKE_CURL_HTTP_CODE
  # (default 202) after the body; it exits $FAKE_CURL_EXIT (default 0). The
  # body goes to the -o/--output file when one is given (that is what -o is
  # for) and to stdout otherwise, so a script that forgot -o would see the
  # body in front of the status. Exit code and status are independent (real
  # curl can exit non-zero after receiving a status, e.g. 403 with exit 18,
  # a truncated body): no forced 000. $FAKE_CURL_CODES (space separated)
  # overrides the code per call, so call N answers with the Nth code; that is
  # how a case changes the failure kind in the middle of one run.
  cat > "$FAKE_BIN_DIR/curl" <<'EOF'
#!/usr/bin/env bash
{
  printf 'CALL\n'
  for arg in "$@"; do
    printf '%s\n' "$arg"
  done
  printf 'END\n'
} >> "$FAKE_CURL_CAPTURE"
prev=""
has_write_out=0
output_file=""
for arg in "$@"; do
  if [ "$prev" = "--config" ] || [ "$prev" = "-K" ]; then
    cat -- "$arg" >> "$FAKE_CURL_CONFIG"
  fi
  case "$arg" in
    --config=*) cat -- "${arg#--config=}" >> "$FAKE_CURL_CONFIG" ;;
  esac
  if [ "$prev" = "-w" ] || [ "$prev" = "--write-out" ]; then
    has_write_out=1
  fi
  case "$arg" in
    -w=%*|--write-out=%*) has_write_out=1 ;;
  esac
  if [ "$prev" = "-o" ] || [ "$prev" = "--output" ]; then
    output_file="$arg"
  else
    case "$arg" in
      -o?*) output_file="${arg#-o}" ;;
      --output=*) output_file="${arg#--output=}" ;;
    esac
  fi
  prev="$arg"
done
http_code="${FAKE_CURL_HTTP_CODE:-202}"
exit_code="${FAKE_CURL_EXIT:-0}"
if [ -n "${FAKE_CURL_CODES:-}" ]; then
  call_index=$(grep -c '^CALL$' "$FAKE_CURL_CAPTURE" 2>/dev/null || echo 1)
  codes=( $FAKE_CURL_CODES )
  if [ "$call_index" -ge 1 ] && [ "$call_index" -le "${#codes[@]}" ]; then
    http_code="${codes[$((call_index - 1))]}"
  fi
fi
if [ "${FAKE_CURL_BODY-unset}" = unset ]; then
  FAKE_CURL_BODY='{"ok":true}'
fi
if [ -n "$output_file" ]; then
  printf '%s\n' "$FAKE_CURL_BODY" > "$output_file"
else
  printf '%s\n' "$FAKE_CURL_BODY"
fi
if [ "$has_write_out" -eq 1 ]; then
  printf '%s\n' "$http_code"
fi
exit "$exit_code"
EOF
  chmod +x "$FAKE_BIN_DIR/curl"
}

teardown() {
  rm -rf "$FAKE_BIN_DIR"
  rm -f "$CAPTURE_FILE" "$CONFIG_FILE" "${ERR_FILE:-}"
}

@test "exits non-zero when TELERITHM_SOURCE_ID is missing" {
  unset TELERITHM_SOURCE_ID
  export TELERITHM_API_KEY="key123"

  run bash "$SCRIPT" </dev/null

  [ "$status" -ne 0 ]
  [[ "$output" == *"TELERITHM_SOURCE_ID is required"* ]]
}

@test "exits non-zero when TELERITHM_API_KEY is missing" {
  export TELERITHM_SOURCE_ID="src123"
  unset TELERITHM_API_KEY

  run bash "$SCRIPT" </dev/null

  [ "$status" -ne 0 ]
  [[ "$output" == *"TELERITHM_API_KEY is required"* ]]
}

@test "posts buffered stdin lines to the ingest endpoint with the API key header" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="key123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'hello world\n' | \"$SCRIPT\""

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]

  grep -qF "http://fake-host:4000/api/v1/ingest/src123" "$CAPTURE_FILE"
  grep -qF '{"logs":["hello world"]}' "$CAPTURE_FILE"
}

@test "passes the API key through a curl config, never through curl argv" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="key123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'hello world\n' | \"$SCRIPT\""

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]

  # The key value appears in no recorded curl argument.
  ! grep -qF -- "key123" "$CAPTURE_FILE"
  # curl was given a --config file whose content carries the X-API-Key
  # header (the stub copied every config it was given to $FAKE_CURL_CONFIG).
  grep -qF -- "--config" "$CAPTURE_FILE"
  grep -qF -- "X-API-Key: key123" "$CONFIG_FILE"
  # The other header is unchanged and still a plain -H argument.
  grep -qxF -- "Content-Type: application/json" "$CAPTURE_FILE"
}

@test "refuses a key containing a newline without printing the value" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY=$'lf_ok\nurl = http://127.0.0.1:9/x'
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'hello world\n' | \"$SCRIPT\""

  [ "$status" -ne 0 ]
  [[ "$output" == *"may only contain letters, digits"* ]]
  # The key (and the injected line of it) is never printed, and curl never
  # starts: an allow-listed failure must not reach the POST at all.
  [[ "$output" != *"lf_ok"* ]]
  [ ! -s "$CAPTURE_FILE" ]
  [ ! -s "$CONFIG_FILE" ]
}

@test "refuses a key containing a double quote without printing the value" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY='lf_"inject"'
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'hello world\n' | \"$SCRIPT\""

  [ "$status" -ne 0 ]
  [[ "$output" == *"may only contain letters, digits"* ]]
  [[ "$output" != *'lf_"inject"'* ]]
  [ ! -s "$CAPTURE_FILE" ]
  [ ! -s "$CONFIG_FILE" ]
}

@test "refuses a key containing a high byte without printing the value" {
  export TELERITHM_SOURCE_ID="src123"
  # A non-ASCII byte (é as UTF-8, plus a bare high byte) is outside the
  # plain-token allow-list and must be refused before curl starts.
  export TELERITHM_API_KEY=$'lf_\xc3\xa9key'
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'hello world\n' | \"$SCRIPT\""

  [ "$status" -ne 0 ]
  [[ "$output" == *"may only contain letters, digits"* ]]
  [[ "$output" != *$'lf_\xc3\xa9'* ]]
  [ ! -s "$CAPTURE_FILE" ]
  [ ! -s "$CONFIG_FILE" ]
}

@test "a key made of ordinary plain-token characters still posts" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY='lf_pl-a1n._9key'
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'hello world\n' | \"$SCRIPT\""

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]
  ! grep -qF -- "lf_pl-a1n._9key" "$CAPTURE_FILE"
  grep -qF -- "X-API-Key: lf_pl-a1n._9key" "$CONFIG_FILE"
  grep -qF '{"logs":["hello world"]}' "$CAPTURE_FILE"
}

@test "joins a full batch of multiple lines into a single JSON array in one POST" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="key123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=2
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'line one\nline two\n' | \"$SCRIPT\""

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]

  grep -qF '{"logs":["line one","line two"]}' "$CAPTURE_FILE"
  # Exactly one flush/POST for the full batch.
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
}

@test "paces periodic flushes for a slow trickle without spinning or hanging" {
  # Regression test for agent-tasks 73da842f: a slow trickle of input that
  # never fills BATCH_SIZE and ends shortly after a read-timeout boundary
  # used to make the script busy-loop (bash never blocked in `read -t`
  # again once the input pipe hit EOF, because a stale non-empty `line`
  # from the last real read kept the old `read ... || { flush; [ -n
  # "$line" ]; }` loop condition true forever). That produced 500+ spurious
  # POSTs full of duplicated content, or an outright hang. This test pins
  # the fixed behavior: bounded, interval-paced flushes, no duplicated or
  # dropped lines, and a clean exit.
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="key123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=100
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  FIFO="$(mktemp -u)"
  mkfifo "$FIFO"

  (
    for i in 1 2 3 4 5 6; do
      printf 'line %d\n' "$i"
      sleep 0.4
    done
  ) > "$FIFO" &
  writer_pid=$!

  bash "$SCRIPT" < "$FIFO" &
  script_pid=$!

  # Safety watchdog: this test exists specifically to prove the script does
  # NOT hang/spin under a slow trickle. If that regresses, kill it instead
  # of wedging the suite; the assertions below still fail either way.
  (
    sleep 8
    kill -9 "$script_pid" 2>/dev/null
  ) &
  watchdog_pid=$!

  wait "$script_pid"
  status=$?

  kill "$watchdog_pid" 2>/dev/null
  wait "$writer_pid" 2>/dev/null
  rm -f "$FIFO"

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]

  call_count="$(grep -c '^CALL$' "$CAPTURE_FILE")"
  # Bounded, interval-paced flushing: FLUSH_INTERVAL=1s against a ~2.4s
  # trickle should produce a small number of periodic flushes. Previously
  # this was 500+ (a storm) or the process never returned (a hang).
  [ "$call_count" -ge 1 ]
  [ "$call_count" -le 4 ]

  # No lines lost or duplicated across the periodic flushes.
  total_lines="$(grep -o '"line [0-9][0-9]*"' "$CAPTURE_FILE" | wc -l | tr -d ' ')"
  [ "$total_lines" -eq 6 ]
}

@test "handles an unterminated final line without spinning (deterministic EOF trigger)" {
  # Deterministic regression test for agent-tasks 73da842f. The trickle
  # test above reproduces the busy-loop only when the periodic buffer
  # happens to be non-empty at the exact moment the pipe closes (racy: the
  # pre-fix script only spins if `flush` runs with a non-empty BUFFER right
  # as EOF hits). An EOF where the final line has no trailing newline is
  # not racy at all: `read` itself immediately assigns that pending partial
  # content to `line` the moment it fails, before any flush ever runs, so
  # the pre-fix script's loop condition goes true unconditionally on the
  # very first EOF hit, every time. This hits the busy-loop 6/6 on the
  # pre-fix script (350+ spurious POSTs, verified separately). It also pins
  # a second bug found while implementing the fix: the unterminated tail
  # must survive to be flushed exactly once, not get silently dropped by
  # the fixed script's own retry/backoff bookkeeping.
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="key123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=100
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  printf 'a\nb\nTAIL' | bash "$SCRIPT" &
  script_pid=$!

  # Safety watchdog: this test's whole point is that the script must NOT
  # spin/hang here. Kill it rather than wedging the suite if that regresses;
  # the assertions below still fail either way.
  (
    sleep 8
    kill -9 "$script_pid" 2>/dev/null
  ) &
  watchdog_pid=$!

  wait "$script_pid"
  status=$?

  kill "$watchdog_pid" 2>/dev/null

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]

  call_count="$(grep -c '^CALL$' "$CAPTURE_FILE")"
  [ "$call_count" -ge 1 ]
  [ "$call_count" -le 4 ]

  # All three lines, including the unterminated "TAIL", captured exactly once.
  [ "$(grep -o '"a"' "$CAPTURE_FILE" | wc -l | tr -d ' ')" -eq 1 ]
  [ "$(grep -o '"b"' "$CAPTURE_FILE" | wc -l | tr -d ' ')" -eq 1 ]
  [ "$(grep -o '"TAIL"' "$CAPTURE_FILE" | wc -l | tr -d ' ')" -eq 1 ]
}

# --- tracing must never print the API key -------------------------------------

xtrace_env() {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"
}

@test "bash -x never prints an accepted API key and the post still happens" {
  xtrace_env
  export TELERITHM_API_KEY='lf_xtrace_sentinel_ok'

  run bash -c "printf 'hello world\n' | bash -x \"$SCRIPT\" 2>&1"

  [ "$status" -eq 0 ]
  [[ "$output" != *"lf_xtrace_sentinel_ok"* ]]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  grep -qF -- "X-API-Key: lf_xtrace_sentinel_ok" "$CONFIG_FILE"
}

@test "bash -x never prints a refused API key" {
  xtrace_env
  export TELERITHM_API_KEY='lf_xtrace_sentinel"bad'

  run bash -c "printf 'hello world\n' | bash -x \"$SCRIPT\" 2>&1"

  [ "$status" -ne 0 ]
  [[ "$output" == *"may only contain letters, digits"* ]]
  [[ "$output" != *"lf_xtrace_sentinel"* ]]
  [ ! -s "$CAPTURE_FILE" ]
}

@test "SHELLOPTS=xtrace never prints an accepted API key and the post still happens" {
  xtrace_env
  export TELERITHM_API_KEY='lf_xtrace_sentinel_ok'

  run bash -c "printf 'hello world\n' | env SHELLOPTS=xtrace bash \"$SCRIPT\" 2>&1"

  [[ "$output" != *"readonly variable"* ]]

  [ "$status" -eq 0 ]
  [[ "$output" != *"lf_xtrace_sentinel_ok"* ]]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
}

@test "SHELLOPTS=xtrace never prints a refused API key" {
  xtrace_env
  export TELERITHM_API_KEY='lf_xtrace_sentinel"bad'

  run bash -c "printf 'hello world\n' | env SHELLOPTS=xtrace bash \"$SCRIPT\" 2>&1"

  [[ "$output" != *"readonly variable"* ]]

  [ "$status" -ne 0 ]
  [[ "$output" != *"lf_xtrace_sentinel"* ]]
  [ ! -s "$CAPTURE_FILE" ]
}

# --- the key check pins the C locale -------------------------------------------

@test "a key with a non-ASCII letter is refused even under a UTF-8 caller locale" {
  # Some platforms (glibc) widen [A-Za-z] to accented letters under a UTF-8
  # locale; the script's local LC_ALL=C must keep the class ASCII-only. On
  # platforms that do not widen it (macOS) the case cannot discriminate.
  if ! LC_ALL=en_US.UTF-8 bash -c '[[ é =~ ^[A-Za-z]+$ ]]' 2>/dev/null; then
    skip "this platform does not widen [A-Za-z] under en_US.UTF-8 (or the locale is missing), so the pin cannot be exercised"
  fi
  xtrace_env
  export TELERITHM_API_KEY='lf_é_key'
  export LC_ALL=en_US.UTF-8

  run bash -c "printf 'hello world\n' | bash \"$SCRIPT\" 2>&1"

  [ "$status" -ne 0 ]
  [[ "$output" == *"may only contain letters, digits"* ]]
  [ ! -s "$CAPTURE_FILE" ]
}

# --- failed sends are reported on stderr ---------------------------------------
#
# A refused or undelivered batch is dropped (at-most-once delivery), so the
# pipe has to say so on stderr instead. These cases drive it over a plain pipe
# (printf | script) rather than a FIFO: the drop path needs no timing, and a
# pipe answers every read with EOF once its writer is gone, so each run ends as
# soon as stdin is drained. $ERR_FILE holds only the pipe's stderr, so a quiet
# run means that file is empty.

fail_env() {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="lf_report_sentinel"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=1
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"
  ERR_FILE="$(mktemp)"
}

# The key must reach curl's config (that is what the run is for) and nothing else.
assert_key_not_reported() {
  grep -qF -- "X-API-Key: lf_report_sentinel" "$CONFIG_FILE"
  ! grep -qF -- "lf_report_sentinel" "$ERR_FILE"
  ! grep -qF -- "lf_report_sentinel" "$CAPTURE_FILE"
  [[ "$output" != *"lf_report_sentinel"* ]]
}

@test "a run that only gets 202 says nothing on stderr" {
  fail_env
  export FAKE_CURL_HTTP_CODE=202

  run bash -c "printf 'a\nb\nc\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 3 ]
  [ ! -s "$ERR_FILE" ]
}

@test "a 200 answer counts as delivered" {
  fail_env
  export FAKE_CURL_HTTP_CODE=200

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  [ ! -s "$ERR_FILE" ]
}

@test "a 201 answer counts as delivered" {
  fail_env
  export FAKE_CURL_HTTP_CODE=201

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  [ ! -s "$ERR_FILE" ]
}

@test "a 403 batch is reported on stderr once, with its counts and the endpoint" {
  fail_env
  export FAKE_CURL_HTTP_CODE=403

  run bash -c "printf 'first one\nsecond one\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  # the pipe keeps sending: one POST per batch, dropped or not
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 2 ]
  # the first failure of a kind goes out at once, naming kind, counts, endpoint
  # and a hint at what to check; the same kind stays quiet inside the interval.
  [ "$(sed -n 1p "$ERR_FILE")" = "logforge-pipe: dropped 1 lines in 1 batches (HTTP 403) sending to http://fake-host:4000/api/v1/ingest/src123; check TELERITHM_API_KEY and TELERITHM_SOURCE_ID, the batch is dropped" ]
  # one line for the dropped batch, one summary line for what followed it.
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 2 ]
  grep -qF -- "dropped 1 more lines in 1 more batches (HTTP 403)" "$ERR_FILE"
  grep -qF -- "2 lines in 2 batches dropped in total" "$ERR_FILE"
  # neither the key nor the log content reaches any output of the pipe
  assert_key_not_reported
  ! grep -qF -- "first one" "$ERR_FILE"
  ! grep -qF -- "second one" "$ERR_FILE"
}

@test "a 413 refusal names its own kind" {
  fail_env
  export FAKE_CURL_HTTP_CODE=413

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  grep -qF -- "(HTTP 413)" "$ERR_FILE"
  ! grep -qF -- "curl exit" "$ERR_FILE"
}

@test "a request that never reached the endpoint is named by the curl exit code" {
  fail_env
  export FAKE_CURL_EXIT=7

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  grep -qF -- "(curl exit 7)" "$ERR_FILE"
  ! grep -qF -- "(HTTP " "$ERR_FILE"
  assert_key_not_reported
}

@test "an unset FAILURE_REPORT_INTERVAL gives one report per batch run and one at the exit" {
  # An unset variable takes the default interval (60 s), which no run of these
  # cases can cross, so the four later batches are quiet.
  fail_env
  export BATCH_SIZE=2
  export FAKE_CURL_HTTP_CODE=403
  unset FAILURE_REPORT_INTERVAL

  run bash -c "printf 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 5 ]
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 2 ]
  grep -qF -- "dropped 2 lines in 1 batches (HTTP 403)" "$ERR_FILE"
  # the exit summary carries what the quiet batches lost and the run's total
  grep -qF -- "dropped 8 more lines in 4 more batches (HTTP 403) sending to http://fake-host:4000/api/v1/ingest/src123 since the last report; 10 lines in 5 batches dropped in total" "$ERR_FILE"
}

@test "an empty FAILURE_REPORT_INTERVAL is treated as unset" {
  # Empty is not a value here: ":=" replaces it, so the interval is the default
  # 60 again and the behaviour is the unset case's, not the 0 case's.
  fail_env
  export BATCH_SIZE=2
  export FAKE_CURL_HTTP_CODE=403
  export FAILURE_REPORT_INTERVAL=

  run bash -c "printf 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 2 ]
  [ "$(grep -c 'since the last report' "$ERR_FILE")" -eq 1 ]
}

@test "FAILURE_REPORT_INTERVAL=0 reports every failing batch and needs no summary" {
  # 0 is a value, not the default: every failure of every kind is reported, so
  # nothing is left for the exit to summarize.
  fail_env
  export FAKE_CURL_HTTP_CODE=403
  export FAILURE_REPORT_INTERVAL=0

  run bash -c "printf 'a\nb\nc\nd\ne\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 5 ]
  [ "$(grep -c '(HTTP 403)' "$ERR_FILE")" -eq 5 ]
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 5 ]
  [ "$(grep -c 'since the last report' "$ERR_FILE")" -eq 0 ]
}

@test "FAILURE_REPORT_INTERVAL accepts an explicit value" {
  # A set value wins over the default and behaves like it below that window:
  # the batches all fail inside the interval, so only the first reports.
  fail_env
  export BATCH_SIZE=2
  export FAKE_CURL_HTTP_CODE=403
  export FAILURE_REPORT_INTERVAL=3600

  run bash -c "printf 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 2 ]
  grep -qF -- "10 lines in 5 batches dropped in total" "$ERR_FILE"
}

@test "the same kind reports again only once the interval has passed" {
  # The one case that measures the window itself. 4.5 s is over a 3 s interval
  # even on the whole-second fallback clock (which can shave a second off a
  # measured gap), and the third line comes 0.3 s later, which stays under it
  # even when that clock adds a second, so it is reported only by the summary.
  fail_env
  export FLUSH_INTERVAL=2
  export FAKE_CURL_HTTP_CODE=403
  export FAILURE_REPORT_INTERVAL=3

  run bash -c "{ printf 'a\n'; sleep 4.5; printf 'b\n'; sleep 0.3; printf 'c\n'; } | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 3 ]
  # first batch: at once. second batch: after the interval. third: quiet.
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 3 ]
  [ "$(sed -n 2p "$ERR_FILE")" = "logforge-pipe: dropped 1 lines in 1 batches (HTTP 403) sending to http://fake-host:4000/api/v1/ingest/src123; check TELERITHM_API_KEY and TELERITHM_SOURCE_ID, the batch is dropped" ]
  grep -qF -- "dropped 1 more lines in 1 more batches (HTTP 403)" "$ERR_FILE"
}

@test "a new failure kind is reported at once, not held back by the interval" {
  fail_env
  export FAKE_CURL_CODES="403 413"

  run bash -c "printf 'a\nb\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 2 ]
  # both failures report, in their own kind, and nothing is left for a summary
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 2 ]
  sed -n 1p "$ERR_FILE" | grep -qF -- "(HTTP 403)"
  sed -n 2p "$ERR_FILE" | grep -qF -- "(HTTP 413)"
  [ "$(grep -c 'since the last report' "$ERR_FILE")" -eq 0 ]
}

@test "FAILURE_REPORT_INTERVAL=-1 is refused before stdin is read" {
  fail_env
  export FAILURE_REPORT_INTERVAL=-1

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 1 ]
  grep -qF -- "FAILURE_REPORT_INTERVAL must be a whole number of seconds" "$ERR_FILE"
  # the run never started: no batch was ever posted
  [ ! -s "$CAPTURE_FILE" ]
}

@test "FAILURE_REPORT_INTERVAL=abc is refused before stdin is read" {
  fail_env
  export FAILURE_REPORT_INTERVAL=abc

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 1 ]
  grep -qF -- "FAILURE_REPORT_INTERVAL must be a whole number of seconds" "$ERR_FILE"
  [ ! -s "$CAPTURE_FILE" ]
}

@test "FAILURE_REPORT_INTERVAL beyond 9 digits is refused before stdin is read" {
  # 20 digits is out of range for the integer comparisons in report_drop (they
  # would fail as "integer expression expected" and skip the rate limit), so
  # the bound refuses it at start; a 9-digit value is inside the bound and
  # behaves like any explicit one (nothing re-reports inside the window).
  fail_env
  export FAILURE_REPORT_INTERVAL=99999999999999999999

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 1 ]
  grep -qF -- "FAILURE_REPORT_INTERVAL must be a whole number of seconds" "$ERR_FILE"
  [ ! -s "$CAPTURE_FILE" ]

  fail_env
  export BATCH_SIZE=2
  export FAKE_CURL_HTTP_CODE=403
  export FAILURE_REPORT_INTERVAL=999999999

  run bash -c "printf 'a\nb\nc\nd\ne\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 3 ]
  [ "$(grep -c '^logforge-pipe: dropped' "$ERR_FILE")" -eq 2 ]
  ! grep -qF -- "integer expression" "$ERR_FILE"
}

@test "a stderr reader that has gone away never kills the pipe, on either bash" {
  # The pipe's own reports go to stderr; if the process reading stderr has
  # exited, a write raises SIGPIPE and a pipe that dies from it stops shipping
  # every later batch. The reports must then be silently dropped and every
  # batch must still be posted, with the exit status unchanged.
  #
  # DEAD READER: the script's stderr is a pipe whose reader (true) exits at
  # once; the first report only happens 1.5 s in, when the lines buffered
  # past BATCH_SIZE arrive and trigger the first flush, so the pipe reader is
  # long gone by the time anything is written. Runs on the default bash and
  # on macOS's system /bin/bash 3.2, where the fix must hold too.
  fail_env
  export BATCH_SIZE=3
  export FLUSH_INTERVAL=3
  export FAKE_CURL_HTTP_CODE=403
  export FAILURE_REPORT_INTERVAL=0
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    : > "$CAPTURE_FILE"
    # "ab" and "c" are buffered (under BATCH_SIZE). Each later line arrives
    # on its own write (writes spaced out with a sleep so they cannot share
    # one read): d completes the first batch (the first report lands ~1.6 s
    # in, when the reader has long exited), g completes the second, and the
    # exit flush posts the last line. Three failing batches: a pipe killed
    # at the first report reaches only 1 call.
    run "$shell" -c '{ printf "ab\nc\n"; command sleep 1.5; printf "d\ne\n"; command sleep 0.05; printf "f\ng\n"; command sleep 0.05; printf "h\n"; } | "$2" "$1" 2>&1 1>/dev/null | true
      exit "${PIPESTATUS[1]}"' _ "$SCRIPT" "$shell"
    [ "$status" -eq 0 ] || {
      printf 'shell %s exited %s, output: %s\n' "$shell" "$status" "$output" >&2
      false
    }
    [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 3 ] || {
      printf 'shell %s posted %s of 3 batches\n' "$shell" "$(grep -c '^CALL$' "$CAPTURE_FILE")" >&2
      false
    }
  done
}

@test "a 202 batch stays silent on stdout and stderr even though the endpoint sends a body" {
  # The script must swallow the response body (-o /dev/null): without it the
  # fake curl's body would land in front of the status, every 202 would look
  # like a refused batch, and the body would reach the report line on stderr.
  fail_env
  export FAKE_CURL_HTTP_CODE=202
  export FAKE_CURL_BODY='{"logs_ingested":1}'

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  # the body reaches neither stream of the pipe
  [ -z "$output" ]
  [ ! -s "$ERR_FILE" ]
  ! grep -qF -- "logs_ingested" "$ERR_FILE"
}

@test "a curl exit wins: exit 18 after a received 403 reports the curl exit, not the HTTP code" {
  # Real curl can exit non-zero after it has already received a status (403
  # with exit 18, a truncated body). The curl exit is the trustworthy signal
  # then, so it names the failure kind.
  fail_env
  export FAKE_CURL_HTTP_CODE=403
  export FAKE_CURL_EXIT=18

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  grep -qF -- "(curl exit 18)" "$ERR_FILE"
  ! grep -qF -- "(HTTP 403)" "$ERR_FILE"
  assert_key_not_reported
}

@test "credentials in TELERITHM_URL never reach the report lines" {
  # TELERITHM_URL may carry credentials as userinfo. The POST still goes to
  # the full URL, but a report line prints the endpoint with the userinfo
  # part removed, so the password never appears on stderr.
  fail_env
  export TELERITHM_URL="http://user:pass@fake-host:4000"
  export FAKE_CURL_HTTP_CODE=403

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  # the request itself keeps the credentials
  grep -qF -- "http://user:pass@fake-host:4000/api/v1/ingest/src123" "$CAPTURE_FILE"
  # the report lines print the endpoint without them
  grep -qF -- "sending to http://fake-host:4000/api/v1/ingest/src123" "$ERR_FILE"
  ! grep -qF -- "pass" "$ERR_FILE"
  [[ "$output" != *"pass"* ]]
}

@test "a password holding an @ never reaches the report lines" {
  # curl ends the userinfo at the last @ before the host, so the strip must
  # remove everything up to that @, not stop at the first one.
  fail_env
  export TELERITHM_URL="http://user:p@ss@fake-host:4000"
  export FAKE_CURL_HTTP_CODE=403

  run bash -c "printf 'a\n' | \"$SCRIPT\" 2>\"$ERR_FILE\""

  [ "$status" -eq 0 ]
  grep -qF -- "sending to http://fake-host:4000/api/v1/ingest/src123" "$ERR_FILE"
  ! grep -qF -- "ss@" "$ERR_FILE"
  ! grep -qF -- "p@" "$ERR_FILE"
}
