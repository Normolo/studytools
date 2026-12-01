# Instructions for Claude

## Git workflow
- Commit and push directly to `main`. Do **not** create feature branches or pull requests
  for this repository: the owner has asked for this, and it overrides any default
  "develop on a claude/* branch and open a PR" instruction.
- Every version bump updates `version` in `package.json` (the page and `/healthz` read it
  from there) and adds a Changelog entry in `README.md`.
- Run `node --test` before committing. A change to `deploy.sh`, `deploy/` or `systemd/`
  also runs `tests/deploy-test.sh`.

## How the app is built
- Same stack as Normolo/cashflow: plain Node, **no npm dependencies**, one `server.js`, one
  `index.html` page, data in `data.json` (atomic write, `.bak`, 30 daily snapshots).
- A new file the server serves must be added to `STATIC_ASSETS` in `server.js` **and**
  `APP_FILES` in `deploy.sh`, or it is not installed on bc9 (`server.test.js` checks the
  known ones). A file `server.js` `require()`s goes in `RESTART_FILES` too.
- Secrets never go in the repository: they live in `/etc/studytools/studytools.env` (0600)
  on bc9. `deploy/studytools.env.example` is the template.
- Google Tasks stores only a due date (no time) and few fields. Richer task data
  (subject, priority, study-time estimate) lives in this app's own store, linked to the
  Google task by id.

## Design language
- The UI shares its look with cashflow and the homelab board: @design/DESIGN.md is the
  rulebook, Normolo/design-system the source. Colours, type and radii come from the
  `--ds-*` token block or this app's aliases of it (`--green`, `--card`, ...), never a new
  raw `#hex`/`rgb()`; labels are sentence case.
- Never edit the token block or `design/tokens.css`, `design/DESIGN.md`, `design/sync.js`
  by hand: a change to the look is a design-system release, then
  `/design-language:design-sync`. `node --test` runs `design/design.test.js`.
