'use strict';
// Google sign-in and Calendar, against a fake Google on localhost. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studytools-google-'));
process.env.STUDYTOOLS_DATA_DIR = dir;
process.env.GOOGLE_CLIENT_ID = 'client-1';
process.env.GOOGLE_CLIENT_SECRET = 'secret-1';
process.env.PUBLIC_URL = 'https://bc9.example.ts.net:8443/';
const Google = require('./google.js');
const { server } = require('./server.js');

// ---- A fake Google -----------------------------------------------------------
const fake = { challenge: null, refreshCalls: 0, refreshFails: false, revoked: [], tokenForms: [] };
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const EVENTS = {
  primary: [
    { id: 'a', summary: 'Lecture', colorId: '11', start: { dateTime: '2026-12-01T09:00:00+01:00' }, end: { dateTime: '2026-12-01T11:00:00+01:00' } },
    { id: 'b', summary: 'Night shift', start: { dateTime: '2026-12-02T22:00:00+01:00' }, end: { dateTime: '2026-12-03T02:00:00+01:00' } },
    { id: 'c', summary: 'Holiday', start: { date: '2026-12-04' }, end: { date: '2026-12-06' } },
    { id: 'd', summary: 'Declined', start: { dateTime: '2026-12-01T12:00:00+01:00' }, end: { dateTime: '2026-12-01T13:00:00+01:00' },
      attendees: [{ self: true, responseStatus: 'declined' }] },
    { id: 'e', status: 'cancelled' },
    { id: 'f', summary: 'Focus (free)', transparency: 'transparent', start: { dateTime: '2026-12-01T15:00:00Z' }, end: { dateTime: '2026-12-01T16:00:00Z' } },
  ],
  'team@group': [
    { id: 'g', summary: 'Team call', start: { dateTime: '2026-12-01T16:00:00+01:00' }, end: { dateTime: '2026-12-01T17:00:00+01:00' } },
  ],
};
const fakeServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const form = new URLSearchParams(body);
    if (u.pathname === '/token') {
      fake.tokenForms.push(Object.fromEntries(form));
      if (form.get('client_secret') !== 'secret-1') return json(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const ch = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
        if (form.get('code') !== 'good-code' || ch !== fake.challenge) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3599, token_type: 'Bearer',
          scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/calendar.events',
          id_token: 'x.' + b64({ email: 'beva@example.com' }) + '.y' });
      }
      if (form.get('grant_type') === 'refresh_token') {
        fake.refreshCalls++;
        if (fake.refreshFails) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        return json(200, { access_token: 'at-' + (fake.refreshCalls + 1), expires_in: 3599 });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (u.pathname === '/revoke') { fake.revoked.push(form.get('token')); return json(200, {}); }
    if (!/^Bearer at-\d+$/.test(req.headers.authorization || '')) return json(401, { error: { message: 'Invalid Credentials' } });
    if (u.pathname.startsWith('/tasks/v1')) return fakeTasks(req, u, body, json, res);
    if (u.pathname === '/calendar/v3/users/me/calendarList') {
      return json(200, { items: [
        { id: 'primary', summary: 'beva@example.com', primary: true, selected: true, timeZone: 'Europe/Malta', backgroundColor: '#9FE1E7' },
        { id: 'team@group', summary: 'Team', selected: true, backgroundColor: 'red; background: url(x)' },
        { id: 'birthdays', summary: 'Birthdays', selected: false },
      ] });
    }
    if (u.pathname === '/calendar/v3/colors') return json(200, { event: { 11: { background: '#dc2127' }, 5: { background: 'nope' } } });
    const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(u.pathname);
    if (m) {
      const cal = decodeURIComponent(m[1]), id = m[2] && decodeURIComponent(m[2]);
      const list = EVENTS[cal] = EVENTS[cal] || [];
      if (req.method === 'GET' && !id) {
        assert.strictEqual(u.searchParams.get('singleEvents'), 'true');
        const prop = u.searchParams.get('privateExtendedProperty');
        return json(200, { items: prop ? list.filter(e => e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.studytools === '1') : list });
      }
      fake.eventWrites = (fake.eventWrites || 0) + 1;
      // Google gives dateTime back with an offset; Malta is UTC+1 in December.
      const norm = e => { for (const k of ['start', 'end']) if (e[k] && !/[+Z]/.test(e[k].dateTime.slice(19))) e[k] = { dateTime: e[k].dateTime + '+01:00', timeZone: e[k].timeZone }; return e; };
      if (req.method === 'POST') { const e = norm({ ...JSON.parse(body), id: 'ev' + gt.next++ }); list.push(e); return json(200, e); }
      const e = list.find(x => x.id === id);
      if (!e) return json(404, { error: { message: 'Not found' } });
      if (req.method === 'PATCH') { Object.assign(e, norm(JSON.parse(body))); return json(200, e); }
      if (req.method === 'DELETE') { list.splice(list.indexOf(e), 1); res.writeHead(204); return res.end(); }
    }
    json(404, { error: { message: 'Not found' } });
  });
});

