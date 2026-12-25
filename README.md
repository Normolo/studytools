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
  The 30 minutes before and after each event (striped) are kept clear for getting there
  and back: not free, and no slot is suggested in them. Settings → Planning sets how long.
- **To slot in** lists the tasks with no day yet. Drag one onto the week. Or click it,
  and dashed blocks show the free slots long enough for it on the days shown (up to 4 a
  day; orange ones are after its due date): click one to plan it there.
- **Dragging** works like Notion Calendar: while you drag, the task stays where it was,
  faded, and a solid preview shows exactly where it will land, with its start and end
  time in the block and in the hour column, and the day it lands on lit up. Everything
  snaps to 15 minutes. Drag a task to move it, drag its top or bottom edge to change when
  it starts or ends, drag it onto *To slot in* to unplan it, and with a mouse, drag on
  an empty spot to draw a new task. Esc cancels a drag. It is saved on drop. **Undo**
  (the button in the message, or Ctrl+Z / ⌘Z) takes back the last change. Touch works too.
- **Time taken**: ticking a task off asks how long it really took (its planned length is
  picked already; ± chips or an exact time change it, Skip leaves it out). It shows on the
  task as "took …", the task sheet can change it, and the Subjects page compares time taken
  with time planned, per subject and in all, so you can see which estimates run long.
- **Duplicate** (on a selected task, in its edit dialog, or for many at once in select mode)
  copies a task: title, subject, length, deadline, notes and past paper details. One task
  opens the new-task sheet filled in, to change what differs before Save; in select mode the
  copies are made at once. Copies are not done and wait in "To slot in".
- **Split** turns one task into "part 1" (keeping its slot) and "part 2" (waiting to
  be slotted in), for work that needs two sittings.
- **Merge N parts** (on a selected part, or in its edit dialog) puts split parts back
  together: the lengths add up, the title loses "(part N)", it keeps part 1's slot (or the
  first planned part's), the earliest deadline and every note, and it is done only if every
  part was. In Select mode, **Merge** joins any tasks you picked, into the first one
  picked. At most 12 hours together; Undo splits them again.
- Click an empty time to add a task there; double-click a task to edit it. Esc closes the
  selection, Delete deletes the selected task, ← and → change week.
- **Today** lists today's and tomorrow's plan and what is coming due. **Tasks** lists
  everything; **Subjects** lists your subjects. Each gets its own
  colour from a hash of its name, skipping colours already taken, and keeps it when renamed.
  Click the colour to pick another; one that another subject has can't be picked. There are
  24; after that, archived subjects' colours are used again.
- **Settings → Trying it out** adds or removes sample tasks (marked as samples, so removing
  them never touches your own) and shows or hides the sample calendar events.

