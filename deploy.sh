#!/usr/bin/env bash
#
# Deploy this repository to the host it is checked out on. This script is the
# only way the app is updated, whether typed by hand or started by the watcher
# and runner it installs.
#
#   sudo ./deploy.sh          git pull, then deploy what changed. A checkout
#                             left on a tested PR goes back to main first, so
#                             this is also the rollback.
#   sudo ./deploy.sh pr 7     test PR #7 on the host before merging it: fetch
#                             its head, check it out detached, then run THAT
#                             commit's deploy.sh with no pull.
#        ./deploy.sh status   show what a deploy would change. Changes
#                             nothing and needs no root.
#
# Options are flags, anywhere on the line (never environment variables: sudo
# drops those):
#   --no-pull               deploy the checkout as it is
#
# WHAT GOES WHERE
#   /opt/studytools             the app (root's; the service only reads it) and
#                             deployed.json, which says what is deployed
#   /var/lib/studytools         data.json, data.json.bak, backups/ (the service's)
#   /etc/studytools             studytools.env (0600: the secrets), deploy.env (which
#                             checkout the runner and watcher use), and
#                             github.env if you add it (0600: the token that
#                             lets the runner report deploys to GitHub)
#   /usr/local/lib/studytools   deploy-runner.sh, deploy-watch.sh, github-deployment.sh
#   /var/lib/studytools-watch   the watcher's: the deploy request, and what it
#                             has already asked for
#   /var/lib/studytools-deploy  root's: deploy.log (the summary of every
#                             deploy, by hand or automatic), the runner's
#                             status.json, current.log and history.jsonl,
#                             and which PR is under test
#
# LEAST WORK
#   index.html, the icons, the manifest and README.md are read from disk
#   on every request: a change to them is a file copy and nothing else. server.js is
#   loaded once at startup, like the unit and the env file, so
#   only a change to one of those restarts the service. When nothing differs,
#   nothing happens.
#
# A FRESH HOST needs a clone (made by a normal user, never root) and
# `sudo ./deploy.sh`. That creates the service user, the directories, the
# units and an env file to fill in.
#
# The watcher and runner are installed and kept current by every deploy, and
# never switched on by one. "This host may deploy itself as root" is decided
# by a person, once:
#   sudo systemctl enable --now studytools-deploy.path
#   sudo systemctl enable --now studytools-watch.timer
#
# The whole script is functions, called from the last line: bash has read all
# of it before a pull that replaces this file gets to run.

set -u

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$REPO/deploy.sh"

UNIT=studytools.service
SVC_USER=studytools
MAIN_BRANCH=main

DEST=/opt/studytools
DATA=/var/lib/studytools
ETC=/etc/studytools
ENV_FILE="$ETC/studytools.env"
DEPLOY_ENV="$ETC/deploy.env"
LIB=/usr/local/lib/studytools
WATCH_DIR=/var/lib/studytools-watch
STATE=/var/lib/studytools-deploy
PR_MARK="$STATE/testing-pr"
UNIT_DIR=/etc/systemd/system
LOCK=/run/studytools-deploy.lock

# Everything the installed app is made of. A file missing from this list is
# not copied.
APP_FILES="server.js planner.js notebooks.js google.js sync.js webpush.js notify.js studycal.js mcp.js mcp-auth.js sw.js package.json marked.min.js index.html favicon.png apple-touch-icon.png icon-512.png manifest.webmanifest README.md"
# The ones node loads once at startup: keep in step with the require() lines
# at the top of server.js. A change to any of them restarts the service.
RESTART_FILES="server.js planner.js notebooks.js google.js sync.js webpush.js notify.js studycal.js mcp.js mcp-auth.js"

CONTROL_SCRIPTS="deploy-runner.sh deploy-watch.sh github-deployment.sh"
CONTROL_UNITS="studytools-deploy.path studytools-deploy.service studytools-watch.service studytools-watch.timer"

OWNER=""
OWNER_HOME=""
NO_PULL=0
SELF_SUM=""
SUMMARY=""
FAILED=0
CHANGED=0
APP_OK=1
RESTART_WHY=""
DIRS_MADE=""

# ---------------------------------------------------------------- helpers --

