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
for arg in "$@"; do
  if [ "$prev" = "--config" ] || [ "$prev" = "-K" ]; then
    cat -- "$arg" >> "$FAKE_CURL_CONFIG"
  fi
  case "$arg" in
    --config=*) cat -- "${arg#--config=}" >> "$FAKE_CURL_CONFIG" ;;
  esac
  prev="$arg"
done
exit 0
EOF
  chmod +x "$FAKE_BIN_DIR/curl"
}

teardown() {
  rm -rf "$FAKE_BIN_DIR"
  rm -f "$CAPTURE_FILE" "$CONFIG_FILE"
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
