#!/usr/bin/env bash
#
# Runs a deploy the watcher asked for.
#
# Started by studytools-deploy.service (root), which studytools-deploy.path starts
# the moment a request file appears. The watcher that writes the request is
# unprivileged and this is root, so:
#
# THE REQUEST IS UNTRUSTED. It is read once, one line of at most 64 bytes,
# from a regular file only, and deleted before anything else happens. It must
# be exactly one of two shapes:
#
#   main <id>       -> deploy.sh
#   pr <N> <id>     -> deploy.sh pr N
#
# <id> is 1-40 letters and digits (the commit that was seen), N is 1-6 digits.
# Anything else is recorded as refused and nothing runs. Nothing from the
# request reaches a command line except those validated digits, and what was
# in a refused request is never printed: it is not ours to repeat.
#
# What happened goes to $OUT (root's, readable by everyone):
#   status.json     the current or last run: state, what, commit, started,
#                   finished, exit, and the commit the checkout ended on
#   current.log     the deploy's output as it arrives (also in the journal:
#                   journalctl -u studytools-deploy)
#   history.jsonl   one line per finished run, the last 20
#
# GitHub hears about each deploy through github-deployment.sh (next to this
# file), when /etc/studytools/github.env holds a token: the repository's
# Environments box then shows what is live here. Optional, and nothing it
# does can change how a deploy goes.
#
# Installed by deploy.sh as /usr/local/lib/studytools/deploy-runner.sh, with
# DEPLOY_REPO (the checkout) in /etc/studytools/deploy.env. The whole body is a
# function called on the last line, so bash has read all of it before a
# deploy that replaces this very file gets to run.

set -u

REQ="${DEPLOY_REQUEST:-/var/lib/studytools-watch/request}"
OUT="${DEPLOY_STATE_DIR:-/var/lib/studytools-deploy}"
REPO="${DEPLOY_REPO:-}"
HISTORY_KEEP=20
REPORTER="${GITHUB_REPORTER:-$(dirname "$0")/github-deployment.sh}"

