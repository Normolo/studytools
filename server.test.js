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
  for (const f of ['favicon.png', 'apple-touch-icon.png', 'icon-512.png', 'manifest.webmanifest', 'marked.min.js', 'planner.js', 'notebooks.js', 'google.js', 'sync.js',
                   'webpush.js', 'notify.js', 'studycal.js', 'mcp.js', 'mcp-auth.js', 'sw.js', 'index.html', 'server.js', 'package.json', 'README.md']) {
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
  assert.deepStrictEqual(await r.json(), { weekStartsOn: 0, subjectColourV: 1, weekStartV: 2, sampleCalendar: true, calendarChoice: {}, tasksList: null, remindersList: null, tasksDatesAs: 'planned', eventBuffer: 30,
    planCap: 180, planPapers: 1, planFrom: 540, planTo: 1200, planBreak: 15,
    notifyMorning: 420, notifyBefore: 10, notifyEvening: 1260, notifyDeadlines: true, notifyExams: true, quietFrom: 1380, quietTo: 420,
    studyCalendar: null, studyEvents: 'merged', examNotes: false });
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

test('tasks: create, move, split, delete', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  let r = await j('POST', '/api/tasks', { title: 'Essay', minutes: 120, due: '2026-12-04' });
  assert.strictEqual(r.status, 201);
  const id = r.body.id;
  r = await j('PUT', '/api/tasks/' + id, { date: '2026-12-02', start: 600 });
  assert.deepStrictEqual([r.body.date, r.body.start, r.body.minutes, r.body.due], ['2026-12-02', 600, 120, '2026-12-04']);
  r = await j('PUT', '/api/tasks/' + id, { start: 'noon' });
  assert.strictEqual(r.status, 400);
  r = await j('PUT', '/api/tasks/' + id, { subject: 'nope' });
  assert.strictEqual(r.status, 400, 'an unknown subject is refused');
  r = await j('POST', `/api/tasks/${id}/split`, {});
  assert.strictEqual(r.body.second.title, 'Essay (part 2)');
  assert.strictEqual(r.body.second.date, null);
  r = await j('DELETE', '/api/tasks/' + id);
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await j('DELETE', '/api/tasks/' + id)).status, 404);
});

test('subjects: every one has its own colour', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const made = [];
  for (let i = 0; i < 9; i++) made.push((await j('POST', '/api/subjects', { name: 'Unit ' + i })).body);
  assert.strictEqual(new Set(made.map(s => s.colour)).size, 9);
  const [a, b] = made;
  assert.strictEqual((await j('PUT', '/api/subjects/' + a.id, { colour: b.colour })).status, 400, 'taken');
  assert.strictEqual((await j('PUT', '/api/subjects/' + a.id, { name: 'Renamed' })).body.colour, a.colour, 'a rename keeps it');
  // An archived subject's colour can be picked; back from the archive it gets another.
  await j('PUT', '/api/subjects/' + b.id, { archived: true });
  assert.strictEqual((await j('PUT', '/api/subjects/' + a.id, { colour: b.colour })).status, 200);
  assert.notStrictEqual((await j('PUT', '/api/subjects/' + b.id, { archived: false })).body.colour, b.colour);
  for (const s of made) await j('DELETE', '/api/subjects/' + s.id);
});

test('subjects: data from before v0.17.0 is recoloured once', () => {
  const { spawnSync } = require('child_process');
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'studytools-old-'));
  const subjects = Array.from({ length: 9 }, (_, i) => ({ id: 'u' + i, name: 'Unit ' + i, colour: i % 6 }));
  const load = settings => {
    fs.writeFileSync(path.join(old, 'data.json'), JSON.stringify({ settings, subjects }));
    const r = spawnSync(process.execPath, ['-e', "const s=require('./server.js');console.log('@'+JSON.stringify(s.loadData().subjects.map(x=>x.colour)));process.exit()"],
      { cwd: __dirname, env: { ...process.env, STUDYTOOLS_DATA_DIR: old }, encoding: 'utf8' });
    return JSON.parse(/@(.*)/.exec(r.stdout)[1]);
  };
  assert.strictEqual(new Set(load({ weekStartV: 2 })).size, 9);
  assert.deepStrictEqual(load({ subjectColourV: 1 }), subjects.map(s => s.colour), 'only once');
  fs.rmSync(old, { recursive: true, force: true });
});

test('subjects: deleting one keeps its tasks', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const s = (await j('POST', '/api/subjects', { name: 'Physics' })).body;
  assert.strictEqual((await j('POST', '/api/subjects', { name: 'physics' })).status, 400, 'no duplicate names');
  const t = (await j('POST', '/api/tasks', { title: 'Lab', subject: s.id })).body;
  await j('DELETE', '/api/subjects/' + s.id);
  const d = (await j('GET', '/api/data')).body;
  assert.strictEqual(d.tasks.find(x => x.id === t.id).subject, null);
});