say()  { printf '%s\n' "$*"; }
step() { printf '  %s\n' "$*"; }
die()  { printf '%s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

differs() { # differs <src> <dst>
  [ -f "$2" ] || return 0
  ! cmp -s "$1" "$2"
}

# One line of the closing summary. A result starting "updated" or "FAILED"
# is what makes the run something other than "nothing changed".
note() { # note <part> <result>
  SUMMARY="$SUMMARY$(printf '  %-12s %s' "$1" "$2")"$'\n'
  case "$2" in
    FAILED*)  FAILED=1 ;;
    updated*) CHANGED=1 ;;
  esac
}

usage() {
  sed -n '3,18p' "$SELF" | sed 's/^# \{0,1\}//'
}

need_root() {
  [ "$(id -u)" -eq 0 ] || die "this needs root: sudo $SELF $*"
}

# ------------------------------------------- git, as the checkout's owner --

# git never runs as root here: that would leave root-owned objects in the
# owner's repository and trip git's safe.directory check. HOME too: runuser
# keeps root's, and git would then miss the owner's config.
find_owner() {
  [ -e "$REPO/.git" ] || die "$REPO is not a git checkout: clone the repository and run its deploy.sh."
  OWNER="$(stat -c %U "$REPO/.git")"
  OWNER_HOME="$(getent passwd "$OWNER" | cut -d: -f6)"
  [[ "$OWNER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "cannot tell who owns $REPO/.git (got '$OWNER')."
}

as_owner() {
  if [ "$(id -u)" -eq 0 ] && [ "$OWNER" != root ]; then
    runuser -u "$OWNER" -- env HOME="$OWNER_HOME" "$@"
  else
    "$@"
  fi
}

owner_git() { as_owner git -C "$REPO" "$@"; }

# What the checkout is on: a branch name, "pr <N>" when `deploy.sh pr N` put
# it there and it has not moved since, otherwise "detached".
checkout_ref() {
  local b n sha
  if b="$(owner_git symbolic-ref -q --short HEAD 2>/dev/null)"; then
    printf '%s\n' "$b"; return 0
  fi
  if [ -r "$PR_MARK" ] && read -r n sha < "$PR_MARK" \
     && [[ "$n" =~ ^[0-9]+$ ]] && [ "$sha" = "$(owner_git rev-parse HEAD 2>/dev/null)" ]; then
    printf 'pr %s\n' "$n"; return 0
  fi
  echo detached
}

pretty_ref() {
  case "$1" in
    pr\ *)    printf 'PR #%s' "${1#pr }" ;;
    detached) printf 'a detached commit' ;;
    *)        printf '%s' "$1" ;;
  esac
}

is_dirty() { [ -n "$(owner_git status --porcelain --untracked-files=no 2>/dev/null)" ]; }

# A tree with uncommitted edits is never switched or pulled under someone's
# feet.
clean_tree_or_die() {
  is_dirty || return 0
  echo "the checkout has uncommitted changes: commit, stash or discard them first. Nothing deployed." >&2
  owner_git status --short --untracked-files=no >&2
  echo "(to deploy the checkout exactly as it is: sudo $SELF --no-pull)" >&2
  exit 1
}

# One deploy at a time. A re-exec keeps descriptor 9, and with it the lock.
take_lock() {
  if ! { [ -e "/proc/$$/fd/9" ] && [ "/proc/$$/fd/9" -ef "$LOCK" ]; }; then
    exec 9>"$LOCK" || die "cannot open $LOCK"
  fi
  flock -n 9 || die "another deploy is running (lock: $LOCK). Nothing deployed."
}

reexec() { # reexec [action args...] -- the deploy.sh now on disk, with no pull
  exec "$SELF" --no-pull "$@"
}

