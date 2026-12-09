'use strict';

// The sign-in that lets Claude (a custom connector) use /mcp: a small OAuth 2.1
// authorization server inside the app, made for one person.
//
//   /.well-known/oauth-protected-resource[/mcp]  where to sign in (RFC 9728)
//   /.well-known/oauth-authorization-server      how to sign in (RFC 8414)
//   /oauth/register                              Claude registers itself (RFC 7591)
//   /oauth/authorize                             you approve, with MCP_PASSPHRASE
//   /oauth/token                                 codes and refresh tokens -> tokens
//
// Only Claude's own redirect addresses are accepted, every code needs PKCE
// (S256), tokens are bound to MCP_URL, and only their SHA-256 is stored, in
// DATA_DIR/mcp-auth.json (0600). Off unless MCP_URL and MCP_PASSPHRASE are set.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ACCESS_TTL = 3600;                   // seconds
const REFRESH_TTL = 90 * 86400;            // a refresh token unused for 90 days runs out
const CODE_TTL = 300;
const MAX_CLIENTS = 30;
const SCOPE = 'studytools';
const LOCK_AFTER = 5, LOCK_FOR = 15 * 60 * 1000;   // wrong passphrases, then a pause

// Where Claude sends you back after you approve: the Claude apps, and Claude
// Code's loopback address on any port.
const CLAUDE_REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/;

let FILE = null;
let log = () => {};
const codes = new Map();                   // sha256(code) -> grant; minutes-long, so memory is enough
let wrong = { n: 0, until: 0 };
let lastUsed = null;

function init(dataDir, logger) {
  FILE = path.join(dataDir, 'mcp-auth.json');
  if (logger) log = logger;
}

// MCP_URL (https://study.example.net/mcp) is the resource; its origin is the issuer.
function config() {
  const raw = (process.env.MCP_URL || '').trim().replace(/\/+$/, '');
  const pass = process.env.MCP_PASSPHRASE || '';
  let u = null;
  try { u = raw ? new URL(raw) : null; } catch { u = null; }
  const ok = !!(u && (u.protocol === 'https:' || u.hostname === '127.0.0.1' || u.hostname === 'localhost') && !u.search && !u.hash);
  const why = !raw ? 'MCP_URL is not set' : !ok ? 'MCP_URL is not an https address' :
    pass.length < 12 ? 'MCP_PASSPHRASE is not set (12 characters at least)' : null;
  if (why) return { enabled: false, why };
  return { enabled: true, resource: u.origin + u.pathname, issuer: u.origin, path: u.pathname, passphrase: pass };
}

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { clients: j.clients && typeof j.clients === 'object' ? j.clients : {},
             tokens: j.tokens && typeof j.tokens === 'object' ? j.tokens : {} };
  } catch { return { clients: {}, tokens: {} }; }
}

function save(st) {
  const t = now();
  for (const [k, v] of Object.entries(st.tokens)) if (!v || v.exp < t) delete st.tokens[k];
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

function redirectAllowed(uri) {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  const extra = (process.env.MCP_EXTRA_REDIRECTS || '').split(',').map(s => s.trim()).filter(Boolean);
  return CLAUDE_REDIRECTS.includes(uri) || extra.includes(uri) || LOOPBACK.test(uri);
}

// A redirect asked for at /authorize against the client's registered ones:
// exact, except that a loopback one may use any port (RFC 8252 7.3).
function redirectMatches(client, uri) {
  if (!redirectAllowed(uri)) return false;
  const strip = s => s.replace(/^(http:\/\/(?:localhost|127\.0\.0\.1))(:\d+)?/, '$1');
  return client.redirect_uris.some(r => r === uri || (LOOPBACK.test(r) && LOOPBACK.test(uri) && strip(r) === strip(uri)));
}

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------
function resourceMetadata(c) {
  return { resource: c.resource, authorization_servers: [c.issuer], scopes_supported: [SCOPE],
           bearer_methods_supported: ['header'], resource_name: 'Studytools' };
}

function serverMetadata(c) {
  return {
    issuer: c.issuer,
    authorization_endpoint: c.issuer + '/oauth/authorize',
    token_endpoint: c.issuer + '/oauth/token',
    registration_endpoint: c.issuer + '/oauth/register',
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  };
}

function challengeHeader(c, error) {
  return `Bearer resource_metadata="${c.issuer}/.well-known/oauth-protected-resource${c.path === '/' ? '' : c.path}", scope="${SCOPE}"`
    + (error ? `, error="${error}"` : '');
}

// The access token on a request to /mcp, checked. null when it is missing,
// unknown, run out, or for another resource.
function verify(req, c) {
  const m = /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const rec = load().tokens[sha(m[1])];
  if (!rec || rec.kind !== 'access' || rec.exp < now() || rec.resource !== c.resource) return null;
  lastUsed = new Date().toISOString();
  return rec;
}

function status() {
  const c = config();
  const out = { enabled: c.enabled, why: c.why || null, url: c.resource || null, lastUsed };
  if (c.enabled) {
    const st = load(), t = now();
    const live = new Set(Object.values(st.tokens).filter(x => x.exp >= t && x.kind === 'refresh').map(x => x.client));
    out.connections = Object.entries(st.clients).filter(([id]) => live.has(id))
      .map(([, cl]) => ({ name: cl.client_name || 'Claude', since: cl.approved || cl.created }));
  }
  return out;
}

// Sign every client out (Settings, "Sign Claude out").
function revokeAll() {
  if (!FILE) return;
  save({ clients: {}, tokens: {} });
  codes.clear();
  log('info', 'Claude connector: every sign-in revoked');
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', b => { size += b.length; if (size > max) { reject(Object.assign(new Error('too large'), { statusCode: 413 })); req.destroy(); } else chunks.push(b); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, status, body, extra) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), 'Cache-Control': 'no-store',
                          'Access-Control-Allow-Origin': '*', ...(extra || {}) });
  res.end(s);
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// The approval page, in the app's own look (the token block comes from index.html).
let tokenBlock = null;
function tokensCss() {
  if (tokenBlock === null) {
    try {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      const a = html.indexOf('/* ==== design-system tokens v'), b = html.indexOf('/* ==== end design-system tokens ==== */');
      tokenBlock = a !== -1 && b > a ? html.slice(a, b + 40) : '';
    } catch { tokenBlock = ''; }
  }
  return tokenBlock;
}

