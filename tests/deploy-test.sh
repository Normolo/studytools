#!/usr/bin/env bash
#
# Tests deploy.sh, deploy/deploy-runner.sh and deploy/deploy-watch.sh without
# root and without touching the host:
#
#     tests/deploy-test.sh
#
# Everything happens in a temporary directory. deploy.sh is run through a
# small harness that points its paths (/opt, /etc, /var/lib ...) into that
# directory and stands in for the commands only root can run (systemctl,
# useradd, runuser, chown). The git side is real: a bare repository plays
# origin, with real commits, a real pull and real refs/pull/N/head.
#
# What this cannot show is the privileged part on a real host. For that:
# `sudo ./deploy.sh` and the proofs in the README.

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

pass=0
fail=0
ok()  { pass=$((pass + 1)); printf '  ok    %s\n' "$1"; }
bad() {
  fail=$((fail + 1)); printf '  FAIL  %s\n' "$1"
  [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/        | /'
}
is()   { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "wanted: $3"$'\n'"got:    $2"; fi; }
has()  { if grep -qF -- "$3" <<<"$2"; then ok "$1"; else bad "$1" "no '$3' in:"$'\n'"$2"; fi; }
hasnt(){ if grep -qF -- "$3" <<<"$2"; then bad "$1" "unwanted '$3' in:"$'\n'"$2"; else ok "$1"; fi; }
yes()  { local d="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$d"; else bad "$d" "false: $*"; fi; }
no()   { local d="$1"; shift; if "$@" >/dev/null 2>&1; then bad "$d" "true: $*"; else ok "$d"; fi; }

g() { git -c user.name=test -c user.email=test@example.invalid -c init.defaultBranch=main "$@"; }

# ---------------------------------------------------------------- git side --

mkdir -p "$T/dev"
( cd "$HERE" && cp -r deploy.sh deploy systemd server.js planner.js notebooks.js google.js sync.js webpush.js notify.js studycal.js mcp.js mcp-auth.js sw.js package.json marked.min.js index.html favicon.png apple-touch-icon.png icon-512.png manifest.webmanifest README.md "$T/dev/" )
g -C "$T/dev" init -q
g -C "$T/dev" add -A
g -C "$T/dev" commit -q -m "first"
g clone -q --bare "$T/dev" "$T/origin.git"
g -C "$T/dev" remote add origin "$T/origin.git"
g -C "$T/dev" fetch -q origin
g -C "$T/dev" branch -q --set-upstream-to=origin/main main
g clone -q "$T/origin.git" "$T/checkout"

commit_main() { # commit_main <message>  (after editing files in $T/dev)
  g -C "$T/dev" add -A && g -C "$T/dev" commit -q -m "$1" && g -C "$T/dev" push -q origin main
}
make_pr() { # make_pr <N> <message>  (after editing files in $T/dev; leaves dev back on main)
  g -C "$T/dev" checkout -q -b "pr-$1" && g -C "$T/dev" add -A && g -C "$T/dev" commit -q -m "$2" \
    && g -C "$T/dev" push -q origin "HEAD:refs/pull/$1/head" && g -C "$T/dev" checkout -q main
}

# ------------------------------------------------------------- the harness --

new_sandbox() { # new_sandbox <name>: a pretend host
  SBX="$T/$1"
  mkdir -p "$SBX/run" "$SBX/sd" "$SBX/.owners" "$SBX/etc/systemd/system"
  : > "$SBX/calls"
  cat > "$SBX/self.sh" <<EOF
#!/usr/bin/env bash
SBX='$SBX'
CHK='$T/checkout'
# shellcheck disable=SC1090
source <(sed '/^main "\$@"\$/d' "\$CHK/deploy.sh")     # all of deploy.sh but its call of main

REPO="\$CHK"; SELF="\$SBX/self.sh"
DEST="\$SBX/opt/studytools"; DATA="\$SBX/var/lib/studytools"; ETC="\$SBX/etc/studytools"
ENV_FILE="\$ETC/studytools.env"; DEPLOY_ENV="\$ETC/deploy.env"
LIB="\$SBX/usr/local/lib/studytools"; WATCH_DIR="\$SBX/var/lib/studytools-watch"
STATE="\$SBX/var/lib/studytools-deploy"; PR_MARK="\$STATE/testing-pr"
UNIT_DIR="\$SBX/etc/systemd/system"; LOCK="\$SBX/run/lock"

reg() { printf '%s/.owners/%s' "\$SBX" "\$(printf '%s' "\$1" | tr / _)"; }
id() { if [ "\$*" = "-u" ] && [ "\${AS_ROOT:-1}" = 1 ]; then echo 0; else command id "\$@"; fi; }
runuser() { shift 2; [ "\$1" != "--" ] || shift; "\$@"; }
sleep() { :; }
chown() { printf '%s' "\$1" > "\$(reg "\$2")"; }
journalctl() { echo "(the journal would be here)"; }
useradd() { echo "useradd \$*" >> "\$SBX/calls"; : > "\$SBX/sd/user"; }
getent() {
  if [ "\$1 \$2" = "passwd studytools" ]; then
    [ -e "\$SBX/sd/user" ] && echo "studytools:x:999:999::/var/lib/studytools:/usr/sbin/nologin"
  else command getent "\$@"; fi
}
install() {
  local a=() o="" g=""
  while [ "\$#" -gt 0 ]; do
    case "\$1" in
      -o) o="\$2"; shift ;;
      -g) g="\$2"; shift ;;
      *) a+=("\$1") ;;
    esac
    shift
  done
  command install "\${a[@]}" || return 1
  [ -z "\$o" ] || printf '%s:%s' "\$o" "\$g" > "\$(reg "\${a[-1]}")"
}
stat() {
  if [ "\$1" = -c ] && { [ "\$2" = '%U:%G:%a' ] || [ "\$2" = '%U:%a' ]; }; then
    local og="nobody:nobody" mode
    [ -r "\$(reg "\$3")" ] && og="\$(cat "\$(reg "\$3")")"
    mode="\$(command stat -c %a "\$3")" || return 1
    if [ "\$2" = '%U:%a' ]; then printf '%s:%s\n' "\${og%%:*}" "\$mode"; else printf '%s:%s\n' "\$og" "\$mode"; fi
  else command stat "\$@"; fi
}
crashes() { grep -q CRASH_AT_STARTUP "\$DEST/server.js" 2>/dev/null; }
healthy() { [ -e "\$SBX/sd/active-\$UNIT" ] && ! crashes; }
systemctl() {
  echo "systemctl \$*" >> "\$SBX/calls"
  local q=0 a=()
  for x in "\$@"; do case "\$x" in --quiet) q=1 ;; *) a+=("\$x") ;; esac; done
  set -- "\${a[@]}"
  case "\$1" in
    is-active)  if [ -e "\$SBX/sd/active-\$2" ]; then [ \$q = 1 ] || echo active; return 0; fi
                [ \$q = 1 ] || echo inactive; return 3 ;;
    is-enabled) if [ -e "\$SBX/sd/enabled-\$2" ]; then [ \$q = 1 ] || echo enabled; return 0; fi
                if [ -e "\$UNIT_DIR/\$2" ]; then [ \$q = 1 ] || echo disabled; return 1; fi
                return 4 ;;
    enable)     : > "\$SBX/sd/enabled-\$2" ;;
    stop)       rm -f "\$SBX/sd/active-\$2" ;;
    start|restart)
                if crashes; then rm -f "\$SBX/sd/active-\$2"; else : > "\$SBX/sd/active-\$2"; fi ;;
    show)       if [ -e "\$SBX/sd/active-\${a[-1]}" ]; then echo "@\$(command stat -c %Y "\$SBX/sd/active-\${a[-1]}")"; else echo "@0"; fi ;;
    daemon-reload|try-restart) ;;
    *) echo "harness: systemctl \$* is not stubbed" >&2; return 1 ;;
  esac
}

