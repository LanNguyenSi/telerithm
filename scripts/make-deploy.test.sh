#!/usr/bin/env bash
# Tests for the deploy targets in the Makefile: they must refuse to run when a
# tracked file has local changes and must never stash or discard anything. They
# must also refuse on any branch other than master, since each target runs
# `git pull --rebase origin master` and builds that tree, so a run from a
# feature branch would rebase and ship that branch; the branch is matched
# exactly (a name fragment such as `master-fix` and a tag named `master` are
# not enough) and the expected branch is written into the Makefile, with no
# variable that sets it. The scratch repository therefore lives on `master`.
# It also checks that a local `master` ahead of `origin/master` still deploys
# and that under `make -j` the refusal still precedes every `docker` call.
# They also cover deploy-preflight, the prerequisite they all run before any
# build: it refuses when .env.production is missing, when
# `docker compose ... config --quiet` exits non-zero, and when that command
# exits 0 while its output holds a `variable is not set` warning. The check
# that runs after the pull is the recipe text the parent make parsed before
# it, so a pull that rewrites the Makefile's deploy-preflight target (into an
# empty recipe or into `true`) cannot skip it; those cases stand in for such a
# pull with STUB_PULL_REWRITES_PREFLIGHT. deploy-preflight also refuses the
# placeholder POSTGRES_PASSWORD `change-me` in .env.production before docker is
# called.
# Runs in a scratch git repository with a stub `docker` and a `git` wrapper that
# forwards everything to the real git except `pull`, which it only records, so
# no network, Docker daemon or real checkout is touched.
#
# Usage: bash scripts/make-deploy.test.sh
#
# HOME points into the scratch directory for the whole run; the test aborts if it
# cannot establish that.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAKEFILE="${SCRIPT_DIR}/../Makefile"
REAL_GIT="$(command -v git)"

# A failed mktemp stops the test before anything runs: with an empty SCRATCH,
# `cd ""` stays in the current directory (bash 3.2 and 5.2), so the cleanup
# would delete the directory the test was started from. The path is resolved
# (macOS /tmp and TMPDIR are symlinks) only once it is known to be a directory.
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/telerithm-deploy-test.XXXXXX")" \
  || { echo "FATAL: mktemp failed" >&2; exit 2; }
if [ -z "${SCRATCH}" ] || [ ! -d "${SCRATCH}" ]; then
  echo "FATAL: mktemp did not create a directory: '${SCRATCH}'" >&2
  exit 2
fi
SCRATCH="$(CDPATH='' cd -- "${SCRATCH}" && pwd -P)" \
  || { echo "FATAL: cannot resolve the scratch directory" >&2; exit 2; }
# remove_scratch <dir>: deletes <dir> only when it is a directory made from this
# script's mktemp template (an absolute path whose last component is
# telerithm-deploy-test.<suffix>); any other value is left alone.
remove_scratch() {
  case "$1" in /*) ;; *) return 0 ;; esac
  case "${1##*/}" in telerithm-deploy-test.?*) ;; *) return 0 ;; esac
  rm -rf "$1"
}
trap 'remove_scratch "${SCRATCH}"' EXIT

