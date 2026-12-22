#!/usr/bin/env bash
# Guard for the base image pins. In the compose files postgres, clickhouse and
# redis are pinned to tag and digest (name:tag@sha256:<64 hex>). The tag has to
# have the expected shape (postgres:15, clickhouse/clickhouse-server:24.10,
# redis:7.4): a bare major tag (":24", ":7") would let a digest update move the
# datastore minor. The three compose files must name the same digest for each
# image, or they run different images. In the two app Dockerfiles every FROM
# line must carry a full digest. The logging overlay and
# scripts/validate-sender-configs.sh must name the same Vector image, tag and
# digest, or the validation checks another image than the one that runs.
# Only the form is pinned, never the digest value, so a commit that only changes
# a digest needs no edit here. Raising a tag of PINS is a deliberate change: edit
# PINS below together with the three compose files (DEPLOYMENT.md, "Base image
# versions"). A new Vector tag needs no edit here.
#
# A value may be quoted and may be followed by a comment.
#
# No Docker and no PyYAML needed: image lines are read as text. The controls at
# the end run the same check on mutated copies: the broken ones must fail with
# the message of their own branch, the valid ones must pass.
#
# Usage: bash scripts/compose-image-pins.test.sh
set -uo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FILES="docker-compose.yml docker-compose.prod.yml docker-compose.traefik.yml"
DOCKERFILES="backend/Dockerfile frontend/Dockerfile"
LOGGING="deploy/docker-compose.logging.yml"
SENDER="scripts/validate-sender-configs.sh"
# image name -> pinned tag
PINS="postgres=15 clickhouse/clickhouse-server=24.10 redis=7.4"

# check <dir>: prints one FAIL line per problem, returns 1 when any.
check() {
  local dir="$1" rc=0 pin image tag file lines ref value digest first first_file from
  local vector_runs vector_checked
  for pin in $PINS; do
    image="${pin%%=*}"
    tag="${pin#*=}"
    ref="${image}:${tag}@sha256:[0-9a-f]{64}"
    value="(${ref}|\"${ref}\"|'${ref}')"
    first=""
    first_file=""
    for file in $FILES; do
      if [ ! -f "$dir/$file" ]; then
        echo "FAIL: $file is missing"
        rc=1
        continue
      fi
      lines="$(grep -E "^[[:space:]]*image:[[:space:]]*[\"']?${image}([:@\"']|[[:space:]]|\$)" "$dir/$file" || true)"
      if [ -z "$lines" ]; then
        echo "FAIL: $file has no image line for $image (the check would be a no-op)"
        rc=1
        continue
      fi
      if [ "$(printf '%s\n' "$lines" | wc -l | tr -d ' ')" != 1 ]; then
        echo "FAIL: $file has more than one image line for $image"
        rc=1
        continue
      fi
      if ! grep -qE "^[[:space:]]*image:[[:space:]]*${value}([[:space:]]+#.*)?[[:space:]]*\$" <<<"$lines"; then
        echo "FAIL: $file must pin $image to ${tag}@sha256:<64 hex>, found: $(printf '%s' "$lines" | sed 's/^[[:space:]]*//')"
        rc=1
        continue
      fi
      # The comment goes first: it may name another digest.
      digest="$(sed -E 's/[[:space:]]+#.*//; s/.*@(sha256:[0-9a-f]+).*/\1/' <<<"$lines")"
      if [ -z "$first" ]; then
        first="$digest"
        first_file="$file"
      elif [ "$digest" != "$first" ]; then
        echo "FAIL: $file pins $image to another digest than $first_file: $digest, not $first"
        rc=1
      fi
    done
  done
  for file in $DOCKERFILES; do
    lines="$(grep -niE '^[[:space:]]*FROM[[:space:]]' "$dir/$file" || true)"
    if [ -z "$lines" ]; then
      echo "FAIL: $file has no FROM line (the check would be a no-op)"
      rc=1
      continue
    fi
    while IFS= read -r from; do
      if ! grep -qE '^[[:space:]]*[Ff][Rr][Oo][Mm]([[:space:]]+--[^[:space:]]+)*[[:space:]]+[^[:space:]]+@sha256:[0-9a-f]{64}([[:space:]]+[Aa][Ss][[:space:]]+[^[:space:]]+)?[[:space:]]*$' <<<"${from#*:}"; then
        echo "FAIL: $file line ${from%%:*} has no full digest (want <image>@sha256:<64 hex>): ${from#*:}"
        rc=1
      fi
    done <<<"$lines"
  done
  vector_runs="$(sed -nE "s/^[[:space:]]*image:[[:space:]]*[\"']?(timberio\/vector[^\"'[:space:]]*).*/\1/p" "$dir/$LOGGING")"
  vector_checked="$(sed -nE 's/^VECTOR_IMAGE="\$\{VECTOR_IMAGE:-([^}]*)\}".*/\1/p' "$dir/$SENDER")"
  # The first test also stops two missing references from comparing as equal.
  if [ -z "$vector_runs" ] || [ "$vector_runs" != "$vector_checked" ]; then
    echo "FAIL: $LOGGING and $SENDER must name the same Vector image, found: '$vector_runs' and '$vector_checked'"
    rc=1
  fi
  return $rc
}

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }

work="$(mktemp -d "${TMPDIR:-/tmp}/telerithm-image-pins-test.XXXXXX")" \
  || { echo "FATAL: mktemp failed" >&2; exit 2; }
if [ -z "$work" ] || [ ! -d "$work" ]; then
  echo "FATAL: mktemp did not create a directory: '$work'" >&2
  exit 2
fi
trap 'rm -rf "$work"' EXIT

fresh_copy() {
  rm -rf "$work/tree"
  mkdir -p "$work/tree/backend" "$work/tree/frontend" "$work/tree/deploy" "$work/tree/scripts"
  for f in $FILES $DOCKERFILES $LOGGING $SENDER; do cp "$repo/$f" "$work/tree/$f"; done
}

# mutate <file> <regex> <replacement>: exactly one match is replaced. Anything
# else stops the run, so a control cannot turn into a no-op (a control that
# expects a pass would otherwise pass without having changed anything).
mutate() {
  if ! python3 - "$work/tree/$1" "$2" "$3" <<'PY'
import re
import sys
path, pattern, new = sys.argv[1:4]
text, count = re.subn(pattern, new, open(path).read())
if count != 1:
    sys.exit(f"mutation target {pattern!r} found {count} times in {path}, expected once")
open(path, "w").write(text)
PY
  then
    echo "FATAL: control anchor did not match exactly once: $2" >&2
    exit 2
  fi
}

expect_fail() {
  local name="$1" fragment="$2" out
  if out="$(check "$work/tree" 2>&1)"; then
    bad "$name: check passed but must fail"
    return
  fi
  if grep -qF -- "$fragment" <<<"$out"; then ok "$name"; else bad "$name: failed for another reason (wanted: $fragment): $out"; fi
}

expect_pass() {
  local name="$1" out
  if out="$(check "$work/tree" 2>&1)"; then ok "$name"; else bad "$name: $out"; fi
}

if out="$(check "$repo" 2>&1)"; then
  ok "the shipped compose files and Dockerfiles pin their base images by digest"
else
  bad "the shipped files: $out"
fi

fresh_copy
mutate docker-compose.traefik.yml "image: clickhouse/clickhouse-server:24\.10" "image: clickhouse/clickhouse-server:24"
expect_fail "clickhouse on the bare major tag (traefik)" "docker-compose.traefik.yml must pin clickhouse/clickhouse-server to 24.10"

fresh_copy
mutate docker-compose.prod.yml "image: redis:7\.4" "image: redis:7"
expect_fail "redis on the bare major tag (prod)" "docker-compose.prod.yml must pin redis to 7.4"

fresh_copy
mutate docker-compose.yml "image: clickhouse/clickhouse-server:24\.10" "image: clickhouse/clickhouse-server:24.12"
expect_fail "dev compose on another minor" "docker-compose.yml must pin clickhouse/clickhouse-server to 24.10"

fresh_copy
mutate docker-compose.prod.yml "image: redis:7\.4" "image: valkey:7.4"
expect_fail "image line gone (no-op guard)" "has no image line for redis"

# Digest controls. The anchors match the form, never a value. NEW is a valid
# digest that no shipped image has.
D='@sha256:[0-9a-f]{64}'
NEW='@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
CH='clickhouse/clickhouse-server:24\.10'

# name | file | regex | replacement | wanted FAIL fragment
while IFS='|' read -r name file pattern new fragment; do
  fresh_copy
  mutate "$file" "$pattern" "$new"
  expect_fail "$name" "$fragment"
