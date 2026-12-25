'use strict';

// Google sign-in (OAuth 2.0 for a web server app, with PKCE) and reading
// Google Calendar. No npm dependencies: plain fetch.
//
// The client id and secret come from the environment (GOOGLE_CLIENT_ID,
// GOOGLE_CLIENT_SECRET, set in /etc/studytools/studytools.env on bc9), and
// the redirect address from PUBLIC_URL. What Google gives back on sign-in (the
// refresh token above all) is kept in google.json in the data directory, mode
// 0600, never in data.json, so backups and the page never see it.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Planner = require('./planner.js');

const SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.readonly',   // read your calendars, never change them
  'https://www.googleapis.com/auth/tasks',                // the Google Tasks sync and the reminders
  'https://www.googleapis.com/auth/calendar.events',      // only the "Study Time" events Studytools adds
];
const CALENDAR_SCOPE = SCOPES[2];
const TASKS_SCOPE = SCOPES[3];
const EVENTS_SCOPE = SCOPES[4];

// Google's addresses. Tests point these at a fake Google.
const ENDPOINTS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  calendar: 'https://www.googleapis.com/calendar/v3',
  tasks: 'https://tasks.googleapis.com/tasks/v1',
};

const CALLBACK_PATH = '/auth/google/callback';

function config() {
  const id = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const secret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const pub = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const missing = [];
  if (!id) missing.push('GOOGLE_CLIENT_ID');
  if (!secret) missing.push('GOOGLE_CLIENT_SECRET');
  if (!pub) missing.push('PUBLIC_URL');
  else if (!/^https:\/\/[^/]+$/.test(pub)) missing.push('PUBLIC_URL (must be https://host[:port], no path)');
  return { id, secret, publicUrl: pub, redirectUri: pub ? pub + CALLBACK_PATH : null, missing, configured: !missing.length };
}

// ---------------------------------------------------------------------------
// The token store: <data dir>/google.json, 0600
// ---------------------------------------------------------------------------
let dataDir = null;
function init(dir) { dataDir = dir; }
function storeFile() { return path.join(dataDir, 'google.json'); }

function readStore() {
  try { return JSON.parse(fs.readFileSync(storeFile(), 'utf8')); } catch { return null; }
}
function writeStore(s) {
  const tmp = storeFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, storeFile());
}
function clearStore() { try { fs.unlinkSync(storeFile()); } catch { /* not there */ } }

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------
// state -> { verifier, exp }: a sign-in started here, waiting for Google to
// send the browser back. Kept in memory for 10 minutes.
const pending = new Map();

const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// The Google address to send the browser to.
function authUrl(email) {
  const c = config();
  if (!c.configured) throw Object.assign(new Error('Google sign-in is not set up on the server: ' + c.missing.join(', ')), { statusCode: 503 });
  const now = Date.now();
  for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
  if (pending.size > 50) pending.clear();
  const state = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  pending.set(state, { verifier, exp: now + 10 * 60 * 1000 });
  const q = new URLSearchParams({
    client_id: c.id, redirect_uri: c.redirectUri, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  });
  if (email) q.set('login_hint', email);
  return ENDPOINTS.auth + '?' + q;
}

// fetch, with a network failure ("fetch failed": DNS, a dropped connection,
// a timeout) tried again twice, and named by its cause when it still fails.
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function netFetch(url, init, tries) {
  for (let i = 0; ; i++) {
    try { return await fetch(url, init()); }
    catch (e) {
      if (i + 1 >= (tries || 3)) {
        const c = e.cause || {};
        const why = c.code || (e.name === 'TimeoutError' ? 'no answer within 15 s' : c.message || e.message);
        throw Object.assign(new Error(`Google could not be reached from the server (${why}${c.hostname ? ' ' + c.hostname : ''})`),
          { network: true });
      }
      await sleep(500 * 3 ** i);
    }
  }
}

async function postForm(url, form, tries) {
  const r = await netFetch(url, () => ({
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form), signal: AbortSignal.timeout(15000),
  }), tries || 1);
  let body = {};
  try { body = await r.json(); } catch { /* not JSON */ }
  return { ok: r.ok, status: r.status, body };
}

