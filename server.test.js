'use strict';
// The server: page, docs, health check and the data store. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studytools-test-'));
process.env.STUDYTOOLS_DATA_DIR = dir;
const { server } = require('./server.js');

let base;
test.before(() => new Promise(r => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`; r();
})));
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('serves the page', async () => {
  const r = await fetch(base + '/');
  assert.strictEqual(r.status, 200);
  assert.match(await r.text(), /<title>Studytools<\/title>/);
});

test('serves the docs page with the vendored markdown renderer', async () => {
  const r = await fetch(base + '/readme');
  assert.strictEqual(r.status, 200);
  const html = await r.text();
  assert.match(html, /src="\/marked\.min\.js"/);
  assert.ok(!/cdnjs|jsdelivr|unpkg/.test(html), 'no CDN scripts');
  assert.strictEqual((await fetch(base + '/marked.min.js')).status, 200);
});

test('every static asset the server names exists, and deploy.sh installs it', () => {
  const deploy = fs.readFileSync(path.join(__dirname, 'deploy.sh'), 'utf8');
  const appFiles = deploy.match(/^APP_FILES="([^"]+)"/m)[1].split(/\s+/);
  for (const f of ['favicon.png', 'apple-touch-icon.png', 'icon-512.png', 'manifest.webmanifest', 'marked.min.js',
                   'index.html', 'server.js', 'package.json', 'README.md']) {
    assert.ok(fs.existsSync(path.join(__dirname, f)), f + ' is missing');
    assert.ok(appFiles.includes(f), f + ' is not in APP_FILES');
  }
});

test('healthz is ok on a fresh install', async () => {
  const r = await fetch(base + '/healthz');
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.version, require('./package.json').version);
});

test('settings are saved atomically and sanitised', async () => {
  let r = await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ weekStartsOn: 0, junk: 1 }) });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(await r.json(), { weekStartsOn: 0 });
  r = await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ weekStartsOn: 5 }) });
  assert.strictEqual((await r.json()).weekStartsOn, 0, 'an invalid value keeps the old one');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data.json'), 'utf8'));
  assert.strictEqual(onDisk.settings.weekStartsOn, 0);
  assert.ok(fs.existsSync(path.join(dir, 'data.json.bak')));
  assert.ok(!fs.existsSync(path.join(dir, 'data.json.tmp')));
  assert.strictEqual((await (await fetch(base + '/api/data')).json()).settings.weekStartsOn, 0);
});

test('bad JSON is a 400, not a crash', async () => {
  const r = await fetch(base + '/api/settings', { method: 'PUT', body: '{nope' });
  assert.strictEqual(r.status, 400);
});

test('a corrupt data.json fails healthz and refuses saves', async () => {
  const file = path.join(dir, 'data.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{broken');
  let r = await fetch(base + '/healthz');
  assert.strictEqual(r.status, 500);
  assert.strictEqual((await r.json()).ok, false);
  r = await fetch(base + '/api/settings', { method: 'PUT', body: JSON.stringify({ weekStartsOn: 1 }) });
  assert.strictEqual(r.status, 503);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{broken', 'the broken file was not overwritten');
  fs.writeFileSync(file, good);
  assert.strictEqual((await fetch(base + '/healthz')).status, 200, 'recovers once restored');
});
