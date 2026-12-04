'use strict';
// Web Push: payload encryption, VAPID, which notices are due, and the server's
// subscribe / test / scheduler path. Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebPush = require('./webpush.js');
const Notify = require('./notify.js');

// A device's side: its key pair, and decrypting what it is sent (RFC 8291).
function device() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, keys: { p256dh: WebPush.b64u(ecdh.getPublicKey()), auth: WebPush.b64u(auth) } };
}
function decrypt(dev, body) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen);
  assert.strictEqual(body.readUInt32BE(16), 4096);
  const h = (ikm, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
  const secret = dev.ecdh.computeSecret(asPublic);
  const ikm = h(secret, dev.auth, Buffer.concat([Buffer.from('WebPush: info\0'), dev.ecdh.getPublicKey(), asPublic]), 32);
  const cek = h(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = h(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const ct = body.subarray(21 + idlen);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.strictEqual(plain[plain.length - 1], 2, 'last-record delimiter');
  return JSON.parse(plain.subarray(0, -1).toString());
}

test('a payload decrypts on the device', () => {
  const dev = device();
  const body = WebPush.encrypt(JSON.stringify({ title: 'Hi', body: 'é ✓' }), dev.keys.p256dh, dev.keys.auth);
  assert.deepStrictEqual(decrypt(dev, body), { title: 'Hi', body: 'é ✓' });
  assert.throws(() => WebPush.encrypt('x', 'short', dev.keys.auth), /unusable/);
});

test('the VAPID token is a valid ES256 JWT for the push service', () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const j = privateKey.export({ format: 'jwk' });
  const h = WebPush.vapidHeader({ x: j.x, y: j.y, d: j.d }, 'https://web.push.apple.com/abc', 'https://example.test', 1_700_000_000_000);
  const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  const [hd, pl, sig] = t.split('.');
  assert.deepStrictEqual(JSON.parse(Buffer.from(pl, 'base64url')), { aud: 'https://web.push.apple.com', exp: 1_700_000_000 + 43200, sub: 'https://example.test' });
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(hd + '.' + pl), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.strictEqual(Buffer.from(k, 'base64url').length, 65);
});

const S = { notifyMorning: 420, notifyBefore: 10, notifyEvening: 1260, notifyDeadlines: true, notifyExams: true, quietFrom: 1380, quietTo: 420 };
const TZ = 'Europe/Malta';
const at = (iso) => new Date(iso);   // Malta is UTC+1 in December
const tasks = [
  { id: 'a', title: 'Problem sheet 4', date: '2026-12-04', start: 600, minutes: 120, due: '2026-12-05' },
  { id: 'b', title: 'Essay', date: '2026-12-04', start: 840, minutes: 60 },
  { id: 'c', title: 'Lab 3', date: '2026-12-05', start: 540, minutes: 90 },
  { id: 'd', title: 'Done one', date: '2026-12-04', start: 480, minutes: 30, done: true },
  { id: 'e', title: 'Read ch 5', date: null, minutes: 60, due: '2026-12-04' },
];

test('morning: today and tomorrow, deadlines and the next exam', () => {
  const exams = [{ name: 'Rings', date: '2026-12-09' }, { name: 'Later', date: '2027-02-01' }];
  const out = Notify.dueNotices({ now: at('2026-12-04T06:05:00Z'), tz: TZ, settings: S, tasks, exams, sent: {} });
  assert.strictEqual(out.length, 1);
  const n = out[0];
  assert.strictEqual(n.key, 'morning:2026-12-04');
  assert.strictEqual(n.title, 'Today: 2 sessions, 3 h');
  assert.strictEqual(n.body, 'Today (3 h): 10:00 Problem sheet 4, 14:00 Essay\nTomorrow (1 h 30 min): 9:00 Lab 3\n⚑ Due today: Read ch 5\n⚑ Due tomorrow: Problem sheet 4\n★ Rings exam in 5 days');
  assert.strictEqual(n.badge, 2);
  assert.strictEqual(Notify.dueNotices({ now: at('2026-12-04T06:05:00Z'), tz: TZ, settings: S, tasks, sent: { 'morning:2026-12-04': 'x' } }).length, 0, 'sent once');
  assert.strictEqual(Notify.dueNotices({ now: at('2026-12-04T05:59:00Z'), tz: TZ, settings: S, tasks, sent: {} }).length, 0, 'not before 7:00');
  assert.strictEqual(Notify.dueNotices({ now: at('2026-12-04T08:00:00Z'), tz: TZ, settings: S, tasks, sent: {} }).length, 0, 'not hours late');
  assert.strictEqual(Notify.dueNotices({ now: at('2026-12-04T06:05:00Z'), tz: TZ, settings: { ...S, notifyMorning: null }, tasks, sent: {} }).length, 0, 'off');
});

test('before a session, and the evening check', () => {
  let out = Notify.dueNotices({ now: at('2026-12-04T08:52:00Z'), tz: TZ, settings: S, tasks, sent: {} });
  assert.deepStrictEqual(out.map(n => [n.key, n.title, n.body]), [['before:a:2026-12-04:600', 'Problem sheet 4 at 10:00', '2 h · ⚑ due tomorrow']]);
  assert.strictEqual(Notify.dueNotices({ now: at('2026-12-04T08:45:00Z'), tz: TZ, settings: S, tasks, sent: {} }).length, 0, 'not 15 min before');
  out = Notify.dueNotices({ now: at('2026-12-04T20:10:00Z'), tz: TZ, settings: S, tasks, sent: {} });
  assert.deepStrictEqual(out.map(n => [n.key, n.title]), [['evening:2026-12-04', '2 sessions today not marked done']]);
  const allDone = tasks.map(t => ({ ...t, done: true }));
  out = Notify.dueNotices({ now: at('2026-12-04T20:10:00Z'), tz: TZ, settings: S, tasks: allDone, sent: {} });
  assert.strictEqual(out[0].skip, true, 'nothing left: checked, not sent');
});

test('quiet hours hold everything back', () => {
  assert.ok(Notify.inQuiet(23 * 60 + 30, S)); assert.ok(Notify.inQuiet(60, S)); assert.ok(!Notify.inQuiet(420, S));
  assert.ok(!Notify.inQuiet(60, { quietFrom: 0, quietTo: 0 }));
  const late = [{ id: 'z', title: 'Late', date: '2026-12-04', start: 1410, minutes: 30 }];
  const out = Notify.dueNotices({ now: at('2026-12-04T22:25:00Z'), tz: TZ, settings: S, tasks: late, sent: {} });
  assert.strictEqual(out.length, 1); assert.strictEqual(out[0].skip, true);
});

test('server: subscribe, test, scheduler, devices that have gone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studytools-push-'));
  process.env.STUDYTOOLS_DATA_DIR = dir;
  delete require.cache[require.resolve('./server.js')];
  const { server, pushTick, saveData, loadData } = require('./server.js');
  WebPush.init(dir);   // the same module instance the server uses
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sent = [];
  let reply = 201;
  WebPush.setTransport(async (endpoint, headers, body) => { sent.push({ endpoint, headers, body }); return { status: reply, text: '' }; });
  try {
    const info = await (await fetch(base + '/api/push')).json();
    assert.strictEqual(Buffer.from(info.publicKey, 'base64url').length, 65);
    assert.deepStrictEqual(info.devices, []);
    assert.strictEqual(fs.statSync(path.join(dir, 'push.json')).mode & 0o777, 0o600);
    const dev = device();
    let r = await fetch(base + '/api/push/subscribe', { method: 'POST', headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
      body: JSON.stringify({ subscription: { endpoint: 'https://web.push.apple.com/QX', keys: dev.keys }, tz: TZ }) });
    assert.strictEqual(r.status, 200);
    const { id, label } = await r.json();
    assert.strictEqual(label, 'iPhone');
    r = await fetch(base + '/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: { endpoint: 'http://x', keys: dev.keys } }) });
    assert.strictEqual(r.status, 400);

    r = await fetch(base + '/api/push/test', { method: 'POST', body: JSON.stringify({ id }) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].headers.Authorization, /^vapid t=.+, k=/);
    assert.strictEqual(sent[0].headers['Content-Encoding'], 'aes128gcm');
    assert.strictEqual(decrypt(dev, sent[0].body).tag, 'test');

    const d = loadData(); d.tasks = tasks; saveData(d);
    await pushTick(at('2026-12-04T06:05:00Z'));
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(decrypt(dev, sent[1].body).title, 'Today: 2 sessions, 3 h');
    await pushTick(at('2026-12-04T06:06:00Z'));
    assert.strictEqual(sent.length, 2, 'the morning notice goes once');

    reply = 410;
    await pushTick(at('2026-12-04T08:52:00Z'));
    assert.strictEqual(sent.length, 3);
    assert.deepStrictEqual((await (await fetch(base + '/api/push')).json()).devices, [], 'a gone device is removed');
  } finally {
    WebPush.setTransport(null);
    await new Promise(r => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