On a phone the Week page shows three days at a time, with *To slot in* as a strip above
the calendar. The menu is a tab bar at the bottom (Today, Week, Tasks, Exams, and More for
Reminders, Subjects, Settings and the docs). A task or reminder opens as a sheet from the
bottom, like an iPhone app: Cancel and Save at the top, the fields as a list with the value
on the right (the phone's own date, time and list pickers), Today / Tomorrow / None under
*Planned for*. Drag the sheet's top down, or tap above it, to close it.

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
| 5 | Later, optional: put it on the internet through Cloudflare, behind Access | Cloudflare dashboard |
| 6 | Optional: show deploys on GitHub | GitHub + bc9 |
| 7 | Optional: add it to the phone's home screen | phone |
| 8 | Connect Google (your calendar on the Week page) | Google Cloud + bc9 + the app |
| 9 | Optional: the Claude connector (Claude sees and changes your plan) | bc9 + Cloudflare + Claude |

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

### 5. Later, optional: put it on the internet through Cloudflare, behind Access

Skipped for now: the tailnet address is the only one, and Google sign-in uses it. Come back
to this when you want the app away from the tailnet.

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

To sign in to Google through this address instead, add
`https://study.b-borg.net/auth/google/callback` as a redirect URI on the Google client
(step 8) and set `PUBLIC_URL=https://study.b-borg.net` in `/etc/studytools/studytools.env`.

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

### 8. Connect Google

Studytools signs in to your Google account to show your Google Calendar on the Week page
(it changes nothing there but its own "Study Time" events, and those only once you turn
them on), and asks for Google Tasks too, for the task sync and the reminders. Sign-in goes through the tailnet address, so it works from any device
on your tailnet. About 15 minutes, once.

**In Google Cloud** (console.cloud.google.com, signed in with the Google account whose
calendar you use):

1. **Create a project.** Project picker at the top → **New project** → name `Studytools`
   → **Create**, then make sure it is the selected project.
2. **Switch on the two APIs.** **APIs & Services → Library**: search **Google Calendar
   API** → **Enable**. Back to the Library: **Google Tasks API** → **Enable**.
3. **Describe the app.** **Google Auth Platform** (or **APIs & Services → OAuth consent
   screen**) → **Get started**: app name `Studytools`, user support email = yours →
   **Audience: External** → contact email = yours → agree → **Create**.
4. **Publish it.** **Google Auth Platform → Audience** → **Publish app** → **Confirm**.
   It now says *In production*. This matters: in *Testing*, Google ends the sign-in every
   7 days. You do **not** need Google's verification; you will see a one-time "Google
   hasn't verified this app" screen when you sign in (step 9). You can leave **Data access**
   empty: the app asks for its permissions when you sign in.
5. **Make the client.** **Google Auth Platform → Clients → Create client**: application
   type **Web application**, name `Studytools bc9`. Under **Authorized redirect URIs** →
   **Add URI**: `https://bc9.tail20db3.ts.net:8443/auth/google/callback` (exactly,
   with `:8443`). Leave *Authorized JavaScript origins* empty. **Create**.
6. **Copy the client ID and the client secret** from the dialog (the secret is shown once;
   if you lose it, add a new secret on the client's page).

**On bc9:**

7. Put them in the env file:

   ```
   sudoedit /etc/studytools/studytools.env
   ```

   and add (or change) these three lines:

   ```
   PUBLIC_URL=https://bc9.tail20db3.ts.net:8443
   GOOGLE_CLIENT_ID=1234567890-abc...apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=GOCSPX-...
   ```

8. Restart the app and check it read them:

   ```
   sudo systemctl restart studytools
   curl -s http://127.0.0.1:8092/healthz     # ... "google":{"configured":true,"connected":false ...}
   ```

**In the app:**

9. Open `https://bc9.tail20db3.ts.net:8443/#settings` → **Google account → Connect
   Google**. Pick your account. On "Google hasn't verified this app": **Advanced → Go to
   Studytools (unsafe)**. That warning only means Google has not reviewed an app you made
   for yourself. Tick **both** boxes (*See your calendars*, *Create, edit and delete your
   tasks*) → **Continue**.
10. You land back on Settings, showing **Connected** and your calendars. The ones ticked
    in Google Calendar are ticked here too; untick any you don't want on the Week page
    (holidays, birthdays). The Week page now shows your real events instead of the
    samples.
11. Under **Google Tasks**, pick your lists: **Study tasks** (e.g. *UoM Tasks*) and
    **Reminders** (e.g. *UoM Reminders*). Before picking the study list, set **Dates
    coming from Google are** to what the dates already in that list mean: *the planned
    day* (the default) or *the due date*. Picking the study list syncs it straight away:
    its open tasks appear on the Week page (dated ones on their day, the others in *To slot
    in*), and the tasks you already had here go into that list.

**If something goes wrong:**

- *"Google sign-in is not set up on this server yet"* in Settings: it lists what is
  missing from the env file. Fix it, then step 8 again.
- *Error 400: redirect_uri_mismatch* from Google: the redirect URI in step 5 differs from
  `PUBLIC_URL` + `/auth/google/callback`. Settings shows the exact one it uses.
- *"Google sign-in did not work"*: `journalctl -u studytools -n 20` says why.
- *"Sign in again"* later: Google stopped accepting the sign-in (you removed access in
  your Google account, or the app is still in *Testing*). Check step 4, then **Reconnect**.

The sign-in is kept in `/var/lib/studytools/google.json` (mode 0600, readable only by the
app's user, not in `data.json` or its backups). **Disconnect** in Settings deletes it and
tells Google to revoke it. To add the Cloudflare address later, add its callback as a second
redirect URI on the Google client and change `PUBLIC_URL` (see step 5).

---

## Claude connector

Studytools is also an **MCP server**, so you can add it to Claude as a custom connector and
say things like "push my stats revision to Thursday evening", "what's left to slot in this
week?", "tick off the reminder about the library book" or "my exam moved, replan my papers".

Claude works through the same store and checks as the page: a task it moves goes to Google
Tasks and moves its Study Time event by itself, and the page updates live. Calendar events
stay read only. The tools:

| Tool | What it does |
|---|---|
| `get_overview` | Today's date and time zone, today's and tomorrow's plan, to slot in, overdue, deadlines, next exams, subjects, limits |
| `list_tasks` | Tasks by status, days, subject or words |
| `get_schedule` | Day by day: events, planned tasks, deadlines and free gaps (travel buffer kept clear) |
| `create_task`, `update_task`, `delete_task` | Add; move, unplan, change or tick off; delete |
| `split_task`, `merge_tasks`, `clone_task` | As on the Week page; `clone_task` can plan the copy straight away |
| `find_free_slots` | Free slots long enough for a task or a length |
| `plan_tasks` | Auto-plan (or replan given tasks) within your limits; only a suggestion unless `apply` |
| `list_exams`, `create_subject` | Exams from the calendar; a new subject |
| `list_volumes`, `find_pages`, `add_page_entry` | Notebooks: volumes and next free pages; where something was written down; log pages (at the next free page unless given) |
| `list_reminders`, `create_reminder`, `update_reminder`, `delete_reminder` | The reminders list in Google Tasks |
| `sync_with_google` | Sync with Google Tasks now |

**How the sign-in works.** Claude's servers call `https://study.b-borg.net/mcp`, so that
path has to get past Cloudflare Access, which Claude cannot sign in to. The app therefore has
its own OAuth sign-in for it: Claude registers itself, sends you to an approval page, and gets
a token that only works on `/mcp`. The approval page stays behind Access (you sign in to
Access as usual) and also asks for a passphrase that only bc9 knows. Only Claude's own
redirect addresses are accepted, tokens are stored as hashes (`mcp-auth.json`, 0600), access
tokens last an hour, and **Settings → Claude connector → Sign Claude out** revokes everything.
With `MCP_URL` or `MCP_PASSPHRASE` unset, all of it is off (404).

### 9. Optional: turn on the Claude connector

1. **bc9.** Make a passphrase (`openssl rand -base64 24`) and add to
   `/etc/studytools/studytools.env` (`sudo nano`):

   ```
   MCP_URL=https://study.b-borg.net/mcp
   MCP_PASSPHRASE=<the passphrase>
   ```

   Then `sudo systemctl restart studytools`. Settings → Claude connector shows the address.
   `PUBLIC_URL` (Google sign-in) stays as it is.

2. **Cloudflare: let Claude through to the connector paths only.** In Zero Trust, open
   **Access → Applications → Add an application → Self-hosted** (in the newer dashboard:
   **Access controls → Applications**). Name it `Studytools connector`. Add these
   destinations, all on `study.b-borg.net`, one per path:

   | Path |
   |---|
   | `mcp` |
   | `oauth/token` |
   | `oauth/register` |
   | `.well-known/oauth-protected-resource` |
   | `.well-known/oauth-protected-resource/mcp` |
   | `.well-known/oauth-authorization-server` |

   Add one policy: action **Bypass**, include **IP ranges** = `160.79.104.0/21` (where
   Claude's servers connect from, [Anthropic's published range](https://platform.claude.com/docs/en/api/ip-addresses)).
   Save. Access uses the most specific match, so these paths skip the login for Claude's
   servers only, and everything else on `study.b-borg.net`, `/oauth/authorize` included,
   stays behind your existing `Studytools` application.

   If connecting later says it cannot reach the server, check **Security → Events** for the
   zone: Bot Fight Mode or a WAF rule may be challenging Claude. Add a WAF custom rule with
   action **Skip** for `ip.src in {160.79.104.0/21}` and those paths.

3. **Check it** on bc9: `curl -si -X POST http://127.0.0.1:8092/mcp | head -5` must answer
   `401` with `WWW-Authenticate: Bearer resource_metadata="https://study.b-borg.net/..."`.
   (From your own machine the address still shows the Access login: the bypass is only for
   Claude's range.)

4. **Claude.** In Claude (web or desktop): **Settings → Connectors → Add custom connector**,
   name `Studytools`, URL `https://study.b-borg.net/mcp`, leave the OAuth fields empty, Add,
   then **Connect**. A browser tab opens: sign in to Access if it asks, type the passphrase,
   **Approve**. Back in Claude, turn the connector on in a chat and ask "what's on my plan
   today?".

Claude Code from your laptop does not come from that IP range, so it is not let through by
this policy; that is on purpose.

## Auto-plan

**Auto-plan** on the Week page suggests a day and time for every task still to slot in,
over the next 4 weeks. It only suggests: the sessions show as dashed blocks (on the Week
and Month views), clicking one leaves it out, and nothing is booked until you press
**Accept** (one Undo takes it all back). Once accepted they are normal tasks you can drag.

It keeps to the limits in Settings → Planning:

- **Study a day at most** (3 h by default), counting what is already planned that day,
  done or not. A task longer than the cap only goes on a day with nothing else planned.
- **Past papers a day at most** (1).
- **Study hours** (9:00 to 20:00), the time kept clear around events, and a **break
  between sessions** (15 minutes).
- The soonest deadline goes first; a past paper with no deadline of its own is due the day
  before its exam. An exam's papers are spread over the days before it, oldest year first,
  so the newest one is the last before the exam.
- A task that only fits after its deadline is still suggested, with a warning in the bar;
  one with no room in 4 weeks is listed there too.

**Replan** on one task opens the Week page with that task picked: every free slot it fits
in shows as a dashed block (orange after its deadline), and clicking one moves it there.
On several tasks (Tasks page: Select, then Replan in the bar) it does the same as
Auto-plan for just those tasks, planned or not: only they move, everything else stays put,
and the new slots are a preview until you press **Move**. While it shows, the tasks' old
blocks are hidden.

In the preview, one suggestion at a time is outlined and its **other free slots** show as
lighter blocks (up to 4 a day, orange after its deadline): click one to take that slot
instead. Click another suggestion to see its options, and × leaves one out.

Not yet: re-planning by itself when you skip or move a session.

## Exams and past papers

- **Exams come from your calendar.** Any event in the calendars shown on the Week page whose
  title ends in "Exam" (like "Rings Exam") or starts with "Exam:" is an exam. Its name is the
  title without that word. Its module code (MAT2113) is taken from the title or the
  description, and its room from the location. Nothing is written to Google Calendar. On
  the Week view an exam has a red outline and a ★.
- **Subjects can have a module code** (Subjects page). An exam belongs to the subject with
  its code, else to the subject with its name. The Exams page offers to add a missing one.
- **A past paper is a task** whose title says "past paper", "exam paper" or "PP", or "paper"
  with a year ("Rings paper 2023"). Its year comes from the title. The task dialog's
  "Past paper" part can say yes or no by hand, set the year, or pick the exam.
- **Each paper is linked to an exam**: the one picked on the task, else the next exam of the
  task's subject, else the next exam whose code or name is in the title. Until you set your
  own deadline, the exam day is shown as the paper's deadline (★ Rings exam Wed 27 Jan),
  and suggested slots stop the day before the exam.
- **The Exams page** shows each exam coming up with a countdown, papers done (1 of 3) and
  the study planned for its subject before it, then its papers by year. "+ Past paper"
  adds one. Papers with no exam coming up are listed under the exams, and past exams fold
  away at the bottom.
- Studytools doesn't plan papers by itself: you drag them onto the week, or pick one to see
  suggested slots.

## Notebooks

The **Notebooks** tab logs your handwritten foolscap pages, so you can find where you wrote
something down. It replaces the separate Foolscap Volumes page and keeps its data in
Studytools, so it works on the phone too.

- **A volume** is one physical stack of pages: a name, a description, its first page
  number, a colour, and optionally a group (like "Matriculation"). Archive a full one: it
  folds away under "Archived" and takes no new pages, but stays searchable.
- **A page entry** is a page or a range (`126 - 129`, `163`) in a volume, with a unit code
  (MAT1211), a title, notes and tags. A page you log twice is flagged but can still be
  saved. Each volume shows its pages in order, with the page numbers you skipped as
  "Not logged yet" slots, and the sidebar names the next free page.
- **Subjects link by module code**: an entry whose unit code is a subject's code belongs
  to that subject. The Subjects page shows each subject's number of entries, which opens
  them in Notebooks.
- **Tasks**: when you tick a task off, the "How long did it take?" sheet can log the pages
  you wrote for it ("Log it in my notebook"), starting at the next free page of your
  current volume. The entry is linked to the task, and the task shows a ✎ chip with its
  pages (Vol 2 p.225–233) everywhere it is listed. The entry sheet can also link a task.
- **Search** finds entries in every volume, archived ones too, by words in the title,
  notes, unit or tags, or by a page number inside a range. It also lists the tasks that
  match. The subject filter and the tag chips narrow it down.
- **Statistics** (the switch next to the title) counts everything logged, archived volumes
  too: volumes, entries, unit codes, pages, and the largest volume; a table by volume with
  the pages skipped between its first and last entry; a table by unit; and the last ten
  entries added. Press a row to open the volume, the unit's pages or the entry. A page
  logged twice counts once. The bars by unit are split by your three most used tags:
  "proofs (ai)" counts as "proofs", a tag that only repeats the unit code is left out, and
  a page with several tags counts under the most used one.
- **Your notes on exam cards** (off by default; Settings → Notebooks): each exam card lists
  the entries for its subject's code, with tag filters and their volumes.
- **Import** (Notebooks, or Settings → Notebooks) reads a Foolscap Volumes data file. A
  volume with the same name takes the new pages and pages already here are skipped, so a
  file can be imported again safely. Give a group and tick "Import as archived" for old
  sets such as the matriculation booklets. The old app's colours become the nearest of the
  six subject colours.
- The Claude connector can search and log pages: `list_volumes`, `find_pages`,
  `add_page_entry`.

## Subjects after the semester

Archive a subject on the Subjects page when its semester is over. It leaves the subject
pickers (the task sheet, select mode, the exam card's "give a subject this code") so they
only show this semester's units. Its tasks, statistics and notebook pages stay, and it
waits under "Archived subjects", where Unarchive brings it back.

## Study Time in Google Calendar

Turn it on in **Settings → Google account → Study Time in Google Calendar**: pick the
calendar (your main one, or any you can edit). From then on every task with a day and a time,
from now to 60 days ahead, is in a **"Study Time"** event there, with the tasks and their
times in the description, so others see you as busy and your phone's calendar shows it. They are always blue
(Google's *Blueberry*), whatever the calendar's own colour.
Back-to-back tasks (15 minutes apart or less) share one event; *One per task* is the other
choice. Moving, resizing, unplanning or deleting a task moves, resizes or removes its event
within a few seconds (and every 5 minutes as a check). Events that already ended are left as
a record. Turning it off, or picking another calendar, removes the upcoming ones.

Studytools only ever changes its own events: each carries the private property
`studytools=1`, which is how it finds them again, and it never shows them as calendar events
on the Week page (the tasks are there already). It needs the
`calendar.events` permission, so after updating, **sign in to Google again** once (the
Settings card has the button) and tick *View and edit events on all your calendars*.

## Notifications

Studytools sends real notifications to the iPhone home-screen app (iOS 16.4 or later) and to
desktop browsers, with Web Push. Turn them on in **Settings → Notifications** on each device:
on iPhone, open Studytools from the home screen first (Safari itself cannot get them), tap
**Turn on notifications** and allow them. **Send a test** checks the whole path.

| Notification | When (Settings) | What it says |
|---|---|---|
| Morning plan | every morning, 7:00 by default | today's and tomorrow's sessions with their times and total, deadlines today and tomorrow, the next exam within two weeks |
| Before a session | 10 minutes before each planned session | its title, time, length and deadline |
| Evening check | 21:00 | today's sessions not marked done, if there are any |

Each can be turned off. Quiet hours (23:00 to 7:00) hold everything back, and what falls in
them is not sent later. The home-screen icon's badge shows today's open sessions.

How it works: bc9 makes a key pair once (`push.json` in the data folder, 0600, together
with the devices that turned notifications on) and every half minute checks what is due.
Each notice is sent once, and only within its window, so a restart never repeats one or
sends it hours late. It goes out through the device's push service (Apple's for an
iPhone), so it arrives off the tailnet too; tapping it opens the app, which needs the
tailnet. bc9 needs outbound HTTPS to the push services. A device that has gone (app
removed, notifications turned off) is dropped the first time its push service says so.
Nothing to set up on bc9: `webpush.js` does the encryption with Node's own crypto, no
packages.

## Google Tasks

**Study tasks** sync both ways with the list picked in Settings, about a minute after a
change on either side (or at once with **Sync now**):

| Studytools | Google Tasks |
|---|---|
| Title, notes, done | Title, notes, done (both ways) |
| Planned day | The task's date (both ways). A new date from Google drops the start time |
| Start time, length, subject | Not in Google (it has no fields for them) |
| Due date | The last line of the notes: `Due Fri 4 Dec · Studytools` (taken off again when notes come back) |

When both sides changed the same field since the last sync, the newer edit wins. A task
deleted on one side is deleted on the other. Finished tasks already in the list when it is
first linked stay in Google only. Sample tasks never go to Google. With **Dates coming from
Google are: the due date**, a task that comes in from Google keeps its date as the due date,
and Google keeps that date until you plan the task, when it becomes the planned day.

**Reminders** (questions for lecturers and the like) are read and written straight to their
own list: the Reminders page shows its open ones by day, adds, ticks off, edits and deletes
them in Google, and keeps nothing of its own.

A task can be **linked** to open reminders (say "Ask about question 3" with the problem
sheet it is about): pick them under *🔔 Linked reminders* in the task sheet, or the tasks
under *◷ Linked tasks* in the reminder sheet. The link is kept on the task here, as the
reminder's Google id (`reminders` in the task), so Google is not changed. Each side shows
the other as a chip; ticking off a task with an open linked reminder offers **Tick off**
for the reminder too, and the other way round. Merging split parts keeps every link.

**→ Task** on a reminder (or **Make it a task** in its sheet) moves it to your tasks: the
task sheet opens with its title, notes and day (as the planned day), you pick the subject
and length, and on Save the reminder is deleted from the list. Cancel changes nothing;
Undo puts the reminder back and removes the task.

## Files

| File | Purpose |
|---|---|
| `server.js` | HTTP server (built-in modules only): page, docs, `/healthz`, `/api/*`, data store |
| `google.js` | Google sign-in (OAuth with PKCE, token in `google.json`, 0600), reading Google Calendar, the Google Tasks calls |
| `sync.js` | Two-way sync of study tasks with a Google Tasks list (merge and runner) |
| `notebooks.js` | Notebooks logic shared by the page and the server: page ranges, volume and entry checks, next free page, skipped pages, search, statistics, the Foolscap Volumes import |
| `planner.js` | Pure planning logic shared by the page and the server: dates, task checks, split, free time, suggested slots, sample data |
| `studycal.js` | Study Time events: blocks from planned tasks, matched to Studytools' own events and created, moved or deleted |
| `notify.js` | Which notifications are due now (morning plan, before a session, evening check, quiet hours) |
| `webpush.js` | Web Push sending: VAPID keys, payload encryption, the device list in `push.json` |
| `mcp.js` | The Claude connector: `/mcp` (MCP over Streamable HTTP) and its tools |
| `mcp-auth.js` | The connector's OAuth sign-in: metadata, registration, the approval page, tokens (`mcp-auth.json`, 0600) |
| `sw.js` | Service worker: shows the notifications and opens the app when one is tapped |
| `index.html` | The page: Today, Week, Tasks, Exams, Notebooks, Reminders, Subjects and Settings |
| `package.json` | The version (shown in the top bar and `/healthz`) and `npm test` |
| `marked.min.js` | Markdown renderer for the docs page, vendored (no CDN) |
| `favicon.png`, `apple-touch-icon.png`, `icon-512.png`, `manifest.webmanifest` | Browser and home-screen icons |
| `deploy.sh` | The only way the installed app is updated |
| `deploy/` | The root runner, the unprivileged watcher, the GitHub reporter, and env file templates |
| `systemd/` | The app's unit, and the runner's and watcher's units |
| `design/` | The shared design language from Normolo/design-system, and its checks |
| `planner.test.js`, `notebooks.test.js`, `server.test.js`, `google.test.js`, `sync.test.js`, `mcp.test.js`, `tests/deploy-test.sh` | Tests (Google ones against a fake Google) |

## API

| Method | Path | Description |
|---|---|---|
| GET | `/` | The page |
| GET | `/readme` | This README as a themed page (the **Docs** link) |
| GET | `/healthz` | `{ok, tasks, pageEntries, ts, version, deployed, backups, google: {configured, connected, needsReconnect}, push, mcp: {enabled, connections, lastUsed}}`; `500 {ok:false}` when `data.json` is unreadable |
| GET | `/api/data` | Everything: `{settings, tasks, subjects, volumes, entries, version, deployed}` |
| PUT | `/api/settings` | Update settings (`eventBuffer`: minutes kept clear around events; auto-plan's `planCap` (minutes a day), `planPapers`, `planFrom`/`planTo` (minutes after midnight), `planBreak`; `weekStartsOn`: 0 or 1, `sampleCalendar`: true/false, `calendarChoice`: `{calendarId: shown}`, `tasksList`, `remindersList`: Google Tasks list ids or null, `tasksDatesAs`: `planned` or `due`; `examNotes`: true to list notebook pages on exam cards) |
| GET | `/auth/google` | Start the Google sign-in (redirects to Google) |
| GET | `/auth/google/callback` | Where Google sends you back; lands on Settings with `?google=connected` (or `denied`, `expired`, `error`) |
| GET | `/api/google` | `{configured, missing, redirectUri, connected, email, needsReconnect, calendarAccess, tasksAccess, calendars, taskLists, sync}`. Never a token |
| POST | `/api/google/sync` | Sync the study tasks now; returns `{at, ok, error, imported, updated, removed, pushed, linked}` |
| GET, POST | `/api/reminders` | The reminders list's tasks `{list, items: [{id, title, notes, date, done}]}`; add one (`title`, `notes`, `date`) |
| PUT, DELETE | `/api/reminders/:id` | Change (`title`, `notes`, `date`, `done`) or delete a reminder, in Google |
| POST | `/api/google/disconnect` | Forget the sign-in here and revoke it at Google |
| POST | `/api/tasks` | Add a task: `title`, `notes`, `subject`, `due`, `date` (the planned day), `start` (minutes after midnight), `minutes` (length) |
| POST | `/api/tasks/bulk` | Many at once, all or nothing: `{update: [{id, patch}], delete: [id]}` → `{updated, deleted}` |
| PUT | `/api/tasks/:id` | Change any of those fields, or `done`; for past papers `paper` (true, false or null for "from the title"), `year`, `exam` (an exam's name, or null to find it) |
| DELETE | `/api/tasks/:id` | Delete a task |
| POST | `/api/tasks/merge` | Merge `{ids}` (two or more, the first one kept) into one task; returns `{task, deleted}` |
| POST | `/api/tasks/:id/split` | Split into part 1 (keeps its slot) and part 2 (unplanned); `firstMinutes` optional |
| POST, PUT, DELETE | `/api/subjects`, `/api/subjects/:id` | Subjects: `name`, `colour` (0 to 23, not one another active subject has; left out = from the name), `code` (module code like MAT2113, or null), `archived`. Deleting one keeps its tasks |
| POST, PUT, DELETE | `/api/volumes`, `/api/volumes/:id` | Notebook volumes: `name`, `desc`, `startPage`, `colour` (0 to 5), `group`, `archived`. Deleting one deletes its entries |
| POST, PUT, DELETE | `/api/entries`, `/api/entries/:id` | Page entries: `volume`, `pages` (`126 - 129`), `unit`, `title`, `body`, `tags` (list or comma text), `task` (a task id or null) |
| POST | `/api/notebooks/import` | Import a Foolscap Volumes file: `{file, group, archived}` → `{newVolumes, added, skipped}` |
| GET | `/api/push` | Notifications: `{publicKey, devices: [{id, label, added, endpoint}], last}` |
| POST | `/api/push/subscribe` | Turn notifications on for a device: `{subscription, tz}` (the browser's push subscription and time zone) |
| DELETE | `/api/push/devices/:id` | Turn them off for a device |
| POST | `/api/push/test` | Send a test notification, to `{id}` or every device |
| GET | `/api/exams?today=YYYY-MM-DD` | Exams (events called "… Exam") from 60 days before `today` to 240 after: `{demo, exams: [{id, title, name, code, date, start, end, location, calendar}]}`; sample exams until Google is connected |
| GET | `/api/calendar?from=YYYY-MM-DD&days=N` | Events of the shown Google calendars, per day (`start`/`end` in minutes, or `allDay`; `free` when marked free), cached for a minute (`&fresh=1` skips it). Sample events (`demo: true`) until Google is connected |
| POST, DELETE | `/api/sample` | Add (`{today}`) or remove the sample tasks and subjects |
| POST | `/mcp` | The Claude connector (MCP, JSON-RPC). Needs a bearer token from the sign-in below; `401` with `WWW-Authenticate` without one |
| GET | `/.well-known/oauth-protected-resource[/mcp]`, `/.well-known/oauth-authorization-server` | The connector's sign-in metadata (RFC 9728, RFC 8414) |
| POST | `/oauth/register` | Claude registers itself (RFC 7591); only Claude's redirect addresses |
| GET, POST | `/oauth/authorize` | The approval page (passphrase), then back to Claude with a code (PKCE S256) |
| POST | `/oauth/token` | Code or refresh token → tokens (refresh tokens rotate) |
| GET | `/api/mcp` | The connector: `{enabled, why, url, lastUsed, connections}` |
| POST | `/api/mcp/revoke` | Sign Claude out everywhere |
| GET | `/api/events` | Server-sent events: `change` after every save, so other tabs re-fetch |

## Data

On every save the server copies `data.json` to `backups/data-YYYY-MM-DD.json` (once a day,
30 kept), copies it to `data.json.bak`, writes `data.json.tmp` and renames it over
`data.json`, which is atomic. If `data.json` cannot be read, `/healthz` returns 500 and
every save is refused with 503 until the file is restored from `.bak` or `backups/`.

The server keeps the last text of `data.json` in memory and looks at the file's inode, size
and time stamp at every request, so a file edited or restored by hand is picked up at once.
In `server.js`, `readData()` is one shared copy to look at only; to change something, take
your own copy with `loadData()` and `saveData()` it. The page and its scripts are sent
compressed with an `ETag`, so opening the app again fetches only what changed.

## Design language

The look is shared with cashflow and the homelab board through **Normolo/design-system**.
The `--ds-*` token block at the top of `index.html`'s style (and the docs page's, in
`server.js`) is copied from `design/tokens.css` by `design/sync.js`; never edit it by hand.
`node --test` fails if the block drifts, if a new raw colour appears, if a font size is off
the scale, or if a label is in Title Case. To change the look, release it in
Normolo/design-system, then run `/design-language:design-sync` here.

## Changelog

### v0.18.2 — 2026-12-25
- **Study days**: much stronger steps between the shades. The top shade (3 h or more) is
  now a bright mint in dark mode and a deep green in light mode.

### v0.18.1 — 2026-12-25
- **Study days** has more contrast: empty days are a plain grey square, the four shades
  of green are further apart, and a key under the chart shows them from none to 3 h or more.

### v0.18.0 — 2026-12-25
- **Study hours per week** has two lines: **planned hours** (dashed), every task of the week
  at its planned length, missed ones too, and **actual hours** (solid), the time the
  ticked-off ones took, up to this week. A task ticked off without a time taken counts for
  its planned length in both. Point at a week's marks to read both numbers.

### v0.17.1 — 2026-12-25
- **Much less work per change.** Changing a task draws only the page you are looking at,
  once; it used to draw all of them, three times or more. The other pages are drawn when you
  open them.
- The server works out calendar events once a minute instead of at every request, and much
  faster (it made a new date formatter for every event): the exams answer took about 80 ms,
  now under 1 ms.
- The page is sent compressed, and not again when it has not changed: opening the app again
  fetches about 12 KB instead of 350 KB.
- Long task lists and notebook pages are laid out as you scroll to them.
- Your Google Tasks lists in Settings are asked for once a minute at most, not after every
  change: a list you just made in Google can take a minute to show.
- Fixed: the app could not load ("Could not load") when the notebook volume it opened with
  had no tagged entries, such as one you just added.

### v0.17.0 — 2026-12-23
- **No two subjects share a colour.** A subject's colour comes from a hash of its name, and
  a colour already taken is skipped. There are 24 colours instead of 6 (12 hues, then a
  second tone of each). Existing subjects are recoloured once; a colour that looks picked by
  hand stays, unless an earlier subject has it too.
- **Subjects**: one colour dot per row, click it to pick another. Taken ones are greyed out.

### v0.16.0 — 2026-12-23
- **Notebooks → Statistics**: the statistics of the old Foolscap Volumes page. Totals, a
  table by volume with a strip of the pages logged and skipped, a table by unit with its
  pages split by your most used tags, and the last ten entries added. Rows open what they
  count.
- On a phone, the last lines of a long page are no longer hidden behind the tab bar.

### v0.15.0 — 2026-12-22
- An all-day event over several days is **one continuous bar** on the Week and Month pages,
  like in Google Calendar and Notion Calendar, instead of a copy on every day. Separate
  all-day events with the same name in the same calendar on days in a row are joined too.
  A bar that goes on before or after the days shown runs to the edge with a square end.

### v0.14.2 — 2026-12-19
- **Study hours per week** zooms: scroll (or pinch) on the chart to show more or fewer
  weeks on both sides, or set "Weeks back" (2 to 104) and "Weeks ahead" (0 to 26) with
  the − and + buttons. "Fit" goes back to what fits the card. The zoom is kept in the browser.

### v0.14.1 — 2026-12-19
- Weeks start on **Sunday** everywhere (Week and Month pages, planning, the charts). The
  stored setting is moved to Sunday once on upgrade; Settings → "Week starts on" can still
  change it.
- **Study hours per week** also shows the coming weeks: open tasks planned from today on,
  faded, right of a dashed line that separates past weeks from this week and the plan.

### v0.14.0 — 2026-12-19
- **Subjects** has four statistics charts under the table, drawn from ticked-off tasks:
  study hours per week (stacked by subject), estimate accuracy (quicker or longer than
  planned, per subject), work left before each exam (open hours next to the exam date) and
  a study-days heatmap. A task counts on its planned day for the time it took (or its
  plan). The charts are drawn at the card's real width, two per row on a wide screen.

### v0.13.1 — 2026-12-19
- **Subjects** uses the full page width: one aligned row per subject with columns for
  colour, name, code, open tasks, time taken vs planned, notebook entries and actions.
  Below 1100px wide it falls back to the stacked layout.

### v0.13.0 — 2026-12-18
- **Notebooks**: a new tab for the handwritten foolscap volumes, in place of the separate
  Foolscap Volumes page. It has volumes (archive, groups), page entries with unit codes and
  tags, page cards in order with skipped pages shown, the next free page, a tag filter, and
  search across every volume and the tasks.
- **Log pages when ticking a task off**: the time-taken sheet can save a linked entry at the
  next free page. Linked pages show on the task as a ✎ chip.
- **Your notes** on exam cards lists the subject's notebook pages. It is off until you turn
  it on in Settings → Notebooks.
- **Import** a Foolscap Volumes data file (as archived, in a group, if you like). Importing
  the same file twice adds nothing.
- **Archive a subject** after its semester: it leaves the subject pickers and keeps its
  tasks and pages.
- Claude connector: `list_volumes`, `find_pages`, `add_page_entry`.

### v0.12.0 — 2026-12-14
- **Duplicate a task**: a Duplicate button on a selected task and in the edit dialog opens
  the new-task sheet filled in from it (not planned, not done); select mode duplicates
  every picked task at once into "To slot in", with one undo.
- Claude connector: new `clone_task` tool (copy a task, optionally with a new day, time or
  title).

### v0.11.0 — 2026-12-11
- Ticking a task off asks **How long did it take?** (the planned length, quick ± chips or an
  exact time; Skip leaves it out). The task keeps it (`actual`, shown as "took …"), the task
  sheet can change it, and the Subjects page shows time taken against planned, per subject
  and in all.

### v0.10.0 — 2026-12-09
- **Claude connector**: Studytools is an MCP server at `/mcp`, so Claude can list, add, move,
  split, tick off and auto-plan tasks, and handle reminders, as a custom connector. Its own
  OAuth sign-in (passphrase on an approval page behind Access) lets it work through a
  Cloudflare Access bypass for the connector paths only. Off until `MCP_URL` and
  `MCP_PASSPHRASE` are set; Settings → Claude connector shows it and signs Claude out.
  Setup: README, step 9.

### v0.9.1 — 2026-12-09
- Study Time events are blue (Google's Blueberry) instead of the calendar's colour; events
  already there turn blue at the next check.

### v0.9.0 — 2026-12-09
- **Study Time in Google Calendar**: planned tasks become "Study Time" events (merged blocks
  by default) that move with them. Settings → Google account turns it on; it needs one new
  Google sign-in for calendar event access. Studytools changes only its own events.

### v0.8.5 — 2026-12-07
- **→ Task** moves a reminder to your tasks (title, notes and day carried over, the reminder
  removed on Save, Undo puts it back). Opening the app straight on Reminders no longer says
  no list is linked.

### v0.8.4 — 2026-12-05
- An event marked *Show as: Free* in Google says so under its time on the Week page, so its
  dashed, see-through look explains itself.

### v0.8.3 — 2026-12-04
- Tasks and reminders can be linked: **🔔 Linked reminders** in the task sheet, **◷ Linked
  tasks** in the reminder sheet. Each shows the other as a chip in its list. Ticking one off
  offers to tick off what it is linked to as well.

### v0.8.2 — 2026-12-04
- No more squeezed titles: a task's date chips sit beside its title only when there is room,
  and otherwise go on their own line under it; durations and chips never break. The pages
  use up to 1640 px of a wide screen, and Today's two columns share it equally.

### v0.8.1 — 2026-12-04
- A failed connection to Google ("fetch failed") is tried again twice before the page hears
  of it, and when it still fails it says why (for example `ENOTFOUND www.googleapis.com`).
  Only reads, deletes and token refreshes are retried, so a task is never created twice.

### v0.8.0 — 2026-12-04
- Notifications (Web Push, no new dependencies): every morning today's and tomorrow's plan
  with deadlines and the next exam, a reminder before each planned session, and an evening
  check of sessions not done. Settings → Notifications turns them on per device, with times,
  quiet hours and a test button. The home-screen icon shows today's open sessions.

### v0.7.8 — 2026-12-04
- iPhone: bottom tab bar with a More sheet, and the task and reminder dialogs open as bottom
  sheets (Cancel and Save on top, grouped fields, 16 px text so iOS doesn't zoom, swipe down
  to close). Today / Tomorrow / None quick picks for the planned day, on every screen size.

### v0.7.7 — 2026-12-03
- Split tasks can be merged back: **Merge N parts** on the Week page and in the task dialog,
  **Merge** in the selection bar for any picked tasks. Undo splits them again.

### v0.7.6 — 2026-12-01
- Auto-plan and Replan preview: the outlined suggestion's other free slots show as lighter
  blocks to pick from; click another suggestion to see its options.

### v0.7.5 — 2026-12-01
- Back to v0.7.2's slot blocks (v0.7.3 and v0.7.4 undone), and Replan on one task now shows
  all its free slots to pick from instead of a single suggestion.

### v0.7.2 — 2026-12-01
- Picking a task on the Week page shows every free slot it fits in on the days shown (up
  to 4 a day), not only the first one a day, and also slots after its deadline, in orange.

### v0.7.1 — 2026-12-01
- Replan: pick tasks on the Tasks page (or one on the Week page) and get new slots for just
  those, within the auto-plan limits, previewed until you press Move.

### v0.7.0 — 2026-12-01
- Auto-plan: suggests a slot for every task still to slot in, within a daily study cap, a
  past-paper cap, study hours and breaks (Settings → Planning), shown as dashed blocks
  until you accept them.

### v0.6.1 — 2026-12-01
- Fix: after an update the page could run with an older, cached `planner.js` and fail to
  load ("P.isPaper is not a function"). The page now asks for `planner.js?v=<version>`, and
  reloads once by itself if it still gets an old copy.

### v0.6.0 — 2026-12-01
- Exams and past papers: exams are read from your calendar ("Rings Exam"), past papers are
  tasks spotted by their title and linked to their exam, and a new Exams page shows each
  exam's countdown and papers. Subjects can have a module code. No automatic planning.

### v0.5.5 — 2026-12-01
- The planned day and the deadline look different everywhere: ◷ planned day and time in
  the accent colour, ⚑ deadline in orange (red once late), on Tasks and Today, in the task
  dialog ("Planned for (the day you do it)", "Deadline") and in the bulk bar.

### v0.5.4 — 2026-12-01
- Time around calendar events is kept clear for getting there and back (30 minutes by
  default, Settings → Planning): it is not counted as free and no slot is suggested in it.
  It shows as a light stripe above and below each event on the Week view.

### v0.5.3 — 2026-12-01
- Overlapping events and tasks overlap on the Week view like Google Calendar and Notion
  Calendar: one that starts later is drawn over the earlier ones, a little indented, at
  nearly full width; only ones that start at the same time sit side by side.

### v0.5.2 — 2026-12-01
- Calendar events take their Google Calendar colour (the event's own, else its calendar's)
  on the Week and Month views and beside each calendar in Settings. Sample events stay grey.

### v0.5.1 — 2026-12-01
- Tasks page: selecting many has its own **Select** mode (square boxes, a click on a row
  selects it), and the done button is a round tick everywhere, so the two no longer look alike.

### v0.5.0 — 2026-12-01
- Month view: the Week page has a Week / Month switch. The month shows each day's events,
  tasks, due dates and free hours; drag tasks between days (they keep their time) or from
  *To slot in*; click a day to open its week.
- Bulk editing on the Tasks page: press **Select**, pick several tasks (Shift-click for a range, or *Select
  all* per group), then set subject, length, due date or planned day, mark done or not,
  unplan or delete them all at once. One Undo puts them all back.
- A done task still takes up its time: marking it done no longer turns its slot into free
  time, and it still counts as study planned.

### v0.4.0 — 2026-12-01
- Google Tasks: pick a study list and a reminders list in Settings. Study tasks sync both
  ways with their list (title, notes, planned day, done; the due date as the notes' last
  line; time, length and subject stay here), newest edit wins, deletes go both ways.
- Reminders page: the reminders list by day, add, tick off, edit, delete, straight in Google.

### v0.3.0 — 2026-12-01
- Google sign-in: **Connect Google** in Settings (OAuth with PKCE, through the tailnet
  address), the sign-in kept in `google.json` (0600), refreshed by itself, **Disconnect**
  revokes it. Setup steps: *Installing on bc9*, step 8.
- Your Google Calendar on the Week page, read only: timed events as grey blocks, all-day
  events as chips under the day, events marked free shown dashed and not counted as busy,
  declined ones left out. Pick which calendars show in Settings. Refreshes every 5 minutes
  and when you come back to the tab.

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