main "\$@"
EOF
  chmod +x "$SBX/self.sh"
}

dep() { OUT="$("$SBX/self.sh" "$@" 2>&1)"; RC=$?; }           # deploy.sh, as root would see it
calls() { grep -c -- "$1" "$SBX/calls"; }
forget() { : > "$SBX/calls"; }
tree_sum() { ( cd "$SBX" && find . -type f ! -name calls ! -name deploy.log ! -path './run/*' -exec sha256sum {} + | sort | sha256sum ); }
head_of() { git -C "$T/checkout" rev-parse HEAD; }

# ============================================================== deploy.sh ==

echo "deploy.sh: a fresh host"
new_sandbox fresh
dep
is    "first deploy exits 0" "$RC" 0
has   "creates the service user" "$(cat "$SBX/calls")" "useradd --system"
yes   "installs the app" cmp -s "$T/checkout/server.js" "$SBX/opt/studytools/server.js"
yes   "installs all nineteen app files" test "$(ls "$SBX/opt/studytools" | grep -c -v deployed.json)" = 19
yes   "creates the env file from the example" cmp -s "$T/checkout/deploy/studytools.env.example" "$SBX/etc/studytools/studytools.env"
is    "the env file is private" "$(command stat -c %a "$SBX/etc/studytools/studytools.env")" 600
yes   "installs the app unit" cmp -s "$T/checkout/systemd/studytools.service" "$SBX/etc/systemd/system/studytools.service"
yes   "enables the app at boot" test -e "$SBX/sd/enabled-studytools.service"
yes   "starts the app" test -e "$SBX/sd/active-studytools.service"
yes   "installs the runner" cmp -s "$T/checkout/deploy/deploy-runner.sh" "$SBX/usr/local/lib/studytools/deploy-runner.sh"
yes   "installs the watcher" cmp -s "$T/checkout/deploy/deploy-watch.sh" "$SBX/usr/local/lib/studytools/deploy-watch.sh"
yes   "installs the GitHub reporter" cmp -s "$T/checkout/deploy/github-deployment.sh" "$SBX/usr/local/lib/studytools/github-deployment.sh"
has   "the watcher unit runs as the checkout's owner" "$(cat "$SBX/etc/systemd/system/studytools-watch.service")" "User=$(id -un)"
hasnt "no placeholder is left in the units" "$(cat "$SBX"/etc/systemd/system/*)" "__CHECKOUT_OWNER__"
is    "deploy.env names the checkout" "$(cat "$SBX/etc/studytools/deploy.env")" "DEPLOY_REPO=$T/checkout"
no    "does not enable the runner" test -e "$SBX/sd/enabled-studytools-deploy.path"
no    "does not enable the watcher" test -e "$SBX/sd/enabled-studytools-watch.timer"
has   "says automatic updates are off" "$OUT" "automatic updates are OFF"
has   "deployed.json has the commit" "$(cat "$SBX/opt/studytools/deployed.json")" "\"commit\": \"$(head_of)\""
has   "deployed.json says main" "$(cat "$SBX/opt/studytools/deployed.json")" '"ref": "main"'
has   "deployed.json says it worked" "$(cat "$SBX/opt/studytools/deployed.json")" '"ok": true'
hasnt "nothing FAILED" "$OUT" "FAILED"