# report <args...>: github-deployment.sh, if installed. Its stdout is the
# answer (a deployment id, or the final state); its warnings go to the journal.
report() {
  [ -x "$REPORTER" ] || return 0
  DEPLOY_REPO="$REPO" timeout 60 "$REPORTER" "$@" 2>&1 >"$OUT/.report" | sed 's/^/  /' >&2
  cat "$OUT/.report" 2>/dev/null; rm -f "$OUT/.report"
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Every value written here is a fixed word chosen below, a timestamp from
# date, or validated letters and digits, so printf cannot produce broken JSON.
write_status() { # state what pr commit started finished exit head reason
  local pr="${3:-null}" finished="null" code="null"
  [ -z "$6" ] || finished="\"$6\""
  [ -z "$7" ] || code="$7"
  printf '{"state":"%s","what":"%s","pr":%s,"commit":"%s","started":"%s","finished":%s,"exit":%s,"head":"%s","reason":"%s"}\n' \
    "$1" "$2" "$pr" "$4" "$5" "$finished" "$code" "$8" "$9" > "$OUT/status.json.tmp" \
    && chmod 0644 "$OUT/status.json.tmp" && mv -f "$OUT/status.json.tmp" "$OUT/status.json"
}

finish() { # state what pr commit started exit head reason
  write_status "$1" "$2" "$3" "$4" "$5" "$(now)" "$6" "$7" "$8"
  cat "$OUT/status.json" >> "$OUT/history.jsonl"
  tail -n "$HISTORY_KEEP" "$OUT/history.jsonl" > "$OUT/history.jsonl.tmp" \
    && chmod 0644 "$OUT/history.jsonl.tmp" && mv -f "$OUT/history.jsonl.tmp" "$OUT/history.jsonl"
}

# The commit the checkout is on, asked as its owner: git is never run as root
# inside a repository someone else owns.
checkout_head() {
  local owner home h
  owner="$(stat -c %U "$REPO/.git" 2>/dev/null)" || return 0
  home="$(getent passwd "$owner" | cut -d: -f6)"
  if [ "$(id -u)" -eq 0 ] && [ "$owner" != root ]; then
    h="$(runuser -u "$owner" -- env HOME="$home" git -C "$REPO" rev-parse HEAD 2>/dev/null)"
  else
    h="$(git -C "$REPO" rev-parse HEAD 2>/dev/null)"
  fi
  [[ "$h" =~ ^[0-9a-f]{40}$ ]] && printf '%s' "$h"
}

run() {
  # Withdrawn between the trigger and now: nothing to do.
  [ -e "$REQ" ] || [ -L "$REQ" ] || exit 0

  install -d -m 0755 "$OUT"
  local line="" started
  started="$(now)"
  if [ -f "$REQ" ] && [ ! -L "$REQ" ]; then
    line="$(timeout 5 head -c 64 -- "$REQ" 2>/dev/null | head -n 1 | tr -d '\0')"
  fi
  # Deleted first, whatever it was. While it exists the path unit would start
  # this again, so a request that cannot be removed must fail loudly.
  rm -f -- "$REQ" 2>/dev/null || rm -rf --one-file-system -- "$REQ" 2>/dev/null
  if [ -e "$REQ" ] || [ -L "$REQ" ]; then
    echo "<3>deploy-runner: cannot remove the request at $REQ; nothing was run" >&2
    finish refused "" null "" "$started" 2 "" "request could not be removed"
    exit 1
  fi

  local what="" pr="null" id="" args=()
  local re_main='^main ([A-Za-z0-9]{1,40})$'
  local re_pr='^pr ([0-9]{1,6}) ([A-Za-z0-9]{1,40})$'
  if [[ "$line" =~ $re_main ]]; then
    what=main; id="${BASH_REMATCH[1]}"
  elif [[ "$line" =~ $re_pr ]]; then
    pr="$((10#${BASH_REMATCH[1]}))"; id="${BASH_REMATCH[2]}"
    if [ "$pr" -ge 1 ]; then what="pr $pr"; args=(pr "$pr"); else pr="null"; id=""; fi
  fi

  if [ -z "$what" ]; then
    echo "<4>deploy-runner: refused a malformed request; nothing was run" >&2
    finish refused "" null "" "$started" 2 "" "malformed request"
    exit 0
  fi
  if [ -z "$REPO" ] || [ ! -x "$REPO/deploy.sh" ]; then
    echo "<3>deploy-runner: no deploy.sh at DEPLOY_REPO='$REPO' (see /etc/studytools/deploy.env); nothing was run" >&2
    finish failed "$what" "$pr" "$id" "$started" 2 "" "no deploy.sh at DEPLOY_REPO"
    exit 1
  fi

  write_status running "$what" "$pr" "$id" "$started" "" "" "" ""
  local gh_id
  gh_id="$(report start "$id" "$what")"
  {
    echo "== $started deploy of $what asked for by the watcher (commit $id)"
    echo "== runs: $REPO/deploy.sh ${args[*]+"${args[*]}"}"
    echo
  } > "$OUT/current.log"
  chmod 0644 "$OUT/current.log"

  # tee: the log file grows as the deploy runs, and the journal keeps a copy.
  local rc state
  DEPLOY_VIA_RUNNER=1 "$REPO/deploy.sh" "${args[@]+"${args[@]}"}" < /dev/null 2>&1 | tee -a "$OUT/current.log"
  rc="${PIPESTATUS[0]}"

  if [ "$rc" -eq 0 ]; then state=succeeded; else state=failed; fi
  echo "== $(now) finished: $state, exit $rc" >> "$OUT/current.log"
  local head gh_state
  head="$(checkout_head)"
  if [ -n "$gh_id" ]; then
    gh_state="$(report finish "$gh_id" "$rc" "${head:-$id}")"
    [ -z "$gh_state" ] || echo "== reported to GitHub as deployment $gh_id: $gh_state" >> "$OUT/current.log"
  fi
  finish "$state" "$what" "$pr" "$id" "$started" "$rc" "$head" ""
  if [ "$rc" -eq 0 ]; then
    echo "deploy-runner: $what $state (commit $id)"
  else
    echo "<3>deploy-runner: $what FAILED with exit $rc (commit $id): $OUT/current.log" >&2
  fi
  # The unit fails when the deploy does, so `systemctl --failed` shows it.
  exit "$rc"
}

run "$@"; exit $?