function page(res, status, title, body) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Studytools</title>
<link rel="icon" type="image/png" href="/favicon.png">
<style>
${tokensCss()}
  body { margin: 0; background: var(--ds-bg); color: var(--ds-text); font: var(--ds-fs-base)/1.5 var(--ds-font); }
  main { max-width: 440px; margin: var(--ds-space-8) auto; padding: 0 var(--ds-space-4); }
  .card { background: var(--ds-card); border-radius: var(--ds-radius); padding: var(--ds-space-5); }
  h1 { font-size: var(--ds-fs-xl); margin: 0 0 var(--ds-space-3); color: var(--ds-accent); letter-spacing: -0.3px; }
  p { margin: 0 0 var(--ds-space-3); }
  .muted { color: var(--ds-muted); font-size: var(--ds-fs-sm); }
  .bad { background: var(--ds-bad-bg); border: 1px solid var(--ds-bad-border); border-radius: var(--ds-radius-sm); padding: var(--ds-space-2) var(--ds-space-3); }
  label { display: block; margin: var(--ds-space-4) 0 var(--ds-space-1); color: var(--ds-muted); font-size: var(--ds-fs-sm); }
  input[type=password] { width: 100%; box-sizing: border-box; padding: var(--ds-space-2) var(--ds-space-3); font: inherit; color: var(--ds-text);
    background: var(--ds-surface); border: 1px solid var(--ds-border); border-radius: var(--ds-radius); }
  .row { display: flex; gap: var(--ds-space-2); margin-top: var(--ds-space-4); }
  button { font: inherit; font-size: var(--ds-fs-base); padding: var(--ds-space-2) var(--ds-space-4); border-radius: var(--ds-radius); cursor: pointer;
    border: 1px solid var(--ds-border); background: transparent; color: var(--ds-text); }
  button.primary { background: var(--ds-accent); border-color: var(--ds-accent); color: white; }
  :focus-visible { outline: 2px solid var(--ds-accent); outline-offset: 2px; }
  code { font-family: var(--ds-font-mono); }
</style></head><body><main><div class="card">${body}</div></main></body></html>`;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store',
                          'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'" });
  res.end(html);
}

function back(res, redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' });
  res.end();
}

// Check an authorization request. Problems with the client or its redirect
// are shown here (never redirected to); the rest go back to the client.
function checkAuthorize(q, c) {
  const st = load();
  const client = st.clients[q.client_id];
  if (!client) return { fatal: 'This connector is not registered here. Remove it in Claude and add it again.' };
  if (!redirectMatches(client, q.redirect_uri)) return { fatal: 'The address to go back to is not one of Claude\'s.' };
  if (q.response_type !== 'code') return { client, error: 'unsupported_response_type' };
  if (!q.code_challenge || q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) {
    return { client, error: 'invalid_request', description: 'PKCE with S256 is required' };
  }
  if (q.resource && q.resource.replace(/\/+$/, '') !== c.resource) return { client, error: 'invalid_target' };
  if (q.scope && !q.scope.split(' ').every(s => s === SCOPE || s === 'offline_access' || s === '')) return { client, error: 'invalid_scope' };
  return { client };
}

const AUTH_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope'];

function consent(res, q, client, c, problem) {
  const host = (() => { try { return new URL(q.redirect_uri).host; } catch { return '?'; } })();
  const hidden = AUTH_FIELDS.map(k => q[k] ? `<input type="hidden" name="${k}" value="${esc(q[k])}">` : '').join('');
  page(res, problem ? 400 : 200, 'Connect Claude', `