echo "deploy.sh: a second run"
before="$(tree_sum)"; forget
dep
is    "exits 0" "$RC" 0
has   "says nothing changed" "$OUT" "nothing changed"
is    "does not restart the service" "$(calls 'systemctl restart')" 0
is    "does not reload systemd" "$(calls 'daemon-reload')" 0
is    "leaves every file as it was" "$(tree_sum)" "$before"
hasnt "no part says updated" "$OUT" "updated"
is    "deploy.log has both runs" "$(grep -c '^== ' "$SBX/var/lib/studytools-deploy/deploy.log")" 2
has   "the first with its summary" "$(cat "$SBX/var/lib/studytools-deploy/deploy.log")" "app          updated (server.js"
has   "the second as nothing changed" "$(tail -n 8 "$SBX/var/lib/studytools-deploy/deploy.log")" "by hand): nothing changed"

echo "deploy.sh: a change that needs no restart"
echo "<!-- touched -->" >> "$T/dev/index.html"; commit_main "page only"; forget
dep
is    "exits 0" "$RC" 0
has   "pulls the commit" "$OUT" "pulled 1 commit(s)"
has   "copies index.html" "$OUT" "updated (index.html)"
is    "does not restart the service" "$(calls 'systemctl restart')" 0
yes   "the new page is installed" cmp -s "$T/dev/index.html" "$SBX/opt/studytools/index.html"
has   "deployed.json moved to the new commit" "$(cat "$SBX/opt/studytools/deployed.json")" "$(head_of)"

echo "deploy.sh: a change to what the service loads at startup"
echo "// touched" >> "$T/dev/server.js"; commit_main "server"; forget
dep
is    "exits 0" "$RC" 0
is    "restarts the service once" "$(calls 'systemctl restart')" 1
has   "says why" "$OUT" "server.js changed"
has   "checks it is healthy" "$OUT" "healthy on port 8092"

echo "deploy.sh: the env file changed"
forget; touch -d '+1 minute' "$SBX/etc/studytools/studytools.env"
dep
is    "restarts the service" "$(calls 'systemctl restart')" 1
has   "says why" "$OUT" "studytools.env changed"
echo "PORT=9191" >> "$SBX/etc/studytools/studytools.env"; touch -d '+2 minutes' "$SBX/etc/studytools/studytools.env"
dep
has   "probes the port the env file names" "$OUT" "healthy on port 9191"
touch -d '-1 hour' "$SBX/etc/studytools/studytools.env"

echo "deploy.sh: a pull that changes deploy.sh itself"
echo "# touched" >> "$T/dev/deploy.sh"; commit_main "deploy script"; forget
dep
is    "exits 0" "$RC" 0
has   "runs the new one" "$OUT" "deploy.sh itself changed: running the new one"
yes   "the checkout has it" cmp -s "$T/dev/deploy.sh" "$T/checkout/deploy.sh"

