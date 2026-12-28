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
  # $FAKE_CURL_EXITS does the same for the exit code.
  #
  # A body it is told to take from stdin (@-) lands in $FAKE_BIN_DIR/sent.N for
  # call N. As the real curl, --data-binary keeps every byte and -d/--data
  # drops CR and LF. With $FAKE_CURL_NO_READ set it answers without reading.
  cat > "$FAKE_BIN_DIR/curl" <<'EOF'
#!/usr/bin/env bash
{
  printf 'CALL\n'
  for arg in "$@"; do
    printf '%s\n' "$arg"
  done
  printf 'END\n'
} >> "$FAKE_CURL_CAPTURE"
sent="${0%/*}/sent.$(grep -c '^CALL$' "$FAKE_CURL_CAPTURE")"
prev=""
has_write_out=0
output_file=""
for arg in "$@"; do
  if [ "$arg" = "@-" ] && [ -z "${FAKE_CURL_NO_READ:-}" ]; then
    case "$prev" in
      --data-binary) cat > "$sent" ;;
      -d | --data) LC_ALL=C tr -d '\r\n' > "$sent" ;;
    esac
  fi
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
if [ -n "${FAKE_CURL_EXITS:-}" ]; then
  call_index=$(grep -c '^CALL$' "$FAKE_CURL_CAPTURE" 2>/dev/null || echo 1)
  exits=( $FAKE_CURL_EXITS )
  if [ "$call_index" -ge 1 ] && [ "$call_index" -le "${#exits[@]}" ]; then
    exit_code="${exits[$((call_index - 1))]}"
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

  grep -qxF "http://fake-host:4000/api/v1/ingest/src123/raw" "$CAPTURE_FILE"
  diff <(printf 'hello world\n') "$FAKE_BIN_DIR/sent.1"
  # the line is in the body curl read from stdin, in none of its arguments
  ! grep -qF -- "hello world" "$CAPTURE_FILE"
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
  # The content type is still a plain -H argument, the one the raw route takes.
  grep -qxF -- "Content-Type: text/plain" "$CAPTURE_FILE"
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
  diff <(printf 'hello world\n') "$FAKE_BIN_DIR/sent.1"
}

@test "joins a full batch of multiple lines into one body in one POST" {
  export TELERITHM_SOURCE_ID="src123"
  export TELERITHM_API_KEY="key123"
  export TELERITHM_URL="http://fake-host:4000"
  export BATCH_SIZE=2
  export FLUSH_INTERVAL=1
  export PATH="$FAKE_BIN_DIR:$PATH"

  run bash -c "printf 'line one\nline two\n' | \"$SCRIPT\""

  [ "$status" -eq 0 ]
  [ -s "$CAPTURE_FILE" ]

  diff <(printf 'line one\nline two\n') "$FAKE_BIN_DIR/sent.1"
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
  total_lines="$(cat "$FAKE_BIN_DIR"/sent.* | grep -c '^line [0-9][0-9]*$')"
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
  [ "$(cat "$FAKE_BIN_DIR"/sent.* | grep -cx 'a')" -eq 1 ]
  [ "$(cat "$FAKE_BIN_DIR"/sent.* | grep -cx 'b')" -eq 1 ]
  [ "$(cat "$FAKE_BIN_DIR"/sent.* | grep -cx 'TAIL')" -eq 1 ]
}

# --- lines arrive as they are -------------------------------------------------

# One line per row of bytes that once broke the send or that a shell is known to
# mangle. NUL is the one byte a line cannot keep.
awkward_lines() {
  local code
  printf 'first\n'
  for code in 1 2 3 4 5 6 7 8 9 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 127; do
    printf "control \\$(printf '%03o' "$code") inside\n"
  done
  printf '\001\n\010\n\033\n\177\n'
  printf '\033[31mred\033[0m\n'
  printf '\000NUL first\n'
  printf 'NUL in the\000middle\n'
  printf 'CR at the end\r\n'
  printf 'CR in\rthe middle\n'
  printf '\240\n\377\n\200\n'
  printf 'cut off \303\n'
  printf 'cut off \342\202\n'
  printf 'cut off \360\237\230\n'
  printf '\303\251 \342\202\254\n'
  printf 'say "hi" and '\''bye'\''\n'
  printf '%s\n' 'C:\temp\new \\ \" \u0000' 'ends in a backslash \' '@/etc/hostname' '-d x=1' '{"level":"error","message":"a \"b\""}' '%s %n $(id) `id` *'
  printf '\tindented and trailing  \n'
  printf 'last\n'
}

