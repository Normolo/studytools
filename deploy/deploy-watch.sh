#!/usr/bin/env bash
#
# Asks for a deploy when main moves on GitHub.
#
# Started once a minute by studytools-watch.timer, as the user who owns the
# checkout: that user holds the read-only deploy key, and is not root. It
# cannot deploy anything. All it can do is leave a one-line request,
# `main <commit>`, for the root runner (deploy-runner.sh), which checks the
# request and runs deploy.sh.
#
# One request to GitHub per check: `git ls-remote origin refs/heads/main`.
# Only main of the checkout's own origin is ever read, so a fork, a pull
# request or another branch can never be what gets deployed from here.
#
# EACH COMMIT IS ASKED FOR ONCE. What was last asked for is kept in `asked`.
# A deploy that failed is not asked for again every minute: it waits for the
# next commit. (To try the same commit again: sudo ./deploy.sh.)
#
# WHEN GITHUB CANNOT BE REACHED the next try comes sooner than the timer's
# minute: 15 s later, then 30 s, then once a minute again until one gets
# through. The journal says why each one failed (journalctl -u
# studytools-watch). A refusal -- the key rejected, the repository gone -- is
# not retried early: asking again 15 s later would get the same answer.
#
# State, in $DIR (the watcher's own directory):
#   request     the request, until the runner takes it
#   asked       `main <commit>`: the last commit a deploy was asked for
#   failures    how many checks in a row have failed
#   last-check  when the last check was and how it went
#
# Lines start with a syslog level (<4> warning, <5> notice): the unit keeps
# notices and worse, so a minute in which nothing happened logs nothing.
#
# Installed by deploy.sh as /usr/local/lib/studytools/deploy-watch.sh, with
# DEPLOY_REPO (the checkout) in /etc/studytools/deploy.env. The body is a
# function called on the last line, so a deploy that replaces this file
# cannot break a check that is under way.

set -u

REPO="${DEPLOY_REPO:-}"
DIR="${WATCH_STATE_DIR:-/var/lib/studytools-watch}"
BRANCH=main
# Seconds before the 2nd and 3rd try of an outage. After those, the timer.
RETRY_1="${WATCH_RETRY_1:-15}"
RETRY_2="${WATCH_RETRY_2:-30}"

REQ="$DIR/request"
ASKED="$DIR/asked"
FAILS="$DIR/failures"
LAST="$DIR/last-check"

REASON=""
RETRYABLE=1
SHA=""

log() { printf '<%s>deploy-watch: %s\n' "$1" "$2"; }

put() { # put <file> <line> -- written whole or not at all
  printf '%s\n' "$2" > "$1.tmp" && mv -f "$1.tmp" "$1"
}

# One look at origin. 0 with SHA set; otherwise 1 with REASON, and RETRYABLE
# saying whether trying again soon could give a different answer.
check() {
  local out err rc
  err="$(mktemp)" || { REASON="mktemp failed"; RETRYABLE=0; return 1; }
  out="$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=10' \
         timeout 20 git -C "$REPO" ls-remote origin "refs/heads/$BRANCH" 2>"$err")"
  rc=$?
  local msg
  msg="$(tr -d '\r' < "$err" | grep -v '^$' | tr '\n' ' ' | cut -c1-400)"
  rm -f "$err"
  if [ "$rc" -eq 0 ]; then
    if [[ "$out" =~ ^([0-9a-f]{40})[[:space:]]+refs/heads/$BRANCH$ ]]; then
      SHA="${BASH_REMATCH[1]}"
      return 0
    fi
    REASON="origin answered, but has no $BRANCH branch"
    RETRYABLE=0
    return 1
  fi
  RETRYABLE=1
  case "$msg" in
    *"Could not resolve host"*|*"Temporary failure in name resolution"*|*"Name or service not known"*)
      REASON="DNS: the name of origin's host could not be resolved" ;;
    *"Network is unreachable"*|*"No route to host"*)
      REASON="no route to GitHub (network down?)" ;;
    *"timed out"*|*"Connection timed out"*)
      REASON="the connection to GitHub timed out" ;;
    *"Connection refused"*|*"Connection reset"*|*"Connection closed"*|*"kex_exchange_identification"*)
      REASON="GitHub closed or refused the connection" ;;
    *"Permission denied"*)
      REASON="GitHub refused the deploy key (Permission denied)"; RETRYABLE=0 ;;
    *"Repository not found"*|*"not found"*)
      REASON="GitHub says the repository is not there, or this key may not read it"; RETRYABLE=0 ;;
    *"Host key verification failed"*)
      REASON="github.com's SSH host key is not trusted by $(id -un)"; RETRYABLE=0 ;;
    *"dubious ownership"*|*"not a git repository"*)
      REASON="$REPO is not a checkout $(id -un) may use"; RETRYABLE=0 ;;
    *)
      if [ "$rc" -eq 124 ]; then
        REASON="no answer from GitHub within 20 s"
      else
        REASON="git ls-remote failed (exit $rc): ${msg:-no message}"
      fi ;;
  esac
  return 1
}

watch() {
  if [ -z "$REPO" ] || [ ! -e "$REPO/.git" ]; then
    log 3 "no checkout at DEPLOY_REPO='$REPO' (see /etc/studytools/deploy.env)"
    exit 1
  fi
  mkdir -p "$DIR" || { log 3 "cannot use $DIR"; exit 1; }

  local fails delay want
  fails="$(cat "$FAILS" 2>/dev/null)"
  [[ "$fails" =~ ^[0-9]{1,9}$ ]] || fails=0

  while :; do
    if check; then
      if [ "$fails" -gt 0 ]; then
        log 5 "GitHub answers again, after $fails failed check(s)"
      fi
      rm -f "$FAILS"
      break
    fi
    fails=$((fails + 1))
    put "$FAILS" "$fails"
    put "$LAST" "$(date -u +%Y-%m-%dT%H:%M:%SZ) failed: $REASON"
    delay=0
    if [ "$RETRYABLE" -eq 1 ]; then
      case "$fails" in
        1) delay="$RETRY_1" ;;
        2) delay="$RETRY_2" ;;
      esac
    fi
    if [ "$delay" -gt 0 ]; then
      log 4 "check $fails failed: $REASON. Trying again in $delay s"
      sleep "$delay"
    else
      log 4 "check $fails failed: $REASON. Trying again at the next minute"
      exit 0
    fi
  done

  put "$LAST" "$(date -u +%Y-%m-%dT%H:%M:%SZ) ok: $BRANCH is at $SHA"
  want="$BRANCH $SHA"
  [ "$(cat "$ASKED" 2>/dev/null)" != "$want" ] || exit 0

  if [ -e "$REQ" ]; then
    log 4 "the last request was never taken: is the runner on? (sudo systemctl enable --now studytools-deploy.path)"
  fi
  # The request first, then the record: stopped between the two, the commit
  # is asked for twice (harmless) rather than never.
  if ! put "$REQ" "$want"; then
    log 3 "could not write the request to $REQ"
    exit 1
  fi
  put "$ASKED" "$want"
  log 5 "$BRANCH is at ${SHA:0:12}: asked for a deploy"
}

watch "$@"; exit $?
