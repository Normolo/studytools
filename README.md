# Studytools

A study planner with its own task interface that will sync with **Google Tasks** and
**Google Calendar**. It is built like [cashflow](https://github.com/Normolo/cashflow): plain
Node with no dependencies, one page, a JSON data store, the shared design language, and a
bc9 install that updates itself from GitHub.

**Where it is today (v0.2.0): planning works, on its own.** Tasks, subjects and the Week
page are in. Google sign-in, and with it the sync with Google Tasks and your real Google
Calendar, comes next. Until then the Week page shows sample calendar events.

## How planning works

A task is a **task, not a calendar event**: it has a day you plan to do it, a start time
and a length, and separately a due date. That is how Google Tasks thinks of it too (a task
with a date). Google's API keeps only the date, so the time and length live here; once
the sync is in, the Google Task's date is the day you plan to do it.

- **Week** shows your whole week: your calendar's events in grey (read only), your
  planned tasks in their subject's colour, and each day's due dates as ⚑ flags. Each day
  says how much of 8:00 to 22:00 is still free, with a bar of busy, study and free time.
- **To slot in** lists the tasks with no day yet. Drag one onto the week. Or click it,
  and dashed blocks show the first free slot long enough for it on each day up to its due
  date: click one to plan it there.
- **Dragging** works like Notion Calendar: while you drag, the task stays where it was,
  faded, and a solid preview shows exactly where it will land, with its start and end
  time in the block and in the hour column, and the day it lands on lit up. Everything
  snaps to 15 minutes. Drag a task to move it, drag its top or bottom edge to change when
  it starts or ends, drag it onto *To slot in* to unplan it, and with a mouse, drag on
  an empty spot to draw a new task. Esc cancels a drag. It is saved on drop. **Undo**
  (the button in the message, or Ctrl+Z / ⌘Z) takes back the last change. Touch works too.
- **Split** turns one task into "part 1" (keeping its slot) and "part 2" (waiting to
  be slotted in), for work that needs two sittings.
- Click an empty time to add a task there; double-click a task to edit it. Esc closes the
  selection, Delete deletes the selected task, ← and → change week.
- **Today** lists today's and tomorrow's plan and what is coming due. **Tasks** lists
  everything; **Subjects** sets each subject's colour.
- **Settings → Trying it out** adds or removes sample tasks (marked as samples, so removing
  them never touches your own) and shows or hides the sample calendar events.

On a phone the Week page shows three days at a time, with *To slot in* as a strip above
the calendar.

## Running it by hand

```
node server.js                 # http://127.0.0.1:8092
PORT=9090 node server.js       # or: node server.js --port 9090
```

Run like that, the data (`data.json`, `data.json.bak`, `backups/`) sits beside `server.js`.
Set `STUDYTOOLS_DATA_DIR` to keep it somewhere else.

## Tests

```
node --test               # server, data store and design-language checks
tests/deploy-test.sh      # deploy.sh, the runner and the watcher, against a pretend host
```

---

## Installing on bc9

Everything below is done once, by hand, in this order. After step 4, a push to `main`
reaches bc9 by itself about a minute later.

| | Step | Where |
|---|---|---|
| 1 | Give bc9 read access to the repository | bc9 + GitHub |
| 2 | Install the app | bc9 |
| 3 | Put it on the tailnet (the backup address) | bc9 |
| 4 | Switch on automatic updates | bc9 |
| 5 | Put it on the internet through Cloudflare, behind Access | Cloudflare dashboard |
| 6 | Optional: show deploys on GitHub | GitHub + bc9 |
| 7 | Optional: add it to the phone's home screen | phone |

### 1. Give bc9 read access to the repository

The repository is private, so bc9 pulls it with its own **read-only deploy key**, the same
way it pulls cashflow. As **bu0** on bc9 (never root):

```
ssh-keygen -t ed25519 -N '' -C "bc9 studytools deploy (read-only)" -f ~/.ssh/id_ed25519_studytools_deploy
cat ~/.ssh/id_ed25519_studytools_deploy.pub
```

On GitHub, open **Normolo/studytools → Settings → Deploy keys → Add deploy key**
(`https://github.com/Normolo/studytools/settings/keys/new`). Title `bc9 deploy (read-only)`,
paste the key, and leave **Allow write access unticked**. (If `gh` is signed in on bc9,
`gh repo deploy-key add ~/.ssh/id_ed25519_studytools_deploy.pub --repo Normolo/studytools --title "bc9 deploy (read-only)"`
does the same.)

Back on bc9, give the key its own SSH name and clone with it:

```
printf '\nHost github-studytools\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/id_ed25519_studytools_deploy\n  IdentitiesOnly yes\n' >> ~/.ssh/config
git clone git@github-studytools:Normolo/studytools.git ~/studytools-deploy
```

`~/studytools-deploy` is the checkout bc9 deploys from. Never edit files in it: a checkout
with uncommitted changes is never pulled.

### 2. Install the app

```
cd ~/studytools-deploy
./deploy.sh status        # what it would do; changes nothing
sudo ./deploy.sh
```

The first deploy creates the service user `studytools`, the directories below, the
systemd unit `studytools.service` (enabled at boot), and `/etc/studytools/studytools.env`
from the example. It starts the service on `127.0.0.1:8092` and checks `/healthz`. It ends
with a summary, one line per part; every line should say `updated` or `unchanged`.

Check it answers:

```
curl -s http://127.0.0.1:8092/healthz     # {"ok":true,...}
systemctl status studytools
```

| Path | What |
|---|---|
| `/home/bu0/studytools-deploy` | The checkout bc9 deploys from (read-only deploy key) |
| `/opt/studytools/` | The installed app (root's, read-only to the service) and `deployed.json` |
| `/var/lib/studytools/` | The data: `data.json`, `data.json.bak`, `backups/` |
| `/etc/studytools/` | `studytools.env` (0600: settings and, later, the Google client secret), `deploy.env`, `github.env` (optional) |
| `/usr/local/lib/studytools/` | The deploy runner, watcher and GitHub reporter |
| `/var/lib/studytools-watch/`, `/var/lib/studytools-deploy/` | The watcher's state; the deploy log and the runner's status |

The port is 8092 so it sits beside cashflow (8080) and the homelab board (8091). To change
it, set `PORT=` in `/etc/studytools/studytools.env` (`sudoedit`), run `sudo ./deploy.sh`,
and change the tunnel and `tailscale serve` to match.

### 3. Put it on the tailnet (the backup address)

bc9's tailnet HTTPS address already serves the homelab board on the default port 443 (and
something else on 3000), so Studytools gets its own HTTPS port on the same name:

```
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8092
tailscale serve status
```

It is then at `https://<bc9's MagicDNS name>.<tailnet>.ts.net:8443`, with automatic TLS,
for devices on the tailnet only. The setting survives reboots. To remove it:
`sudo tailscale serve --https=8443 off`.

### 4. Switch on automatic updates

`deploy.sh` installs the watcher and the runner but never switches them on. Letting bc9
deploy itself as root is your decision, made once:

```
sudo systemctl enable --now studytools-deploy.path
sudo systemctl enable --now studytools-watch.timer
```

From then on, the watcher checks `main` once a minute (as bu0, with `git ls-remote`). When
`main` moves, it leaves a request that the root runner picks up and passes to
`deploy.sh`. A change to `index.html` is just a file copy; a change to `server.js` or the
unit restarts the service and checks `/healthz` again.

| To | Run on bc9, in `~/studytools-deploy` |
|---|---|
| Deploy `main` now | `sudo ./deploy.sh` |
| See what a deploy would change | `./deploy.sh status` |
| See what is deployed | `cat /opt/studytools/deployed.json` |
| Read every deploy's summary | `cat /var/lib/studytools-deploy/deploy.log` |
| See how the last automatic deploy went | `cat /var/lib/studytools-deploy/status.json` |
| Follow the app's log | `journalctl -u studytools -f` |
| Stop automatic updates | `sudo systemctl disable --now studytools-watch.timer studytools-deploy.path` |

Undoing a commit that is already on `main` is a new commit (`git revert`), pushed like any
other.

### 5. Put it on the internet through Cloudflare, behind Access

bc9 already runs `cloudflared` as a service for `dashboard.b-borg.net`. A host can run that
service for only one tunnel, so the simplest route is a **new public hostname on bc9's
existing tunnel**, not a second tunnel. (The example below uses `study.b-borg.net`; pick any
name.)

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels**, select bc9's
   tunnel and choose **Edit → Public Hostname → Add a public hostname**.
2. Subdomain `study`, domain `b-borg.net`, path empty. Service: type **HTTP**, URL
   **`localhost:8092`**. Save. Cloudflare creates the DNS record itself.

   If the tunnel was set up from a config file instead (it says "locally managed"), add
   this before the catch-all `- service: http_status:404` line in `/etc/cloudflared/config.yml`
   and run `sudo systemctl restart cloudflared`:

   ```
   - hostname: study.b-borg.net
     service: http://localhost:8092
   ```

   And if you would rather have a **separate tunnel**, create it under **Networks → Tunnels →
   Create a tunnel → Cloudflared**, but do not run the `cloudflared service install` command
   it shows on bc9, since that would replace the existing service. Run it on another host,
   or keep everything on bc9's tunnel as above.

3. **Put Access in front of it before you use it.** The app has no login of its own, and
   it will hold your Google sign-in. Open **Zero Trust → Access → Applications → Add an
   application → Self-hosted**: name `Studytools`, application domain
   `study.b-borg.net`, session duration as you like. Add a policy: action **Allow**,
   include **Emails** = your own address. Save.
4. Check it from a phone on mobile data: `https://study.b-borg.net` should show the Access
   login first, then the app.

Put the address in `/etc/studytools/studytools.env` as `PUBLIC_URL=https://study.b-borg.net`
(`sudoedit`, then `sudo ./deploy.sh`). The Google sign-in will use it for its redirect
address.

### 6. Optional: show deploys on GitHub

With a token, every deploy shows in the repository's **Environments → bc9** box and on its
**Deployments** tab.

1. Create a fine-grained token at `https://github.com/settings/personal-access-tokens/new`:
   resource owner `Normolo`, **only select repositories → Normolo/studytools**,
   repository permission **Deployments: Read and write**, nothing else.
2. On bc9:

   ```
   cd ~/studytools-deploy
   sudo install -o root -g root -m 0600 deploy/github.env.example /etc/studytools/github.env
   sudoedit /etc/studytools/github.env     # paste the token; GITHUB_SITE_URL=https://study.b-borg.net
   sudo ./deploy.sh                        # ends with: github  reported: success
   ```

To stop, delete `/etc/studytools/github.env` and revoke the token.

### 7. Optional: on the phone's home screen

Open the address in Safari, then **Share → Add to Home Screen**. It opens full-screen, like
an installed app. (Android Chrome: **⋮ → Add to Home screen**.)

### Later: Google sign-in

This needs nothing yet. When the sync is built, it will need an OAuth client from Google
Cloud (APIs: Google Tasks and Google Calendar; redirect URI under `PUBLIC_URL`), with its ID
and secret in `studytools.env`. Set the OAuth app's publishing status to **In production**:
in **Testing**, Google signs you out every 7 days. These steps will be written here when
the sync arrives.

---

## Files

| File | Purpose |
|---|---|
| `server.js` | HTTP server (built-in modules only): page, docs, `/healthz`, `/api/*`, data store |
| `planner.js` | Pure planning logic shared by the page and the server: dates, task checks, split, free time, suggested slots, sample data |
| `index.html` | The page: Today, Week, Tasks, Subjects and Settings |
| `package.json` | The version (shown in the top bar and `/healthz`) and `npm test` |
| `marked.min.js` | Markdown renderer for the docs page, vendored (no CDN) |
| `favicon.png`, `apple-touch-icon.png`, `icon-512.png`, `manifest.webmanifest` | Browser and home-screen icons |
| `deploy.sh` | The only way the installed app is updated |
| `deploy/` | The root runner, the unprivileged watcher, the GitHub reporter, and env file templates |
| `systemd/` | The app's unit, and the runner's and watcher's units |
| `design/` | The shared design language from Normolo/design-system, and its checks |
| `planner.test.js`, `server.test.js`, `tests/deploy-test.sh` | Tests |

## API

| Method | Path | Description |
|---|---|---|
| GET | `/` | The page |
| GET | `/readme` | This README as a themed page (the **Docs** link) |
| GET | `/healthz` | `{ok, tasks, ts, version, deployed, backups}`; `500 {ok:false}` when `data.json` is unreadable |
| GET | `/api/data` | Everything: `{settings, tasks, subjects, version, deployed}` |
| PUT | `/api/settings` | Update settings (`weekStartsOn`: 0 or 1, `sampleCalendar`: true/false) |
| POST | `/api/tasks` | Add a task: `title`, `notes`, `subject`, `due`, `date` (the planned day), `start` (minutes after midnight), `minutes` (length) |
| PUT | `/api/tasks/:id` | Change any of those fields, or `done` |
| DELETE | `/api/tasks/:id` | Delete a task |
| POST | `/api/tasks/:id/split` | Split into part 1 (keeps its slot) and part 2 (unplanned); `firstMinutes` optional |
| POST, PUT, DELETE | `/api/subjects`, `/api/subjects/:id` | Subjects: `name`, `colour` (0 to 5). Deleting one keeps its tasks |
| GET | `/api/calendar?from=YYYY-MM-DD&days=N` | Calendar events for the Week page. Sample events (`demo: true`) until Google Calendar is connected |
| POST, DELETE | `/api/sample` | Add (`{today}`) or remove the sample tasks and subjects |
| GET | `/api/events` | Server-sent events: `change` after every save, so other tabs re-fetch |

## Data

On every save the server copies `data.json` to `backups/data-YYYY-MM-DD.json` (once a day,
30 kept), copies it to `data.json.bak`, writes `data.json.tmp` and renames it over
`data.json`, which is atomic. If `data.json` cannot be read, `/healthz` returns 500 and
every save is refused with 503 until the file is restored from `.bak` or `backups/`.

## Design language

The look is shared with cashflow and the homelab board through **Normolo/design-system**.
The `--ds-*` token block at the top of `index.html`'s style (and the docs page's, in
`server.js`) is copied from `design/tokens.css` by `design/sync.js`; never edit it by hand.
`node --test` fails if the block drifts, if a new raw colour appears, if a font size is off
the scale, or if a label is in Title Case. To change the look, release it in
Normolo/design-system, then run `/design-language:design-sync` here.

## Changelog

### v0.2.1 — 2026-12-01
- Dragging like Notion Calendar: a live preview with the exact time, marks in the hour
  column and the target day lit up, while the task stays faded in place; drag the top
  edge to change the start; drag on an empty spot to draw a new task; Esc cancels.
- Google sync plan written (tailnet sign-in only for now).

### v0.2.0 — 2026-12-01
- Tasks with a planned day, time and length, and a separate due date. Subjects with colours.
- Week page: the whole week with calendar events, free time per day and due dates; drag to
  move, drag the edge to resize (15-minute snap), drag from *To slot in*, undo; suggested
  free slots for the selected task; split. Three days at a time on a phone.
- Today and Tasks pages; sample tasks and sample calendar events to try it out.

### v0.1.0 — 2026-12-01
- First version: the bare-bones shell. Top bar with Today, Tasks, Planner, Subjects and
  Settings; theme switching; settings saved on the server; docs page; `/healthz`.
- bc9 install ported from cashflow: systemd service on 127.0.0.1:8092, `deploy.sh`, the
  watcher and runner for automatic updates, optional GitHub deploy reporting.
- Install steps for bc9, the tailnet address and the Cloudflare hostname behind Access.
