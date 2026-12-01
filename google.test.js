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
    { id: 'a', summary: 'Lecture', start: { dateTime: '2026-12-01T09:00:00+01:00' }, end: { dateTime: '2026-12-01T11:00:00+01:00' } },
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
          scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/tasks',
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
    if (u.pathname === '/calendar/v3/users/me/calendarList') {
      return json(200, { items: [
        { id: 'primary', summary: 'beva@example.com', primary: true, selected: true, timeZone: 'Europe/Malta' },
        { id: 'team@group', summary: 'Team', selected: true },
        { id: 'birthdays', summary: 'Birthdays', selected: false },
      ] });
    }
    const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(u.pathname);
    if (m) {
      assert.strictEqual(u.searchParams.get('singleEvents'), 'true');
      return json(200, { items: EVENTS[decodeURIComponent(m[1])] || [] });
    }
    json(404, { error: { message: 'Not found' } });
  });
});

let base;
test.before(async () => {
  await new Promise(r => fakeServer.listen(0, '127.0.0.1', r));
  const g = `http://127.0.0.1:${fakeServer.address().port}`;
  Object.assign(Google.ENDPOINTS, { auth: g + '/auth', token: g + '/token', revoke: g + '/revoke', calendar: g + '/calendar/v3' });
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
  assert.ok(!scopes.includes('https://www.googleapis.com/auth/calendar'), 'never write access to the calendar');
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
  assert.deepStrictEqual(by('Declined'), []);
  assert.deepStrictEqual(by('Focus (free)'), [['2026-12-01', 960, 1020, false]]);
  assert.strictEqual(c.events.find(e => e.title === 'Focus (free)').free, true);
  assert.strictEqual(c.events.find(e => e.title === 'Team call').calendar, 'Team');
});

test('calendar: a calendar unticked in Settings is left out', async () => {
  await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ calendarChoice: { 'team@group': false } }) });
  const c = await (await get('/api/calendar?from=2026-11-30&days=7&fresh=1')).json();
  assert.ok(!c.events.some(e => e.title === 'Team call'));
  await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ calendarChoice: {} }) });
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