function emailFromIdToken(idToken) {
  try { return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')).email || null; }
  catch { return null; }
}

// Google sent the browser back with ?code&state (or ?error). Returns
// { ok: true, email } or { ok: false, reason } with a reason fit for the page.
async function finishSignIn(params) {
  const state = params.get('state');
  const p = state && pending.get(state);
  if (state) pending.delete(state);
  if (params.get('error')) {
    return { ok: false, reason: params.get('error') === 'access_denied' ? 'denied' : 'error' };
  }
  if (!p || p.exp < Date.now()) return { ok: false, reason: 'expired' };
  const c = config();
  const r = await postForm(ENDPOINTS.token, {
    code: params.get('code') || '', client_id: c.id, client_secret: c.secret, redirect_uri: c.redirectUri,
    grant_type: 'authorization_code', code_verifier: p.verifier,
  });
  if (!r.ok || !r.body.access_token) return { ok: false, reason: 'error', detail: r.body.error_description || r.body.error || 'HTTP ' + r.status };
  const prev = readStore();
  const refresh = r.body.refresh_token || (prev && prev.refreshToken);
  if (!refresh) return { ok: false, reason: 'error', detail: 'Google sent no refresh token' };
  const email = emailFromIdToken(r.body.id_token) || (prev && prev.email) || null;
  writeStore({
    email, refreshToken: refresh, accessToken: r.body.access_token,
    expiresAt: Date.now() + (r.body.expires_in || 3600) * 1000,
    scopes: String(r.body.scope || '').split(' ').filter(Boolean),
    connectedAt: new Date().toISOString(), needsReconnect: false,
  });
  calendarCache.clear();
  return { ok: true, email };
}

let refreshing = null;
// A current access token, refreshed when it is about to run out. Throws a
// 401-ish error, and marks the store, when Google no longer accepts the
// refresh token (revoked, or the app was left in "Testing" for 7 days).
async function accessToken() {
  const s = readStore();
  if (!s || !s.refreshToken) throw Object.assign(new Error('Google is not connected'), { notConnected: true });
  if (s.needsReconnect) throw Object.assign(new Error('Google needs you to sign in again'), { needsReconnect: true });
  if (s.accessToken && s.expiresAt > Date.now() + 60000) return s.accessToken;
  if (!refreshing) {
    refreshing = (async () => {
      const c = config();
      const r = await postForm(ENDPOINTS.token, {
        client_id: c.id, client_secret: c.secret, refresh_token: s.refreshToken, grant_type: 'refresh_token',
      }, 3);   // a refresh can safely be asked for again
      if (!r.ok || !r.body.access_token) {
        if (r.body.error === 'invalid_grant') {
          writeStore({ ...s, accessToken: null, needsReconnect: true });
          throw Object.assign(new Error('Google needs you to sign in again'), { needsReconnect: true });
        }
        throw new Error('Google sign-in refresh failed: ' + (r.body.error_description || r.body.error || 'HTTP ' + r.status));
      }
      const now = readStore() || s;
      writeStore({ ...now, accessToken: r.body.access_token, expiresAt: Date.now() + (r.body.expires_in || 3600) * 1000 });
      return r.body.access_token;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function disconnect() {
  const s = readStore();
  clearStore();
  calendarCache.clear();
  if (s && s.refreshToken) {
    // Tell Google too, so the app no longer shows under your account's access. Best effort.
    try { await postForm(ENDPOINTS.revoke, { token: s.refreshToken }); } catch { /* offline: the local copy is gone anyway */ }
  }
}

// What the page may know: never a token.
function status() {
  const c = config();
  const s = readStore();
  return {
    configured: c.configured, missing: c.missing, redirectUri: c.redirectUri,
    connected: !!(s && s.refreshToken), email: s ? s.email : null,
    needsReconnect: !!(s && s.needsReconnect), connectedAt: s ? s.connectedAt : null,
    calendarAccess: !!(s && s.scopes && s.scopes.includes(CALENDAR_SCOPE)),
    tasksAccess: !!(s && s.scopes && s.scopes.includes(TASKS_SCOPE)),
    eventsAccess: !!(s && s.scopes && s.scopes.includes(EVENTS_SCOPE)),
  };
}

// ---------------------------------------------------------------------------
// Google Calendar, read only
// ---------------------------------------------------------------------------
async function gfetch(api, pathAndQuery, opts) {
  const o = opts || {};
  const token = await accessToken();
  // Only a read or a delete is tried again: a POST that got through once must not make a second task.
  const method = o.method || 'GET';
  const r = await netFetch(ENDPOINTS[api] + pathAndQuery, () => ({
    method,
    headers: { Authorization: 'Bearer ' + token, ...(o.body ? { 'Content-Type': 'application/json' } : {}) },
    body: o.body ? JSON.stringify(o.body) : undefined, signal: AbortSignal.timeout(15000),
  }), ['GET', 'DELETE'].includes(method) ? 3 : 1);
  let body = {};
  try { body = await r.json(); } catch { /* not JSON, or empty (a delete) */ }
  if (!r.ok) {
    const msg = (body.error && body.error.message) || 'HTTP ' + r.status;
    throw Object.assign(new Error(`Google ${api === 'tasks' ? 'Tasks' : 'Calendar'}: ${msg}`), { status: r.status });
  }
  return body;
}
const gget = q => gfetch('calendar', q);

const calendarCache = new Map();          // key -> { at, value }
async function cached(key, ttl, fn) {
  const hit = calendarCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  calendarCache.set(key, { at: Date.now(), value });
  if (calendarCache.size > 100) calendarCache.delete(calendarCache.keys().next().value);
  return value;
}

// Your calendars, as Google lists them. `shown` is what you ticked in
// Settings, or else what is ticked in Google Calendar itself.
async function calendars(choice) {
  const list = await cached('calendarList', 10 * 60 * 1000, async () => {
    const out = [];
    let page = '';
    for (let i = 0; i < 10; i++) {
      const b = await gget('/users/me/calendarList?maxResults=250' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
      out.push(...(b.items || []));
      if (!b.nextPageToken) break;
      page = b.nextPageToken;
    }
    return out.map(c => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary,
                           selected: c.selected === true, timeZone: c.timeZone || null, colour: hexColour(c.backgroundColor),
                           writable: c.accessRole === 'owner' || c.accessRole === 'writer' }));
  });
  const ch = choice || {};
  return list.map(c => ({ ...c, shown: Object.prototype.hasOwnProperty.call(ch, c.id) ? ch[c.id] === true : c.selected || c.primary }));
}

// The person's time zone: the primary calendar's.
function zoneOf(cals) {
  const p = cals.find(c => c.primary);
  return (p && p.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// 'YYYY-MM-DD' and minutes after midnight of an instant, in time zone `tz`.
// Making a formatter is slow (about 0.1 ms) and there are thousands of calls for a
// few months of events, so each time zone's is kept.
const formatters = new Map();
function localParts(ms, tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
                                           hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { date: `${o.year}-${o.month}-${o.day}`, min: Number(o.hour) * 60 + Number(o.minute) };
}

function addDays(s, n) {
  const d = new Date(s + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Google sends colours as '#rrggbb'. Anything else is dropped, so nothing but a
// colour ever reaches the page's styles.
function hexColour(v) { return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : null; }

// Google's palette for events coloured one by one (`colorId`), cached for a day.
async function eventPalette() {
  try {
    return await cached('colors', 24 * 3600 * 1000, async () => {
      const b = await gget('/colors');
      const out = {};
      for (const [k, v] of Object.entries((b && b.event) || {})) { const c = hexColour(v && v.background); if (c) out[k] = c; }
      return out;
    });
  } catch { return {}; }                                // no palette: events keep their calendar's colour
}

// One Google event as the Week page's pieces: one per day it touches, with
// `start`/`end` in minutes on that day, or `allDay: true`. Cancelled events,
// and ones you declined, give none.
// `colour` is the calendar's; an event with its own colour (`colorId`) takes
// that one from `palette`.
function eventPieces(ev, tz, calendarName, calendarId, colour, palette) {
  if (!ev || ev.status === 'cancelled' || !ev.start || !ev.end) return [];
  // Studytools' own "Study Time" events: the tasks themselves are shown instead.
  if (ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.studytools) return [];
  if ((ev.attendees || []).some(a => a.self && a.responseStatus === 'declined')) return [];
  const base = { title: ev.summary || '(No title)', calendar: calendarName, free: ev.transparency === 'transparent',
                 colour: (ev.colorId && palette && palette[ev.colorId]) || colour || null };
  // Exams ("Rings Exam"): their name, module code (title or description) and room.
  if (Planner.isExamTitle(base.title)) {
    base.exam = true;
    base.name = Planner.examName(base.title);
    base.code = Planner.moduleCode(base.title) || Planner.moduleCode(String(ev.description || '').slice(0, 2000));
    if (ev.location) base.location = String(ev.location).slice(0, 200);
  }
  const id = `${calendarId}/${ev.id}`;
  const out = [];
  if (ev.start.date) {                                  // all day; Google's end date is the day after
    const until = ev.end.date || addDays(ev.start.date, 1);
    // The event's own first and last day, so a bar can show that it goes on past the days shown.
    const span = { firstDay: ev.start.date, lastDay: addDays(until, -1) };
    for (let d = ev.start.date, n = 0; d < until && n < 62; d = addDays(d, 1), n++) {
      out.push({ id: `${id}/${d}`, date: d, allDay: true, ...span, ...base });
    }
    return out;
  }
  const a = Date.parse(ev.start.dateTime), b = Date.parse(ev.end.dateTime);
  if (isNaN(a) || isNaN(b) || b <= a) return [];
  let cur = a;
  for (let n = 0; cur < b && n < 62; n++) {
    const s = localParts(cur, tz);
    const e = localParts(b, tz);
    const end = e.date === s.date ? e.min : 24 * 60;
    if (end > s.min) out.push({ id: `${id}/${s.date}`, date: s.date, start: s.min, end, ...base });
    if (e.date === s.date) break;
    // On to the next local midnight (found again in local time, so a DST change can't skip a day).
    let next = cur + (24 * 60 - s.min) * 60000;
    const np = localParts(next, tz);
    if (np.date === s.date) next += (24 * 60 - np.min) * 60000;
    else if (np.min > 0) next -= np.min * 60000;
    cur = next;
  }
  return out;
}

const pieces = new WeakMap();             // a cached list of events -> its pieces

// The events of the shown calendars from `from` for `days` days, as pieces.
async function events(from, days, choice) {
  const cals = await calendars(choice);
  const tz = zoneOf(cals);
  const to = addDays(from, days - 1);
  // A day either side, so every time zone's days are covered; trimmed below.
  const timeMin = addDays(from, -1) + 'T00:00:00Z', timeMax = addDays(to, 2) + 'T00:00:00Z';
  const shown = cals.filter(c => c.shown);
  const palette = await eventPalette();
  const lists = await Promise.all(shown.map(c => cached(`ev:${c.id}:${from}:${days}`, 60 * 1000, async () => {
    const items = [];
    let page = '';
    for (let i = 0; i < 5; i++) {
      const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '2500' });
      if (page) q.set('pageToken', page);
      const b = await gget(`/calendars/${encodeURIComponent(c.id)}/events?${q}`);
      items.push(...(b.items || []));
      if (!b.nextPageToken) break;
      page = b.nextPageToken;
    }
    return items;
  })));
  const out = [];
  shown.forEach((c, i) => {
    // Worked out once per answer from Google (kept for a minute), not at every request.
    const key = JSON.stringify([tz, c.name, c.colour, palette]);
    let hit = pieces.get(lists[i]);
    if (!hit || hit.key !== key) {
      hit = { key, list: lists[i].flatMap(ev => eventPieces(ev, tz, c.name, c.id, c.colour, palette)).filter(p => p.date >= from && p.date <= to) };
      pieces.set(lists[i], hit);
    }
    for (const p of hit.list) out.push(p);
  });
  return { timeZone: tz, events: out, calendars: cals };
}

// ---------------------------------------------------------------------------
// Study Time events: the only events Studytools writes. Each carries the
// private property studytools=1, which is how they are found again.
// ---------------------------------------------------------------------------
const evPath = (cal, id) => `/calendars/${encodeURIComponent(cal)}/events${id ? '/' + encodeURIComponent(id) : ''}`;
async function listStudyEvents(cal, timeMin, timeMax) {
  const items = [];
  let page = '';
  for (let i = 0; i < 10; i++) {
    const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', maxResults: '2500', privateExtendedProperty: 'studytools=1' });
    if (page) q.set('pageToken', page);
    const b = await gget(evPath(cal) + '?' + q);
    items.push(...(b.items || []).filter(e => e.status !== 'cancelled'));
    if (!b.nextPageToken) break;
    page = b.nextPageToken;
  }
  return items;
}
const insertEvent = (cal, body) => gfetch('calendar', evPath(cal), { method: 'POST', body });
const patchEvent = (cal, id, body) => gfetch('calendar', evPath(cal, id), { method: 'PATCH', body });
async function deleteEvent(cal, id) {
  try { await gfetch('calendar', evPath(cal, id), { method: 'DELETE' }); }
  catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }   // already gone
}
// The events on this calendar changed: show them fresh.
function forgetEvents() { calendarCache.clear(); }

// ---------------------------------------------------------------------------
// Google Tasks
// ---------------------------------------------------------------------------
// Your task lists: [{ id, name }]. The page asks after every change, so they are kept for a minute.
function taskLists() { return cached('taskLists', 60 * 1000, readTaskLists); }
async function readTaskLists() {
  const out = [];
  let page = '';
  for (let i = 0; i < 10; i++) {
    const b = await gfetch('tasks', '/users/@me/lists?maxResults=100' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    out.push(...(b.items || []).map(l => ({ id: l.id, name: l.title || '(No name)' })));
    if (!b.nextPageToken) break;
    page = b.nextPageToken;
  }
  return out;
}

// Every task in a list, done and deleted ones too (so a delete in Google can be
// seen), as Google sends them.
async function listTasks(listId, opts) {
  const o = opts || {};
  const out = [];
  let page = '';
  for (let i = 0; i < 50; i++) {
    const q = new URLSearchParams({ maxResults: '100', showCompleted: 'true', showHidden: 'true',
                                    showDeleted: o.deleted === false ? 'false' : 'true' });
    if (page) q.set('pageToken', page);
    const b = await gfetch('tasks', `/lists/${encodeURIComponent(listId)}/tasks?${q}`);
    out.push(...(b.items || []));
    if (!b.nextPageToken) break;
    page = b.nextPageToken;
  }
  return out;
}
const taskPath = (listId, id) => `/lists/${encodeURIComponent(listId)}/tasks` + (id ? '/' + encodeURIComponent(id) : '');
const insertTask = (listId, body) => gfetch('tasks', taskPath(listId), { method: 'POST', body });
const patchTask = (listId, id, body) => gfetch('tasks', taskPath(listId, id), { method: 'PATCH', body });
async function deleteTask(listId, id) {
  try { await gfetch('tasks', taskPath(listId, id), { method: 'DELETE' }); }
  catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }   // already gone: fine
}

function forget() { calendarCache.clear(); }

module.exports = {
  SCOPES, CALLBACK_PATH, ENDPOINTS, config, init, authUrl, finishSignIn, accessToken, disconnect, status,
  listStudyEvents, insertEvent, patchEvent, deleteEvent, forgetEvents, zoneOf,
  calendars, events, eventPieces, localParts, forget, readStore,
  taskLists, listTasks, insertTask, patchTask, deleteTask,
};