# Deploy what is on origin, not whatever the checkout happened to have.
pull_main() {
  local ref before after
  ref="$(checkout_ref)"
  if [ "$ref" != "$MAIN_BRANCH" ]; then
    clean_tree_or_die
    say "checkout was on $(pretty_ref "$ref") ($(owner_git log -1 --format=%h)): switching back to $MAIN_BRANCH"
    owner_git checkout --quiet "$MAIN_BRANCH" || die "could not check out $MAIN_BRANCH. Nothing deployed."
    rm -f "$PR_MARK"
  fi
  clean_tree_or_die
  before="$(owner_git rev-parse HEAD)" || die "cannot read the checkout's HEAD. Nothing deployed."
  if ! owner_git fetch --quiet origin "$MAIN_BRANCH"; then
    echo "git fetch failed (offline, or the deploy key was refused?). Nothing deployed." >&2
    echo "To deploy this checkout as it is: sudo $SELF --no-pull" >&2
    exit 1
  fi
  # Look at the incoming deploy.sh before taking it. One that does not parse
  # would leave this host unable to deploy anything, the fix included.
  if [ -z "$(owner_git ls-tree FETCH_HEAD deploy.sh 2>/dev/null)" ] \
     || ! owner_git show FETCH_HEAD:deploy.sh 2>/dev/null | bash -n 2>/dev/null; then
    die "origin/$MAIN_BRANCH has no deploy.sh that parses (bash -n). Not pulled, nothing deployed: fix it with a new commit."
  fi
  if ! owner_git pull --ff-only --quiet origin "$MAIN_BRANCH"; then
    echo "git pull --ff-only failed (local commits on $MAIN_BRANCH?). Nothing deployed." >&2
    echo "To deploy this checkout as it is: sudo $SELF --no-pull" >&2
    exit 1
  fi
  after="$(owner_git rev-parse HEAD)"
  if [ "$before" != "$after" ]; then
    say "pulled $(owner_git rev-list --count "$before..$after" 2>/dev/null || echo new) commit(s), now at $(owner_git log -1 --format='%h %s')"
  else
    say "checkout up to date at $(owner_git log -1 --format='%h %s')"
  fi
  if [ "$(sha256sum < "$REPO/deploy.sh")" != "$SELF_SUM" ]; then
    say "deploy.sh itself changed: running the new one"
    reexec
  fi
}

# Test a pull request on the host before it is merged. The PR's own deploy.sh
# does the deploying, so a PR that changes this script is tested with it.
do_pr() {
  local n="${1:-}"
  [[ "$n" =~ ^[0-9]{1,6}$ ]] && [ "$((10#$n))" -ge 1 ] || die "usage: sudo $SELF pr <number>"
  n="$((10#$n))"
  clean_tree_or_die
  owner_git fetch --quiet origin "pull/$n/head" \
    || die "could not fetch PR #$n from origin. Nothing deployed."
  if [ -z "$(owner_git ls-tree FETCH_HEAD deploy.sh 2>/dev/null)" ] \
     || ! owner_git show FETCH_HEAD:deploy.sh 2>/dev/null | bash -n 2>/dev/null; then
    die "PR #$n has no deploy.sh that parses (bash -n). Nothing deployed, the checkout was left where it was."
  fi
  owner_git checkout --quiet --detach FETCH_HEAD \
    || die "could not check out PR #$n. Nothing deployed."
  install -d -m 0755 "$STATE"
  printf '%s %s\n' "$n" "$(owner_git rev-parse HEAD)" > "$PR_MARK"
  chmod 0644 "$PR_MARK"
  say "testing PR #$n at $(owner_git log -1 --format='%h %s')"
  reexec
}

# ------------------------------------------------- what a deploy would do --
# Each of these only looks. `status` prints them; the deploy acts on them.

app_changes() { # the app files that differ from the installed ones
  local f
  for f in $APP_FILES; do
    if differs "$REPO/$f" "$DEST/$f"; then printf '%s\n' "$f"; fi
  done
}

# The watcher's unit runs as the checkout's owner, so the units are rendered
# rather than copied.
render_unit() { sed "s|__CHECKOUT_OWNER__|$OWNER|g" "$REPO/systemd/$1"; }

control_changes() { # the runner / watcher pieces that differ from the installed ones
  local s u
  for s in $CONTROL_SCRIPTS; do
    if differs "$REPO/deploy/$s" "$LIB/$s"; then printf '%s\n' "$s"; fi
  done
  for u in $CONTROL_UNITS; do
    if ! render_unit "$u" | cmp -s - "$UNIT_DIR/$u" 2>/dev/null; then printf '%s\n' "$u"; fi
  done
  if [ "$(cat "$DEPLOY_ENV" 2>/dev/null)" != "DEPLOY_REPO=$REPO" ]; then echo deploy.env; fi
}

control_state() {
  local p t
  p="$(systemctl is-enabled studytools-deploy.path 2>/dev/null)" || true
  t="$(systemctl is-enabled studytools-watch.timer 2>/dev/null)" || true
  if [ "$p" = enabled ] && [ "$t" = enabled ]; then
    echo "automatic updates are ON"
  else
    echo "automatic updates are OFF: runner ${p:-not installed}, watcher ${t:-not installed}"
  fi
}

