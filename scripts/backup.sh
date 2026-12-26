#!/usr/bin/env bash
set -euo pipefail
# The dumps hold user data: nothing this run creates is readable by anyone but
# its owner (see Permissions below).
umask 077

# Telerithm Backup Script
#
# Usage: ./scripts/backup.sh [backup_dir]
# Cron:  0 2 * * * /path/to/telerithm/scripts/backup.sh /backups/telerithm
#
# Backs up the stack DEPLOYMENT.md deploys: docker-compose.traefik.yml in the
# repository root, with .env.production when that file exists. It exits non-zero
# before writing anything when the compose file is missing or the postgres and
# clickhouse services of that stack are not running, so a cron job cannot report
# success for a stack that is not the one in production.
#
# Retention: after a successful backup it keeps the newest 10 backups and removes
# those older than 10 days, but only directories named YYYYMMDD_HHMMSS that hold
# both dumps (the ones this script writes). A real directory with such a name
# that lacks one of the dumps (a run killed before its cleanup) goes once its
# mtime is more than 2 whole days old (find -mtime +2: at least 3 days), only
# if the running user can search and read it (an unsearchable one, mode 444
# say, can be neither verified nor emptied by rm: left alone on every
# platform) and only if everything in it is a regular file this script writes:
# postgres.sql.gz, clickhouse_logs.native.gz and their .partial names (one
# foreign file, a subdirectory or a symlink keeps the whole directory). A
# younger one stays. Anything else (other names, files, symlinks, such a
# directory with other content) is left alone too, counted in one note; the
# run's own directory is never removed. An old backup or stale incomplete
# directory rm cannot remove gets a WARNING on stderr naming the path; the
# loop goes on, the off-host hook still runs, and the run exits 2 after the
# hook block with an ERROR line (the new backup is complete and kept): silent
# housekeeping failure fills the disk unnoticed. An old backup rm could only
# partly remove (dumps gone, a locked subdirectory left) is no longer complete
# and holds a subdirectory, so it is left alone from then on: the failing run
# exits 2, later runs exit 0 and count it in the note until removed by hand.
# An old backup rm cannot remove at all stays complete, so later runs keep
# warning and exiting 2 again until it is removed.
#
# Exit codes: 0 success; 1 any other failure (checks before the dumps, a failed
# dump, a failed off-host hook, any other command that fails, whatever its own
# exit status); 2 only the retention step could not remove old backups. When
# the hook fails as well, 1 wins (the off-host copy is missing, which is the
# worse state); the retention ERROR line is printed before the hook runs, so it
# shows in that case too.
#
# Output (in <backup_dir>/<timestamp>/):
#   postgres.sql.gz            pg_dump, restore with psql (DEPLOYMENT.md, Backup)
#   clickhouse_logs.native.gz  logs table in Native format, restore with
#                              INSERT INTO logs FORMAT Native (gunzip first)
#
# Permissions: the script runs with umask 077, so the directories it creates are
# 0700 and the dumps 0600 whatever the caller's umask. An existing backup
# directory keeps its mode, as do backups written earlier (DEPLOYMENT.md,
# Backup). The off-host hook inherits the umask.
#
# Environment:
#   BACKUP_COMPOSE_FILE   compose file of the stack to back up
#                         (default: <repo root>/docker-compose.traefik.yml)
#   BACKUP_ENV_FILE       env file passed to compose
#                         (default: <repo root>/.env.production, skipped if absent)
#   BACKUP_OFFHOST_HOOK   optional path of an executable that copies the finished
#                         backup off this host. It is called with the backup
#                         directory as its only argument (a relative path is
#                         taken from where this script is started). Unset or empty means
#                         the backup stays local. The dumps hold source API keys
#                         in clear text: encrypt them in the hook before they
#                         leave the host. A hook that fails makes this script
#                         exit 1; the local backup is kept.

# Every `cd` below is prefixed with an empty CDPATH: an exported CDPATH would
# otherwise resolve a relative directory against it (and print it), so the
# paths could differ from the ones the caller named.
SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname "${BASH_SOURCE[0]}")" >/dev/null && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "${SCRIPT_DIR}/.." >/dev/null && pwd)"