done <<ROWS
postgres without a digest|docker-compose.traefik.yml|(postgres:15)$D|\\1|docker-compose.traefik.yml must pin postgres to 15@sha256:
redis digest one character short|docker-compose.prod.yml|(redis:7\.4@sha256:[0-9a-f]{63})[0-9a-f]|\\1|docker-compose.prod.yml must pin redis to 7.4@sha256:
clickhouse digest one character long|docker-compose.yml|($CH$D)|\\g<1>0|docker-compose.yml must pin clickhouse/clickhouse-server to 24.10@sha256:
redis digest without its tag|docker-compose.prod.yml|redis:7\.4@|redis@|docker-compose.prod.yml must pin redis to 7.4@sha256:
postgres on another major|docker-compose.yml|postgres:15@|postgres:16@|docker-compose.yml must pin postgres to 15@sha256:
quoted redis without a digest is named|docker-compose.yml|redis:7\.4$D|"redis:7.4"|docker-compose.yml must pin redis to 7.4@sha256:
another redis digest in one file|docker-compose.prod.yml|(redis:7\.4)$D|\\1$NEW|docker-compose.prod.yml pins redis to another digest than docker-compose.yml
another postgres digest in one file|docker-compose.traefik.yml|(postgres:15)$D|\\1$NEW|docker-compose.traefik.yml pins postgres to another digest than docker-compose.yml
frontend stage without a digest|frontend/Dockerfile|$D( AS build)|\\1|frontend/Dockerfile line 6 has no full digest
backend stage with a short digest|backend/Dockerfile|[0-9a-f]( AS runtime)|\\1|backend/Dockerfile line 15 has no full digest
backend stage with a long digest|backend/Dockerfile|( AS deps)|0\\1|backend/Dockerfile line 1 has no full digest
lowercase from without a digest|frontend/Dockerfile|FROM [^ ]+( AS deps)|from node:22-alpine\\1|frontend/Dockerfile line 1 has no full digest
Dockerfile without any FROM|backend/Dockerfile|(?s)^.*|USER node|backend/Dockerfile has no FROM line
second unpinned postgres image line|docker-compose.traefik.yml|(image: postgres:15$D)|\\1\n    image: postgres:15|docker-compose.traefik.yml has more than one image line for postgres
another Vector digest in the logging overlay only|deploy/docker-compose.logging.yml|(timberio/vector:[^@ ]+)$D|\\1$NEW|must name the same Vector image
ROWS

fresh_copy
mutate deploy/docker-compose.logging.yml "image: timberio/vector" "image: example/vector"
mutate scripts/validate-sender-configs.sh 'VECTOR_IMAGE:-timberio' 'OTHER_IMAGE:-timberio'
expect_fail "no Vector reference in either file (no-op guard)" "must name the same Vector image, found: '' and ''"

# A new digest in every file, as an update commit writes it, passes.
fresh_copy
for file in $FILES; do
  mutate "$file" "(postgres:15)$D" "\\1$NEW"
  mutate "$file" "($CH)$D" "\\1$NEW"
  mutate "$file" "(redis:7\.4)$D" "\\1$NEW"
done
expect_pass "a new digest in all three compose files passes"

# name | file | regex | replacement
while IFS='|' read -r name file pattern new; do
  fresh_copy
  mutate "$file" "$pattern" "$new"
  expect_pass "$name"
done <<ROWS
a trailing comment naming another digest passes|docker-compose.prod.yml|(redis:7\.4$D)|\\1  # was redis:7.4$NEW
a double-quoted value passes|docker-compose.yml|(postgres:15$D)|"\\1"
a single-quoted value passes|docker-compose.traefik.yml|($CH$D)|'\\1'
a FROM with a platform flag passes|backend/Dockerfile|FROM ([^ ]+ AS build)|FROM --platform=linux/amd64 \\1
ROWS

# A control whose anchor does not match exactly once must stop the run.
# name | anchor
while IFS='|' read -r name pattern; do
  fresh_copy
  vrc=0
  (mutate docker-compose.yml "$pattern" 'y') >/dev/null 2>&1 || vrc=$?
  if [ "$vrc" -eq 2 ]; then
    ok "$name aborts the run"
  else
    bad "$name must abort with exit 2, got $vrc"
  fi
done <<ROWS
a control whose anchor matches nothing|this anchor exists nowhere
a control whose anchor matches several times|image:
ROWS

echo "passed: $PASS, failed: $FAIL"
[ "$FAIL" -eq 0 ]