# The env file is read when the service starts, so a newer one needs a restart.
env_newer_than_service() {
  local started env
  [ -e "$ENV_FILE" ] || return 1
  started="$(systemctl show --timestamp=unix -p ActiveEnterTimestamp --value "$UNIT" 2>/dev/null)"
  started="${started#@}"
  [[ "$started" =~ ^[0-9]+$ ]] && [ "$started" -gt 0 ] || return 1
  env="$(stat -c %Y "$ENV_FILE" 2>/dev/null)" || return 1
  [ "$env" -gt "$started" ]
}

service_port() {
  local p=""
  [ -r "$ENV_FILE" ] && p="$(sed -n 's/^[[:space:]]*PORT=//p' "$ENV_FILE" | tail -n 1 | tr -d "\"'[:space:]")"
  [[ "$p" =~ ^[0-9]{1,5}$ ]] || p=8092
  printf '%s\n' "$p"
}

# One look at /healthz: true only for a 200 whose body says ok.
healthy() { # healthy <port>
  node -e '
    const req = require("http").get(process.argv[1], { timeout: 3000 }, res => {
      let body = "";
      res.on("data", d => { body += d; });
      res.on("end", () => {
        try { process.exit(res.statusCode === 200 && JSON.parse(body).ok === true ? 0 : 1); }
        catch { process.exit(1); }
      });
    });
    req.on("error", () => process.exit(1));
    req.on("timeout", () => { req.destroy(); process.exit(1); });
  ' "http://127.0.0.1:$1/healthz" 2>/dev/null
}

# ------------------------------------------------------------------ status --

do_status() {
  local head line remote list ref
  ref="$(checkout_ref)"
  say "checkout    $REPO, on $(pretty_ref "$ref") at $(owner_git log -1 --format='%h %s' 2>/dev/null || echo '(unreadable)')"
  if is_dirty; then
    say "            has uncommitted changes: a deploy refuses to pull or switch it (--no-pull deploys it as it is)"
  fi
  head="$(owner_git rev-parse HEAD 2>/dev/null)" || head=""
  if line="$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=10' \
             owner_git ls-remote origin "refs/heads/$MAIN_BRANCH" 2>/dev/null)" && [ -n "$line" ]; then
    remote="${line%%[[:space:]]*}"
    if [ "$remote" = "$head" ]; then
      say "origin      $MAIN_BRANCH is at this commit: nothing to pull"
    else
      say "origin      $MAIN_BRANCH is at ${remote:0:7}: a deploy pulls it first (the comparison below is of the checkout as it is now)"
    fi
  else
    say "origin      could not be reached"
  fi
  if [ -r "$DEST/deployed.json" ]; then
    say "deployed    $(node -e '
      const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const what = d.ref === "pr" ? "PR #" + d.pr : d.ref;
      console.log(what + " at " + String(d.commit).slice(0, 7) + " \"" + d.subject + "\", " + d.at
        + (d.ok ? "" : "  [THAT DEPLOY FAILED]") + (d.dirty ? "  [with uncommitted changes]" : ""));
    ' "$DEST/deployed.json" 2>/dev/null || echo "(unreadable $DEST/deployed.json)")"
  else
    say "deployed    nothing yet (no $DEST/deployed.json)"
  fi
  say "service     $(systemctl is-active "$UNIT" 2>/dev/null || true), $(systemctl is-enabled "$UNIT" 2>/dev/null || echo 'not installed')"
  say "updates     $(control_state)"
  if [ -r "$STATE/status.json" ]; then
    say "last run    $(cat "$STATE/status.json")"
  fi

  say ""
  say "a deploy of this checkout would:"
  have node || step "packages     install what is missing (nodejs)"
  getent passwd "$SVC_USER" >/dev/null || step "user/dirs    create the service user $SVC_USER"
  [ -d "$DEST" ] && [ -d "$DATA" ] && [ -d "$ETC" ] && [ -d "$LIB" ] && [ -d "$STATE" ] && [ -d "$WATCH_DIR" ] \
    || step "user/dirs    create the missing directories"
  [ -e "$ENV_FILE" ] || step "config       create $ENV_FILE from the example"
  list="$(app_changes | tr '\n' ' ')"
  local why=""
  if [ -n "$list" ]; then
    step "app          copy: $list"
    local f
    for f in $RESTART_FILES; do
      case " $list " in *" $f "*) why="${why:+$why, }$f changed" ;; esac
    done
  else
    step "app          unchanged"
  fi
  if differs "$REPO/systemd/$UNIT" "$UNIT_DIR/$UNIT"; then
    step "unit         install $UNIT"
    why="${why:+$why, }unit changed"
  else
    step "unit         unchanged"
  fi
  if ! systemctl is-active --quiet "$UNIT" 2>/dev/null; then why="${why:+$why, }not running"; fi
  if env_newer_than_service; then why="${why:+$why, }$ENV_FILE changed"; fi
  if [ -n "$why" ]; then
    step "service      restart ($why)"
  else
    step "service      unchanged (no restart)"
  fi
  list="$(control_changes | tr '\n' ' ')"
  if [ -n "$list" ]; then
    step "auto-update  install: $list"
  else
    step "auto-update  unchanged"
  fi
}