echo "deploy.sh: a deploy.sh on origin that does not parse"
good="$(cat "$T/dev/deploy.sh")"; at="$(head_of)"
echo 'echo "never closed' >> "$T/dev/deploy.sh"; commit_main "broken deploy script"
dep
is    "fails" "$RC" 1
has   "says why" "$OUT" "no deploy.sh that parses"
is    "does not pull it" "$(head_of)" "$at"
printf '%s\n' "$good" > "$T/dev/deploy.sh"; commit_main "fixed deploy script"
dep
is    "the fix that follows deploys" "$RC" 0
has   "pulling both commits" "$OUT" "pulled 2 commit(s)"

echo "deploy.sh: uncommitted changes in the checkout"
echo "<!-- local edit -->" >> "$T/checkout/index.html"
dep
is    "refuses" "$RC" 1
has   "says why" "$OUT" "uncommitted changes"
dep pr 1
is    "refuses to switch to a PR too" "$RC" 1
dep --no-pull
is    "--no-pull deploys it as it is" "$RC" 0
has   "and says so" "$OUT" "with uncommitted changes"
has   "deployed.json marks it" "$(cat "$SBX/opt/studytools/deployed.json")" '"dirty": true'
git -C "$T/checkout" checkout -q -- index.html
dep
is    "clean again, it deploys" "$RC" 0

echo "deploy.sh: testing a pull request, and rolling back"
main_at="$(head_of)"
echo "// CRASH_AT_STARTUP" >> "$T/dev/server.js"; make_pr 7 "crashes at startup"; forget
dep pr 7
is    "a PR whose service will not run fails the deploy" "$RC" 1
has   "loudly" "$OUT" "THE SERVICE IS NOT RUNNING PROPERLY"
has   "with a FAILED line" "$OUT" "FAILED: restarted"
has   "and says the host is on the PR" "$OUT" "TESTING PR #7"
has   "deployed.json says PR 7" "$(cat "$SBX/opt/studytools/deployed.json")" '"pr": 7'
has   "and that it failed" "$(cat "$SBX/opt/studytools/deployed.json")" '"ok": false'
has   "deploy.log records the failure" "$(cat "$SBX/var/lib/studytools-deploy/deploy.log")" "PR #7 at"
has   "as FAILED" "$(grep '^== .*PR #7' "$SBX/var/lib/studytools-deploy/deploy.log")" "FAILED"
no    "the checkout is detached" git -C "$T/checkout" symbolic-ref -q HEAD
yes   "the runner and watcher are still installed" test -x "$SBX/usr/local/lib/studytools/deploy-runner.sh"
dep
is    "sudo ./deploy.sh brings it back" "$RC" 0
has   "by switching to main" "$OUT" "switching back to main"
is    "at main's commit" "$(head_of)" "$main_at"
has   "deployed.json says main again" "$(cat "$SBX/opt/studytools/deployed.json")" '"ref": "main"'
has   "and ok" "$(cat "$SBX/opt/studytools/deployed.json")" '"ok": true'
yes   "the service runs" test -e "$SBX/sd/active-studytools.service"
no    "the PR marker is gone" test -e "$SBX/var/lib/studytools-deploy/testing-pr"

echo "deploy.sh: a PR whose server.js does not parse"
echo "function (" >> "$T/dev/server.js"; make_pr 8 "syntax error"; forget
g -C "$T/dev" checkout -q -- . 2>/dev/null
dep pr 8
is    "fails" "$RC" 1
has   "before installing anything" "$OUT" "Nothing was installed"
is    "and without restarting the service" "$(calls 'systemctl restart')" 0
yes   "which keeps running" test -e "$SBX/sd/active-studytools.service"
has   "deployed.json still says main" "$(cat "$SBX/opt/studytools/deployed.json")" '"ref": "main"'
dep
is    "back to main" "$RC" 0

echo "deploy.sh: bad invocations"
dep pr
is    "pr without a number" "$RC" 1
dep pr 12x
is    "pr with a non-number" "$RC" 1
dep pr 999
is    "a PR that does not exist" "$RC" 1
has   "says so" "$OUT" "could not fetch PR #999"
is    "and leaves the checkout on main" "$(git -C "$T/checkout" symbolic-ref --short HEAD)" main
dep --frobnicate
is    "unknown option" "$RC" 1
dep frobnicate
is    "unknown action" "$RC" 1
OUT="$(AS_ROOT=0 "$SBX/self.sh" 2>&1)"; RC=$?
is    "a deploy without root is refused" "$RC" 1
has   "and says to use sudo" "$OUT" "this needs root: sudo"

echo "deploy.sh: two at once"
( exec 8>"$SBX/run/lock"; flock 8; command sleep 3 ) &
command sleep 0.5
dep
is    "the second is refused" "$RC" 1
has   "and says why" "$OUT" "another deploy is running"
wait