@test "every line arrives byte for byte, whatever it and its neighbours hold, on either bash" {
  fail_env
  export BATCH_SIZE=1000
  export FLUSH_INTERVAL=5
  awkward_lines > "$FAKE_BIN_DIR/input"
  LC_ALL=C tr -d '\000' < "$FAKE_BIN_DIR/input" > "$FAKE_BIN_DIR/expected"
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  # A UTF-8 caller locale is the one under which bytes can pass for something
  # else. The script's own LC_ALL reaches its children only when the caller
  # exports LC_ALL; with LANG alone each child needs its own.
  for caller in LC_ALL LANG; do for shell in "${shells[@]}"; do
    : > "$CAPTURE_FILE"
    rm -f "$FAKE_BIN_DIR"/sent.*
    echo "caller sets $caller, shell $shell"

    run env -u LC_ALL -u LC_CTYPE -u LANG "$caller=C.UTF-8" "$shell" -c '"$2" "$1" < "$3" 2>"$4"' _ "$SCRIPT" "$shell" "$FAKE_BIN_DIR/input" "$ERR_FILE"

    [ "$status" -eq 0 ]
    [ ! -s "$ERR_FILE" ]
    [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
    cmp "$FAKE_BIN_DIR/expected" "$FAKE_BIN_DIR/sent.1"
  done; done
}

# bash 5 warns when it sets a locale that is not installed, so a script that
# sets and restores its locale per line floods stderr. bash 3.2 never warns:
# with /bin/bash on macOS this case passes either way.
@test "a caller's LC_ALL that names no installed locale costs no stderr line per input line, on either bash" {
  fail_env
  export BATCH_SIZE=1000
  export FLUSH_INTERVAL=5
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    local counts=() count
    for count in 1 50; do
      : > "$CAPTURE_FILE"
      rm -f "$FAKE_BIN_DIR"/sent.*

      run bash -c 'seq "$4" | env LC_ALL=xx_XX.UTF-8 "$2" "$1" 2>"$3"' _ "$SCRIPT" "$shell" "$ERR_FILE" "$count"

      [ "$status" -eq 0 ]
      diff <(seq "$count") "$FAKE_BIN_DIR/sent.1"
      counts+=("$(grep -c '' "$ERR_FILE" || true)")
    done
    echo "shell $shell: ${counts[0]} stderr lines for 1 input line, ${counts[1]} for 50"
    [ "${counts[0]}" -eq "${counts[1]}" ]
  done
}

@test "blank lines are left out before the send, and only blank lines send nothing" {
  fail_env
  export BATCH_SIZE=2
  export FLUSH_INTERVAL=5
  # rows: input | the bodies sent, one per POST, joined with "+"
  rows=(
    'a\n\n   \n\t\r\n\v\f\nb\n|a\nb\n'
    '\na\n\n\n\nb\n\nc\n|a\nb\n+c\n'
    'a\n   |a\n'
    '\n\n \t\n\r\n|'
    '   |'
  )
  for row in "${rows[@]}"; do
    : > "$CAPTURE_FILE"
    rm -f "$FAKE_BIN_DIR"/sent.*

    run bash -c 'printf "$2" | "$1" 2>"$3"' _ "$SCRIPT" "${row%|*}" "$ERR_FILE"

    echo "row $row"
    [ "$status" -eq 0 ]
    [ ! -s "$ERR_FILE" ]
    local bodies="${row#*|}" n=0 body
    while [ -n "$bodies" ]; do
      body="${bodies%%+*}"
      n=$((n + 1))
      diff <(printf "$body") "$FAKE_BIN_DIR/sent.$n"
      [ "$body" = "$bodies" ] && break
      bodies="${bodies#*+}"
    done
    [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq "$n" ]
  done
}

@test "an answer given before the whole body was read still counts as delivered" {
  # curl's status is the batch's, not that of whatever fed it: a body larger
  # than a pipe buffer that nobody reads must not turn a 202 into a failure.
  fail_env
  export FAKE_CURL_NO_READ=1
  head -c 300000 /dev/zero | tr '\0' 'x' > "$FAKE_BIN_DIR/input"

  run bash -c '"$1" < "$2" 2>"$3"' _ "$SCRIPT" "$FAKE_BIN_DIR/input" "$ERR_FILE"

  [ "$status" -eq 0 ]
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 1 ]
  [ ! -s "$ERR_FILE" ]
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

@test "kinds that alternate are each limited and counted on their own, on either bash" {
  # Two kinds take turns. Each reports its first failure at once and then
  # stays quiet inside the interval, although the other kind failed in between;
  # the exit states what each kind lost, under that kind. Five batches, so the
  # two kinds end with different counts. Rows are "curl exit, HTTP status":
  # a timeout and a 502; a curl exit and a status that are the same number and
  # still two kinds; a status that is no number.
  fail_env
  local to="sending to http://fake-host:4000/api/v1/ingest/src123"
  local drop="the batch is dropped, not retried"
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    for row in "28 502" "101 101" "28 20x"; do
      read -r exit_code http_code <<<"$row"
      export FAKE_CURL_EXITS="$exit_code 0 $exit_code 0 $exit_code"
      export FAKE_CURL_HTTP_CODE="$http_code"
      : > "$CAPTURE_FILE"

      run "$shell" -c 'printf "a\nb\nc\nd\ne\n" | "$2" "$1" 2>"$3"' _ "$SCRIPT" "$shell" "$ERR_FILE"

      [ "$status" -eq 0 ]
      [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 5 ]
      diff - "$ERR_FILE" <<EOF
logforge-pipe: dropped 1 lines in 1 batches (curl exit $exit_code) $to; $drop
logforge-pipe: dropped 1 lines in 1 batches (HTTP $http_code) $to; $drop
logforge-pipe: dropped 2 more lines in 2 more batches (curl exit $exit_code) $to since the last report
logforge-pipe: dropped 1 more lines in 1 more batches (HTTP $http_code) $to since the last report; 5 lines in 5 batches dropped in total, not retried
EOF
    done
  done
}

# Runs the pipe with a stderr that is open and already full: a filler process
# blocks on the same pipe before the script starts, and the reading end takes
# nothing until the file $DRAIN_FILE exists or the script has ended. What is
# then read lands in $ERR_FILE, the script's exit status in $STATUS_FILE and the
# seconds from the end of its input to its exit in $SECONDS_FILE.
# Arguments: the shell to run the script with, and a producer of its input,
# which runs in this function's shell.
stalled_stderr_run() {
  local shell="$1" producer="$2"
  : > "$CAPTURE_FILE"
  : > "$ERR_FILE"
  : > "$STATUS_FILE"
  : > "$SECONDS_FILE"
  rm -f "$DRAIN_FILE"
  {
    # started from a subshell of its own, so no shell announces on the pipe
    # that it was killed
    (
      dd if=/dev/zero bs=4096 count=256 >&2 2>/dev/null &
      echo "$!" > "$FILLER_FILE"
    )
    sleep 0.5
    { "$producer"; date +%s > "$INPUT_END_FILE"; } | {
      rc=0
      "$shell" "$SCRIPT" || rc=$?
      echo $(( $(date +%s) - $(cat "$INPUT_END_FILE") )) > "$SECONDS_FILE"
      echo "$rc" > "$STATUS_FILE"
    }
  } 2>&1 >/dev/null 3>&- | {
    for _ in $(seq 300); do
      [ -e "$DRAIN_FILE" ] || [ -s "$STATUS_FILE" ] && break
      sleep 0.1
    done
    # A script that has not ended by now hangs on its stderr: record that
    # before the drain below lets it go on.
    [ -e "$DRAIN_FILE" ] || [ -s "$STATUS_FILE" ] || echo hung > "$STATUS_FILE.hung"
    kill "$(cat "$FILLER_FILE")" 2>/dev/null
    cat > "$ERR_FILE"
  }
}

stalled_env() {
  fail_env
  STATUS_FILE="$FAKE_BIN_DIR/status"
  SECONDS_FILE="$FAKE_BIN_DIR/seconds"
  DRAIN_FILE="$FAKE_BIN_DIR/drain"
  FILLER_FILE="$FAKE_BIN_DIR/filler"
  INPUT_END_FILE="$FAKE_BIN_DIR/input-end"
}

# Wait, with a generous limit, until the command given succeeds.
wait_until() {
  for _ in $(seq 200); do
    "$@" && return 0
    sleep 0.1
  done
  return 1
}

calls_made() {
  [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -ge "$1" ]
}

twenty_lines() {
  seq 20
}

@test "a stderr nobody reads never stops the pipe, and no process is left, on either bash" {
  stalled_env
  export FAKE_CURL_CODES="403 502 403 502 403 502 403 502 403 502 403 502 403 502 403 502 403 502 403 502"
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    for interval in 0 60; do
      export FAILURE_REPORT_INTERVAL="$interval"

      stalled_stderr_run "$shell" twenty_lines

      echo "shell $shell, interval $interval: status $(cat "$STATUS_FILE"), seconds $(cat "$SECONDS_FILE")"
      [ ! -e "$STATUS_FILE.hung" ]
      [ "$(cat "$STATUS_FILE")" = 0 ]
      [ "$(cat "$SECONDS_FILE")" -le 15 ]
      [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 20 ]
      # A writer left behind would have finished its line once the pipe was
      # drained.
      [ "$(tr -d '\0' < "$ERR_FILE" | grep -c 'logforge-pipe')" -eq 0 ]
    done
  done
}

# Five batches against the stalled stderr, then the reader starts while the
# script is at its exit.
read_at_exit() {
  seq 5
  (
    exec >/dev/null
    wait_until calls_made 5
    sleep 0.5
    touch "$DRAIN_FILE"
  ) &
}

@test "a reader that is late at the exit gets every waiting report, the summary last, on either bash" {
  stalled_env
  export FAILURE_REPORT_INTERVAL=0
  export FAKE_CURL_CODES="403 502 403 502 403"
  local to="sending to http://fake-host:4000/api/v1/ingest/src123"
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    stalled_stderr_run "$shell" read_at_exit

    [ "$(cat "$STATUS_FILE")" = 0 ]
    # The first report was waiting since the first batch; the four batches
    # after it stayed in the count and are all in the summary.
    diff - <(tr -d '\0' < "$ERR_FILE") <<EOF
logforge-pipe: dropped 1 lines in 1 batches (HTTP 403) $to; check TELERITHM_API_KEY and TELERITHM_SOURCE_ID, the batch is dropped
logforge-pipe: dropped 2 more lines in 2 more batches (HTTP 403) $to since the last report
logforge-pipe: dropped 2 lines in 2 batches (HTTP 502) $to; 5 lines in 5 batches dropped in total, not retried
EOF
  done
}

# Five batches, with the reader starting a moment after the first one.
read_after_a_moment() {
  seq 5
  (
    exec >/dev/null
    wait_until calls_made 1
    sleep 0.3
    touch "$DRAIN_FILE"
  ) &
}

@test "a reader that takes a moment still gets every report on its own, on either bash" {
  stalled_env
  export FAILURE_REPORT_INTERVAL=0
  export FAKE_CURL_HTTP_CODE=502
  local to="sending to http://fake-host:4000/api/v1/ingest/src123; the batch is dropped, not retried"
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    stalled_stderr_run "$shell" read_after_a_moment

    [ "$(cat "$STATUS_FILE")" = 0 ]
    [ "$(tr -d '\0' < "$ERR_FILE" | grep -cxF "logforge-pipe: dropped 1 lines in 1 batches (HTTP 502) $to")" -eq 5 ]
    [ "$(tr -d '\0' < "$ERR_FILE" | grep -c .)" -eq 5 ]
  done
}

# Three batches while nobody reads, then the reader starts and two more follow.
read_mid_run() {
  printf 'a\nb\nc\n'
  wait_until calls_made 3
  # past the wait for the first report
  sleep 1.5
  touch "$DRAIN_FILE"
  wait_until grep -aq 'logforge-pipe' "$ERR_FILE"
  sleep 0.5
  printf 'd\n'
  wait_until calls_made 4
  printf 'e\n'
}

# A 403 report waits, a 502 falls into that stall, then the reader starts and
# a second 502 follows. The delivered batch in between only shows that the
# first 502 has been dealt with while nobody was reading.
read_mid_run_two_kinds() {
  printf 'a\nb\nc\n'
  wait_until calls_made 3
  touch "$DRAIN_FILE"
  wait_until grep -aq 'logforge-pipe' "$ERR_FILE"
  # the writer of that line ends a moment after its text has arrived
  sleep 1
  printf 'd\n'
  wait_until grep -aqF '(HTTP 502)' "$ERR_FILE" && : > "$FAKE_BIN_DIR/reported-before-end"
}

@test "reports resume once stderr is read again, with the skipped batches counted, on either bash" {
  stalled_env
  export FAILURE_REPORT_INTERVAL=0
  export FAKE_CURL_HTTP_CODE=502
  local to="sending to http://fake-host:4000/api/v1/ingest/src123; the batch is dropped, not retried"
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    stalled_stderr_run "$shell" read_mid_run

    [ "$(cat "$STATUS_FILE")" = 0 ]
    diff - <(tr -d '\0' < "$ERR_FILE") <<EOF
logforge-pipe: dropped 1 lines in 1 batches (HTTP 502) $to
logforge-pipe: dropped 3 lines in 3 batches (HTTP 502) $to
logforge-pipe: dropped 1 lines in 1 batches (HTTP 502) $to
EOF

    # A skipped report leaves its kind unreported: with an interval, the next
    # failure of that kind still prints at once.
    rm -f "$FAKE_BIN_DIR/reported-before-end"
    FAILURE_REPORT_INTERVAL=60 FAKE_CURL_CODES="403 502 202 502" \
      stalled_stderr_run "$shell" read_mid_run_two_kinds

    [ "$(cat "$STATUS_FILE")" = 0 ]
    [ -e "$FAKE_BIN_DIR/reported-before-end" ]
    diff - <(tr -d '\0' < "$ERR_FILE") <<EOF
logforge-pipe: dropped 1 lines in 1 batches (HTTP 403) sending to http://fake-host:4000/api/v1/ingest/src123; check TELERITHM_API_KEY and TELERITHM_SOURCE_ID, the batch is dropped
logforge-pipe: dropped 2 lines in 2 batches (HTTP 502) $to
EOF
  done
}

# A line, then silence until the pipe has posted it (or the wait has run out).
line_then_silence() {
  printf 'a\n'
  wait_until calls_made 1 && : > "$FAKE_BIN_DIR/posted-while-open"
  printf 'b\n'
}

@test "a line is posted while the input is still open and idle, on either bash" {
  fail_env
  export BATCH_SIZE=100
  shells=(bash)
  [ -x /bin/bash ] && shells+=(/bin/bash)
  for shell in "${shells[@]}"; do
    : > "$CAPTURE_FILE"
    rm -f "$FAKE_BIN_DIR/posted-while-open"

    line_then_silence | "$shell" "$SCRIPT"

    echo "shell $shell"
    [ -e "$FAKE_BIN_DIR/posted-while-open" ]
    [ "$(grep -c '^CALL$' "$CAPTURE_FILE")" -eq 2 ]
  done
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