# ------------------------------------------------------- the deploy, parts --

do_packages() {
  local missing=""
  have node    || missing="$missing nodejs"
  if [ -n "$missing" ]; then
    if ! have apt-get; then
      note packages "FAILED: missing$missing, and there is no apt-get here: install them by hand"
      return 0
    fi
    step "installing:$missing"
    # shellcheck disable=SC2086
    if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -q $missing; then
      note packages "FAILED: apt-get install$missing"
      return 0
    fi
    note packages "updated (installed$missing)"
  fi
  if ! node -e 'process.exit(parseInt(process.versions.node, 10) >= 18 ? 0 : 1)' 2>/dev/null; then
    note packages "FAILED: node 18 or newer is needed, this is $(node --version 2>/dev/null || echo 'not runnable')"
    return 0
  fi
  [ -n "$missing" ] || note packages unchanged
}

ensure_dir() { # ensure_dir <dir> <user> <group> <mode>
  [ -d "$1" ] && [ "$(stat -c '%U:%G:%a' "$1")" = "$2:$3:${4#0}" ] && return 0
  install -d -o "$2" -g "$3" -m "$4" "$1" || return 1
  DIRS_MADE="$DIRS_MADE $1"
}

do_user_dirs() {
  local ogroup
  if ! getent passwd "$SVC_USER" >/dev/null; then
    step "creating the service user $SVC_USER"
    if ! useradd --system --user-group --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin "$SVC_USER"; then
      note user/dirs "FAILED: could not create the service user $SVC_USER"
      return 0
    fi
    DIRS_MADE="$DIRS_MADE user:$SVC_USER"
  fi
  ogroup="$(id -gn "$OWNER")"
  if ! { ensure_dir "$DEST" root root 0755 \
      && ensure_dir "$DATA" "$SVC_USER" "$SVC_USER" 0750 \
      && ensure_dir "$ETC" root root 0755 \
      && ensure_dir "$LIB" root root 0755 \
      && ensure_dir "$STATE" root root 0755 \
      && ensure_dir "$WATCH_DIR" "$OWNER" "$ogroup" 0755; }; then
    note user/dirs "FAILED: could not create a directory"
    return 0
  fi
  if [ -n "$DIRS_MADE" ]; then
    note user/dirs "updated (created or corrected:$DIRS_MADE)"
  else
    note user/dirs unchanged
  fi
}

do_config() {
  local did=""
  if [ ! -e "$ENV_FILE" ]; then
    if install -o root -g root -m 0600 "$REPO/deploy/studytools.env.example" "$ENV_FILE"; then
      did="created $ENV_FILE from the example"
    else
      note config "FAILED: could not create $ENV_FILE"; return 0
    fi
  elif [ "$(stat -c '%U:%a' "$ENV_FILE")" != "root:600" ]; then
    chown root:root "$ENV_FILE" && chmod 0600 "$ENV_FILE" \
      || { note config "FAILED: could not make $ENV_FILE private"; return 0; }
    did="made $ENV_FILE private again (root, 0600)"
  fi
  if [ -n "$did" ]; then note config "updated ($did)"; else note config unchanged; fi
}