echo "deploy.sh: status"
before="$(tree_sum)"; at="$(head_of)"
OUT="$(AS_ROOT=0 "$SBX/self.sh" status 2>&1)"; RC=$?
is    "exits 0 without root" "$RC" 0
has   "names what is deployed" "$OUT" "deployed    main at"
has   "says nothing to pull" "$OUT" "nothing to pull"
has   "says the app is unchanged" "$OUT" "app          unchanged"
has   "says no restart" "$OUT" "service      unchanged"
is    "changes no file" "$(tree_sum)" "$before"
echo "// status" >> "$T/dev/server.js"; commit_main "for status"
OUT="$(AS_ROOT=0 "$SBX/self.sh" status 2>&1)"
has   "sees that origin moved" "$OUT" "a deploy pulls it first"
is    "without pulling" "$(head_of)" "$at"
echo "// local" >> "$T/checkout/server.js"
OUT="$(AS_ROOT=0 "$SBX/self.sh" status 2>&1)"
has   "sees a file that would be copied" "$OUT" "copy: server.js"
has   "and the restart it would cause" "$OUT" "restart (server.js changed)"
has   "and the uncommitted change" "$OUT" "uncommitted changes"
is    "and still changes no file" "$(tree_sum)" "$before"
git -C "$T/checkout" checkout -q -- server.js

# ======================================================= deploy-runner.sh ==

echo "deploy-runner.sh"
R="$T/runner"; mkdir -p "$R/repo" "$R/watch"
g -C "$R/repo" init -q; g -C "$R/repo" commit -q --allow-empty -m x
cat > "$R/repo/deploy.sh" <<EOF
#!/usr/bin/env bash
echo "ran: \$*" >> "$R/ran"
echo "deploy output line"
exit "\$(cat "$R/exit" 2>/dev/null || echo 0)"
EOF
chmod +x "$R/repo/deploy.sh"
runner() { OUT="$(DEPLOY_REQUEST="$R/watch/request" DEPLOY_STATE_DIR="$R/out" DEPLOY_REPO="$R/repo" "$HERE/deploy/deploy-runner.sh" 2>&1)"; RC=$?; }
ran() { cat "$R/ran" 2>/dev/null; }
state() { sed -n 's/.*"state":"\([a-z]*\)".*/\1/p' "$R/out/status.json"; }

runner
is    "no request: exits 0" "$RC" 0
no    "and writes nothing" test -e "$R/out/status.json"

sha=0123456789abcdef0123456789abcdef01234567
printf 'main %s\n' "$sha" > "$R/watch/request"; runner
is    "main <id>: exits 0" "$RC" 0
is    "runs deploy.sh with no arguments" "$(ran)" "ran: "
is    "status says succeeded" "$(state)" succeeded
has   "status has the commit asked for" "$(cat "$R/out/status.json")" "\"commit\":\"$sha\""
has   "status has the commit the checkout is on" "$(cat "$R/out/status.json")" "\"head\":\"$(git -C "$R/repo" rev-parse HEAD)\""
has   "status has the exit code" "$(cat "$R/out/status.json")" '"exit":0'
yes   "status is valid JSON" node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$R/out/status.json"
no    "the request is gone" test -e "$R/watch/request"
has   "the log has the deploy's output" "$(cat "$R/out/current.log")" "deploy output line"
has   "so does stdout, for the journal" "$OUT" "deploy output line"

rm -f "$R/ran"; printf 'pr 12 %s\n' "$sha" > "$R/watch/request"; runner
is    "pr <N> <id>: runs deploy.sh pr N" "$(ran)" "ran: pr 12"
has   "status says which PR" "$(cat "$R/out/status.json")" '"what":"pr 12","pr":12'

rm -f "$R/ran"; echo 3 > "$R/exit"; printf 'main %s\n' "$sha" > "$R/watch/request"; runner
is    "a deploy that fails: the runner exits with its code" "$RC" 3
is    "status says failed" "$(state)" failed
has   "with the exit code" "$(cat "$R/out/status.json")" '"exit":3'
rm -f "$R/exit"

