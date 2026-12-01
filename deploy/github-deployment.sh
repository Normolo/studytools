#!/usr/bin/env bash
#
# Tells GitHub about each deploy, so the repository's front page shows an
# "Environments" box with the commit that is live on this host, and every
# deploy (and failure) is listed under the repository's Deployments tab.
#
#   github-deployment.sh start  <commit> <what>     prints the deployment id
#   github-deployment.sh finish <id> <exit-code> <commit>
#   github-deployment.sh record <commit> <what> <exit-code>
#
# deploy-runner.sh (root) calls start and finish around each automatic
# deploy; deploy.sh calls record at the end of one typed by hand. <what> is
# "main" or "pr N". `start` creates a GitHub deployment for the commit and
# marks it in progress; `finish` marks it success only when the deploy exited
# 0 AND the running app's /healthz reports that same commit -- otherwise
# failure. `record` is both at once.
#
# OPTIONAL. Without a config file this does nothing and says nothing, and it
# never changes how a deploy goes: every failure here is one warning in the
# journal and an exit 0.
#
# Config: /etc/studytools/github.env (root:root 0600; see
# deploy/github.env.example). Read by this script only -- not by the app,
# whose studytools.env is handed to the service -- so the token never reaches
# the app, argv, the environment of anything else, or a log.
#   GITHUB_DEPLOY_TOKEN=   fine-grained token: this repository only,
#                          permission Deployments: Read and write
#   GITHUB_SITE_URL=       what "View deployment" opens, e.g. https://bc9.tailnet.ts.net
#   GITHUB_ENVIRONMENT=    the name in the box (default: this host's short name)
#   GITHUB_REPO=           owner/name (default: from the checkout's origin URL)
#
# Installed by deploy.sh as /usr/local/lib/studytools/github-deployment.sh.

set -u

CONF="${GITHUB_DEPLOY_CONF:-/etc/studytools/github.env}"

[ -r "$CONF" ] || exit 0
command -v node >/dev/null 2>&1 || { echo "<4>github-deployment: node not found; not reported" >&2; exit 0; }

exec node -e '
"use strict";
const fs = require("fs"), path = require("path"), os = require("os");
const [conf, action, a1, a2, a3] = process.argv.slice(1);
const warn = (m) => { process.stderr.write(`<4>github-deployment: ${m}\n`); process.exit(0); };

// KEY=value lines; quotes stripped; nothing is evaluated.
const cfg = {};
for (const line of fs.readFileSync(conf, "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
  if (m) cfg[m[1]] = m[2].replace(/^(["\x27])(.*)\1$/, "$2");
}
const token = cfg.GITHUB_DEPLOY_TOKEN || "";
if (!token) process.exit(0);                       // configured off
if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) warn(`GITHUB_DEPLOY_TOKEN in ${conf} does not look like a token; not reported`);

const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
const repoDir = process.env.DEPLOY_REPO || "";

function repoSlug() {
  if (cfg.GITHUB_REPO) return cfg.GITHUB_REPO;
  // The origin URL from the checkout config, read as a file: no git as root.
  try {
    const gitConf = fs.readFileSync(path.join(repoDir, ".git", "config"), "utf8");
    const sect = gitConf.split(/^\[/m).find(s => /^remote "origin"\]/.test(s)) || "";
    const url = (sect.match(/^\s*url\s*=\s*(.+)$/m) || [])[1] || "";
    // git@github.com:o/r.git, an SSH alias like git@github-studytools:o/r.git,
    // https://github.com/o/r: the last two path parts are owner/name.
    const m = url.trim().match(/[:/]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/);
    if (m) return m[1];
  } catch {}
  return "";
}
const repo = repoSlug();
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) warn("cannot tell which GitHub repository this is (set GITHUB_REPO); not reported");
const environment = cfg.GITHUB_ENVIRONMENT || os.hostname().split(".")[0] || "production";
const siteUrl = /^https?:\/\/\S+$/.test(cfg.GITHUB_SITE_URL || "") ? cfg.GITHUB_SITE_URL : undefined;

async function gh(method, url, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(`${api}/repos/${repo}${url}`, {
      method, signal: ctl.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "studytools-deploy",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    if (!res.ok) {
      const why = res.status === 401 ? "the token was refused (expired or revoked?)"
                : res.status === 403 || res.status === 404 ? "the token may not write deployments on " + repo
                : res.status === 422 ? "GitHub does not know that commit"
                : `HTTP ${res.status}`;
      throw new Error(`${why}${json && json.message ? ` (${json.message})` : ""}`);
    }
    return json;
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "GitHub did not answer within 15 s" : e.message);
  } finally { clearTimeout(timer); }
}

// The commit the app on this host says it is running, from /healthz.
async function runningCommit() {
  let port = 8092;
  try {
    const env = fs.readFileSync(process.env.STUDYTOOLS_ENV_FILE || "/etc/studytools/studytools.env", "utf8");
    const m = env.match(/^\s*PORT\s*=\s*["\x27]?(\d{1,5})/m);
    if (m) port = Number(m[1]);
  } catch {}
  const url = process.env.HEALTHZ_URL || `http://127.0.0.1:${port}/healthz`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const j = await res.json();
    return (res.ok && j.ok && j.deployed && j.deployed.commit) || null;
  } catch { return null; }
}

const short = (s) => String(s).slice(0, 7);

async function create(commit, what) {
  if (!/^[0-9a-f]{40}$/.test(commit || "")) warn("no full commit id to report; not reported");
  const pr = /^pr ([0-9]+)$/.exec(what || "");
  const d = await gh("POST", "/deployments", {
    ref: commit, environment, auto_merge: false, required_contexts: [],
    production_environment: true,
    description: pr ? `PR #${pr[1]} on ${environment} (testing)` : `main on ${environment}`,
    payload: { what: what || "main" },
  });
  if (!d || !Number.isInteger(d.id)) throw new Error("GitHub did not return a deployment id");
  return d.id;
}

async function result(id, code, commit) {
  let state = "failure", description;
  if (code !== "0") {
    description = `Deploy failed (exit ${code}); see journalctl -u studytools-deploy`;
  } else {
    const live = await runningCommit();
    if (live && live === commit) { state = "success"; description = `Live: ${short(commit)}`; }
    else description = live ? `Deployed, but the app runs ${short(live)}, not ${short(commit)}`
                            : "Deployed, but /healthz did not confirm the commit";
  }
  await gh("POST", `/deployments/${id}/statuses`, {
    state, environment_url: siteUrl, description, auto_inactive: true,
  });
  return state;
}

(async () => {
  if (action === "record") {
    const [commit, what, code] = [a1, a2, a3];
    process.stdout.write(await result(await create(commit, what), code, commit));
  } else if (action === "start") {
    const [commit, what] = [a1, a2];
    const id = await create(commit, what);
    await gh("POST", `/deployments/${id}/statuses`, {
      state: "in_progress", environment_url: siteUrl, description: `Deploying ${short(commit)}…`,
    });
    process.stdout.write(String(id));
  } else if (action === "finish") {
    const [id, code, commit] = [a1, a2, a3];
    if (!/^[0-9]{1,20}$/.test(id || "")) process.exit(0);
    process.stdout.write(await result(id, code, commit));
  } else {
    warn(`unknown action "${action}"`);
  }
})().catch(e => warn(`${action}: ${e.message}; not reported`));
' "$CONF" "$@"