do_app() {
  local f out list=""
  for f in $APP_FILES; do
    if [ ! -f "$REPO/$f" ]; then
      APP_OK=0; note app "FAILED: $f is missing from the checkout. Nothing was installed"; return 0
    fi
  done
  # Parsed before it is installed, as the owner: a file that cannot even be
  # read by node would take down a service that is running fine.
  for f in $RESTART_FILES; do
    if ! out="$(as_owner node --check "$REPO/$f" 2>&1)"; then
      printf '%s\n' "$out" | sed 's/^/    /' >&2
      APP_OK=0
      note app "FAILED: $f does not parse (node --check). Nothing was installed, the running service was left alone"
      return 0
    fi
  done
  for f in $(app_changes); do
    if ! { install -o root -g root -m 0644 "$REPO/$f" "$DEST/.$f.new" && mv -f "$DEST/.$f.new" "$DEST/$f"; }; then
      APP_OK=0; note app "FAILED: could not install $f"; return 0
    fi
    list="${list:+$list, }$f"
    case " $RESTART_FILES " in *" $f "*) RESTART_WHY="${RESTART_WHY:+$RESTART_WHY, }$f changed" ;; esac
  done
  if [ -n "$list" ]; then note app "updated ($list)"; else note app unchanged; fi
}

do_unit() {
  local did=""
  if differs "$REPO/systemd/$UNIT" "$UNIT_DIR/$UNIT"; then
    if ! { install -o root -g root -m 0644 "$REPO/systemd/$UNIT" "$UNIT_DIR/$UNIT" && systemctl daemon-reload; }; then
      note unit "FAILED: could not install $UNIT"; return 0
    fi
    did="installed $UNIT"
    RESTART_WHY="${RESTART_WHY:+$RESTART_WHY, }unit changed"
  fi
  if ! systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then
    if ! systemctl enable --quiet "$UNIT"; then
      note unit "FAILED: could not enable $UNIT at boot"; return 0
    fi
    did="${did:+$did, }enabled at boot"
  fi
  if [ -n "$did" ]; then note unit "updated ($did)"; else note unit unchanged; fi
}

# Restart only when something the service loads at startup changed, then make
# sure it is really serving: active in systemd AND answering /healthz.
do_service() {
  local why="$RESTART_WHY" port i up=0
  if [ "$APP_OK" -ne 1 ]; then
    if systemctl is-active --quiet "$UNIT" 2>/dev/null; then
      note service "unchanged (still running the code it had)"
    else
      note service "FAILED: not running, and the app could not be installed"
    fi
    return 0
  fi
  if ! systemctl is-active --quiet "$UNIT" 2>/dev/null; then
    why="${why:+$why, }was not running"
  elif env_newer_than_service; then
    why="${why:+$why, }$ENV_FILE changed"
  fi
  if [ -z "$why" ]; then
    note service "unchanged (running, not restarted)"
    return 0
  fi
  step "restarting $UNIT ($why)"
  systemctl restart "$UNIT" || true
  port="$(service_port)"
  for i in $(seq 1 30); do
    if systemctl is-active --quiet "$UNIT" && healthy "$port"; then up=1; break; fi
    sleep 0.5
  done
  if [ "$up" -eq 1 ]; then
    # Once more a moment later: a service that answers and then dies is not up.
    sleep 1
    systemctl is-active --quiet "$UNIT" && healthy "$port" || up=0
  fi
  if [ "$up" -ne 1 ]; then
    {
      echo ""
      echo "THE SERVICE IS NOT RUNNING PROPERLY after the restart: $UNIT is '$(systemctl is-active "$UNIT" 2>/dev/null)',"
      echo "and http://127.0.0.1:$port/healthz did not answer 200 ok. Its last lines:"
      journalctl -u "$UNIT" -n 15 --no-pager 2>/dev/null | sed 's/^/    /'
      echo ""
    } >&2
    note service "FAILED: restarted ($why) but it is not healthy -- journalctl -u ${UNIT%.service}"
    return 0
  fi
  note service "updated (restarted: $why; healthy on port $port)"
}