COMPOSE_FILE="${BACKUP_COMPOSE_FILE:-${REPO_ROOT}/docker-compose.traefik.yml}"
ENV_FILE="${BACKUP_ENV_FILE:-${REPO_ROOT}/.env.production}"
OFFHOST_HOOK="${BACKUP_OFFHOST_HOOK:-}"

fail() {
  echo "[backup] ERROR: $*" >&2
  exit 1
}
# Any other command that stops the script under `set -e` exits 1 as well, not
# with its own status: 2 means only that retention failed (see Exit codes), and
# a command's own 2 (or 137 after a kill) must not read as that. The trap
# covers top-level commands only (no errtrace): code added inside a function or
# a subshell must map its own failure with `|| fail`.
trap 'echo "[backup] ERROR: command failed with exit $? (line ${LINENO})" >&2; exit 1' ERR

[ -f "${COMPOSE_FILE}" ] || fail "compose file not found: ${COMPOSE_FILE}"
if [ -n "${OFFHOST_HOOK}" ]; then
  if [ ! -f "${OFFHOST_HOOK}" ] || [ ! -x "${OFFHOST_HOOK}" ]; then
    fail "BACKUP_OFFHOST_HOOK is not an executable file: ${OFFHOST_HOOK}"
  fi
  # Made absolute here, before this script changes directory for the retention
  # step, so a relative path resolves against where the script was started.
  OFFHOST_HOOK="$(CDPATH='' cd -- "$(dirname "${OFFHOST_HOOK}")" >/dev/null && pwd)/$(basename "${OFFHOST_HOOK}")"
fi

COMPOSE=(docker compose -f "${COMPOSE_FILE}")
if [ -f "${ENV_FILE}" ]; then
  COMPOSE+=(--env-file "${ENV_FILE}")
fi

# Both datastores of the stack must be running; a stack that is down, or a
# different stack than the one in COMPOSE_FILE, has no such containers.
RUNNING="$("${COMPOSE[@]}" ps --status running --services)" \
  || fail "docker compose could not list the services of ${COMPOSE_FILE}"
for service in postgres clickhouse; do
  grep -qx "${service}" <<< "${RUNNING}" \
    || fail "service '${service}' is not running in ${COMPOSE_FILE}; start the production stack first"
done

BACKUP_DIR="${1:-./backups}"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
mkdir -p "${BACKUP_DIR}"
BACKUP_DIR="$(CDPATH='' cd -- "${BACKUP_DIR}" >/dev/null && pwd)"
BACKUP_PATH="${BACKUP_DIR}/${TIMESTAMP}"
# No -p: the timestamp has one-second resolution, and a run that reused the
# directory of another run could delete that run's finished backup when it
# cleans up after its own failure.
# The collision message is for a path that exists; any other mkdir failure
# (read-only parent, no space) shows mkdir's own error instead.
if [ -e "${BACKUP_PATH}" ]; then
  fail "backup directory already exists (another run in the same second?): ${BACKUP_PATH}"
fi
mkdir "${BACKUP_PATH}" || fail "could not create the backup directory: ${BACKUP_PATH}"

# A run that dies before both dumps are complete removes its own directory, so
# a half-written backup neither looks like a backup nor counts toward the
# retention below.
DUMPS_COMPLETE=0
cleanup_incomplete() {
  if [ "${DUMPS_COMPLETE}" -eq 0 ]; then
    rm -rf "${BACKUP_PATH}"
  fi
}
trap cleanup_incomplete EXIT

echo "[backup] Starting backup at ${TIMESTAMP} (stack: ${COMPOSE_FILE})"

# Each dump is written under a .partial name and renamed once the whole
# pipeline succeeded, so a failed dump never leaves a file that looks complete.

# PostgreSQL backup
echo "[backup] Dumping PostgreSQL..."
"${COMPOSE[@]}" exec -T postgres pg_dump -U telerithm telerithm \
  | gzip > "${BACKUP_PATH}/postgres.sql.gz.partial" \
  || fail "PostgreSQL dump failed; the incomplete backup directory is removed"
mv "${BACKUP_PATH}/postgres.sql.gz.partial" "${BACKUP_PATH}/postgres.sql.gz" \
  || fail "could not rename the PostgreSQL dump; the incomplete backup directory is removed"
echo "[backup] PostgreSQL dump complete"