# -- reporting to GitHub (github-deployment.sh), against a fake GitHub API --
echo "deploy-runner.sh: reporting to GitHub"
GH="$R/gh"; mkdir -p "$GH"
cat > "$GH/fake.js" <<'FAKE'
// Fake api.github.com + /healthz. Logs each request; answers from files in DIR.
const http = require("http"), fs = require("fs"), path = require("path");
const dir = process.argv[2];
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", d => { body += d; });
  req.on("end", () => {
    if (req.url === "/healthz") {
      const f = path.join(dir, "live");
      const live = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : null;
      res.end(JSON.stringify({ ok: true, rows: 0, deployed: live ? { commit: live } : null }));
      return;
    }
    fs.appendFileSync(path.join(dir, "requests"), JSON.stringify({
      method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "null"),
    }) + "\n");
    const c = path.join(dir, "code");
    const code = fs.existsSync(c) ? Number(fs.readFileSync(c, "utf8")) : 201;
    res.statusCode = code;
    res.end(code < 300 ? JSON.stringify(/\/statuses$/.test(req.url) ? { id: 1 } : { id: 4242 })
                       : JSON.stringify({ message: "nope" }));
  });
});
srv.listen(0, "127.0.0.1", () => fs.writeFileSync(path.join(dir, "port"), String(srv.address().port)));
FAKE
node "$GH/fake.js" "$GH" & GH_PID=$!
for _ in $(seq 1 50); do [ -s "$GH/port" ] && break; command sleep 0.1; done
GH_URL="http://127.0.0.1:$(cat "$GH/port")"
TOKEN=github_pat_TESTTOKEN0123456789abcdef
printf 'GITHUB_DEPLOY_TOKEN=%s\nGITHUB_SITE_URL=https://bc9.example.ts.net\nGITHUB_ENVIRONMENT=bc9\nGITHUB_REPO=Owner/studytools\n' \
  "$TOKEN" > "$GH/github.env"
ghrun() { # ghrun <request line>: the runner, reporting to the fake
  rm -f "$GH/requests"; printf '%s\n' "$1" > "$R/watch/request"
  OUT="$(GITHUB_DEPLOY_CONF="$GH/github.env" GITHUB_API_URL="$GH_URL" HEALTHZ_URL="$GH_URL/healthz" \
         DEPLOY_REQUEST="$R/watch/request" DEPLOY_STATE_DIR="$R/out" DEPLOY_REPO="$R/repo" \
         "$HERE/deploy/deploy-runner.sh" 2>&1)"; RC=$?
}
reqs() { cat "$GH/requests" 2>/dev/null; }
head_r="$(git -C "$R/repo" rev-parse HEAD)"

rm -f "$GH/requests"; printf 'main %s\n' "$sha" > "$R/watch/request"
OUT="$(GITHUB_DEPLOY_CONF="$GH/none.env" GITHUB_API_URL="$GH_URL" DEPLOY_REQUEST="$R/watch/request" \
       DEPLOY_STATE_DIR="$R/out" DEPLOY_REPO="$R/repo" "$HERE/deploy/deploy-runner.sh" 2>&1)"; RC=$?
is    "no github.env: deploys as before" "$RC" 0
is    "and tells GitHub nothing" "$(reqs)" ""

echo "$head_r" > "$GH/live"; ghrun "main $sha"
is    "reporting: the deploy still exits 0" "$RC" 0
is    "three calls: create, in progress, result" "$(reqs | wc -l)" 3
has   "creates a deployment on the repository" "$(reqs | sed -n 1p)" '"url":"/repos/Owner/studytools/deployments"'
has   "for the commit asked for" "$(reqs | sed -n 1p)" "\"ref\":\"$sha\""
has   "in the named environment" "$(reqs | sed -n 1p)" '"environment":"bc9"'
has   "marks it in progress" "$(reqs | sed -n 2p)" '"state":"in_progress"'
has   "then success when /healthz runs the checkout's commit" "$(reqs | sed -n 3p)" '"state":"success"'
has   "with the site's address" "$(reqs | sed -n 3p)" '"environment_url":"https://bc9.example.ts.net"'
has   "on the deployment GitHub gave back" "$(reqs | sed -n 3p)" '/deployments/4242/statuses'
has   "sends the token as a bearer header" "$(reqs | sed -n 1p)" "\"auth\":\"Bearer $TOKEN\""
has   "the log says what was reported" "$(cat "$R/out/current.log")" "reported to GitHub as deployment 4242: success"
hasnt "the token is not in the output" "$OUT" "$TOKEN"
hasnt "nor in the log or status" "$(cat "$R/out/current.log" "$R/out/status.json")" "$TOKEN"

ghrun "pr 7 $sha"
has   "a PR deploy says so" "$(reqs | sed -n 1p)" 'PR #7 on bc9'

echo 0000000000000000000000000000000000000000 > "$GH/live"; ghrun "main $sha"
is    "/healthz runs another commit: the deploy still exits 0" "$RC" 0
has   "but GitHub hears failure" "$(reqs | sed -n 3p)" '"state":"failure"'

echo "$head_r" > "$GH/live"; echo 3 > "$R/exit"; ghrun "main $sha"
is    "a failed deploy keeps its exit code" "$RC" 3
has   "and GitHub hears failure" "$(reqs | sed -n 3p)" '"state":"failure"'
has   "with the exit code" "$(reqs | sed -n 3p)" 'exit 3'
rm -f "$R/exit"