test('sample tasks come and go without touching real ones', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const before = (await j('GET', '/api/data')).body.tasks.length;
  assert.strictEqual((await j('POST', '/api/sample', { today: '2026-12-01' })).status, 200);
  assert.strictEqual((await j('POST', '/api/sample', { today: '2026-12-01' })).status, 409);
  const r = await j('DELETE', '/api/sample');
  assert.ok(r.body.removed > 0);
  assert.strictEqual((await j('GET', '/api/data')).body.tasks.length, before);
});

test('calendar: sample events for the days asked', async () => {
  const r = await fetch(base + '/api/calendar?from=2026-12-01&days=3').then(r => r.json());
  assert.strictEqual(r.demo, true);
  assert.ok(r.events.length > 0 && r.events.every(e => e.date >= '2026-12-01' && e.date <= '2026-12-03'));
  assert.strictEqual((await fetch(base + '/api/calendar?from=soon')).status, 400);
});

test('bulk: change many tasks at once, all or nothing, and delete many', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const s = (await j('POST', '/api/subjects', { name: 'Signals' })).body;
  const a = (await j('POST', '/api/tasks', { title: 'Signals PP 2018' })).body;
  const b = (await j('POST', '/api/tasks', { title: 'Signals PP 2019', date: '2026-12-02', start: 600 })).body;
  let r = await j('POST', '/api/tasks/bulk', { update: [{ id: a.id, patch: { subject: s.id, minutes: 120 } }, { id: b.id, patch: { subject: s.id, minutes: 120 } }] });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.updated.map(t => [t.subject, t.minutes, t.start]), [[s.id, 120, null], [s.id, 120, 600]]);
  r = await j('POST', '/api/tasks/bulk', { update: [{ id: a.id, patch: { minutes: 30 } }, { id: b.id, patch: { minutes: 3 } }] });
  assert.strictEqual(r.status, 400);
  let d = (await j('GET', '/api/data')).body;
  assert.strictEqual(d.tasks.find(t => t.id === a.id).minutes, 120, 'nothing saved when one is wrong');
  r = await j('POST', '/api/tasks/bulk', { delete: [a.id, b.id] });
  assert.strictEqual(r.body.deleted.length, 2);
  d = (await j('GET', '/api/data')).body;
  assert.ok(!d.tasks.some(t => t.id === a.id || t.id === b.id));
});

test('exams: sample exams until Google is connected, and subjects take a module code', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const r = await j('GET', '/api/exams?today=2026-12-01');
  assert.strictEqual(r.status, 200);
  const b = r.body;
  assert.ok(b.demo && b.exams.length === 2 && b.exams.every(e => e.exam && e.name && e.code));
  assert.strictEqual((await j('GET', '/api/exams')).status, 400);
  const s = (await j('POST', '/api/subjects', { name: 'Rings', code: 'mat 2113' })).body;
  assert.strictEqual(s.code, 'MAT2113');
  assert.strictEqual((await j('PUT', '/api/subjects/' + s.id, { code: 'nope' })).status, 400);
  const s2 = (await j('PUT', '/api/subjects/' + s.id, { code: null })).body;
  assert.ok(!('code' in s2));
});

test('the page asks for planner.js with the version in its address', async () => {
  const html = await fetch(base + '/').then(r => r.text());
  const v = require('./package.json').version;
  assert.ok(html.includes(`src="/planner.js?v=${v}"`));
  assert.strictEqual((await fetch(base + `/planner.js?v=${v}`)).status, 200);
});

test('merge: split parts become one task again', async () => {
  const j = (m, path, body) => fetch(base + path, { method: m, body: body && JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
  const t = (await j('POST', '/api/tasks', { title: 'Report', minutes: 120, date: '2026-12-03', start: 600 })).body;
  const sp = (await j('POST', `/api/tasks/${t.id}/split`, { firstMinutes: 60 })).body;
  const r = await j('POST', '/api/tasks/merge', { ids: [sp.first.id, sp.second.id] });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.task.id, r.body.task.title, r.body.task.minutes, r.body.task.start], [t.id, 'Report', 120, 600]);
  const d = (await j('GET', '/api/data')).body;
  assert.ok(!d.tasks.some(x => x.id === sp.second.id));
  assert.strictEqual((await j('POST', '/api/tasks/merge', { ids: [t.id] })).status, 400);
  assert.strictEqual((await j('POST', '/api/tasks/merge', { ids: [t.id, 'nope'] })).status, 404);
});