# ClickHouse backup (Native format, the format DEPLOYMENT.md restores from)
echo "[backup] Dumping ClickHouse logs table..."
"${COMPOSE[@]}" exec -T clickhouse clickhouse-client \
  --query "SELECT * FROM logs FORMAT Native" \
  | gzip > "${BACKUP_PATH}/clickhouse_logs.native.gz.partial" \
  || fail "ClickHouse dump failed; the incomplete backup directory is removed"
mv "${BACKUP_PATH}/clickhouse_logs.native.gz.partial" "${BACKUP_PATH}/clickhouse_logs.native.gz" \
  || fail "could not rename the ClickHouse dump; the incomplete backup directory is removed"
echo "[backup] ClickHouse dump complete"
DUMPS_COMPLETE=1

# Retention: keep the newest 10 backups and drop those older than 10 days.
# Only entries this script wrote are candidates: a real directory (not a
# symlink) named YYYYMMDD_HHMMSS that holds both finished dumps. Everything
# else in the backup directory (other applications' directories, files,
# symlinks, a timestamp-named directory without both dumps) is left alone and
# only counted in one note, so pointing the script at a shared directory such
# as /backups instead of /backups/telerithm cannot delete anything unrelated.
# The one exception is a stale incomplete directory: a real directory (not a
# symlink) named YYYYMMDD_HHMMSS, not the one this run wrote, that lacks one of
# the two dumps, whose modification time is more than 2 whole days old, that
# the running user can search and read, and that holds nothing but regular
# files a killed run of this script can leave (see only_killed_run_files). A
# run killed before its cleanup trap could run leaves such a directory, and
# nothing else would ever remove it. A directory whose entries cannot be
# listed (mode 444: readable, not searchable) is never classified stale: it
# cannot be verified, and rm -rf could not empty it either, so it is left
# alone on every platform instead of failing the run every night (under GNU
# find its listing even comes back empty, which without this check reads as
# "only what a killed run left"). A younger incomplete directory is left
# alone, because another run may still be writing it, and so is one with any
# other content, because it is then not only what this script wrote.
# "Newest" is decided by the timestamp in the name; the age rule uses the
# directory's modification time. The backup written by this run is never
# removed.
CDPATH='' cd -- "${BACKUP_DIR}" >/dev/null
# Explicit digit class, not [0-9]: under glibc with a UTF-8 locale a range can
# match other digits (fullwidth ones, for example), so a foreign directory with
# such a name would count as a backup.
TIMESTAMP_RE='^[0123456789]{8}_[0123456789]{6}$'
# only_killed_run_files <dir>: true when every entry in <dir> (at any depth) is
# a regular file (not a symlink, not a directory) with one of the four names a
# killed run of this script can leave: postgres.sql.gz and
# clickhouse_logs.native.gz (the finished dumps) and the same two names with
# .partial appended (a dump still being written, see the pipelines above). An
# empty directory counts. Fail closed: a directory find cannot read entirely is
# refused as well. Callers gate on [ -x ] && [ -r ] first so a directory the
# running user cannot search or read never reaches find here at all; the -print
# -quit inside would otherwise succeed with an empty listing under GNU find on
# an unsearchable directory (mode 444), reading as "only what a killed run
# left" for a directory that cannot be inspected and that rm -rf cannot empty.
only_killed_run_files() {
  local found
  found="$(find "$1" -mindepth 1 \( ! -type f -o ! \( \
    -name postgres.sql.gz -o -name postgres.sql.gz.partial \
    -o -name clickhouse_logs.native.gz -o -name clickhouse_logs.native.gz.partial \
    \) \) -print -quit 2>/dev/null)" || return 1
  [ -z "${found}" ]
}
RETAINABLE=()
STALE_INCOMPLETE=()
LEFT_ALONE=0
RETENTION_FAILED=0
# The three globs cover every name (plain, one dot, two dots) without matching
# . or ..; a glob that matches nothing stays literal and is skipped below.
for entry in "${BACKUP_DIR}"/* "${BACKUP_DIR}"/.[!.]* "${BACKUP_DIR}"/..?*; do
  if [ ! -e "${entry}" ] && [ ! -L "${entry}" ]; then
    continue
  fi
  entry_name="${entry##*/}"
  if [[ "${entry_name}" =~ ${TIMESTAMP_RE} ]] \
    && [ -d "${entry}" ] && [ ! -L "${entry}" ] \
    && [ -f "${entry}/postgres.sql.gz" ] \
    && [ -f "${entry}/clickhouse_logs.native.gz" ]; then
    RETAINABLE+=("${entry_name}")
  elif [[ "${entry_name}" =~ ${TIMESTAMP_RE} ]] \
    && [ -d "${entry}" ] && [ ! -L "${entry}" ] \
    && [ "${entry_name}" != "${TIMESTAMP}" ] \
    && [ -n "$(find "${entry}" -maxdepth 0 -mtime +2 2>/dev/null)" ] \
    && [ -x "${entry}" ] && [ -r "${entry}" ] \
    && only_killed_run_files "${entry}"; then
    # Not a complete backup (the test above failed on the dumps), not this
    # run's directory, older than 2 whole days, searchable and readable (the
    # -x/-r tests: a directory the running user cannot search or read cannot be
    # verified and rm -rf could not empty it either, so it goes the left-alone
    # path here on every platform instead of STALE_INCOMPLETE below), and
    # holding only what a killed run leaves: stale.
    STALE_INCOMPLETE+=("${entry_name}")
  else
    LEFT_ALONE=$((LEFT_ALONE + 1))
  fi