// Google Tasks: two lists, kept in memory.
const gt = {
  lists: [{ id: 'L1', title: 'UoM Tasks' }, { id: 'L2', title: 'UoM Reminders' }],
  tasks: {
    L1: [{ id: 't1', title: 'Linear algebra tutorial sheet 3', due: '2026-12-09T00:00:00.000Z', status: 'needsAction', updated: '2026-12-01T08:00:00.000Z' },
         { id: 't2', title: 'Discrete PP 2017', status: 'needsAction', updated: '2026-12-01T08:00:00.000Z' },
         { id: 't3', title: 'Done long ago', status: 'completed', updated: '2026-11-01T08:00:00.000Z' }],
    L2: [{ id: 'r1', title: 'Analysis tutorial sheet 1', notes: 'Q5: proofs', due: '2026-12-07T00:00:00.000Z', status: 'needsAction' }],
  },
  next: 100,
};
function fakeTasks(req, u, body, json, res) {
  const p = u.pathname.slice('/tasks/v1'.length);
  if (p === '/users/@me/lists') return json(200, { items: gt.lists });
  const m = /^\/lists\/([^/]+)\/tasks(?:\/([^/]+))?$/.exec(p);
  if (!m || !gt.tasks[m[1]]) return json(404, { error: { message: 'Not found' } });
  const list = gt.tasks[m[1]], id = m[2] && decodeURIComponent(m[2]);
  const now = new Date().toISOString();
  if (req.method === 'GET' && !id) {
    const all = u.searchParams.get('showDeleted') === 'true';
    return json(200, { items: list.filter(t => all || !t.deleted) });
  }
  if (req.method === 'POST' && !id) {
    const t = { ...JSON.parse(body), id: 'g' + gt.next++, updated: now };
    if (t.due === null) delete t.due;
    list.push(t);
    return json(200, t);
  }
  const t = list.find(x => x.id === id);
  if (!t) return json(404, { error: { message: 'Not found' } });
  if (req.method === 'PATCH') {
    Object.assign(t, JSON.parse(body), { updated: now });
    if (t.due === null) delete t.due;
    return json(200, t);
  }
  if (req.method === 'DELETE') { t.deleted = true; res.writeHead(204); return res.end(); }
  json(405, {});
}