echo 401 > "$GH/code"; ghrun "main $sha"
is    "GitHub refuses the token: the deploy still exits 0" "$RC" 0
is    "and still succeeds" "$(state)" succeeded
has   "the journal says why" "$OUT" "the token was refused"
is    "nothing more is sent after the refusal" "$(reqs | wc -l)" 1
rm -f "$GH/code"

rm -f "$GH/requests"; echo "$head_r" > "$GH/live"
OUT="$(GITHUB_DEPLOY_CONF="$GH/github.env" GITHUB_API_URL="$GH_URL" HEALTHZ_URL="$GH_URL/healthz" \
       "$HERE/deploy/github-deployment.sh" record "$head_r" "pr 9" 0 2>&1)"
is    "record (a deploy by hand): answers the result" "$OUT" success
is    "in two calls: create, then the result" "$(reqs | wc -l)" 2
has   "naming the PR" "$(reqs | sed -n 1p)" 'PR #9 on bc9'

g -C "$R/repo" remote add origin git@github-studytools:Owner/viaalias.git
grep -v GITHUB_REPO "$GH/github.env" > "$GH/noslug.env"; rm -f "$GH/requests"
GITHUB_DEPLOY_CONF="$GH/noslug.env" GITHUB_API_URL="$GH_URL" HEALTHZ_URL="$GH_URL/healthz" DEPLOY_REPO="$R/repo" \
  "$HERE/deploy/github-deployment.sh" record "$head_r" main 0 >/dev/null 2>&1
has   "no GITHUB_REPO: read from origin, even through an SSH alias" "$(reqs | sed -n 1p)" '/repos/Owner/viaalias/deployments'
g -C "$R/repo" remote remove origin

kill "$GH_PID" 2>/dev/null; wait "$GH_PID" 2>/dev/null
ghrun "main $sha"
is    "GitHub unreachable: the deploy still exits 0" "$RC" 0
has   "and the journal says it was not reported" "$OUT" "not reported"

printf 'GITHUB_DEPLOY_TOKEN=$(touch %s/pwned)\nGITHUB_REPO=Owner/studytools\n' "$GH" > "$GH/github.env"; ghrun "main $sha"
no    "github.env is read, never run" test -e "$GH/pwned"
has   "a malformed token is not sent" "$OUT" "does not look like a token"

refuse() { # refuse <description> <printf-format for the request>
  rm -f "$R/ran" "$R/pwned"
  # shellcheck disable=SC2059
  printf "$2" > "$R/watch/request"
  ( cd "$R" && runner; echo "$RC" > "$R/rc" )
  if [ "$(state)" = refused ] && [ ! -e "$R/ran" ] && [ ! -e "$R/pwned" ] && [ ! -e "$R/watch/request" ] \
     && [ "$(cat "$R/rc")" = 0 ]; then ok "refused: $1"; else bad "refused: $1" "$(cat "$R/out/status.json")"; fi
}
refuse "a command after the id"         'main abc; touch pwned\n'
refuse "command substitution"           'main $(touch pwned)\n'
refuse "backticks"                      'main `touch pwned`\n'
refuse "an option instead of an id"     'main --no-pull\n'
refuse "no id"                          'main\n'
refuse "an extra word"                  'main abc def\n'
refuse "another action"                 'status abc\n'
refuse "upper case"                     'MAIN abc\n'
refuse "a leading space"                ' main abc\n'
refuse "PR number zero"                 'pr 0 abc\n'
refuse "PR number not a number"         'pr 1x abc\n'
refuse "PR number too long"             'pr 1234567 abc\n'
refuse "a PR with a path"               'pr ../7 abc\n'
refuse "an id that is too long"         'main 0123456789abcdef0123456789abcdef0123456789\n'
refuse "an empty file"                  ''
refuse "more than 64 bytes"             'main aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'
refuse "binary rubbish"                 '\001\002\003main abc\n'
has   "a refusal does not repeat the request" "$(cat "$R/out/status.json")" '"reason":"malformed request"'
hasnt "anywhere" "$(cat "$R/out/status.json" "$R/out/history.jsonl")" "touch"

rm -f "$R/ran"; echo "main secretword" > "$R/target"; ln -s "$R/target" "$R/watch/request"; runner
is    "a symlink is refused, not followed" "$(state)" refused
no    "and nothing ran" test -e "$R/ran"
yes   "and its target is untouched" test -e "$R/target"
no    "and the link is gone" test -L "$R/watch/request"

rm -f "$R/ran"; mkdir "$R/watch/request"; echo x > "$R/watch/request/file"; runner
is    "a directory is refused" "$(state)" refused
no    "and removed" test -e "$R/watch/request"

