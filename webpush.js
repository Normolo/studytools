'use strict';
// Web Push with no dependencies: VAPID (RFC 8292) and aes128gcm payload
// encryption (RFC 8291, RFC 8188), using only node:crypto and node:https.
// The VAPID key pair is made once and kept in DATA_DIR/push.json (0600)
// together with the devices that turned notifications on.

const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');

const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');

// ---- Store ------------------------------------------------------------------
let FILE = null;
function init(dataDir) { FILE = path.join(dataDir, 'push.json'); }

function load() {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { st = {}; }
  if (!st.vapid || !st.vapid.d || !st.vapid.x || !st.vapid.y) {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const j = privateKey.export({ format: 'jwk' });
    st.vapid = { x: j.x, y: j.y, d: j.d };
    st.devices = [];
    save(st);
  }
  if (!Array.isArray(st.devices)) st.devices = [];
  if (!st.sent || typeof st.sent !== 'object') st.sent = {};
  return st;
}

function save(st) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

function publicKey(st) {
  return b64u(Buffer.concat([Buffer.from([4]), unb64u(st.vapid.x), unb64u(st.vapid.y)]));
}

// ---- VAPID ------------------------------------------------------------------
function vapidHeader(vapid, endpoint, subject, now) {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor((now || Date.now()) / 1000) + 12 * 3600;
  const unsigned = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + b64u(JSON.stringify({ aud, exp, sub: subject }));
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', ...vapid }, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  const k = b64u(Buffer.concat([Buffer.from([4]), unb64u(vapid.x), unb64u(vapid.y)]));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${k}`;
}

// ---- Payload encryption (aes128gcm, one record) -----------------------------
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

function encrypt(payload, p256dh, auth, opts) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('This device sent unusable push keys');
  const ecdh = crypto.createECDH('prime256v1');
  if (opts && opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = (opts && opts.salt) || crypto.randomBytes(16);
  const secret = ecdh.computeSecret(uaPublic);
  const ikm = hkdf(secret, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

// ---- Sending ----------------------------------------------------------------
// Resolves { status }. 404 and 410 mean the device is gone for good.
function post(endpoint, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(endpoint, { method: 'POST', headers: { ...headers, 'Content-Length': body.length }, timeout: 15000 }, res => {
      let text = '';
      res.on('data', d => { if (text.length < 2000) text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 15 s')));
    req.on('error', reject);
    req.end(body);
  });
}

let transport = post;   // tests swap in their own
function setTransport(fn) { transport = fn || post; }

async function sendTo(st, device, message, subject) {
  const body = encrypt(JSON.stringify(message), device.keys.p256dh, device.keys.auth);
  return transport(device.endpoint, {
    Authorization: vapidHeader(st.vapid, device.endpoint, subject),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(message.ttl || 3600),
    Urgency: message.urgency || 'normal',
    ...(message.tag ? { Topic: String(message.tag).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
  }, body);
}

module.exports = { init, load, save, publicKey, vapidHeader, encrypt, sendTo, setTransport, b64u, unb64u };