let base;
test.before(async () => {
  await new Promise(r => fakeServer.listen(0, '127.0.0.1', r));
  const g = `http://127.0.0.1:${fakeServer.address().port}`;
  Object.assign(Google.ENDPOINTS, { auth: g + '/auth', token: g + '/token', revoke: g + '/revoke', calendar: g + '/calendar/v3', tasks: g + '/tasks/v1' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); fakeServer.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const get = p => fetch(base + p, { redirect: 'manual' });
const storeFile = () => path.join(dir, 'google.json');

async function signIn() {
  const r = await get('/auth/google');
  assert.strictEqual(r.status, 302);
  const to = new URL(r.headers.get('location'));
  fake.challenge = to.searchParams.get('code_challenge');
  const cb = await get(`/auth/google/callback?code=good-code&state=${encodeURIComponent(to.searchParams.get('state'))}`);
  return { to, cb };
}

test('before sign-in: set up, not connected, with the redirect URI to register', async () => {
  const g = await (await get('/api/google')).json();
  assert.strictEqual(g.configured, true);
  assert.strictEqual(g.connected, false);
  assert.strictEqual(g.redirectUri, 'https://bc9.example.ts.net:8443/auth/google/callback');
  const c = await (await get('/api/calendar?from=2026-11-30&days=7')).json();
  assert.strictEqual(c.demo, true, 'sample events until connected');
});

test('sign-in: PKCE, offline access, read-only calendar, and a 0600 token store', async () => {
  const { to, cb } = await signIn();
  assert.strictEqual(to.searchParams.get('client_id'), 'client-1');
  assert.strictEqual(to.searchParams.get('redirect_uri'), 'https://bc9.example.ts.net:8443/auth/google/callback');
  assert.strictEqual(to.searchParams.get('access_type'), 'offline');
  assert.strictEqual(to.searchParams.get('code_challenge_method'), 'S256');
  const scopes = to.searchParams.get('scope').split(' ');
  assert.ok(scopes.includes('https://www.googleapis.com/auth/calendar.readonly'));
  assert.ok(!scopes.includes('https://www.googleapis.com/auth/calendar'), 'never full access to the calendar');
  assert.ok(scopes.includes('https://www.googleapis.com/auth/calendar.events'), 'events only, for Study Time');
  assert.strictEqual(cb.status, 302);
  assert.strictEqual(cb.headers.get('location'), '/?google=connected#settings');
  assert.strictEqual(fs.statSync(storeFile()).mode & 0o777, 0o600);
  const g = await (await get('/api/google')).json();
  assert.strictEqual(g.connected, true);
  assert.strictEqual(g.email, 'beva@example.com');
  assert.strictEqual(g.calendarAccess, true);
  assert.deepStrictEqual(g.calendars.map(c => [c.id, c.shown]), [['primary', true], ['team@group', true], ['birthdays', false]]);
  for (const p of ['/api/google', '/api/data', '/healthz']) {
    const text = await (await get(p)).text();
    assert.ok(!/rt-1|at-1|secret-1/.test(text), p + ' must not show a token or the secret');
  }
});

test('a sign-in reply can be used once, and a cancelled one says so', async () => {
  const r = await get('/auth/google');
  const state = new URL(r.headers.get('location')).searchParams.get('state');
  fake.challenge = new URL(r.headers.get('location')).searchParams.get('code_challenge');
  await get(`/auth/google/callback?code=good-code&state=${state}`);
  const again = await get(`/auth/google/callback?code=good-code&state=${state}`);
  assert.strictEqual(again.headers.get('location'), '/?google=expired#settings');
  const forged = await get('/auth/google/callback?code=good-code&state=made-up');
  assert.strictEqual(forged.headers.get('location'), '/?google=expired#settings');
  const denied = await get('/auth/google/callback?error=access_denied&state=x');
  assert.strictEqual(denied.headers.get('location'), '/?google=denied#settings');
});

test('calendar: real events as day pieces in your time zone', async () => {
  const c = await (await get('/api/calendar?from=2026-11-30&days=7')).json();
  assert.strictEqual(c.demo, false);
  assert.strictEqual(c.timeZone, 'Europe/Malta');
  const by = t => c.events.filter(e => e.title === t).map(e => [e.date, e.start, e.end, !!e.allDay]);
  assert.deepStrictEqual(by('Lecture'), [['2026-12-01', 540, 660, false]]);
  assert.deepStrictEqual(by('Night shift'), [['2026-12-02', 1320, 1440, false], ['2026-12-03', 0, 120, false]]);
  assert.deepStrictEqual(by('Holiday'), [['2026-12-04', undefined, undefined, true], ['2026-12-05', undefined, undefined, true]]);
  assert.deepStrictEqual(c.events.filter(e => e.title === 'Holiday').map(e => [e.firstDay, e.lastDay]), [['2026-12-04', '2026-12-05'], ['2026-12-04', '2026-12-05']]);
  assert.deepStrictEqual(by('Declined'), []);
  assert.deepStrictEqual(by('Focus (free)'), [['2026-12-01', 960, 1020, false]]);
  assert.strictEqual(c.events.find(e => e.title === 'Focus (free)').free, true);
  assert.strictEqual(c.events.find(e => e.title === 'Team call').calendar, 'Team');
  // Colours: the event's own one, else its calendar's; anything not a #rrggbb colour is dropped.
  assert.strictEqual(c.events.find(e => e.title === 'Lecture').colour, '#dc2127');
  assert.strictEqual(c.events.find(e => e.title === 'Holiday').colour, '#9fe1e7');
  assert.strictEqual(c.events.find(e => e.title === 'Team call').colour, null);
});

test('calendar: a calendar unticked in Settings is left out', async () => {
  await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ calendarChoice: { 'team@group': false } }) });
  const c = await (await get('/api/calendar?from=2026-11-30&days=7&fresh=1')).json();
  assert.ok(!c.events.some(e => e.title === 'Team call'));
  await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ calendarChoice: {} }) });
});