<h1>Connect Claude to Studytools</h1>
<p><b>${esc(client.client_name || 'Claude')}</b> asks to see and change your study tasks, reminders and plan, and to read your calendar and exams.</p>
<p class="muted">After you approve, you go back to <code>${esc(host)}</code>.${LOOPBACK.test(q.redirect_uri) ? ' That is a program on your own computer: only approve if you just started this from Claude Code.' : ''}</p>
${problem ? `<p class="bad">${esc(problem)}</p>` : ''}
<form method="post" action="/oauth/authorize">${hidden}
<label for="pass">Connector passphrase (MCP_PASSPHRASE on bc9)</label>
<input type="password" id="pass" name="passphrase" autocomplete="current-password" autofocus required>
<div class="row"><button class="primary" name="decision" value="approve">Approve</button><button name="decision" value="deny" formnovalidate>Deny</button></div>
</form>`);
}

function passOk(given, c) {
  const a = Buffer.from(sha(given || ''), 'hex'), b = Buffer.from(sha(c.passphrase), 'hex');
  return crypto.timingSafeEqual(a, b);
}

function issue(st, clientId, resource, scope) {
  const access = token(), refresh = token(), t = now();
  st.tokens[sha(access)] = { kind: 'access', client: clientId, resource, scope, exp: t + ACCESS_TTL };
  st.tokens[sha(refresh)] = { kind: 'refresh', client: clientId, resource, scope, exp: t + REFRESH_TTL };
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope };
}

// The client's own authentication at /token: none for public clients, the
// secret for ones that registered with one.
function clientAuth(req, form, st) {
  let id = form.client_id, secret = form.client_secret;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (m) {
    const [u, p] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    id = decodeURIComponent(u || ''); secret = decodeURIComponent(p || '');
  }
  const client = st.clients[id];
  if (!client) return null;
  if (client.secret_hash) {
    if (!secret || !crypto.timingSafeEqual(Buffer.from(sha(secret), 'hex'), Buffer.from(client.secret_hash, 'hex'))) return null;
  }
  return { id, client };
}

// Handles the OAuth paths; false when `p` is not one of them.
async function handle(req, res, url, method, p) {
  const isOauth = p.startsWith('/oauth/') || p.startsWith('/.well-known/oauth-');
  if (!isOauth) return false;
  const c = config();
  if (!c.enabled) { json(res, 404, { error: 'not_found', error_description: 'The Claude connector is off on this server' }); return true; }
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                         'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version', 'Access-Control-Max-Age': '86400' });
    res.end(); return true;
  }

  if (method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource' + c.path)) {
    json(res, 200, resourceMetadata(c), { 'Cache-Control': 'max-age=300' }); return true;
  }
  if (method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration')) {
    json(res, 200, serverMetadata(c), { 'Cache-Control': 'max-age=300' }); return true;
  }

  if (p === '/oauth/register' && method === 'POST') {
    let body;
    try { body = JSON.parse(await readRaw(req, 20000) || '{}'); } catch { json(res, 400, { error: 'invalid_client_metadata', error_description: 'Not JSON' }); return true; }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (!uris.length || uris.length > 10 || !uris.every(redirectAllowed)) {
      json(res, 400, { error: 'invalid_redirect_uri', error_description: 'Only Claude\'s own redirect addresses are accepted' }); return true;
    }
    const st = load();
    // Room for a new one: drop the oldest clients that are not signed in.
    const ids = Object.keys(st.clients);
    if (ids.length >= MAX_CLIENTS) {
      const live = new Set(Object.values(st.tokens).map(x => x.client));
      const idle = ids.filter(id => !live.has(id)).sort((a, b) => String(st.clients[a].created).localeCompare(String(st.clients[b].created)));
      for (const id of idle.slice(0, ids.length - MAX_CLIENTS + 1)) delete st.clients[id];
      if (Object.keys(st.clients).length >= MAX_CLIENTS) { json(res, 503, { error: 'temporarily_unavailable' }); return true; }
    }
    const id = 'stc_' + crypto.randomBytes(16).toString('hex');
    const method_ = ['client_secret_post', 'client_secret_basic'].includes(body.token_endpoint_auth_method) ? body.token_endpoint_auth_method : 'none';
    const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : 'Claude';
    const rec = { redirect_uris: uris, client_name: name, token_endpoint_auth_method: method_, created: new Date().toISOString() };
    const out = { client_id: id, client_id_issued_at: now(), redirect_uris: uris, client_name: name,
                  token_endpoint_auth_method: method_, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPE };
    if (method_ !== 'none') { const secret = token(); rec.secret_hash = sha(secret); out.client_secret = secret; out.client_secret_expires_at = 0; }
    st.clients[id] = rec;
    save(st);
    log('info', `Claude connector: client registered (${name})`);
    json(res, 201, out); return true;
  }

  if (p === '/oauth/authorize' && (method === 'GET' || method === 'POST')) {
    let q = {};
    if (method === 'GET') for (const k of AUTH_FIELDS) q[k] = url.searchParams.get(k) || '';
    else {
      const form = new URLSearchParams(await readRaw(req, 20000));
      for (const k of [...AUTH_FIELDS, 'passphrase', 'decision']) q[k] = form.get(k) || '';
    }
    const chk = checkAuthorize(q, c);
    if (chk.fatal) { page(res, 400, 'Cannot connect', `<h1>Cannot connect</h1><p>${esc(chk.fatal)}</p>`); return true; }
    if (chk.error) { back(res, q.redirect_uri, { error: chk.error, error_description: chk.description, state: q.state, iss: c.issuer }); return true; }
    if (method === 'GET') { consent(res, q, chk.client, c); return true; }
    if (q.decision !== 'approve') { back(res, q.redirect_uri, { error: 'access_denied', state: q.state, iss: c.issuer }); return true; }
    if (Date.now() < wrong.until) { consent(res, q, chk.client, c, 'Too many wrong passphrases. Try again in a few minutes.'); return true; }
    if (!passOk(q.passphrase, c)) {
      wrong.n++;
      if (wrong.n >= LOCK_AFTER) { wrong = { n: 0, until: Date.now() + LOCK_FOR }; log('warn', 'Claude connector: too many wrong passphrases, approvals paused for 15 minutes'); }
      consent(res, q, chk.client, c, 'That is not the passphrase.'); return true;
    }
    wrong = { n: 0, until: 0 };
    const code = token();
    for (const [k, v] of codes) if (v.exp < now()) codes.delete(k);
    codes.set(sha(code), { client: q.client_id, redirect: q.redirect_uri, challenge: q.code_challenge, resource: c.resource,
                           scope: SCOPE, exp: now() + CODE_TTL });
    const st = load();
    if (st.clients[q.client_id]) { st.clients[q.client_id].approved = new Date().toISOString(); save(st); }
    log('info', `Claude connector: approved for ${chk.client.client_name || 'a client'}`);
    back(res, q.redirect_uri, { code, state: q.state, iss: c.issuer });
    return true;
  }

  if (p === '/oauth/token' && method === 'POST') {
    const form = Object.fromEntries(new URLSearchParams(await readRaw(req, 20000)));
    const st = load();
    const who = clientAuth(req, form, st);
    if (!who) { json(res, 401, { error: 'invalid_client' }); return true; }
    if (form.resource && form.resource.replace(/\/+$/, '') !== c.resource) { json(res, 400, { error: 'invalid_target' }); return true; }
    if (form.grant_type === 'authorization_code') {
      const key = sha(form.code || '');
      const g = codes.get(key);
      codes.delete(key);                                      // one use only
      const verifierOk = g && typeof form.code_verifier === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(form.code_verifier)
        && crypto.createHash('sha256').update(form.code_verifier).digest('base64url') === g.challenge;
      if (!g || g.exp < now() || g.client !== who.id || g.redirect !== form.redirect_uri || !verifierOk) {
        json(res, 400, { error: 'invalid_grant' }); return true;
      }
      const out = issue(st, who.id, g.resource, g.scope);
      save(st);
      json(res, 200, out); return true;
    }
    if (form.grant_type === 'refresh_token') {
      const key = sha(form.refresh_token || '');
      const rec = st.tokens[key];
      if (!rec || rec.kind !== 'refresh' || rec.exp < now() || rec.client !== who.id) { json(res, 400, { error: 'invalid_grant' }); return true; }
      delete st.tokens[key];                                  // rotated: the old one is spent
      const out = issue(st, who.id, rec.resource, rec.scope);
      save(st);
      json(res, 200, out); return true;
    }
    json(res, 400, { error: 'unsupported_grant_type' }); return true;
  }

  json(res, 405, { error: 'method_not_allowed' });
  return true;
}

module.exports = { init, config, handle, verify, challengeHeader, status, revokeAll, redirectAllowed, SCOPE };