export HOME="${SCRATCH}/home"
mkdir -p "${HOME}"
case "${HOME}" in
  "${SCRATCH}"/*) ;;
  *) echo "FATAL: HOME is not inside the scratch directory" >&2; exit 2 ;;
esac
unset CLAUDE_CONFIG_DIR CODEX_HOME GIT_DIR GIT_WORK_TREE
export GIT_CONFIG_GLOBAL="${HOME}/.gitconfig"
export GIT_CONFIG_NOSYSTEM=1

STUB_DIR="${SCRATCH}/stubbin"
mkdir -p "${STUB_DIR}"
export CALL_LOG="${SCRATCH}/calls.log"
# The docker stub records every call. For the `config --quiet` call the
# deploy-preflight target makes, STUB_DOCKER_CONFIG_ERR is what it prints on
# stderr, where real Compose prints its "variable is not set" warning while
# exiting 0, and STUB_DOCKER_CONFIG_OUT is what it prints on stdout (a compose
# version that warns there); STUB_DOCKER_CONFIG_FAIL makes it exit non-zero
# (the `:?` refusal). Once the git stub has seen a `pull` with
# STUB_PULL_ADDS_VARIABLE set, every later config call warns on stderr, as if
# the pulled compose file referenced a new unset variable. With none of these
# set it passes silently, like a clean render.
cat > "${STUB_DIR}/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "${CALL_LOG}"
case "$*" in
  *config\ --quiet*)
    [ -z "${STUB_DOCKER_CONFIG_FAIL:-}" ] || exit 1
    if [ -n "${STUB_DOCKER_CONFIG_OUT:-}" ]; then
      printf '%s\n' "${STUB_DOCKER_CONFIG_OUT}"
    fi
    if [ -n "${STUB_DOCKER_CONFIG_ERR:-}" ]; then
      printf '%s\n' "${STUB_DOCKER_CONFIG_ERR}" >&2
    fi
    if [ -e "${CALL_LOG}.pulled" ]; then
      echo "WARN[0000] The NEW_VARIABLE variable is not set. Defaulting to a blank string." >&2
    fi
    ;;
esac
STUB
cat > "${STUB_DIR}/pull-rewrite-preflight" <<'REWRITE'
#!/usr/bin/env bash
# Stands in for a pulled commit that rewrites the Makefile in the current
# directory: with STUB_PULL_REWRITES_PREFLIGHT=empty the recipe of the
# deploy-preflight target is deleted (the name stays in .PHONY, as a
# prerequisite and as a target line), with =true that recipe becomes `@true`.
# Exits non-zero when the file holds no deploy-preflight target line, so a
# rewrite that matches nothing cannot pass silently. The target line may carry
# prerequisites (it depends on require-clean-tree), so the match ignores what
# follows the colon.
awk '
  /^deploy-preflight:/ {
    found = 1
    print
    if (ENVIRON["STUB_PULL_REWRITES_PREFLIGHT"] == "true") print "\t@true"
    next
  }
  found && /^\t/ { next }
  { print }
  END { if (!found) exit 1 }
' Makefile > Makefile.rewritten || exit 1
mv Makefile.rewritten Makefile
REWRITE
cat > "${STUB_DIR}/git" <<STUB
#!/usr/bin/env bash
case "\${1:-}" in
  pull) echo "git \$*" >> "\${CALL_LOG}"; [ -z "\${STUB_PULL_ADDS_VARIABLE:-}" ] || : > "\${CALL_LOG}.pulled"; if [ -n "\${STUB_PULL_REWRITES_PREFLIGHT:-}" ]; then "${STUB_DIR}/pull-rewrite-preflight" || exit 1; fi; exit 0 ;;
  stash) echo "git \$*" >> "\${CALL_LOG}"; exit 0 ;;
  status) [ -z "\${STUB_GIT_STATUS_FAIL:-}" ] || exit 1 ;;
esac
exec "${REAL_GIT}" "\$@"
STUB
chmod +x "${STUB_DIR}/docker" "${STUB_DIR}/git" "${STUB_DIR}/pull-rewrite-preflight"
export PATH="${STUB_DIR}:${PATH}"

REPO="${SCRATCH}/repo"
mkdir -p "${REPO}"
cp "${MAKEFILE}" "${REPO}/Makefile"
echo "services: {}" > "${REPO}/docker-compose.traefik.yml"
echo "POSTGRES_PASSWORD=dummy" > "${REPO}/.env.production"
(
  cd "${REPO}" || exit 1
  git init -q
  git config user.email t@example.com
  git config user.name t
  git add Makefile docker-compose.traefik.yml
  git commit -q -m init
  echo "# second" >> docker-compose.traefik.yml
  git commit -q -am second
  git branch -m master
  # a side branch holding one empty commit: merging it with --no-commit leaves
  # MERGE_HEAD in place while the working tree stays clean
  git switch -q -c side
  git commit -q --allow-empty -m side
  git switch -q master
  # branches other than master for the refusal cases; kept for the whole run
  # (reset_repo only switches back to master and cleans, never deletes a branch)
  for b in feature/x feature/master master-fix trunk; do git branch -q "$b"; done
)

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }

run_make() {
  : > "${CALL_LOG}"
  rm -f "${CALL_LOG}.pulled"
  OUT="$(cd "${REPO}" && make "$@" 2>&1)"
  RC=$?
}

reset_repo() {
  (
    cd "${REPO}" || exit 1
    git rebase --abort >/dev/null 2>&1
    git merge --abort >/dev/null 2>&1
    git switch -q master
    git checkout -q -- . && git reset -q --hard && git clean -qfd -e .env.production
  )
}

# stop an interactive rebase of the last commit at an "edit" step: the working
# tree is clean, but a rebase is in progress and HEAD is detached
start_rebase_stop() {
  (
    cd "${REPO}" || exit 1
    GIT_SEQUENCE_EDITOR='f() { sed "s/^pick/edit/" "$1" > "$1.new" && mv "$1.new" "$1"; }; f' \
      git rebase -q -i HEAD~1 >/dev/null 2>&1
  )
}

for target in deploy deploy-backend deploy-frontend; do
  # clean tree: the deploy goes ahead (pull, then build and up)
  reset_repo
  run_make "${target}"
  if [ "${RC}" -eq 0 ] && grep -qx "git pull --rebase origin master" "${CALL_LOG}" && grep -q "^docker compose .* up -d" "${CALL_LOG}"; then
    ok "${target}: clean tree deploys (pull, build, up)"
  else bad "${target}: clean tree rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # the image build asks the registry for the pinned base images and skips the cache
  if grep -q "^docker compose .* build --pull --no-cache" "${CALL_LOG}"; then
    ok "${target}: builds with --pull --no-cache"
  else bad "${target}: build line lacks --pull --no-cache: $(cat "${CALL_LOG}")"; fi

  # untracked files (such as .env.production, or a stray file) do not block
  reset_repo
  echo stray > "${REPO}/stray.txt"
  run_make "${target}"
  if [ "${RC}" -eq 0 ]; then ok "${target}: untracked file does not block"; else bad "${target}: untracked blocked: ${OUT}"; fi
  rm -f "${REPO}/stray.txt"

  # unstaged edit to a tracked file: refused, edit intact, no pull/build/stash
  reset_repo
  echo "# local domain edit" >> "${REPO}/docker-compose.traefik.yml"
  run_make "${target}"
  if [ "${RC}" -ne 0 ] \
    && grep -q "refusing to deploy" <<< "${OUT}" \
    && grep -q "docker-compose.traefik.yml" <<< "${OUT}" \
    && grep -q "local domain edit" "${REPO}/docker-compose.traefik.yml" \
    && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: unstaged edit refused, file intact, no pull/build/stash"
  else bad "${target}: unstaged edit rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # staged edit: refused as well
  reset_repo
  echo "# staged edit" >> "${REPO}/docker-compose.traefik.yml"
  (cd "${REPO}" && git add docker-compose.traefik.yml)
  run_make "${target}"
  if [ "${RC}" -ne 0 ] && grep -q "refusing to deploy" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: staged edit refused"
  else bad "${target}: staged edit rc=${RC} calls=$(cat "${CALL_LOG}")"; fi

  # rebase stopped (clean tree, detached HEAD, rebase-merge present): refused
  reset_repo
  start_rebase_stop
  if [ -d "${REPO}/.git/rebase-merge" ] && [ -z "$(cd "${REPO}" && git status --porcelain --untracked-files=no)" ]; then
    run_make "${target}"
    if [ "${RC}" -ne 0 ] && grep -q "rebase or merge is in progress (rebase-merge)" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
      ok "${target}: rebase in progress refused, nothing pulled"
    else bad "${target}: rebase in progress rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  else bad "${target}: could not set up a stopped rebase with a clean tree"; fi

  # rebase-apply (git am style) marker alone
  reset_repo
  mkdir "${REPO}/.git/rebase-apply"
  run_make "${target}"
  if [ "${RC}" -ne 0 ] && grep -q "rebase or merge is in progress (rebase-apply)" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: rebase-apply marker refused"
  else bad "${target}: rebase-apply rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  rmdir "${REPO}/.git/rebase-apply"

  # merge in progress (MERGE_HEAD, clean tree): refused
  reset_repo
  (cd "${REPO}" && git merge -q --no-commit --no-ff side >/dev/null 2>&1)
  if [ -f "${REPO}/.git/MERGE_HEAD" ] && [ -z "$(cd "${REPO}" && git status --porcelain --untracked-files=no)" ]; then
    run_make "${target}"
    if [ "${RC}" -ne 0 ] && grep -q "rebase or merge is in progress (MERGE_HEAD)" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
      ok "${target}: merge in progress refused, nothing pulled"
    else bad "${target}: merge in progress rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  else bad "${target}: could not set up a merge in progress with a clean tree"; fi

  # detached HEAD, nothing else wrong: refused
  reset_repo
  (cd "${REPO}" && git switch -q --detach)
  run_make "${target}"
  if [ "${RC}" -ne 0 ] && grep -q "HEAD is detached" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: detached HEAD refused, nothing pulled"
  else bad "${target}: detached HEAD rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # a branch other than master is refused before anything is pulled; the match
  # is exact, so a feature branch, a name that only contains master and the
  # former scratch branch name trunk are all refused, and nothing is pulled
  for b in feature/x feature/master master-fix trunk; do
    reset_repo
    (cd "${REPO}" && git switch -q "${b}")
    run_make "${target}"
    if [ "${RC}" -ne 0 ] \
      && grep -q "refusing to deploy" <<< "${OUT}" \
      && grep -q "branch '${b}' is checked out" <<< "${OUT}" \
      && grep -q "'master' only" <<< "${OUT}" \
      && grep -q "git switch master" <<< "${OUT}" \
      && [ ! -s "${CALL_LOG}" ]; then
      ok "${target}: branch ${b} refused, nothing pulled or built"
    else bad "${target}: branch ${b} rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  done

  # the expected branch is written into the Makefile: a make command-line
  # variable of the same kind a target might read does not set it, so a deploy
  # from feature/x stays refused.
  reset_repo
  (cd "${REPO}" && git switch -q feature/x)
  : > "${CALL_LOG}"; rm -f "${CALL_LOG}.pulled"
  OUT="$(cd "${REPO}" && make "${target}" DEPLOY_BRANCH=feature/x 2>&1)"; RC=$?
  if [ "${RC}" -ne 0 ] && grep -q "refusing to deploy" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: a DEPLOY_BRANCH make variable does not switch off the branch guard"
  else bad "${target}: DEPLOY_BRANCH override rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # a local master ahead of origin/master (the server holds a commit the
  # upstream does not, e.g. the committed domain edit): the deploy still goes
  # through. A guard that refused this state would fail this row.
  reset_repo
  (cd "${REPO}" && git update-ref refs/remotes/origin/master HEAD~1)
  run_make "${target}"
  if [ "${RC}" -eq 0 ] && grep -qx "git pull --rebase origin master" "${CALL_LOG}" \
    && grep -q "^docker compose .* build " "${CALL_LOG}" && grep -q "^docker compose .* up -d" "${CALL_LOG}"; then
    ok "${target}: local master ahead of origin/master deploys (pull, build, up)"
  else bad "${target}: local master ahead of origin/master rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  (cd "${REPO}" && git update-ref -d refs/remotes/origin/master)

  # under make -j the refusal still comes before anything else: deploy-preflight
  # depends on require-clean-tree, so a -j run on another branch leaves an
  # empty call log (no pull, no docker call of any kind).
  reset_repo
  (cd "${REPO}" && git switch -q feature/x)
  : > "${CALL_LOG}"; rm -f "${CALL_LOG}.pulled"
  OUT="$(cd "${REPO}" && make -j4 "${target}" 2>&1)"; RC=$?
  if [ "${RC}" -ne 0 ] && grep -q "refusing to deploy" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: -j4 on feature/x refused, nothing pulled or built"
  else bad "${target}: -j4 on feature/x rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  reset_repo
done

# --- the branch check matches the branch, not a fragment or a tag ---
# A tag named master next to the branch master is not a refusal: the guard
# compares the full symbolic ref against refs/heads/master.
reset_repo
(cd "${REPO}" && git tag master)
run_make deploy
if [ "${RC}" -eq 0 ] && grep -qx "git pull --rebase origin master" "${CALL_LOG}"; then
  ok "deploy: a tag named master next to the branch master deploys"
else bad "deploy: tag master on branch master rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
(cd "${REPO}" && git tag -d master >/dev/null 2>&1)
reset_repo

# --- deploy-preflight: every deploy target renders the compose file first ---
# The deploy targets depend on deploy-preflight (after require-clean-tree) and
# expand the same recipe text again after the pull: it
# refuses when .env.production is missing, when
# `docker compose ... config --quiet` exits non-zero, or when it exits 0 but
# its output (stderr, as real Compose prints it, or stdout) holds a `variable
# is not set` warning (a compose version that only warns would otherwise go on
# to recreate the stack on a blank password). It runs again right after the
# pull, since the pull can bring in a compose file with a new variable; the
# post-pull copy is the text the parent make parsed before the pull. Nothing
# may be built or recreated then; the stub docker in
# scripts/make-deploy.test.sh's header comment says how the config call is
# steered.
for target in deploy deploy-backend deploy-frontend; do
  # clean config (the stub passes silently): the deploy goes ahead, and the
  # config check ran after the tree checks and before the build.
  reset_repo
  run_make "${target}"
  cfg="$(grep -n "config --quiet" "${CALL_LOG}" | head -1 | cut -d: -f1)"
  bld="$(grep -n " build " "${CALL_LOG}" | head -1 | cut -d: -f1)"
  if [ "${RC}" -eq 0 ] && [ -n "${cfg}" ] && [ -n "${bld}" ] && [ "${cfg}" -lt "${bld}" ] \
    && grep -q "^docker compose .* up -d" "${CALL_LOG}"; then
    ok "${target}: clean config passes preflight, then build and up run"
  else bad "${target}: clean config rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # compose exits 0 but warns that a variable is not set, on stderr as real
  # Compose does, or on stdout: refused either way, the warning line is shown,
  # and no build or up call was made.
  for stream in ERR OUT; do
    reset_repo
    export "STUB_DOCKER_CONFIG_${stream}=WARN[0000] The OPENAI_API_KEY variable is not set. Defaulting to a blank string."
    run_make "${target}"
    unset "STUB_DOCKER_CONFIG_${stream}"
    if [ "${RC}" -ne 0 ] \
      && grep -q "refusing to deploy" <<< "${OUT}" \
      && grep -q "variable is not set" <<< "${OUT}" \
      && grep -q "OPENAI_API_KEY" <<< "${OUT}" \
      && ! grep -q " build " "${CALL_LOG}" && ! grep -q " up -d" "${CALL_LOG}" \
      && ! grep -q "^git pull" "${CALL_LOG}"; then
      ok "${target}: 'variable is not set' warning on std${stream} refused before the pull, the line is named, no build/up"
    else bad "${target}: unset warning on std${stream} rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  done

  # the pull brings in a compose file with a new unset variable: the first
  # config call (before the pull) is clean, the second (after it) warns, so
  # the deploy stops after the pull and before any build or up.
  reset_repo
  STUB_PULL_ADDS_VARIABLE=1
  export STUB_PULL_ADDS_VARIABLE
  run_make "${target}"
  unset STUB_PULL_ADDS_VARIABLE
  nconf="$(grep -c "config --quiet" "${CALL_LOG}")"
  if [ "${RC}" -ne 0 ] \
    && grep -q "refusing to deploy" <<< "${OUT}" \
    && grep -q "NEW_VARIABLE" <<< "${OUT}" \
    && [ "${nconf}" -eq 2 ] \
    && grep -q "^git pull" "${CALL_LOG}" \
    && ! grep -q " build " "${CALL_LOG}" && ! grep -q " up -d" "${CALL_LOG}"; then
    ok "${target}: a variable added by the pull is refused after the pull, no build/up"
  else bad "${target}: post-pull warning rc=${RC} configs=${nconf} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # a clean deploy runs the config check twice, before and after the pull
  reset_repo
  run_make "${target}"
  pl="$(grep -n "^git pull" "${CALL_LOG}" | head -1 | cut -d: -f1)"
  c1="$(grep -n "config --quiet" "${CALL_LOG}" | sed -n 1p | cut -d: -f1)"
  c2="$(grep -n "config --quiet" "${CALL_LOG}" | sed -n 2p | cut -d: -f1)"
  bld="$(grep -n " build " "${CALL_LOG}" | head -1 | cut -d: -f1)"
  if [ "${RC}" -eq 0 ] && [ -n "${pl}" ] && [ -n "${c1}" ] && [ -n "${c2}" ] && [ -n "${bld}" ] \
    && [ "${c1}" -lt "${pl}" ] && [ "${pl}" -lt "${c2}" ] && [ "${c2}" -lt "${bld}" ]; then
    ok "${target}: config check runs before the pull and again after it, before the build"
  else bad "${target}: check order rc=${RC} calls=$(cat "${CALL_LOG}")"; fi

  # config exits non-zero (the `:?` refusal on an unset POSTGRES_PASSWORD):
  # refused, nothing built.
  reset_repo
  STUB_DOCKER_CONFIG_FAIL=1
  export STUB_DOCKER_CONFIG_FAIL
  run_make "${target}"
  unset STUB_DOCKER_CONFIG_FAIL
  if [ "${RC}" -ne 0 ] && grep -q "refusing to deploy" <<< "${OUT}" \
    && ! grep -q " build " "${CALL_LOG}" && ! grep -q " up -d" "${CALL_LOG}"; then
    ok "${target}: failing config refused, no build/up"
  else bad "${target}: failing config rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi

  # .env.production does not exist: refused before docker is called at all.
  reset_repo
  rm "${REPO}/.env.production"
  run_make "${target}"
  echo "POSTGRES_PASSWORD=dummy" > "${REPO}/.env.production"
  if [ "${RC}" -ne 0 ] && grep -q "refusing to deploy" <<< "${OUT}" \
    && grep -q "\.env\.production" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: missing env file refused, docker not called"
  else bad "${target}: missing env file rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
done

# --- the placeholder password is refused ---
# Each deploy target refuses it before the pull and before any docker call, and
# names the rotation section.
for target in deploy deploy-backend deploy-frontend; do
  reset_repo
  echo "POSTGRES_PASSWORD=change-me" > "${REPO}/.env.production"
  run_make "${target}"
  if [ "${RC}" -ne 0 ] && grep -q "refusing to deploy" <<< "${OUT}" \
    && grep -qF "Rotating the PostgreSQL password" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: placeholder password refused, nothing pulled or built"
  else bad "${target}: placeholder password rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
done

# Which env file contents count as the placeholder: the value compose would take
# from the file, so the last assignment wins and a comment is not one. Each row
# is "<refuse|pass>|<file content, printf %b>".
while IFS='|' read -r want content; do
  reset_repo
  printf '%b\n' "${content}" > "${REPO}/.env.production"
  run_make deploy-preflight
  if [ "${want}" = refuse ]; then
    if [ "${RC}" -ne 0 ] && grep -qF "is the placeholder change-me" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
      ok "preflight refuses: ${content}"
    else bad "preflight should refuse: ${content}: rc=${RC} out=${OUT}"; fi
  else
    if [ "${RC}" -eq 0 ]; then ok "preflight passes: ${content}"
    else bad "preflight should pass: ${content}: rc=${RC} out=${OUT}"; fi
  fi
done <<'ROWS'
refuse|POSTGRES_PASSWORD="change-me"
refuse|POSTGRES_PASSWORD='change-me'
refuse|export POSTGRES_PASSWORD=change-me
refuse|  POSTGRES_PASSWORD = change-me
refuse|POSTGRES_PASSWORD: change-me
refuse|POSTGRES_PASSWORD=change-me # set me
refuse|POSTGRES_PASSWORD="change-me"# set me
refuse|POSTGRES_PASSWORD=change-me\r
refuse|POSTGRES_PASSWORD=good\nPOSTGRES_PASSWORD=change-me
pass|POSTGRES_PASSWORD=change-me\nPOSTGRES_PASSWORD=good
pass|POSTGRES_PASSWORD=change-me2
pass|POSTGRES_PASSWORD=change-me#tail
pass|# POSTGRES_PASSWORD=change-me\nPOSTGRES_PASSWORD=good
pass|OLD_POSTGRES_PASSWORD=change-me\nPOSTGRES_PASSWORD=good
ROWS
echo "POSTGRES_PASSWORD=dummy" > "${REPO}/.env.production"

# --- a pull that rewrites the Makefile cannot skip the post-pull check ---
# The pull can bring in a Makefile whose deploy-preflight target holds no
# check: with STUB_PULL_REWRITES_PREFLIGHT=empty the stub pull deletes the
# recipe (the name stays in .PHONY, as a prerequisite and as a target line),
# with =true it replaces the recipe with `@true`. Together with a pulled
# compose file that references a new unset variable (STUB_PULL_ADDS_VARIABLE,
# so the config call warns from the pull on), the deploy must still be refused
# after the pull: the post-pull check is the text the parent make parsed
# before it, expanded inline in the deploy recipe, so a sub-make that would
# re-read the pulled Makefile is never involved. The refusal comes after
# exactly two config calls (one clean before the pull, one warning after it)
# and no build or up may follow.
for target in deploy deploy-backend deploy-frontend; do
  for mode in empty true; do
    reset_repo
    STUB_PULL_ADDS_VARIABLE=1 STUB_PULL_REWRITES_PREFLIGHT="${mode}"
    export STUB_PULL_ADDS_VARIABLE STUB_PULL_REWRITES_PREFLIGHT
    run_make "${target}"
    unset STUB_PULL_ADDS_VARIABLE STUB_PULL_REWRITES_PREFLIGHT
    nconf="$(grep -c "config --quiet" "${CALL_LOG}")"
    if [ "${RC}" -ne 0 ] \
      && grep -q "refusing to deploy" <<< "${OUT}" \
      && grep -q "NEW_VARIABLE" <<< "${OUT}" \
      && grep -q "^git pull" "${CALL_LOG}" \
      && [ "${nconf}" -eq 2 ] \
      && ! grep -q " build " "${CALL_LOG}" && ! grep -q " up -d" "${CALL_LOG}"; then
      ok "${target}: a pull rewriting the deploy-preflight recipe (${mode}) cannot skip the post-pull check"
    else bad "${target}: rewritten preflight (${mode}) rc=${RC} configs=${nconf} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
  done
done

# outside a git work tree the status is unreadable: refused, not waved through
NOREPO="${SCRATCH}/norepo"
mkdir -p "${NOREPO}"
cp "${MAKEFILE}" "${NOREPO}/Makefile"
: > "${CALL_LOG}"
OUT="$(cd "${NOREPO}" && GIT_CEILING_DIRECTORIES="${SCRATCH}" make deploy 2>&1)"
RC=$?
if [ "${RC}" -ne 0 ] && grep -q "cannot read the git status" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
  ok "deploy: unreadable git status is refused"
else bad "deploy: no repo rc=${RC} out=${OUT}"; fi

# inside a repository, a `git status` that itself fails is refused too (the
# repository is readable, so the earlier checks pass and only this one trips)
for target in deploy deploy-backend deploy-frontend; do
  reset_repo
  : > "${CALL_LOG}"
  OUT="$(cd "${REPO}" && STUB_GIT_STATUS_FAIL=1 make "${target}" 2>&1)"
  RC=$?
  if [ "${RC}" -ne 0 ] && grep -q "cannot read the git status" <<< "${OUT}" && [ ! -s "${CALL_LOG}" ]; then
    ok "${target}: failing git status is refused, nothing pulled"
  else bad "${target}: failing git status rc=${RC} calls=$(cat "${CALL_LOG}") out=${OUT}"; fi
done

# a routine deploy recreates only what changed: the full deploy runs a plain
# `up -d` (no --force-recreate, no service list, so unchanged datastores keep
# running), while the one-service targets still force-recreate their service
reset_repo
run_make deploy
UP_LINE="$(grep -E '^docker compose .* up ' "${CALL_LOG}")"
if [ "${RC}" -eq 0 ] && [ "$(grep -cE '^docker compose .* up ' "${CALL_LOG}")" -eq 1 ] \
  && [[ "${UP_LINE}" == *" up -d" ]] && [[ "${UP_LINE}" != *--force-recreate* ]]; then
  ok "deploy: up -d without --force-recreate and without a service list"
else bad "deploy: up line rc=${RC} line=${UP_LINE}"; fi
for target_service in deploy-backend:backend deploy-frontend:frontend; do
  reset_repo
  run_make "${target_service%%:*}"
  UP_LINE="$(grep -E '^docker compose .* up ' "${CALL_LOG}")"
  if [ "${RC}" -eq 0 ] && [[ "${UP_LINE}" == *" up -d --no-deps --force-recreate ${target_service##*:}" ]]; then
    ok "${target_service%%:*}: up -d --no-deps --force-recreate ${target_service##*:}"
  else bad "${target_service%%:*}: up line rc=${RC} line=${UP_LINE}"; fi
done

# the Makefile must not stash at all
if ! grep -n "git stash" "${MAKEFILE}" | grep -v '^[0-9]*:#' | grep -q .; then
  ok "Makefile: no git stash command remains"
else bad "Makefile still contains git stash"; fi

# the scratch cleanup removes only a directory made from its template
# (scripts/test-scratch-safety.test.sh covers the failed mktemp itself)
CLEAN="${SCRATCH}/cleanup"
mkdir -p "${CLEAN}/cwd-decoy" "${CLEAN}/rel/telerithm-deploy-test.rel" "${CLEAN}/telerithm-deploy-test.own"
for d in "${CLEAN}/cwd-decoy" "${CLEAN}/rel/telerithm-deploy-test.rel" "${CLEAN}/telerithm-deploy-test.own"; do echo keep > "${d}/canary"; done
remove_scratch "${CLEAN}/cwd-decoy"
( cd "${CLEAN}/rel" && remove_scratch "telerithm-deploy-test.rel" )
if [ -f "${CLEAN}/cwd-decoy/canary" ] && [ -f "${CLEAN}/rel/telerithm-deploy-test.rel/canary" ]; then
  ok "scratch cleanup: a directory with another name, or a relative path, is left alone"
else bad "scratch cleanup removed a directory that is not its own: $(find "${CLEAN}")"; fi
remove_scratch "${CLEAN}/telerithm-deploy-test.own"
if [ ! -e "${CLEAN}/telerithm-deploy-test.own" ]; then
  ok "scratch cleanup: a directory made from the template is removed"
else bad "scratch cleanup left its own directory: $(find "${CLEAN}")"; fi

echo
echo "passed: ${PASS}, failed: ${FAIL}"
[ "${FAIL}" -eq 0 ]
