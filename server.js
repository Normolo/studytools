'use strict';

// Studytools: a study planner that shows your Google Calendar and (next)
// syncs with Google Tasks. The page, the data store, the docs page, /healthz
// and Google sign-in. No npm dependencies: run it with `node server.js`.

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const Planner = require('./planner.js'); // pure planning logic, shared with the page
const Notebooks = require('./notebooks.js'); // foolscap volumes and page entries, shared with the page
const Google = require('./google.js');   // Google sign-in, Calendar and Tasks
const Sync = require('./sync.js');       // two-way sync of study tasks with a Google Tasks list
const WebPush = require('./webpush.js'); // Web Push sending (VAPID + aes128gcm), keys in DATA_DIR/push.json
const Notify = require('./notify.js');   // which notifications are due now
const StudyCal = require('./studycal.js'); // "Study Time" events in Google Calendar
const Mcp = require('./mcp.js');           // /mcp: the Claude connector (MCP server)
const McpAuth = require('./mcp-auth.js');  // ... and its OAuth sign-in

// ---------------------------------------------------------------------------
// Logging: timestamped lines to the journal (journalctl -u studytools -f).
// ---------------------------------------------------------------------------
function log(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' :: ' + extra : ''}`;
  (level === 'error' || level === 'warn' ? console.error : console.log)(line);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = (() => {
  const envPort = parseInt(process.env.PORT, 10);
  if (!isNaN(envPort)) return envPort;
  const argIdx = process.argv.indexOf('--port');
  if (argIdx !== -1 && process.argv[argIdx + 1]) return parseInt(process.argv[argIdx + 1], 10);
  return 8092;
})();

const HOST        = '127.0.0.1';
// Deployed, the data lives in /var/lib/studytools (STUDYTOOLS_DATA_DIR in
// studytools.service). Run by hand from a checkout, beside server.js.
const DATA_DIR    = process.env.STUDYTOOLS_DATA_DIR || __dirname;
const DATA_FILE   = path.join(DATA_DIR, 'data.json');
const DATA_TMP    = DATA_FILE + '.tmp';
const DATA_BAK    = DATA_FILE + '.bak';
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const KEEP_SNAPSHOTS = 30;
Google.init(DATA_DIR);                   // keeps its token in DATA_DIR/google.json (0600)
WebPush.init(DATA_DIR);
McpAuth.init(DATA_DIR, log);            // the Claude connector's sign-ins, DATA_DIR/mcp-auth.json (0600)
const HTML_FILE   = path.join(__dirname, 'index.html');
// What deploy.sh last installed here. Absent in a checkout run by hand.
const DEPLOYED_FILE = path.join(__dirname, 'deployed.json');

// What a file holds, worked out again only when the file has changed: every call
// looks at its inode, size and time stamp, which is far quicker than reading it.
// A file edited or restored by hand is therefore picked up at the next request.
// `make` gets the file's bytes. Throws like readFileSync when it can't be read.
function fileSig(st) { return `${st.ino}:${st.size}:${st.mtimeNs}`; }
function watched(file, make) {
  let sig = null, value;
  return () => {
    const now = fileSig(fs.statSync(file, { bigint: true }));
    if (now !== sig) { value = make(fs.readFileSync(file)); sig = now; }
    return value;
  };
}

// The version is looked up per request, so a version bump alone needs no restart.
const packageVersion = watched(path.join(__dirname, 'package.json'), b => JSON.parse(b.toString('utf8')).version || null);
function appVersion() {
  try { return packageVersion(); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
const THEMES = ['auto', 'light', 'dark'];
const DEFAULT_SETTINGS = {
  weekStartsOn: 0,          // 0 = Sunday, 1 = Monday
  subjectColourV: 1,        // v0.17.0 gave every subject its own colour, once
  weekStartV: 2,            // v0.14.1 moved every week to start on Sunday, once (Beva asked)
  sampleCalendar: true,     // show sample calendar events until Google Calendar is connected
  calendarChoice: {},       // Google calendar id -> shown or not; a calendar not in here follows Google's own tick
  tasksList: null,          // Google Tasks list synced with the study tasks
  remindersList: null,      // Google Tasks list shown on the Reminders page
  tasksDatesAs: 'planned',  // tasks coming in from Google: their date is the planned day, or the due date
  eventBuffer: 30,          // minutes before and after each calendar event that are not free (getting there and back)
  planCap: 180,             // auto-plan: study minutes a day at most (counting what is already planned)
  planPapers: 1,            // auto-plan: past papers a day at most
  planFrom: 540,            // auto-plan: study hours, minutes after midnight (9:00 to 20:00)
  planTo: 1200,
  planBreak: 15,            // auto-plan: minutes between two sessions
  notifyMorning: 420,       // notifications: today's and tomorrow's plan at 7:00 (null = off)
  notifyBefore: 10,         // minutes before each planned session (null = off)
  notifyEvening: 1260,      // 21:00: today's sessions not marked done (null = off)
  notifyDeadlines: true,    // the morning notice names deadlines today and tomorrow
  notifyExams: true,        // ... and the next exam within two weeks
  quietFrom: 1380,          // no notifications from 23:00 to 7:00 (equal = no quiet hours)
  quietTo: 420,
  studyCalendar: null,      // Google calendar that gets "Study Time" events for planned tasks (null = off)
  studyEvents: 'merged',    // 'merged': back-to-back tasks make one event; 'each': one per task
  examNotes: false,         // exam cards list the subject's notebook pages ("Your notes")
};

function freshData() {
  return { settings: { ...DEFAULT_SETTINGS }, tasks: [], subjects: [], gDeleted: [], volumes: [], entries: [] };
}

// Set when data.json exists but cannot be read or parsed. Saving the empty
// default over it would destroy the real file, so saves are refused and
// /healthz reports unhealthy until it is restored.
let dataFault = null;

// data.json's text as last read or written: { sig, text, shared, body }.
let stored = null;
function storedText() {
  const sig = fileSig(fs.statSync(DATA_FILE, { bigint: true }));
  if (!stored || stored.sig !== sig) stored = { sig, text: fs.readFileSync(DATA_FILE, 'utf8') };
  return stored.text;
}

// The data to look at and never change: one copy, shared by every reader until
// data.json changes. To change something, take your own copy with loadData().
function readData() {
  try { storedText(); } catch { stored = null; }
  if (!stored) return loadData();
  if (!stored.shared) {
    const d = loadData();
    if (dataFault || !stored) return d;
    stored.shared = d;
  }
  return stored.shared;
}

function loadData() {
  let raw;
  try {
    raw = storedText();
  } catch (e) {
    stored = null;
    if (e.code === 'ENOENT') { dataFault = null; return freshData(); }
    dataFault = `cannot read data.json: ${e.message}`;
    log('error', dataFault);
    return freshData();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    dataFault = `data.json is not valid JSON: ${e.message}`;
    log('error', dataFault, 'refusing saves: restore from data.json.bak or backups/');
    return freshData();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    dataFault = 'data.json does not contain a JSON object';
    log('error', dataFault, 'refusing saves: restore from data.json.bak or backups/');
    return freshData();
  }
  if (dataFault) log('info', 'data.json is readable again: saves re-enabled');
  dataFault = null;
  const settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
  if (parsed.settings && parsed.settings.weekStartV !== 2) { settings.weekStartsOn = 0; settings.weekStartV = 2; }
  let subjects = Array.isArray(parsed.subjects) ? parsed.subjects : [];
  if (!parsed.settings || parsed.settings.subjectColourV !== 1) subjects = Planner.recolourSubjects(subjects);
  return {
    settings,
    tasks:    Array.isArray(parsed.tasks) ? parsed.tasks : [],
    subjects,
    gDeleted: Array.isArray(parsed.gDeleted) ? parsed.gDeleted : [],   // Google tasks deleted here, still to delete there
    volumes:  Array.isArray(parsed.volumes) ? parsed.volumes : [],     // Notebooks: foolscap volumes ...
    entries:  Array.isArray(parsed.entries) ? parsed.entries : [],     // ... and their page entries
  };
}

let lastSnapshotDay = null;
let snapshotFault = null;

// Once a day, before the first save, keep a copy of data.json. The newest
// KEEP_SNAPSHOTS are kept.
function dailySnapshot() {
  const today = new Date().toISOString().slice(0, 10);
  if (lastSnapshotDay === today) return;
  const snapFile = path.join(BACKUPS_DIR, `data-${today}.json`);
  if (fs.existsSync(snapFile)) { lastSnapshotDay = today; return; }
  try {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    fs.copyFileSync(DATA_FILE, snapFile);
    lastSnapshotDay = today;
    snapshotFault = null;
    const snaps = fs.readdirSync(BACKUPS_DIR).filter(f => /^data-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    for (const old of snaps.slice(0, Math.max(0, snaps.length - KEEP_SNAPSHOTS))) {
      try { fs.unlinkSync(path.join(BACKUPS_DIR, old)); } catch {}
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {    // first run: no data.json to copy yet
      log('warn', `daily snapshot failed: ${e.message}`);
      snapshotFault = { at: new Date().toISOString(), error: e.message };
    }
  }
}

function backupInfo() {
  const out = { status: 'ok', count: 0, latest: null, error: null };
  try {
    const snaps = fs.readdirSync(BACKUPS_DIR).filter(f => /^data-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    out.count = snaps.length;
    if (snaps.length) out.latest = snaps[snaps.length - 1].slice(5, 15);
  } catch (e) {
    if (e.code !== 'ENOENT') { out.status = 'failing'; out.error = `cannot list backups: ${e.message}`; }
  }
  if (snapshotFault) { out.status = 'failing'; out.error = snapshotFault.error; }
  return out;
}

// Snapshot, keep the previous copy as .bak, write .tmp, rename over data.json.
// rename(2) is atomic, so a crash mid-save never leaves a torn data.json.
function saveData(data) {
  if (dataFault) {
    const err = new Error(`refusing to save: ${dataFault}`);
    err.statusCode = 503;
    throw err;
  }
  dailySnapshot();
  try { fs.copyFileSync(DATA_FILE, DATA_BAK); } catch { /* first save */ }
  const text = JSON.stringify(data, null, 2);
  fs.writeFileSync(DATA_TMP, text, { encoding: 'utf8', mode: 0o640 });
  const sig = fileSig(fs.statSync(DATA_TMP, { bigint: true }));   // a rename changes none of it
  fs.renameSync(DATA_TMP, DATA_FILE);
  stored = { sig, text };
  sseBroadcast('change', { ts: Date.now() });
}

// A change to the tasks: send it to Google Tasks, and move the Study Time events.
function syncSoon(ms) { Sync.soon(ms); StudyCal.soon(); }

function sanitizeSettings(input, prev) {
  const out = { ...prev };
  if (input && typeof input === 'object') {
    if ([0, 1].includes(input.weekStartsOn)) out.weekStartsOn = input.weekStartsOn;
    if (typeof input.sampleCalendar === 'boolean') out.sampleCalendar = input.sampleCalendar;
    if (input.calendarChoice && typeof input.calendarChoice === 'object' && !Array.isArray(input.calendarChoice)) {
      const c = {};
      for (const [k, v] of Object.entries(input.calendarChoice).slice(0, 200)) {
        if (typeof k === 'string' && k.length <= 300 && typeof v === 'boolean') c[k] = v;
      }
      out.calendarChoice = c;
    }
    for (const k of ['tasksList', 'remindersList']) {
      if (input[k] === null || input[k] === '') out[k] = null;
      else if (typeof input[k] === 'string' && input[k].length <= 300) out[k] = input[k];
    }
    if (['planned', 'due'].includes(input.tasksDatesAs)) out.tasksDatesAs = input.tasksDatesAs;
    if (Number.isInteger(input.eventBuffer) && input.eventBuffer >= 0 && input.eventBuffer <= 120 && input.eventBuffer % 5 === 0) {
      out.eventBuffer = input.eventBuffer;
    }
    const int = (k, lo, hi, step) => {
      if (Number.isInteger(input[k]) && input[k] >= lo && input[k] <= hi && input[k] % step === 0) out[k] = input[k];
    };
    int('planCap', 30, 720, 15); int('planPapers', 0, 5, 1); int('planFrom', 0, 1425, 15); int('planTo', 15, 1440, 15);
    int('planBreak', 0, 60, 5);
    if (out.planFrom >= out.planTo) { out.planFrom = prev.planFrom; out.planTo = prev.planTo; }
    const intOrNull = (k, lo, hi, step) => {
      if (input[k] === null) out[k] = null; else int(k, lo, hi, step);
    };
    intOrNull('notifyMorning', 0, 1425, 15); intOrNull('notifyBefore', 0, 120, 5); intOrNull('notifyEvening', 0, 1425, 15);
    int('quietFrom', 0, 1425, 15); int('quietTo', 0, 1425, 15);
    for (const k of ['notifyDeadlines', 'notifyExams', 'examNotes']) if (typeof input[k] === 'boolean') out[k] = input[k];
    if (input.studyCalendar === null || input.studyCalendar === '') out.studyCalendar = null;
    else if (typeof input.studyCalendar === 'string' && input.studyCalendar.length <= 300) out.studyCalendar = input.studyCalendar;
    if (['merged', 'each'].includes(input.studyEvents)) out.studyEvents = input.studyEvents;
  }
  return out;
}

// A reminder as Google Tasks takes it. `isNew`: a title is needed.
function sanitizeReminder(input, isNew) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('A reminder must be an object');
  const has = k => Object.prototype.hasOwnProperty.call(input, k);
  const out = {};
  if (has('title') || isNew) {
    if (typeof input.title !== 'string' || !input.title.trim()) throw new Error('A reminder needs a title');
    out.title = input.title.trim().slice(0, 1000);
  }
  if (has('notes')) out.notes = typeof input.notes === 'string' ? input.notes.slice(0, 8000) : '';
  if (has('date')) {
    if (input.date === null || input.date === '') out.due = null;
    else if (Planner.validDate(input.date)) out.due = input.date + 'T00:00:00.000Z';
    else throw new Error('The date is not a date');
  }
  if (has('done')) {
    out.status = input.done === true ? 'completed' : 'needsAction';
    if (input.done !== true) out.completed = null;
  }
  return out;
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// Run a sanitiser; its errors are the person's input being wrong: a 400.
function clean(fn) {
  try { return fn(); } catch (e) { throw httpError(400, e.message); }
}

function checkSubject(d, t) {
  if (t.subject !== null && !d.subjects.some(s => s.id === t.subject)) throw httpError(400, 'No such subject');
}

function sanitizeSubject(input, prev, d) {
  if (!input || typeof input !== 'object') throw new Error('A subject must be an object');
  const s = prev ? { ...prev } : { name: '' };
  const others = d.subjects.filter(x => x.id !== (prev && prev.id));
  const holder = c => others.find(x => !x.archived && x.colour === c);
  if (input.name !== undefined) {
    if (typeof input.name !== 'string') throw new Error('The name must be text');
    s.name = input.name.trim().slice(0, 80);
  }
  if (!s.name) throw new Error('A subject needs a name');
  if (input.colour !== undefined) {
    if (!Number.isInteger(input.colour) || input.colour < 0 || input.colour >= Planner.SUBJECT_COLOURS) throw new Error('No such colour');
    if (input.colour !== s.colour && holder(input.colour)) throw new Error(`${holder(input.colour).name} already has that colour`);
    s.colour = input.colour;
  }
  if (others.some(x => x.name.toLowerCase() === s.name.toLowerCase())) {
    throw new Error('There is already a subject with that name');
  }
  if (input.archived !== undefined) {
    // Archived: out of the subject pickers (after its semester), tasks and pages kept.
    if (input.archived === true) s.archived = true; else delete s.archived;
  }
  // A new subject, or one back from the archive whose colour was given away meanwhile.
  if (s.colour === undefined || (prev && prev.archived && !s.archived && holder(s.colour))) s.colour = Planner.pickColour(s.name, others);
  if (input.code !== undefined) {
    // The module code (MAT2113): it links the subject to its exam.
    if (input.code === null || input.code === '') delete s.code;
    else {
      const c = typeof input.code === 'string' ? Planner.moduleCode(input.code.toUpperCase()) : null;
      if (!c || c !== input.code.replace(/\s/g, '').toUpperCase()) throw new Error('A module code is like MAT2113');
      s.code = c;
    }
  }
  return s;
}

// ---------------------------------------------------------------------------
// Live updates: every open tab holds GET /api/events and re-fetches on "change".
// ---------------------------------------------------------------------------
const sseClients = new Set();
function sseBroadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data || {})}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}
setInterval(() => sseBroadcast('ping', {}), 25000).unref();

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
const MAX_JSON_BYTES = 1e6;

function httpError(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  return e;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_JSON_BYTES) { reject(httpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(httpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const ct = typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json';
  res.writeHead(status, { 'Content-Type': ct, 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

const deployedFacts = watched(DEPLOYED_FILE, b => {
  const d = JSON.parse(b.toString('utf8'));
  return { ref: d.ref || null, pr: Number.isInteger(d.pr) ? d.pr : null, commit: d.commit || null,
           subject: d.subject || null, at: d.at || null };
});
function deployedInfo() {
  try { return deployedFacts(); } catch { return null; }
}

const takesGzip = req => /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));

// A file for the browser: { buf, gz (null for images), etag }.
function packed(buf, ct) {
  return { buf, gz: /^image\/png/.test(ct) ? null : zlib.gzipSync(buf),
           etag: 'W/"' + crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 22) + '"' };
}
// Send it compressed when the browser takes that, or as "304, you have it" when it does.
function sendPacked(req, res, f, ct, cache) {
  const head = { 'Cache-Control': cache, ETag: f.etag, Vary: 'Accept-Encoding' };
  const has = String(req.headers['if-none-match'] || '').split(',').map(x => x.trim().replace(/^W\//, ''));
  if (has.includes(f.etag.slice(2))) { res.writeHead(304, head); return res.end(); }
  const gz = f.gz && takesGzip(req), body = gz ? f.gz : f.buf;
  res.writeHead(200, { ...head, 'Content-Type': ct, 'Content-Length': body.length, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(body);
}

// Static files served as they are from beside server.js. Each one must also be
// in APP_FILES in deploy.sh, or it is not installed.
const STATIC_ASSETS = {
  '/favicon.png':          ['image/png', 'max-age=86400'],
  '/apple-touch-icon.png': ['image/png', 'max-age=86400'],
  '/icon-512.png':         ['image/png', 'max-age=86400'],
  '/manifest.webmanifest': ['application/manifest+json', 'max-age=86400'],
  '/marked.min.js':        ['text/javascript; charset=utf-8', 'max-age=86400'],
  '/planner.js':           ['text/javascript; charset=utf-8', 'no-cache'],
  '/notebooks.js':         ['text/javascript; charset=utf-8', 'no-cache'],
  '/sw.js':                ['text/javascript; charset=utf-8', 'no-cache'],   // service worker: shows notifications
};

const staticFile = Object.fromEntries(Object.entries(STATIC_ASSETS).map(([p, [ct]]) =>
  [p, watched(path.join(__dirname, p.slice(1)), buf => packed(buf, ct))]));

// The page. planner.js and notebooks.js get the version in their address, so a page
// never runs with an older copy of them (a cached one, or a home-screen app's).
let page = null;   // { html, version, file }: as last sent
const pageSource = watched(HTML_FILE, b => b.toString('utf8'));
function pageFile() {
  const html = pageSource(), version = appVersion() || '0';
  if (!page || page.html !== html || page.version !== version) {
    const v = encodeURIComponent(version);
    page = { html, version, file: packed(Buffer.from(html
      .replace('src="/planner.js"', `src="/planner.js?v=${v}"`)
      .replace('src="/notebooks.js"', `src="/notebooks.js?v=${v}"`)), 'text/html') };
  }
  return page.file;
}

// GET /api/data's answer, kept until the data (or what is installed) changes.
function dataBody(gzip) {
  const d = readData(), about = JSON.stringify([appVersion(), deployedInfo()]);
  const make = () => Buffer.from(JSON.stringify({ ...d, version: appVersion(), deployed: deployedInfo(), themes: THEMES }));
  if (!stored || stored.shared !== d) { const b = make(); return gzip ? zlib.gzipSync(b, { level: 1 }) : b; }   // no data.json yet, or a broken one
  if (!stored.body || stored.body.about !== about) stored.body = { about, plain: make(), gz: null };
  if (gzip && !stored.body.gz) stored.body.gz = zlib.gzipSync(stored.body.plain, { level: 1 });
  return gzip ? stored.body.gz : stored.body.plain;
}

// ---------------------------------------------------------------------------
// The README as a themed docs page (marked is vendored: no CDN).
// ---------------------------------------------------------------------------
function readmePage() {
  let md = '';
  try { md = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8'); } catch { md = '# README not found'; }
  const esc = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Studytools docs</title>
<link rel="icon" type="image/png" href="/favicon.png">
<script>try { var t = localStorage.getItem('theme'); if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); } catch (e) {}</script>
<style>
/* ==== design-system tokens v1.0.0 -- copied from Normolo/design-system, do not edit here ====
   Change a token in the design-system repo, then run /design-language:design-sync
   in this app (or: node design/sync.js --from <new tokens.css>). Tests fail if
   this block differs from design/tokens.css. */
:root {
  color-scheme: dark;

  /* Surfaces: page, chrome (top bar, table heads, code), card, card that alerts */
  --ds-bg:           #0f1117;
  --ds-surface:      #1a1d27;
  --ds-card:         #21253a;
  --ds-card-alert:   #2b3050;
  --ds-border:       #2e3350;

  /* Text */
  --ds-text:         #e2e6f0;
  --ds-muted:        #7b82a0;
  --ds-faint:        #5b6178;

  /* Brand */
  --ds-accent:       #5b8def;
  --ds-accent-2:     #7c6af7;
  --ds-accent-tint:  rgba(91, 141, 239, 0.14);

  /* Status: one colour per meaning, and exactly one green */
  --ds-good:         #5fd88f;
  --ds-warn:         #e8893a;
  --ds-bad:          #ff6666;
  --ds-good-bg:      #12261c;
  --ds-warn-bg:      rgba(232, 137, 58, 0.18);
  --ds-bad-bg:       rgba(255, 102, 102, 0.18);
  --ds-good-border:  #24462f;
  --ds-warn-border:  rgba(232, 137, 58, 0.40);
  --ds-bad-border:   rgba(255, 102, 102, 0.36);
  --ds-offline-bg:   rgba(123, 130, 160, 0.14);

  /* Categorical data colours (charts, tags), beyond accent/accent-2/good/warn */
  --ds-yellow:       #f0b429;
  --ds-cyan:         #06b6d4;

  /* Pill text on a ~13% tint of the same hue (AA against the tint) */
  --ds-pill-green:   #5fd88f;
  --ds-pill-blue:    #749ef1;
  --ds-pill-yellow:  #f0b429;
  --ds-pill-cyan:    #06b6d4;
  --ds-pill-purple:  #9d8ff9;
  --ds-pill-gray:    #989db5;

  /* Type */
  --ds-font:      ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --ds-font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --ds-fs-2xs: 11px;
  --ds-fs-xs:  12px;
  --ds-fs-sm:  13px;
  --ds-fs-base: 14px;
  --ds-fs-md:  15px;
  --ds-fs-lg:  16px;
  --ds-fs-xl:  22px;

  /* Shape, space, motion */
  --ds-radius-xs:   4px;
  --ds-radius-sm:   6px;
  --ds-radius:      10px;
  --ds-radius-pill: 999px;
  --ds-space-1: 4px;
  --ds-space-2: 8px;
  --ds-space-3: 12px;
  --ds-space-4: 16px;
  --ds-space-5: 20px;
  --ds-space-6: 24px;
  --ds-space-8: 32px;
  --ds-nav-height: 52px;
  --ds-ease: 0.15s ease;
}

[data-theme="light"] {
  color-scheme: light;
  --ds-bg:           #f4f6fb;
  --ds-surface:      #ffffff;
  --ds-card:         #eef0f8;
  --ds-card-alert:   #dee1ef;
  --ds-border:       #d0d5e8;
  --ds-text:         #1a1d2e;
  --ds-muted:        #5a6070;
  --ds-faint:        #888d9a;
  --ds-accent:       #396bcc;
  --ds-accent-2:     #6254d4;
  --ds-accent-tint:  rgba(57, 107, 204, 0.14);
  --ds-good:         #147c53;
  --ds-warn:         #b5491a;
  --ds-bad:          #d02e24;
  --ds-good-bg:      rgba(20, 124, 83, 0.16);
  --ds-warn-bg:      rgba(181, 73, 26, 0.18);
  --ds-bad-bg:       rgba(208, 46, 36, 0.18);
  --ds-good-border:  rgba(20, 124, 83, 0.38);
  --ds-warn-border:  rgba(181, 73, 26, 0.40);
  --ds-bad-border:   rgba(208, 46, 36, 0.36);
  --ds-offline-bg:   rgba(90, 96, 112, 0.14);
  --ds-yellow:       #90660d;
  --ds-cyan:         #04798d;
  --ds-pill-green:   #13754e;
  --ds-pill-blue:    #335fb6;
  --ds-pill-yellow:  #865f0c;
  --ds-pill-cyan:    #046c7e;
  --ds-pill-purple:  #5c4fc7;
  --ds-pill-gray:    #5a6070;
}

/* No data-theme on <html> means "follow the OS": same values as above. */
@media (prefers-color-scheme: light) {
  html:not([data-theme]) {
    color-scheme: light;
    --ds-bg:           #f4f6fb;
    --ds-surface:      #ffffff;
    --ds-card:         #eef0f8;
    --ds-card-alert:   #dee1ef;
    --ds-border:       #d0d5e8;
    --ds-text:         #1a1d2e;
    --ds-muted:        #5a6070;
    --ds-faint:        #888d9a;
    --ds-accent:       #396bcc;
    --ds-accent-2:     #6254d4;
    --ds-accent-tint:  rgba(57, 107, 204, 0.14);
    --ds-good:         #147c53;
    --ds-warn:         #b5491a;
    --ds-bad:          #d02e24;
    --ds-good-bg:      rgba(20, 124, 83, 0.16);
    --ds-warn-bg:      rgba(181, 73, 26, 0.18);
    --ds-bad-bg:       rgba(208, 46, 36, 0.18);
    --ds-good-border:  rgba(20, 124, 83, 0.38);
    --ds-warn-border:  rgba(181, 73, 26, 0.40);
    --ds-bad-border:   rgba(208, 46, 36, 0.36);
    --ds-offline-bg:   rgba(90, 96, 112, 0.14);
    --ds-yellow:       #90660d;
    --ds-cyan:         #04798d;
    --ds-pill-green:   #13754e;
    --ds-pill-blue:    #335fb6;
    --ds-pill-yellow:  #865f0c;
    --ds-pill-cyan:    #046c7e;
    --ds-pill-purple:  #5c4fc7;
    --ds-pill-gray:    #5a6070;
  }
}
/* ==== end design-system tokens ==== */
  html { scroll-behavior: smooth; }
  body { margin: 0; background: var(--ds-bg); color: var(--ds-text); font: var(--ds-fs-md)/1.6 var(--ds-font); }
  .topbar { max-width: 1180px; margin: 0 auto; padding: 12px 20px; }
  .topbar a { color: var(--ds-accent); text-decoration: none; font-size: var(--ds-fs-base); }
  .shell { display: flex; gap: 28px; max-width: 1180px; margin: 0 auto; padding: 8px 20px 80px; align-items: flex-start; }
  .side { flex: 0 0 240px; position: sticky; top: 16px; max-height: calc(100vh - 32px); overflow: auto; padding-top: 4px; }
  .toc-title { font-size: var(--ds-fs-xs); font-weight: 600; color: var(--ds-muted); margin: 0 0 8px 8px; }
  #toc ul { list-style: none; margin: 0; padding: 0; }
  #toc li { margin: 1px 0; }
  #toc a { display: block; color: var(--ds-muted); text-decoration: none; font-size: var(--ds-fs-sm);
    padding: 3px 8px; border-left: 2px solid transparent; border-radius: 0 var(--ds-radius-xs) var(--ds-radius-xs) 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #toc a:hover { color: var(--ds-text); background: var(--ds-card); }
  #toc a.active { color: var(--ds-accent); border-left-color: var(--ds-accent); background: var(--ds-surface); }
  #toc li.toc-h3 a { padding-left: 20px; font-size: var(--ds-fs-xs); }
  .content { flex: 1; min-width: 0; max-width: 840px; }
  h1, h2, h3 { line-height: 1.25; scroll-margin-top: 16px; }
  h1 { border-bottom: 1px solid var(--ds-border); padding-bottom: .3em; }
  h2 { border-bottom: 1px solid var(--ds-border); padding-bottom: .2em; margin-top: 2em; }
  a { color: var(--ds-accent); }
  a:focus-visible { outline: 2px solid var(--ds-accent); outline-offset: 2px; }
  code, pre { font-family: var(--ds-font-mono); }
  code { background: var(--ds-surface); padding: .15em .4em; border-radius: var(--ds-radius-xs); font-size: 90%; }
  pre { background: var(--ds-surface); padding: 14px 16px; border-radius: var(--ds-radius); overflow-x: auto; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; overflow-x: auto; display: block; }
  th, td { border: 1px solid var(--ds-border); padding: 6px 10px; text-align: left; font-variant-numeric: tabular-nums; }
  th { background: var(--ds-surface); }
  blockquote { border-left: 3px solid var(--ds-border); margin: 0; padding-left: 14px; color: var(--ds-muted); }
  #raw { white-space: pre-wrap; word-wrap: break-word; }
  @media (max-width: 900px) {
    .shell { flex-direction: column; }
    .side { position: static; flex: none; width: 100%; max-height: none; }
  }
  @media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
</style></head>
<body>
<div class="topbar"><a href="/">&larr; Back to app</a></div>
<div class="shell">
  <aside class="side" id="side" hidden><div class="toc-title">Contents</div><nav id="toc"></nav></aside>
  <main class="content"><div id="doc"><pre id="raw">${esc}</pre></div></main>
</div>
<script src="/marked.min.js"></script>
<script>
(function () {
  var doc = document.getElementById('doc');
  try { if (window.marked) doc.innerHTML = marked.parse(document.getElementById('raw').textContent); } catch (e) {}
  var heads = doc.querySelectorAll('h2, h3');
  if (!heads.length) return;
  var toc = document.getElementById('toc'), ul = document.createElement('ul'), used = {}, links = {};
  heads.forEach(function (h) {
    var slug = h.textContent.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'sec';
    if (used[slug] != null) { used[slug]++; slug = slug + '-' + used[slug]; } else { used[slug] = 0; }
    h.id = slug;
    var li = document.createElement('li'); li.className = 'toc-' + h.tagName.toLowerCase();
    var a = document.createElement('a'); a.href = '#' + slug; a.textContent = h.textContent; a.title = h.textContent;
    li.appendChild(a); ul.appendChild(li); links[slug] = a;
  });
  toc.appendChild(ul);
  document.getElementById('side').hidden = false;
  if (location.hash) { var t = document.getElementById(location.hash.slice(1)); if (t) t.scrollIntoView(); }
  if ('IntersectionObserver' in window) {
    var obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        var cur = toc.querySelector('a.active'); if (cur) cur.classList.remove('active');
        var l = links[en.target.id]; if (l) { l.classList.add('active'); l.scrollIntoView({ block: 'nearest' }); }
      });
    }, { rootMargin: '0px 0px -75% 0px', threshold: 0 });
    heads.forEach(function (h) { obs.observe(h); });
  }
})();
</script>
</body></html>`;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
async function handle(req, res) {
  const url    = new URL(req.url, `http://${req.headers.host || HOST}`);
  const method = req.method.toUpperCase();
  const p      = url.pathname;
  if (p.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');

  // ---- The Claude connector: /mcp and its OAuth sign-in (off unless MCP_URL and MCP_PASSPHRASE are set)
  if (await McpAuth.handle(req, res, url, method, p)) return;
  if (await Mcp.handle(req, res, url, method, p)) return;

  if (method === 'GET' && p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Connection': 'keep-alive' });
    res.write('retry: 3000\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (method === 'GET' && (p === '/' || p === '/index.html')) {
    return sendPacked(req, res, pageFile(), 'text/html; charset=utf-8', 'no-cache');
  }

  if (method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, p)) {
    const [ct, cache] = STATIC_ASSETS[p];
    let f;
    try { f = staticFile[p](); }
    catch { return send(res, 404, { error: 'Not found' }); }
    return sendPacked(req, res, f, ct, cache);
  }

  if (method === 'GET' && (p === '/readme' || p === '/README.md')) {
    const page = readmePage();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(page) });
    return res.end(page);
  }

  if (method === 'GET' && p === '/healthz') {
    const d = readData();
    const base = { ts: new Date().toISOString(), version: appVersion(), deployed: deployedInfo() };
    if (dataFault) return send(res, 500, { ok: false, error: dataFault, ...base });
    const g = Google.status();
    return send(res, 200, { ok: true, tasks: d.tasks.length, pageEntries: d.entries.length, ...base, backups: backupInfo(),
                            google: { configured: g.configured, connected: g.connected, needsReconnect: g.needsReconnect },
                            push: pushHealth(), mcp: mcpHealth() });
  }

  // ---- Google sign-in -------------------------------------------------------
  // Connect: off to Google, which sends the browser back to PUBLIC_URL's
  // callback, which lands on Settings with ?google=<how it went>.
  if (method === 'GET' && p === '/auth/google') {
    let to;
    try { to = Google.authUrl(Google.status().email); }
    catch (e) { log('warn', 'Google sign-in not possible', e.message); to = '/?google=notset#settings'; }
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (method === 'GET' && p === Google.CALLBACK_PATH) {
    let result;
    try { result = await Google.finishSignIn(url.searchParams); }
    catch (e) { result = { ok: false, reason: 'error', detail: e.message }; }
    if (result.ok) log('info', `Google connected${result.email ? ' as ' + result.email : ''}`);
    else log('warn', `Google sign-in did not finish: ${result.reason}`, result.detail);
    if (result.ok) sseBroadcast('change', { ts: Date.now() });
    res.writeHead(302, { Location: `/?google=${result.ok ? 'connected' : result.reason}#settings`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (method === 'GET' && p === '/api/google') {
    const st = Google.status();
    if (st.connected && !st.needsReconnect && st.calendarAccess) {
      try { st.calendars = await Google.calendars(readData().settings.calendarChoice); }
      catch (e) { st.error = e.message; }
    }
    if (st.connected && !st.needsReconnect && st.tasksAccess) {
      try { st.taskLists = await Google.taskLists(); }
      catch (e) { st.tasksError = e.message; }
    }
    st.sync = Sync.status();
    st.studyCal = StudyCal.status();
    return send(res, 200, st);
  }
  if (method === 'POST' && p === '/api/google/sync') {
    return send(res, 200, await Sync.run());
  }

  // ---- Reminders: a Google Tasks list, read and written straight through ----
  if (p === '/api/reminders' || p.startsWith('/api/reminders/')) {
    const listId = readData().settings.remindersList;
    if (!listId) return send(res, 409, { error: 'No reminders list is linked yet (Settings, Google account)' });
    const id = p.length > '/api/reminders/'.length ? decodeURIComponent(p.slice('/api/reminders/'.length)) : null;
    try {
      if (method === 'GET' && !id) {
        const items = (await Google.listTasks(listId, { deleted: false })).filter(g => (g.title || '').trim() || g.notes)
          .map(g => ({ id: g.id, title: g.title || '', notes: g.notes || '', date: g.due ? String(g.due).slice(0, 10) : null,
                       done: g.status === 'completed', completed: g.completed || null, updated: g.updated || null }));
        return send(res, 200, { list: listId, items });
      }
      if ((method === 'POST' && !id) || (method === 'PUT' && id)) {
        const raw = await readBody(req);
        const input = clean(() => sanitizeReminder(raw, id === null));
        const g = method === 'POST' ? await Google.insertTask(listId, input) : await Google.patchTask(listId, id, input);
        return send(res, method === 'POST' ? 201 : 200, { id: g.id });
      }
      if (method === 'DELETE' && id) { await Google.deleteTask(listId, id); return send(res, 200, { ok: true }); }
    } catch (e) {
      if (e.statusCode) throw e;
      return send(res, 502, { error: e.message });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }
  if (method === 'GET' && p === '/api/mcp') return send(res, 200, McpAuth.status());
  if (method === 'POST' && p === '/api/mcp/revoke') { McpAuth.revokeAll(); return send(res, 200, McpAuth.status()); }

  if (method === 'POST' && p === '/api/google/disconnect') {
    await Google.disconnect();
    log('info', 'Google disconnected');
    sseBroadcast('change', { ts: Date.now() });
    return send(res, 200, Google.status());
  }

  if (method === 'GET' && p === '/api/data') {
    const gzip = takesGzip(req), body = dataBody(gzip);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length, Vary: 'Accept-Encoding',
                         ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
    return res.end(body);
  }

  if (method === 'PUT' && p === '/api/settings') {
    const body = await readBody(req);
    const d = loadData();
    const before = d.settings.tasksList;
    const was = { cal: d.settings.studyCalendar, mode: d.settings.studyEvents };
    d.settings = sanitizeSettings(body, d.settings);
    saveData(d);
    if (d.settings.tasksList !== before) syncSoon(200);
    // Study Time turned off or moved to another calendar: take the events off the old one.
    if (was.cal && was.cal !== d.settings.studyCalendar) StudyCal.run({ calendar: was.cal, remove: true }).then(() => StudyCal.soon(200)).catch(() => {});
    else if (d.settings.studyCalendar && (was.cal !== d.settings.studyCalendar || was.mode !== d.settings.studyEvents)) StudyCal.soon(200);
    return send(res, 200, d.settings);
  }

  // ---- Tasks ---------------------------------------------------------------
  if (method === 'POST' && p === '/api/tasks') {
    const body = await readBody(req);
    const d = loadData();
    const t = clean(() => Planner.sanitizeTask(body, null));
    checkSubject(d, t);
    const now = new Date().toISOString();
    const task = { id: newId(), ...t, createdAt: now, updatedAt: now };
    d.tasks.push(task);
    saveData(d);
    syncSoon();
    return send(res, 201, task);
  }

  // Many at once, all or nothing: { update: [{ id, patch }], delete: [id] }.
  if (method === 'POST' && p === '/api/tasks/bulk') {
    const body = await readBody(req);
    const d = loadData();
    const ups = Array.isArray(body.update) ? body.update : [], dels = Array.isArray(body.delete) ? body.delete : [];
    if (ups.length + dels.length > 1000) return send(res, 400, { error: 'Too many tasks at once' });
    const now = new Date().toISOString();
    const updated = [];
    for (const u of ups) {
      const i = d.tasks.findIndex(t => u && t.id === u.id);
      if (i === -1) return send(res, 404, { error: 'No such task: ' + (u && u.id) });
      const t = clean(() => Planner.sanitizeTask(u.patch, d.tasks[i]));
      checkSubject(d, t);
      d.tasks[i] = { ...t, id: d.tasks[i].id, createdAt: d.tasks[i].createdAt, updatedAt: now };
      updated.push(d.tasks[i]);
    }
    const deleted = [];
    for (const id of dels) {
      const i = d.tasks.findIndex(t => t.id === id);
      if (i === -1) continue;
      const [gone] = d.tasks.splice(i, 1);
      if (gone.gid && gone.glist) (d.gDeleted = d.gDeleted || []).push({ list: gone.glist, id: gone.gid });
      deleted.push(gone);
    }
    saveData(d);
    syncSoon();
    return send(res, 200, { updated, deleted });
  }

  // Merge tasks (split parts) into the first: {ids: [first, ...]} -> {task, deleted}.
  if (method === 'POST' && p === '/api/tasks/merge') {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? body.ids.slice(0, 50) : [];
    const d = loadData();
    const ts = ids.map(id => d.tasks.find(t => t.id === id));
    if (ts.some(t => !t)) return send(res, 404, { error: 'No such task' });
    if (new Set(ids).size !== ids.length) return send(res, 400, { error: 'A task is in the list twice' });
    const { keep, drop } = clean(() => Planner.mergeTasks(ts));
    const now = new Date().toISOString();
    const i = d.tasks.findIndex(t => t.id === keep.id);
    d.tasks[i] = { ...clean(() => Planner.sanitizeTask(keep, d.tasks[i])), id: keep.id, createdAt: d.tasks[i].createdAt, updatedAt: now };
    for (const k of ['gid', 'glist', 'gsynced', 'gDateIsDue']) if (keep[k] !== undefined) d.tasks[i][k] = keep[k];
    const deleted = [];
    for (const id of drop) {
      const j = d.tasks.findIndex(t => t.id === id);
      const [gone] = d.tasks.splice(j, 1);
      if (gone.gid && gone.glist) (d.gDeleted = d.gDeleted || []).push({ list: gone.glist, id: gone.gid });
      deleted.push(gone);
    }
    saveData(d);
    syncSoon();
    return send(res, 200, { task: d.tasks.find(t => t.id === keep.id), deleted });
  }

  let m;
  if ((m = /^\/api\/tasks\/([\w-]+)(\/split)?$/.exec(p))) {
    const d = loadData();
    const i = d.tasks.findIndex(t => t.id === m[1]);
    if (i === -1) return send(res, 404, { error: 'No such task' });
    if (method === 'PUT' && !m[2]) {
      const body = await readBody(req);
      const t = clean(() => Planner.sanitizeTask(body, d.tasks[i]));
      checkSubject(d, t);
      d.tasks[i] = { ...t, id: d.tasks[i].id, createdAt: d.tasks[i].createdAt, updatedAt: new Date().toISOString() };
      saveData(d);
      syncSoon();
      return send(res, 200, d.tasks[i]);
    }
    if (method === 'DELETE' && !m[2]) {
      const [gone] = d.tasks.splice(i, 1);
      if (gone.gid && gone.glist) (d.gDeleted = d.gDeleted || []).push({ list: gone.glist, id: gone.gid });
      for (const e of d.entries) if (e.task === gone.id) e.task = null;   // its notebook pages stay, unlinked
      saveData(d);
      syncSoon();
      return send(res, 200, gone);
    }
    if (method === 'POST' && m[2]) {
      const body = await readBody(req);
      const [a, b] = clean(() => Planner.splitTask(d.tasks[i], body.firstMinutes));
      const now = new Date().toISOString();
      d.tasks[i] = { ...a, updatedAt: now };
      const nb = { id: newId(), ...b, createdAt: now, updatedAt: now };
      for (const k of ['gid', 'glist', 'gsynced', 'gDateIsDue']) delete nb[k];   // a new task, not the Google one
      if (!nb.sample) delete nb.sample;
      d.tasks.splice(i + 1, 0, nb);
      saveData(d);
      syncSoon();
      return send(res, 200, { first: d.tasks[i], second: nb });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // ---- Subjects ------------------------------------------------------------
  if (method === 'POST' && p === '/api/subjects') {
    const body = await readBody(req);
    const d = loadData();
    const s = clean(() => sanitizeSubject(body, null, d));
    d.subjects.push({ id: newId(), ...s });
    saveData(d);
    return send(res, 201, d.subjects[d.subjects.length - 1]);
  }
  if ((m = /^\/api\/subjects\/([\w-]+)$/.exec(p))) {
    const d = loadData();
    const i = d.subjects.findIndex(s => s.id === m[1]);
    if (i === -1) return send(res, 404, { error: 'No such subject' });
    if (method === 'PUT') {
      const body = await readBody(req);
      d.subjects[i] = { ...clean(() => sanitizeSubject(body, d.subjects[i], d)), id: d.subjects[i].id };
      saveData(d);
      return send(res, 200, d.subjects[i]);
    }
    if (method === 'DELETE') {
      const [gone] = d.subjects.splice(i, 1);
      for (const t of d.tasks) if (t.subject === gone.id) t.subject = null;   // tasks stay, without a subject
      saveData(d);
      return send(res, 200, gone);
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // ---- Notebooks: volumes and page entries ------------------------------------
  if (method === 'POST' && p === '/api/volumes') {
    const body = await readBody(req);
    const d = loadData();
    const v = { id: newId(), ...clean(() => Notebooks.sanitizeVolume(body, null)) };
    d.volumes.push(v);
    saveData(d);
    return send(res, 201, v);
  }
  if ((m = /^\/api\/volumes\/([\w-]+)$/.exec(p))) {
    const d = loadData();
    const i = d.volumes.findIndex(v => v.id === m[1]);
    if (i === -1) return send(res, 404, { error: 'No such volume' });
    if (method === 'PUT') {
      const body = await readBody(req);
      d.volumes[i] = { ...clean(() => Notebooks.sanitizeVolume(body, d.volumes[i])), id: d.volumes[i].id };
      saveData(d);
      return send(res, 200, d.volumes[i]);
    }
    if (method === 'DELETE') {
      const [gone] = d.volumes.splice(i, 1);
      const before = d.entries.length;
      d.entries = d.entries.filter(e => e.volume !== gone.id);   // its entries go with it
      saveData(d);
      return send(res, 200, { ...gone, entriesDeleted: before - d.entries.length });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }
  const checkEntry = (d, e) => {
    if (!d.volumes.some(v => v.id === e.volume)) throw httpError(400, 'No such volume');
    if (e.task && !d.tasks.some(t => t.id === e.task)) throw httpError(400, 'No such task');
  };
  if (method === 'POST' && p === '/api/entries') {
    const body = await readBody(req);
    const d = loadData();
    const e = clean(() => Notebooks.sanitizeEntry(body, null));
    checkEntry(d, e);
    const now = new Date().toISOString();
    const entry = { id: newId(), ...e, createdAt: now, updatedAt: now };
    d.entries.push(entry);
    saveData(d);
    return send(res, 201, entry);
  }
  if ((m = /^\/api\/entries\/([\w-]+)$/.exec(p))) {
    const d = loadData();
    const i = d.entries.findIndex(e => e.id === m[1]);
    if (i === -1) return send(res, 404, { error: 'No such page entry' });
    if (method === 'PUT') {
      const body = await readBody(req);
      const e = clean(() => Notebooks.sanitizeEntry(body, d.entries[i]));
      checkEntry(d, e);
      d.entries[i] = { ...e, id: d.entries[i].id, createdAt: d.entries[i].createdAt, updatedAt: new Date().toISOString() };
      saveData(d);
      return send(res, 200, d.entries[i]);
    }
    if (method === 'DELETE') {
      const [gone] = d.entries.splice(i, 1);
      saveData(d);
      return send(res, 200, gone);
    }
    return send(res, 405, { error: 'Method not allowed' });
  }
  // A Foolscap Volumes file: { file: {volumes: [...]}, archived, group }.
  if (method === 'POST' && p === '/api/notebooks/import') {
    const body = await readBody(req);
    const d = loadData();
    const r = clean(() => Notebooks.importFoolscap(body.file, d, { archived: body.archived === true, group: body.group, newId }));
    d.volumes.push(...r.volumes);
    d.entries.push(...r.entries);
    if (r.volumes.length || r.entries.length) saveData(d);
    log('info', `notebooks import: ${r.newVolumes} new volumes, ${r.added} entries added, ${r.skipped} skipped`);
    return send(res, 200, { newVolumes: r.newVolumes, added: r.added, skipped: r.skipped });
  }

  // ---- Calendar --------------------------------------------------------------
  // The person's Google calendars, read only. Until Google Calendar is
  // connected this returns sample events (demo: true) so the Week page can be
  // tried out; the page says so.
  if (method === 'GET' && p === '/api/calendar') {
    const from = url.searchParams.get('from');
    const days = Math.min(42, Math.max(1, parseInt(url.searchParams.get('days'), 10) || 7));
    if (!Planner.validDate(from)) return send(res, 400, { error: 'from must be a date (YYYY-MM-DD)' });
    const to = Planner.addDays(from, days - 1);
    const d = readData();
    const g = Google.status();
    if (g.connected && g.calendarAccess) {
      if (url.searchParams.get('fresh') === '1') Google.forget();
      try {
        const r = await Google.events(from, days, d.settings.calendarChoice);
        return send(res, 200, { demo: false, google: true, from, to, timeZone: r.timeZone, events: r.events });
      } catch (e) {
        if (!e.needsReconnect) log('warn', 'Google Calendar read failed', e.message);
        return send(res, 200, { demo: false, google: true, from, to, events: [], error: e.message, needsReconnect: !!e.needsReconnect });
      }
    }
    let events = [];
    if (d.settings.sampleCalendar !== false) {
      // One sample week, repeated, anchored to the configured week start.
      const ws = Planner.weekStart(from, d.settings.weekStartsOn);
      for (let w = ws; w <= to; w = Planner.addDays(w, 7)) events.push(...Planner.sampleEvents(w));
      events = events.filter(e => e.date >= from && e.date <= to);
    }
    return send(res, 200, { demo: true, from, to, events });
  }

  // ---- Exams: calendar events called "… Exam", from 60 days ago to 240 days on.
  if (method === 'GET' && p === '/api/exams') {
    const today = url.searchParams.get('today');
    if (!Planner.validDate(today)) return send(res, 400, { error: 'today must be a date (YYYY-MM-DD)' });
    const d = readData();
    const g = Google.status();
    if (g.connected && g.calendarAccess) {
      try {
        if (url.searchParams.get('fresh') === '1') Google.forget();
        const from = Planner.addDays(today, -60);
        const r = await Google.events(from, 300, d.settings.calendarChoice);
        const exams = r.events.filter(e => e.exam).sort((a, b) => a.date.localeCompare(b.date) || (a.start || 0) - (b.start || 0));
        return send(res, 200, { demo: false, exams });
      } catch (e) {
        if (!e.needsReconnect) log('warn', 'Google Calendar read failed', e.message);
        return send(res, 200, { demo: false, exams: [], error: e.message, needsReconnect: !!e.needsReconnect });
      }
    }
    return send(res, 200, { demo: true, exams: d.settings.sampleCalendar !== false ? Planner.sampleExams(today) : [] });
  }

  // ---- Notifications (Web Push) ---------------------------------------------
  if (p === '/api/push' && method === 'GET') {
    const st = WebPush.load();
    return send(res, 200, { publicKey: WebPush.publicKey(st), last: pushLast,
      devices: st.devices.map(x => ({ id: x.id, label: x.label, added: x.added, endpoint: x.endpoint })) });
  }
  if (p === '/api/push/subscribe' && method === 'POST') {
    const body = await readBody(req);
    const sub = body.subscription || {};
    const keys = sub.keys || {};
    let ep;
    try { ep = new URL(String(sub.endpoint || '')); } catch { ep = null; }
    if (!ep || ep.protocol !== 'https:' || String(sub.endpoint).length > 2000) return send(res, 400, { error: 'Not a push subscription' });
    if (!/^[A-Za-z0-9_-]{80,100}$/.test(keys.p256dh || '') || !/^[A-Za-z0-9_-]{16,32}$/.test(keys.auth || '')) {
      return send(res, 400, { error: 'Not a push subscription' });
    }
    const st = WebPush.load();
    st.devices = st.devices.filter(x => x.endpoint !== sub.endpoint);
    const tz = typeof body.tz === 'string' && body.tz.length <= 60 ? body.tz : null;
    const dev = { id: newId(), endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, tz,
                  label: deviceLabel(req.headers['user-agent']), added: new Date().toISOString() };
    st.devices.push(dev);
    st.devices = st.devices.slice(-10);
    WebPush.save(st);
    log('info', `notifications turned on for ${dev.label}`);
    return send(res, 200, { id: dev.id, label: dev.label });
  }
  let pm;
  if ((pm = p.match(/^\/api\/push\/devices\/([A-Za-z0-9]+)$/)) && method === 'DELETE') {
    const st = WebPush.load();
    const before = st.devices.length;
    st.devices = st.devices.filter(x => x.id !== pm[1]);
    if (st.devices.length === before) return send(res, 404, { error: 'No such device' });
    WebPush.save(st);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/push/test' && method === 'POST') {
    const body = await readBody(req);
    const st = WebPush.load();
    const to = st.devices.filter(x => !body.id || x.id === body.id);
    if (!to.length) return send(res, 404, { error: 'No device has notifications on' });
    const r = await pushAll({ title: 'Studytools', body: 'Notifications are on. Your plan for today and tomorrow comes every morning.',
                              url: '/#settings', tag: 'test' }, to.map(x => x.id));
    return send(res, r.sent ? 200 : 502, r);
  }

  // ---- Sample data ---------------------------------------------------------
  if (method === 'POST' && p === '/api/sample') {
    const body = await readBody(req);
    const d = loadData();
    if (!Planner.validDate(body.today)) return send(res, 400, { error: 'today must be a date' });
    if (d.tasks.some(t => t.sample)) return send(res, 409, { error: 'The sample tasks are already there' });
    const s = Planner.sampleData(body.today);
    const now = new Date().toISOString();
    for (const sub of s.subjects) if (!d.subjects.some(x => x.id === sub.id)) d.subjects.push({ ...sub, colour: Planner.pickColour(sub.name, d.subjects) });
    for (const t of s.tasks) d.tasks.push({ id: newId(), ...t, createdAt: now, updatedAt: now });
    saveData(d);
    return send(res, 200, { tasks: s.tasks.length });
  }
  if (method === 'DELETE' && p === '/api/sample') {
    const d = loadData();
    const before = d.tasks.length;
    d.tasks = d.tasks.filter(t => !t.sample);
    const sampleSubjects = new Set(d.subjects.filter(x => x.sample).map(x => x.id));
    // A sample subject a real task uses is kept, and becomes a real one.
    for (const x of d.subjects) if (x.sample && d.tasks.some(t => t.subject === x.id)) { delete x.sample; sampleSubjects.delete(x.id); }
    d.subjects = d.subjects.filter(x => !sampleSubjects.has(x.id));
    saveData(d);
    return send(res, 200, { removed: before - d.tasks.length });
  }

  if (p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
  return send(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------------------
// Notifications: sending, and the scheduler that decides what is due
// ---------------------------------------------------------------------------
let pushLast = null;   // { at, sent, failed, error } of the last send, for Settings and /healthz

function deviceLabel(ua) {
  ua = String(ua || '');
  const what = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Browser';
  const app = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return what === 'iPhone' || what === 'iPad' || !app ? what : `${what}, ${app}`;
}

async function pushAll(message, ids) {
  const st = WebPush.load();
  const subject = process.env.PUBLIC_URL || 'mailto:studytools@localhost';
  const out = { sent: 0, failed: 0, removed: 0, error: null };
  for (const dev of st.devices.filter(x => !ids || ids.includes(x.id))) {
    try {
      const r = await WebPush.sendTo(st, dev, message, subject);
      if (r.status >= 200 && r.status < 300) out.sent++;
      else if (r.status === 404 || r.status === 410) {
        out.removed++;
        st.devices = st.devices.filter(x => x.id !== dev.id);
        log('info', `notifications: ${dev.label} has gone (${r.status}), removed`);
      } else { out.failed++; out.error = `${dev.label}: ${r.status} ${r.text.slice(0, 200)}`; }
    } catch (e) { out.failed++; out.error = `${dev.label}: ${e.message}`; }
  }
  if (out.removed) WebPush.save(st);
  if (out.error) log('warn', 'notification not delivered', out.error);
  pushLast = { at: new Date().toISOString(), title: message.title, ...out };
  return out;
}

function mcpHealth() {
  try { const st = McpAuth.status(); return { enabled: st.enabled, connections: (st.connections || []).length, lastUsed: st.lastUsed }; }
  catch (e) { return { enabled: false, error: e.message }; }
}

function pushHealth() {
  try {
    const st = WebPush.load();
    return { devices: st.devices.length, last: pushLast };
  } catch (e) { return { devices: 0, error: e.message }; }
}

let pushBusy = false;
async function pushTick(now) {
  if (pushBusy) return;
  pushBusy = true;
  try {
    const st = WebPush.load();
    if (!st.devices.length) return;
    const tz = [...st.devices].reverse().map(x => x.tz).find(Boolean) || null;
    const d = readData();
    now = now || new Date();
    let exams = null;
    if (Notify.morningDue(now, tz, d.settings, st.sent) && d.settings.notifyExams !== false) {
      const g = Google.status();
      if (g.connected && g.calendarAccess) {
        try {
          const today = Notify.localNow(now, tz).date;
          exams = (await Google.events(today, 15, d.settings.calendarChoice)).events.filter(e => e.exam);
        } catch (e) { log('warn', 'notifications: exams not read', e.message); }
      }
    }
    const due = Notify.dueNotices({ now, tz, settings: d.settings, tasks: d.tasks, exams, sent: st.sent });
    if (!due.length) return;
    for (const n of due) {
      if (!n.skip) await pushAll(n);
      st.sent[n.key] = now.toISOString();
    }
    // Forget sent keys after three days.
    const cut = now.getTime() - 3 * 86400e3;
    const fresh = WebPush.load();
    fresh.sent = Object.fromEntries(Object.entries({ ...fresh.sent, ...st.sent }).filter(([, at]) => Date.parse(at) > cut));
    WebPush.save(fresh);
  } catch (e) {
    log('warn', 'notifications: check failed', e.message);
  } finally { pushBusy = false; }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    if (res.headersSent) { res.end(); return; }
    const status = err && err.statusCode;
    if (status && status >= 400 && status < 600 && status !== 500) {
      if (status < 500) res.setHeader('Connection', 'close');
      return send(res, status, { error: err.message });
    }
    log('error', `${req.method} ${req.url} failed`, err && err.stack ? err.stack : String(err));
    send(res, 500, { error: 'Internal server error' });
  });
});

if (require.main === module) {
  loadData();   // log a broken data.json at startup, not at the first request
  Sync.start();
  StudyCal.start();
  setInterval(() => pushTick(), 30000).unref();
  server.listen(PORT, HOST, () => {
    log('info', `Studytools v${appVersion()} at http://${HOST}:${PORT} (data in ${DATA_DIR})`);
  });
  process.on('unhandledRejection', r => log('error', 'unhandled promise rejection', r && r.stack ? r.stack : String(r)));
}

Sync.init({ loadData, saveData, log, newId });
StudyCal.init({ loadData, log });
Mcp.init({ loadData, saveData, syncSoon, newId, log, appVersion, sanitizeReminder, sanitizeSubject, Planner, Notebooks, Google, Sync, WebPush });

module.exports = { server, loadData, saveData, sanitizeSettings, pushTick, DATA_DIR };
