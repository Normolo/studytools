'use strict';
// The Claude connector: OAuth sign-in and the MCP tools, end to end. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studytools-mcp-test-'));
process.env.STUDYTOOLS_DATA_DIR = dir;
delete process.env.MCP_URL;
const { server } = require('./server.js');

const PASS = 'correct horse battery staple';
const CB = 'https://claude.ai/api/mcp/auth_callback';
let base, resource;
test.before(() => new Promise(r => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`; r();
})));
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const form = o => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString(), redirect: 'manual' });
const pkce = () => { const v = crypto.randomBytes(32).toString('base64url'); return { v, c: crypto.createHash('sha256').update(v).digest('base64url') }; };

let token, refresh, client;
let rpcId = 0;
async function rpc(method, params, tok) {
  const r = await fetch(base + '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + (tok || token) } });
  return { status: r.status, body: r.status === 202 ? null : await r.json() };
}
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args || {} });
  assert.strictEqual(r.status, 200);
  return r.body.result;
}

test('off until MCP_URL and MCP_PASSPHRASE are set', async () => {
  assert.strictEqual((await fetch(base + '/mcp', { method: 'POST', body: '{}' })).status, 404);
  assert.strictEqual((await fetch(base + '/.well-known/oauth-authorization-server')).status, 404);
  const st = await (await fetch(base + '/api/mcp')).json();
  assert.strictEqual(st.enabled, false);
  process.env.MCP_URL = base + '/mcp';
  process.env.MCP_PASSPHRASE = 'short';
  assert.strictEqual((await (await fetch(base + '/api/mcp')).json()).enabled, false, 'a short passphrase keeps it off');
  process.env.MCP_PASSPHRASE = PASS;
  resource = base + '/mcp';
  assert.strictEqual((await (await fetch(base + '/api/mcp')).json()).enabled, true);
});

test('an unsigned request gets 401 pointing at the metadata', async () => {
  const r = await fetch(base + '/mcp', { method: 'POST', body: '{}' });
  assert.strictEqual(r.status, 401);
  const h = r.headers.get('www-authenticate');
  assert.match(h, /^Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
  const prm = await (await fetch(h.match(/resource_metadata="([^"]+)"/)[1])).json();
  assert.strictEqual(prm.resource, resource);
  assert.deepStrictEqual(prm.authorization_servers, [base]);
  const as = await (await fetch(base + '/.well-known/oauth-authorization-server')).json();
  assert.strictEqual(as.issuer, base);
  assert.deepStrictEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint && as.token_endpoint && as.authorization_endpoint);
  const bad = await fetch(base + '/mcp', { method: 'POST', body: '{}', headers: { Authorization: 'Bearer nope' } });
  assert.strictEqual(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('registration takes only Claude\'s redirect addresses', async () => {
  const no = await fetch(base + '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) });
  assert.strictEqual(no.status, 400);
  const r = await fetch(base + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CB], token_endpoint_auth_method: 'none' }) });
  assert.strictEqual(r.status, 201);
  client = await r.json();
  assert.match(client.client_id, /^stc_/);
  assert.strictEqual(client.client_secret, undefined);
});

test('approval needs the passphrase and PKCE, and a code works once', async () => {
  const { v, c } = pkce();
  const q = { response_type: 'code', client_id: client.client_id, redirect_uri: CB, code_challenge: c, code_challenge_method: 'S256',
              state: 'xyz', resource, scope: 'studytools' };
  // A redirect that is not the client's: shown here, never redirected to.
  let r = await fetch(base + '/oauth/authorize?' + new URLSearchParams({ ...q, redirect_uri: 'https://evil.example/cb' }), { redirect: 'manual' });
  assert.strictEqual(r.status, 400);
  r = await fetch(base + '/oauth/authorize?' + new URLSearchParams(q), { redirect: 'manual' });
  assert.strictEqual(r.status, 200);
  const html = await r.text();
  assert.match(html, /Connect Claude to Studytools/);
  assert.match(html, /claude\.ai/);
  assert.match(html, /--ds-bg/, 'the page has the design tokens');
  r = await fetch(base + '/oauth/authorize', form({ ...q, passphrase: 'wrong', decision: 'approve' }));
  assert.strictEqual(r.status, 400);
  r = await fetch(base + '/oauth/authorize', form({ ...q, decision: 'deny' }));
  assert.strictEqual(r.status, 302);
  assert.match(r.headers.get('location'), /error=access_denied/);
  r = await fetch(base + '/oauth/authorize', form({ ...q, passphrase: PASS, decision: 'approve' }));
  assert.strictEqual(r.status, 302);
  const back = new URL(r.headers.get('location'));
  assert.strictEqual(back.origin + back.pathname, CB);
  assert.strictEqual(back.searchParams.get('state'), 'xyz');
  assert.strictEqual(back.searchParams.get('iss'), base);
  const code = back.searchParams.get('code');
  const tok = o => fetch(base + '/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: client.client_id, resource, ...o }));
  r = await tok({ code_verifier: pkce().v });
  assert.strictEqual(r.status, 400);
  assert.strictEqual((await r.json()).error, 'invalid_grant', 'a wrong verifier spends the code too');
  // Again, properly.
  r = await fetch(base + '/oauth/authorize', form({ ...q, passphrase: PASS, decision: 'approve' }));
  const code2 = new URL(r.headers.get('location')).searchParams.get('code');
  const ok = () => fetch(base + '/oauth/token', form({ grant_type: 'authorization_code', code: code2, redirect_uri: CB, client_id: client.client_id, resource, code_verifier: v }));
  r = await ok();
  assert.strictEqual(r.status, 200);
  const t = await r.json();
  assert.strictEqual(t.token_type, 'Bearer');
  assert.ok(t.access_token && t.refresh_token && t.expires_in > 0);
  token = t.access_token; refresh = t.refresh_token;
  assert.strictEqual((await ok()).status, 400, 'a code works once');
  const stored = fs.readFileSync(path.join(dir, 'mcp-auth.json'), 'utf8');
  assert.ok(!stored.includes(token) && !stored.includes(refresh), 'only hashes are stored');
  assert.strictEqual(fs.statSync(path.join(dir, 'mcp-auth.json')).mode & 0o777, 0o600);
});

test('MCP: initialize, notifications and tools/list', async () => {
  let r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.result.protocolVersion, '2025-06-18');
  assert.ok(r.body.result.capabilities.tools);
  assert.strictEqual(r.body.result.serverInfo.name, 'studytools');
  r = await rpc('initialize', { protocolVersion: '1999-01-01' });
  assert.strictEqual(r.body.result.protocolVersion, '2025-11-25', 'an unknown version gets ours');
  const n = await fetch(base + '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
  assert.strictEqual(n.status, 202);
  r = await rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
  const names = r.body.result.tools.map(t => t.name);
  for (const x of ['get_overview', 'list_tasks', 'get_schedule', 'create_task', 'update_task', 'delete_task', 'plan_tasks', 'find_free_slots',
                   'list_reminders', 'list_exams']) assert.ok(names.includes(x), x);
  for (const t of r.body.result.tools) assert.strictEqual(t.inputSchema.type, 'object');
  r = await rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.strictEqual(r.body.error.code, -32022);
  r = await rpc('nope/nothing', {});
  assert.strictEqual(r.body.error.code, -32601);
  r = await fetch(base + '/mcp', { headers: { Authorization: 'Bearer ' + token } });
  assert.strictEqual(r.status, 405);
});

test('MCP tools: add, move, tick off, plan and delete a task', async () => {
  const ov = await call('get_overview');
  assert.match(ov.structuredContent.today, /^\d{4}-\d{2}-\d{2}$/);
  const today = ov.structuredContent.today;
  const day = (n) => { const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

  let r = await call('create_subject', { name: 'Statistics', code: 'STA1001' });
  assert.strictEqual(r.isError, false);
  r = await call('create_task', { title: 'Stats revision', subject: 'sta1001', date: day(1), start: '14:00', minutes: 90 });
  assert.strictEqual(r.isError, false);
  const t = r.structuredContent.created;
  assert.strictEqual(t.subject, 'Statistics');
  assert.strictEqual(t.start, '14:00');
  assert.strictEqual(t.end, '15:30');

  r = await call('create_task', { title: 'Bad', subject: 'Basket weaving' });
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, /Statistics/, 'the error lists the subjects');
  r = await call('create_task', { title: 'Bad', date: day(1), start: '25:00' });
  assert.strictEqual(r.isError, true);

  r = await call('update_task', { id: t.id, date: day(3), start: '18:30' });
  assert.strictEqual(r.structuredContent.updated.date, day(3));
  assert.strictEqual(r.structuredContent.updated.start, '18:30');
  r = await call('update_task', { id: t.id, date: day(4) });
  assert.strictEqual(r.structuredContent.updated.start, '18:30', 'moving keeps the time');
  r = await call('update_task', { id: t.id, done: true });
  assert.strictEqual(r.structuredContent.updated.done, true);

  r = await call('list_tasks', { status: 'done' });
  assert.deepStrictEqual(r.structuredContent.tasks.map(x => x.id), [t.id]);
  r = await call('get_schedule', { from: day(4), days: 1 });
  assert.strictEqual(r.structuredContent.days[0].tasks[0].id, t.id);
  assert.ok(r.structuredContent.days[0].free.length > 0);

  // Plan a task still to slot in: a suggestion first, then applied.
  r = await call('create_task', { title: 'Read chapter 3', minutes: 60 });
  const u = r.structuredContent.created;
  assert.strictEqual(u.date, null);
  r = await call('plan_tasks', {});
  assert.strictEqual(r.structuredContent.applied, false);
  assert.strictEqual(r.structuredContent.plan[0].id, u.id);
  assert.strictEqual((await call('list_tasks', { unplanned_only: true })).structuredContent.count, 1, 'a suggestion saves nothing');
  r = await call('plan_tasks', { apply: true });
  assert.strictEqual(r.structuredContent.applied, true);
  assert.strictEqual((await call('list_tasks', { unplanned_only: true })).structuredContent.count, 0);

  r = await call('find_free_slots', { minutes: 45, from: day(1), days: 2 });
  assert.ok(r.structuredContent.slots.length > 0);

  r = await call('clone_task', { id: u.id, date: day(2), start: '10:00' });
  const copy = r.structuredContent.created;
  assert.notStrictEqual(copy.id, u.id);
  assert.deepStrictEqual([copy.title, copy.minutes, copy.date, copy.start], ['Read chapter 3', 60, day(2), '10:00']);
  r = await call('delete_task', { id: copy.id });
  assert.strictEqual(r.isError, false);

  r = await call('split_task', { id: u.id });
  const second = r.structuredContent.second;
  assert.match(second.title, /part 2/);
  r = await call('merge_tasks', { ids: [u.id, second.id] });
  assert.strictEqual(r.structuredContent.merged.minutes, 60);

  r = await call('delete_task', { id: u.id });
  assert.strictEqual(r.isError, false);
  r = await call('delete_task', { id: u.id });
  assert.strictEqual(r.isError, true);

  // The page sees the same store.
  const data = await (await fetch(base + '/api/data')).json();
  assert.ok(data.tasks.some(x => x.id === t.id && x.done === true));

  r = await call('list_reminders');
  assert.strictEqual(r.isError, true, 'no reminders list linked: said so');
});

test('MCP tools: notebook volumes, finding and logging pages', async () => {
  let r = await call('add_page_entry', { title: 'Nowhere' });
  assert.strictEqual(r.isError, true, 'no volume yet: said so');
  const vol = await (await fetch(base + '/api/volumes', { method: 'POST', body: JSON.stringify({ name: 'Volume 5', startPage: 328 }) })).json();
  r = await call('create_subject', { name: 'Linear algebra', code: 'MAT2112' });
  r = await call('add_page_entry', { title: 'Problem set 2', subject: 'Linear algebra', page_count: 3, tags: ['exercises'] });
  assert.strictEqual(r.isError, false);
  assert.deepStrictEqual([r.structuredContent.added.pages, r.structuredContent.added.unit, r.structuredContent.added.volume], ['p.328–330', 'MAT2112', 'Volume 5']);
  r = await call('add_page_entry', { title: 'Problem set 3', subject: 'MAT2112', volume: 'volume 5' });
  assert.strictEqual(r.structuredContent.added.pages, 'p.331', 'starts at the next free page');
  r = await call('add_page_entry', { title: 'Clash', pages: '330 - 331', volume: vol.id });
  assert.match(r.structuredContent.note, /Overlaps/);
  r = await call('find_pages', { query: 'problem set 3' });
  assert.deepStrictEqual(r.structuredContent.pages.map(x => x.title), ['Problem set 3']);
  r = await call('find_pages', { query: '329' });
  assert.deepStrictEqual(r.structuredContent.pages.map(x => x.title), ['Problem set 2'], 'a page number finds the range it is in');
  r = await call('find_pages', { subject: 'linear algebra', tag: 'EXERCISES' });
  assert.strictEqual(r.structuredContent.total, 1);
  r = await call('list_volumes');
  assert.deepStrictEqual([r.structuredContent.volumes[0].entries, r.structuredContent.volumes[0].next_free_page], [3, 332]);
  r = await call('find_pages', { volume: 'Volume 9' });
  assert.strictEqual(r.isError, true);
});

test('refresh tokens rotate, and Sign Claude out revokes everything', async () => {
  const ref = rt => fetch(base + '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: rt, client_id: client.client_id }));
  let r = await ref(refresh);
  assert.strictEqual(r.status, 200);
  const t = await r.json();
  assert.notStrictEqual(t.refresh_token, refresh);
  r = await ref(refresh);
  assert.strictEqual((await r.json()).error, 'invalid_grant', 'the old refresh token is spent');
  assert.strictEqual((await rpc('tools/list', {}, t.access_token)).status, 200);
  const st = await (await fetch(base + '/api/mcp')).json();
  assert.strictEqual(st.connections.length, 1);
  assert.strictEqual((await (await fetch(base + '/healthz')).json()).mcp.enabled, true);
  await fetch(base + '/api/mcp/revoke', { method: 'POST' });
  assert.strictEqual((await rpc('tools/list', {}, t.access_token)).status, 401);
  assert.strictEqual((await (await ref(t.refresh_token)).json()).error, 'invalid_client');
});

test('a token for another resource is refused', async () => {
  process.env.MCP_URL = base + '/other';
  try {
    const r = await fetch(base + '/other', { method: 'POST', body: '{}', headers: { Authorization: 'Bearer ' + token } });
    assert.strictEqual(r.status, 401);
  } finally { process.env.MCP_URL = base + '/mcp'; }
});