# The runner and the watcher: installed and kept current, never enabled.
# Safe from inside a deploy the runner started: its script is renamed into
# place (the running copy keeps its old inode, and bash read all of it before
# starting), and a daemon-reload does not disturb a running unit.
do_control() {
  local list item tmp reload=0
  list="$(control_changes | tr '\n' ' ')"
  if [ -z "$list" ]; then
    note auto-update "unchanged ($(control_state))"
    return 0
  fi
  for item in $list; do
    case "$item" in
      *.sh)
        install -o root -g root -m 0755 "$REPO/deploy/$item" "$LIB/.$item.new" && mv -f "$LIB/.$item.new" "$LIB/$item" \
          || { note auto-update "FAILED: could not install $item"; return 0; }
        ;;
      deploy.env)
        tmp="$(mktemp)" && printf 'DEPLOY_REPO=%s\n' "$REPO" > "$tmp" \
          && install -o root -g root -m 0644 "$tmp" "$DEPLOY_ENV" \
          || { rm -f "${tmp:-}"; note auto-update "FAILED: could not write $DEPLOY_ENV"; return 0; }
        rm -f "$tmp"
        ;;
      *)
        tmp="$(mktemp)" && render_unit "$item" > "$tmp" \
          && install -o root -g root -m 0644 "$tmp" "$UNIT_DIR/$item" \
          || { rm -f "${tmp:-}"; note auto-update "FAILED: could not install $item"; return 0; }
        rm -f "$tmp"
        reload=1
        ;;
    esac
  done
  if [ "$reload" -eq 1 ]; then
    systemctl daemon-reload || { note auto-update "FAILED: daemon-reload"; return 0; }
    # A changed timer or path unit takes effect when it is restarted; only if
    # it is on. Never the two services: one of them may be running this.
    systemctl try-restart studytools-watch.timer studytools-deploy.path 2>/dev/null || true
  fi
  note auto-update "updated (${list% }; $(control_state))"
}

# What this host now runs, for anyone to read: branch or PR, commit, subject,
# when, and whether that deploy succeeded. Rewritten only when it changes, so
# `at` is when this commit arrived, not when deploy.sh last looked.
write_deployed() {
  local ref pr="" commit subject ok=true dirty=false rc
  if [ "$APP_OK" -ne 1 ]; then
    step "$DEST/deployed.json left as it was: the app was not installed"
    return 0
  fi
  ref="$(checkout_ref)"
  case "$ref" in pr\ *) pr="${ref#pr }"; ref=pr ;; esac
  commit="$(owner_git rev-parse HEAD 2>/dev/null)" || commit=unknown
  subject="$(owner_git log -1 --format=%s 2>/dev/null)" || subject=""
  [ "$FAILED" -eq 0 ] || ok=false
  ! is_dirty || dirty=true
  node -e '
    const fs = require("fs");
    const [file, ref, pr, commit, subject, ok, dirty] = process.argv.slice(1);
    const next = { ref, pr: /^[0-9]+$/.test(pr) ? Number(pr) : null, commit, subject,
                   ok: ok === "true", dirty: dirty === "true" };
    let old = null;
    try { old = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    if (old && Object.keys(next).every(k => old[k] === next[k])) process.exit(3);
    next.at = new Date().toISOString();
    fs.writeFileSync(file + ".tmp", JSON.stringify(next, null, 2) + "\n", { mode: 0o644 });
    fs.renameSync(file + ".tmp", file);
  ' "$DEST/deployed.json" "$ref" "$pr" "$commit" "$subject" "$ok" "$dirty"
  rc=$?
  case "$rc" in
    0) chmod 0644 "$DEST/deployed.json"; CHANGED=1 ;;
    3) ;;
    *) note deployed "FAILED: could not write $DEST/deployed.json" ;;
  esac
}

# Every deploy that got as far as doing something leaves its summary here,
# typed by hand or started by the runner: the newest 500 lines.
log_run() { # log_run <ref>
  local who verdict=ok log="$STATE/deploy.log"
  [ -d "$STATE" ] || return 0
  who="${SUDO_USER:-$(id -un)}, by hand"
  [ -z "${INVOCATION_ID:-}" ] || who="the runner"
  if [ "$FAILED" -ne 0 ]; then verdict=FAILED
  elif [ "$CHANGED" -eq 0 ]; then verdict="nothing changed"
  fi
  {
    printf '== %s  %s at %s  (%s): %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(pretty_ref "$1")" \
      "$(owner_git log -1 --format=%h 2>/dev/null)" "$who" "$verdict"
    printf '%s' "$SUMMARY"
  } >> "$log" 2>/dev/null || return 0
  tail -n 500 "$log" > "$log.tmp" 2>/dev/null && chmod 0644 "$log.tmp" && mv -f "$log.tmp" "$log"
}