test('notebooks: volumes, page entries, import, and subjects archived after their semester', async () => {
  const j = async (method, p, body) => { const r = await fetch(base + p, { method, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  let r = await j('POST', '/api/volumes', { name: '' });
  assert.strictEqual(r.status, 400);
  const v = (await j('POST', '/api/volumes', { name: 'Volume 9', startPage: 900, colour: 2 })).body;
  r = await j('POST', '/api/entries', { volume: 'nope', pages: '900', title: 'x' });
  assert.strictEqual(r.status, 400);
  const t = (await j('POST', '/api/tasks', { title: 'Problem set 9', minutes: 60 })).body;
  const e = (await j('POST', '/api/entries', { volume: v.id, pages: '900 - 902', unit: 'mat2112', title: 'Problem set 9', tags: 'exercises', task: t.id })).body;
  assert.deepStrictEqual([e.unit, e.tags, e.task], ['MAT2112', ['exercises'], t.id]);
  r = await j('PUT', '/api/entries/' + e.id, { title: 'Problem set 9 (all)' });
  assert.strictEqual(r.body.title, 'Problem set 9 (all)');
  assert.strictEqual(r.body.createdAt, e.createdAt);
  await j('DELETE', '/api/tasks/' + t.id);
  let d = (await j('GET', '/api/data')).body;
  assert.strictEqual(d.entries.find(x => x.id === e.id).task, null, 'deleting the task keeps its pages, unlinked');

  const file = { volumes: [{ name: 'Booklet I', startPage: 1, color: '#5c7cfa', pages: [{ pageNum: '1', unit: 'MATHS', title: 'Differential equations', tags: ['maths'] }] }] };
  r = await j('POST', '/api/notebooks/import', { file, archived: true, group: 'Matriculation' });
  assert.deepStrictEqual(r.body, { newVolumes: 1, added: 1, skipped: 0 });
  r = await j('POST', '/api/notebooks/import', { file, archived: true, group: 'Matriculation' });
  assert.deepStrictEqual(r.body, { newVolumes: 0, added: 0, skipped: 1 });
  r = await j('POST', '/api/notebooks/import', { file: { nope: 1 } });
  assert.strictEqual(r.status, 400);
  d = (await j('GET', '/api/data')).body;
  const b = d.volumes.find(x => x.name === 'Booklet I');
  assert.deepStrictEqual([b.archived, b.group], [true, 'Matriculation']);

  r = await j('DELETE', '/api/volumes/' + v.id);
  assert.strictEqual(r.body.entriesDeleted, 1);
  d = (await j('GET', '/api/data')).body;
  assert.ok(!d.entries.some(x => x.id === e.id), 'a deleted volume takes its entries');

  const s = (await j('POST', '/api/subjects', { name: 'Old unit', code: 'MAT1411' })).body;
  r = await j('PUT', '/api/subjects/' + s.id, { archived: true });
  assert.strictEqual(r.body.archived, true);
  r = await j('PUT', '/api/subjects/' + s.id, { archived: false });
  assert.ok(!('archived' in r.body));
});

test('the page and its scripts are sent compressed, and not again when unchanged', async () => {
  for (const p of ['/', '/planner.js', '/notebooks.js']) {
    const plain = await fetch(base + p, { headers: { 'Accept-Encoding': 'identity' } });
    const gz = await fetch(base + p, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.strictEqual(plain.headers.get('content-encoding'), null);
    assert.strictEqual(gz.headers.get('content-encoding'), 'gzip');
    assert.ok(Number(gz.headers.get('content-length')) < Number(plain.headers.get('content-length')) / 2);
    assert.strictEqual(await gz.text(), await plain.text());
    const again = await fetch(base + p, { headers: { 'If-None-Match': gz.headers.get('etag') } });
    assert.strictEqual(again.status, 304);
    assert.strictEqual((await fetch(base + p, { headers: { 'If-None-Match': '"other"' } })).status, 200);
  }
});

test('/api/data follows every change: saved here, refused halfway, or made to the file by hand', async () => {
  const get = enc => fetch(base + '/api/data', { headers: { 'Accept-Encoding': enc } }).then(r => r.json());
  const put = (p, m, body) => fetch(base + p, { method: m, body: JSON.stringify(body) });
  const t = await (await put('/api/tasks', 'POST', { title: 'Cached?' })).json();
  const title = d => d.tasks.find(x => x.id === t.id).title;
  assert.strictEqual(title(await get('gzip')), 'Cached?');
  await put('/api/tasks/' + t.id, 'PUT', { title: 'Changed' });
  assert.strictEqual(title(await get('gzip')), 'Changed');
  assert.deepStrictEqual(await get('gzip'), await get('identity'));
  // The first update is fine, the second is not: nothing of it may show.
  const r = await put('/api/tasks/bulk', 'POST', { update: [{ id: t.id, patch: { title: 'Half' } }, { id: 'nope', patch: {} }] });
  assert.strictEqual(r.status, 404);
  assert.strictEqual(title(await get('identity')), 'Changed');
  const file = path.join(dir, 'data.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"Changed"', '"By hand"'));
  assert.strictEqual(title(await get('gzip')), 'By hand');
  await put('/api/tasks/' + t.id, 'DELETE');
});