done
if [ "${LEFT_ALONE}" -gt 0 ]; then
  NOUN=entries
  if [ "${LEFT_ALONE}" -eq 1 ]; then
    NOUN=entry
  fi
  echo "[backup] Retention left ${LEFT_ALONE} ${NOUN} in ${BACKUP_DIR} alone (not a complete YYYYMMDD_HHMMSS backup directory written by this script)" >&2
fi
if [ "${#RETAINABLE[@]}" -gt 0 ]; then
  RANK=0
  # Newest name first; every name here matched TIMESTAMP_RE, so it holds no
  # newline and no character that could be read as an option or a path.
  while IFS= read -r entry_name; do
    RANK=$((RANK + 1))
    if [ "${entry_name}" = "${TIMESTAMP}" ]; then
      continue
    fi
    entry="${BACKUP_DIR}/${entry_name}"
    if [ "${RANK}" -gt 10 ] || [ -n "$(find "${entry}" -maxdepth 0 -mtime +10 2>/dev/null)" ]; then
      if ! rm -rf -- "${entry}"; then
        echo "[backup] WARNING: could not remove the old backup ${entry}" >&2
        RETENTION_FAILED=$((RETENTION_FAILED + 1))
      fi
    fi
  done < <(printf '%s\n' "${RETAINABLE[@]}" | LC_ALL=C sort -r)
fi
if [ "${#STALE_INCOMPLETE[@]}" -gt 0 ]; then
  # Every name here matched TIMESTAMP_RE, so it holds no newline and no
  # character that could be read as an option or a path.
  for entry_name in "${STALE_INCOMPLETE[@]}"; do
    entry="${BACKUP_DIR}/${entry_name}"
    if rm -rf -- "${entry}"; then
      echo "[backup] Removed the stale incomplete backup directory ${entry}"
    else
      echo "[backup] WARNING: could not remove the stale incomplete backup directory ${entry}" >&2
      RETENTION_FAILED=$((RETENTION_FAILED + 1))
    fi
  done
fi
# Reported now, acted on (exit 2) after the off-host hook, so the hook still
# gets the good backup. The EXIT trap keeps it: the dumps are complete.
if [ "${RETENTION_FAILED}" -gt 0 ]; then
  echo "[backup] ERROR: retention could not remove ${RETENTION_FAILED} old backup(s); the backup is complete" >&2
fi

echo "[backup] Backup complete: ${BACKUP_PATH}"
ls -lh "${BACKUP_PATH}"

if [ -n "${OFFHOST_HOOK}" ]; then
  echo "[backup] Running off-host hook: ${OFFHOST_HOOK}"
  "${OFFHOST_HOOK}" "${BACKUP_PATH}" \
    || fail "off-host hook failed; the local backup is kept at ${BACKUP_PATH}"
  echo "[backup] Off-host hook complete"
else
  echo "[backup] BACKUP_OFFHOST_HOOK not set: backup stays on this host only"
fi

if [ "${RETENTION_FAILED}" -gt 0 ]; then
  exit 2
fi