test('a network failure reaching Google is tried again, then named', async () => {
  const real = global.fetch;
  let fails = 2, calls = 0;
  const boom = () => new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND', hostname: 'www.googleapis.com' }) });
  global.fetch = async (url, init) => {
    if (String(url).startsWith(base)) return real(url, init);
    calls++;
    if (fails-- > 0) throw boom();
    return real(url, init);
  };
  try {
    let c = await (await real(base + '/api/calendar?from=2026-11-30&days=7&fresh=1')).json();
    assert.ok(!c.error, 'it got through on the third try');
    assert.ok(c.events.some(e => e.title === 'Lecture'));
    fails = 99;
    c = await (await real(base + '/api/calendar?from=2026-11-30&days=7&fresh=1')).json();
    assert.match(c.error, /could not be reached from the server \(ENOTFOUND www\.googleapis\.com\)/);
    assert.ok(!c.needsReconnect, 'a network failure never asks for a new sign-in');
  } finally { global.fetch = real; }
});

test('an expired access token is refreshed once, even for parallel calls', async () => {
  const s = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
  fs.writeFileSync(storeFile(), JSON.stringify({ ...s, expiresAt: Date.now() - 1000 }), { mode: 0o600 });
  Google.forget();
  const before = fake.refreshCalls;
  const [a, b] = await Promise.all([Google.accessToken(), Google.accessToken()]);
  assert.strictEqual(a, b);
  assert.strictEqual(fake.refreshCalls, before + 1);
  assert.strictEqual(fs.statSync(storeFile()).mode & 0o777, 0o600);
});

test('a revoked sign-in asks you to sign in again', async () => {
  const s = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
  fs.writeFileSync(storeFile(), JSON.stringify({ ...s, expiresAt: 0 }), { mode: 0o600 });
  Google.forget();
  fake.refreshFails = true;
  const c = await (await get('/api/calendar?from=2026-11-30&days=7')).json();
  assert.strictEqual(c.needsReconnect, true);
  assert.deepStrictEqual(c.events, []);
  assert.strictEqual((await (await get('/api/google')).json()).needsReconnect, true);
  fake.refreshFails = false;
  const { cb } = await signIn();                                   // signing in again fixes it
  assert.strictEqual(cb.headers.get('location'), '/?google=connected#settings');
  assert.strictEqual((await (await get('/api/google')).json()).needsReconnect, false);
});