finish() {
  local ref
  ref="$(checkout_ref)"
  log_run "$ref"
  say ""
  say "summary:"
  printf '%s' "$SUMMARY"
  if [ "$FAILED" -eq 0 ] && [ "$CHANGED" -eq 0 ]; then
    say "nothing changed: this host already runs $(pretty_ref "$ref") at $(owner_git log -1 --format=%h)."
  elif [ "$FAILED" -eq 0 ]; then
    say "deployed $(pretty_ref "$ref") at $(owner_git log -1 --format='%h %s')."
  fi
  case "$ref" in
    pr\ *)
      say ""
      say "TESTING PR #${ref#pr }: this host runs the PR, not $MAIN_BRANCH. After merging it, or to"
      say "drop it and roll back: sudo $SELF"
      ;;
  esac
  case "$(control_state)" in
    *OFF*)
      say ""
      say "This host does not update itself. To let it (one decision, made by hand):"
      say "    sudo systemctl enable --now studytools-deploy.path"
      say "    sudo systemctl enable --now studytools-watch.timer"
      ;;
  esac
  if [ "$FAILED" -ne 0 ]; then
    say "" >&2
    say "DEPLOY FAILED: see the FAILED line(s) above." >&2
    exit 1
  fi
  exit 0
}

do_deploy() {
  say "deploying $(pretty_ref "$(checkout_ref)") at $(owner_git log -1 --format='%h %s')$(is_dirty && echo ' (with uncommitted changes)')"
  do_packages
  [ "$FAILED" -eq 0 ] || finish
  do_user_dirs
  [ "$FAILED" -eq 0 ] || finish
  do_config
  do_app
  do_unit
  do_service
  # Even after a failure above: a broken commit must not stop the fix that
  # follows it from arriving by itself.
  do_control
  write_deployed
  report_github
  finish
}

# A deploy typed by hand tells GitHub what is live now, like the runner does
# for automatic ones (which set DEPLOY_VIA_RUNNER, so they are not reported
# twice). Only with /etc/studytools/github.env; never changes the outcome.
report_github() {
  local r="$LIB/github-deployment.sh" ref commit state
  [ -z "${DEPLOY_VIA_RUNNER:-}" ] && [ -x "$r" ] && [ -r "$ETC/github.env" ] || return 0
  ref="$(checkout_ref)"
  commit="$(owner_git rev-parse HEAD 2>/dev/null)" || return 0
  state="$(GITHUB_DEPLOY_CONF="$ETC/github.env" STUDYTOOLS_ENV_FILE="$ENV_FILE" DEPLOY_REPO="$REPO" \
           timeout 60 "$r" record "$commit" "$ref" "$([ "$FAILED" -eq 0 ] && echo 0 || echo 1)")"
  [ -z "$state" ] || note github "reported: $state"
}

# ---------------------------------------------------------------- dispatch --

main() {
  local args=() action
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --no-pull) NO_PULL=1 ;;
      -h|--help) usage; exit 0 ;;
      --*) die "unknown option: $1 (see $SELF --help)" ;;
      *) args+=("$1") ;;
    esac
    shift
  done
  set -- "${args[@]+"${args[@]}"}"
  action="${1:-deploy}"
  [ "$#" -eq 0 ] || shift

  find_owner
  SELF_SUM="$(sha256sum < "$REPO/deploy.sh")"

  case "$action" in
    status)
      [ "$#" -eq 0 ] || die "usage: $SELF status"
      do_status
      exit 0
      ;;
    pr|deploy)
      need_root "$action" "$@"
      PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
      [ "$OWNER" != root ] || die "the checkout is owned by root. It must belong to a normal user: git never runs as root here."
      take_lock
      if [ "$action" = pr ]; then
        [ "$#" -eq 1 ] || die "usage: sudo $SELF pr <number>"
        do_pr "$1"
      fi
      [ "$#" -eq 0 ] || die "usage: sudo $SELF [pr <number>] [--no-pull]"
      [ "$NO_PULL" -eq 1 ] || pull_main
      do_deploy
      ;;
    *) die "unknown action: $action (see $SELF --help)" ;;
  esac
}

main "$@"