for i in $(seq 1 25); do printf 'main %s\n' "$sha" > "$R/watch/request"; runner; done
is    "history keeps the last 20 runs" "$(wc -l < "$R/out/history.jsonl")" 20
yes   "every history line is valid JSON" node -e 'require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").forEach(l => JSON.parse(l))' "$R/out/history.jsonl"

printf 'main %s\n' "$sha" > "$R/watch/request"
OUT="$(DEPLOY_REQUEST="$R/watch/request" DEPLOY_STATE_DIR="$R/out" DEPLOY_REPO="$R/nowhere" "$HERE/deploy/deploy-runner.sh" 2>&1)"; RC=$?
is    "no checkout: fails" "$RC" 1
is    "and says so in status" "$(state)" failed

# ======================================================== deploy-watch.sh ==

echo "deploy-watch.sh"
W="$T/watch"; mkdir -p "$W"
g clone -q "$T/origin.git" "$W/repo"
watch() { OUT="$(DEPLOY_REPO="$W/repo" WATCH_STATE_DIR="$W/state" WATCH_RETRY_1=1 WATCH_RETRY_2=1 "$HERE/deploy/deploy-watch.sh" 2>&1)"; RC=$?; }
tip() { git -C "$T/origin.git" rev-parse refs/heads/main; }

watch
is    "first look: exits 0" "$RC" 0
is    "asks for main's commit" "$(cat "$W/state/request")" "main $(tip)"
is    "and records it" "$(cat "$W/state/asked")" "main $(tip)"
has   "and says so" "$OUT" "asked for a deploy"
rm -f "$W/state/request"
watch
no    "the same commit is not asked for again" test -e "$W/state/request"
is    "and nothing is logged" "$OUT" ""
has   "last-check says it looked" "$(cat "$W/state/last-check")" "ok: main is at $(tip)"

echo "// watch" >> "$T/dev/README.md"; commit_main "for the watcher"
watch
is    "a new commit is asked for" "$(cat "$W/state/request")" "main $(tip)"
echo "// watch 2" >> "$T/dev/README.md"; commit_main "for the watcher, again"
watch
is    "a request never taken is replaced by the newer one" "$(cat "$W/state/request")" "main $(tip)"
has   "with a warning that the runner may be off" "$OUT" "never taken"
is    "the request is one line" "$(wc -l < "$W/state/request")" 1
yes   "that the runner accepts" bash -c "cp '$W/state/request' '$R/watch/request' && DEPLOY_REQUEST='$R/watch/request' DEPLOY_STATE_DIR='$R/out' DEPLOY_REPO='$R/repo' '$HERE/deploy/deploy-runner.sh' >/dev/null 2>&1 && grep -q succeeded '$R/out/status.json'"

g -C "$T/dev" push -q origin "HEAD:refs/heads/other" ; g -C "$T/dev" push -q origin "HEAD:refs/pull/3/head"
rm -f "$W/state/request"
watch
no    "another branch or a pull request is never asked for" test -e "$W/state/request"

rm -f "$W/state/request"
git -C "$W/repo" remote set-url origin "ssh://git@127.0.0.1:9/none.git"
start=$SECONDS; watch
is    "GitHub unreachable: exits 0" "$RC" 0
is    "tries three times" "$(grep -c 'failed' <<<"$OUT")" 3
has   "sooner the first time" "$OUT" "check 1 failed"
has   "says why" "$OUT" "refused the connection"
has   "then leaves it to the timer" "$OUT" "Trying again at the next minute"
is    "counts the failures" "$(cat "$W/state/failures")" 3
no    "asks for nothing" test -e "$W/state/request"
has   "last-check says it failed" "$(cat "$W/state/last-check")" "failed:"
watch
is    "the next minute: one try only" "$(grep -c 'failed' <<<"$OUT")" 1
git -C "$W/repo" remote set-url origin "$T/origin.git"
watch
has   "reachable again: says so" "$OUT" "answers again, after 4 failed"
no    "and forgets the failures" test -e "$W/state/failures"

git -C "$W/repo" remote set-url origin "ssh://git@no-such-host.invalid/none.git"
watch
has   "a name that does not resolve is called DNS" "$OUT" "DNS"

git -C "$W/repo" remote set-url origin "$T/empty.git"; g init -q --bare "$T/empty.git"
rm -f "$W/state/failures"; watch
has   "an origin without main says so" "$OUT" "has no main branch"
is    "and is not retried early" "$(grep -c 'failed' <<<"$OUT")" 1

OUT="$(DEPLOY_REPO="$W/nowhere" WATCH_STATE_DIR="$W/state" "$HERE/deploy/deploy-watch.sh" 2>&1)"; RC=$?
is    "no checkout: fails" "$RC" 1

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