const api = (m, p, body) => fetch(base + p, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

test('Google Tasks: pick the lists, then study tasks sync both ways', async () => {
  const g = (await api('GET', '/api/google')).body;
  assert.deepStrictEqual(g.taskLists.map(l => l.name), ['UoM Tasks', 'UoM Reminders']);
  await api('PUT', '/api/settings', { tasksList: 'L1', remindersList: 'L2' });
  let s = (await api('POST', '/api/google/sync')).body;
  assert.strictEqual(s.ok, true, s.error);
  assert.strictEqual(s.imported, 2);
  let d = (await api('GET', '/api/data')).body;
  const sheet = d.tasks.find(t => t.title === 'Linear algebra tutorial sheet 3');
  assert.deepStrictEqual([sheet.date, sheet.start, sheet.gid], ['2026-12-09', null, 't1']);
  assert.ok(!d.tasks.some(t => t.title === 'Done long ago'));
  // Plan it at a time and tick it off here: Google gets the day and done, not the time.
  await api('PUT', '/api/tasks/' + sheet.id, { date: '2026-12-08', start: 600, minutes: 90, due: '2026-12-09', done: true });
  // A new task here goes to Google.
  const nt = (await api('POST', '/api/tasks', { title: 'Revise lecture 7', date: '2026-12-10', start: 540 })).body;
  s = (await api('POST', '/api/google/sync')).body;
  assert.strictEqual(s.ok, true, s.error);
  const t1 = gt.tasks.L1.find(t => t.id === 't1');
  assert.deepStrictEqual([t1.due, t1.status, t1.notes], ['2026-12-08T00:00:00.000Z', 'completed', 'Due Wed 9 Dec · Studytools']);
  const added = gt.tasks.L1.find(t => t.title === 'Revise lecture 7');
  assert.ok(added && added.due === '2026-12-10T00:00:00.000Z');
  d = (await api('GET', '/api/data')).body;
  assert.strictEqual(d.tasks.find(t => t.id === nt.id).gid, added.id);
  // Changed in Google: comes in, and keeps the time here when the day is the same.
  Object.assign(t1, { title: 'Linear algebra sheet 3 (redo)', updated: new Date(Date.now() + 5000).toISOString() });
  await api('POST', '/api/google/sync');
  d = (await api('GET', '/api/data')).body;
  const back = d.tasks.find(t => t.gid === 't1');
  assert.deepStrictEqual([back.title, back.start, back.minutes], ['Linear algebra sheet 3 (redo)', 600, 90]);
  // Deleted here: deleted in Google.
  await api('DELETE', '/api/tasks/' + nt.id);
  const s3 = (await api('POST', '/api/google/sync')).body;
  assert.strictEqual(s3.ok, true, s3.error);
  assert.strictEqual(added.deleted, true);
  assert.deepStrictEqual((await api('GET', '/api/data')).body.gDeleted, []);
});

test('Reminders: read and written straight to their Google list', async () => {
  let r = await api('GET', '/api/reminders');
  assert.deepStrictEqual(r.body.items.map(i => [i.title, i.date, i.notes]), [['Analysis tutorial sheet 1', '2026-12-07', 'Q5: proofs']]);
  const c = await api('POST', '/api/reminders', { title: 'Ask about q2.5', notes: 'Linear algebra', date: '2026-12-09' });
  assert.strictEqual(c.status, 201);
  assert.strictEqual((await api('POST', '/api/reminders', { title: '  ' })).status, 400);
  await api('PUT', '/api/reminders/' + c.body.id, { done: true });
  assert.strictEqual(gt.tasks.L2.find(t => t.id === c.body.id).status, 'completed');
  await api('PUT', '/api/reminders/' + c.body.id, { done: false, date: null });
  const back = gt.tasks.L2.find(t => t.id === c.body.id);
  assert.deepStrictEqual([back.status, back.completed, back.due], ['needsAction', null, undefined]);
  await api('DELETE', '/api/reminders/' + c.body.id);
  r = await api('GET', '/api/reminders');
  assert.ok(!r.body.items.some(i => i.id === c.body.id));
  assert.ok(!(await api('GET', '/api/data')).body.tasks.some(t => t.title === 'Ask about q2.5'), 'reminders are not study tasks');
});

test('Study Time: planned tasks become merged events, moved and removed with them', async () => {
  const StudyCal = require('./studycal.js');
  const { loadData, saveData } = require('./server.js');
  const today = Google.localParts(Date.now(), 'Europe/Malta').date;
  const tomorrow = new Date(Date.parse(today + 'T12:00:00Z') + 86400e3).toISOString().slice(0, 10);
  const d = loadData();
  const keepTasks = d.tasks;
  d.tasks = [
    { id: 's1', title: 'Rings sheet', date: tomorrow, start: 600, minutes: 60 },
    { id: 's2', title: 'Rings PP 2024', date: tomorrow, start: 670, minutes: 120 },   // 10 min after: same block
    { id: 's3', title: 'Signals', date: tomorrow, start: 1020, minutes: 60 },
    { id: 's4', title: 'Unplanned', date: null, minutes: 60 },
  ];
  d.settings.studyCalendar = 'primary';
  saveData(d);
  const mine = () => EVENTS.primary.filter(e => e.extendedProperties && e.extendedProperties.private.studytools);
  try {
    let st = await StudyCal.run();
    assert.strictEqual(st.ok, true, st.error);
    assert.deepStrictEqual(mine().map(e => [e.summary, e.start.dateTime.slice(11, 16), e.end.dateTime.slice(11, 16)]),
      [['Study Time', '10:00', '13:10'], ['Study Time', '17:00', '18:00']]);
    assert.deepStrictEqual(mine().map(e => e.colorId), ['9', '9'], 'blue (Blueberry)');
    assert.match(mine()[0].description, /10:00  Rings sheet · 1 h\n11:10  Rings PP 2024 · 2 h/);
    // Not shown as calendar events: the tasks are.
    const c = await (await get(`/api/calendar?from=${tomorrow}&days=1&fresh=1`)).json();
    assert.ok(!c.events.some(e => e.title === 'Study Time'));
    // Nothing changed: nothing written.
    const w = fake.eventWrites;
    await StudyCal.run();
    assert.strictEqual(fake.eventWrites, w);
    // Moved: the same event moves; one task unplanned: its block goes.
    const ids = mine().map(e => e.id);
    const d2 = loadData();
    d2.tasks.find(t => t.id === 's3').start = 1080;
    d2.tasks.find(t => t.id === 's1').date = null;
    saveData(d2);
    await StudyCal.run();
    assert.deepStrictEqual(mine().map(e => [e.id, e.start.dateTime.slice(11, 16), e.end.dateTime.slice(11, 16)]),
      [[ids[0], '11:10', '13:10'], [ids[1], '18:00', '19:00']]);
    // Turned off: every one removed, other events untouched.
    const others = EVENTS.primary.length - mine().length;
    st = await StudyCal.run({ calendar: 'primary', remove: true });
    assert.strictEqual(mine().length, 0);
    assert.strictEqual(EVENTS.primary.length, others);
  } finally {
    const d3 = loadData(); d3.tasks = keepTasks; d3.settings.studyCalendar = null; saveData(d3);
  }
});

test('disconnect forgets the token here and revokes it at Google', async () => {
  const r = await fetch(base + '/api/google/disconnect', { method: 'POST' });
  assert.strictEqual((await r.json()).connected, false);
  assert.ok(!fs.existsSync(storeFile()));
  assert.deepStrictEqual(fake.revoked, ['rt-1']);
  assert.strictEqual((await (await get('/api/calendar?from=2026-11-30&days=7')).json()).demo, true);
});

test('event pieces stay right across a daylight saving change', () => {
  // Europe/Malta goes from +2 to +1 on 25 Oct 2026 at 3:00.
  const ev = { id: 'x', summary: 'Weekend away', start: { dateTime: '2026-10-24T20:00:00+02:00' }, end: { dateTime: '2026-10-26T10:00:00+01:00' } };
  assert.deepStrictEqual(Google.eventPieces(ev, 'Europe/Malta', 'Cal', 'c').map(p => [p.date, p.start, p.end]),
    [['2026-10-24', 1200, 1440], ['2026-10-25', 0, 1440], ['2026-10-26', 0, 600]]);
});

test('an exam event carries its name, module code and room', () => {
  const ev = { id: 'x', summary: 'Rings Exam', location: 'MP216', description: 'Faculty of Science exam. Code: MAT2113 Type: Pen',
               start: { dateTime: '2027-01-27T08:30:00+01:00' }, end: { dateTime: '2027-01-27T10:35:00+01:00' } };
  const [p] = Google.eventPieces(ev, 'Europe/Malta', 'UM BB', 'c');
  assert.deepStrictEqual([p.exam, p.name, p.code, p.location, p.date, p.start], [true, 'Rings', 'MAT2113', 'MP216', '2027-01-27', 510]);
  const [q] = Google.eventPieces({ ...ev, summary: 'Rings' }, 'Europe/Malta', 'UM BB', 'c');
  assert.ok(!q.exam && !('code' in q));
});
