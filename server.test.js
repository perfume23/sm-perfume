'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer } = require('../server.js');

const ORIGIN = 'https://perfume23.github.io';
const silent = { log() {}, error() {} };

/* faux Resend */
function startMock() {
  const m = { calls: [], status: 200 };
  m.server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      m.calls.push({ headers: req.headers, body: JSON.parse(b) });
      res.writeHead(m.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(m.status === 200 ? { id: 'x' } : { message: 'boom' }));
    });
  });
  return new Promise((r) => m.server.listen(0, '127.0.0.1', () => { m.url = `http://127.0.0.1:${m.server.address().port}/emails`; r(m); }));
}

async function boot(extra = {}, mock) {
  const env = { ALLOWED_ORIGINS: ORIGIN, RESEND_API_KEY: 're_test', MAIL_TO: 'boutique@example.com', RESEND_API_URL: mock && mock.url, ...extra };
  const { server } = createServer(env, silent);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, headers = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { server, base, post, close: () => new Promise((r) => server.close(r)) };
}

const validOrder = (over = {}) => ({
  ref: 'SM-261207-AB3K',
  name: 'Test Client',
  phone: '06 12 34 56 78',
  address: '12 rue Test, Guéliz, Marrakech',
  items: [{ id: 1, qty: 2 }, { id: 4, qty: 1 }],
  clientTotal: 2797,
  ...over,
});

test('commande valide : e-mail envoyé, prix recalculés par le serveur', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  const r = await s.post('/api/orders', validOrder());
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true); assert.equal(j.ref, 'SM-261207-AB3K'); assert.equal(j.total, 2797); // 2×899 + 999
  assert.equal(mock.calls.length, 1);
  const c = mock.calls[0];
  assert.equal(c.headers.authorization, 'Bearer re_test');
  assert.equal(c.headers['idempotency-key'], 'order-SM-261207-AB3K');
  assert.deepEqual(c.body.to, ['boutique@example.com']);
  assert.match(c.body.subject, /SM-261207-AB3K/);
  assert.match(c.body.subject, /2 797 DH/);
  assert.match(c.body.text, /2 × Noir Absolu/);
  assert.match(c.body.text, /1 × Rubis Impérial/);
  assert.match(c.body.html, /wa\.me\/212612345678/); // 06… → 212 6…
  assert.doesNotMatch(c.body.html, /Écart de prix/);
  await s.close(); mock.server.close();
});

test('prix falsifiés côté navigateur : ignorés, écart signalé', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  const r = await s.post('/api/orders', validOrder({ ref: 'SM-261207-ZZ22', clientTotal: 10, items: [{ id: 1, qty: 1, price: 1 }] }));
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.total, 899);
  assert.match(mock.calls[0].body.html, /Écart de prix/);
  await s.close(); mock.server.close();
});

test('validations : téléphone, produit, quantité, adresse, panier vide, JSON', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  for (const bad of [
    validOrder({ phone: 'abc' }),
    validOrder({ phone: '123' }),
    validOrder({ items: [{ id: 999, qty: 1 }] }),
    validOrder({ items: [{ id: 1, qty: 0 }] }),
    validOrder({ items: [{ id: 1, qty: 21 }] }),
    validOrder({ items: [] }),
    validOrder({ address: 'ab' }),
    validOrder({ name: '' }),
  ]) assert.equal((await s.post('/api/orders', bad)).status, 400, JSON.stringify(bad));
  assert.equal((await s.post('/api/orders', '{pas du json')).status, 400);
  assert.equal(mock.calls.length, 0);
  await s.close(); mock.server.close();
});

test('HTML des e-mails : tout est échappé (anti-injection)', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  await s.post('/api/orders', validOrder({ ref: 'SM-261207-XSS1', name: '<script>alert(1)</script>', address: '"><img src=x onerror=alert(1)> rue 1', note: '<b>x</b>' }));
  const h = mock.calls[0].body.html;
  assert.doesNotMatch(h, /<script>alert/); assert.doesNotMatch(h, /<img src=x/); assert.doesNotMatch(h, /<b>x<\/b>/);
  assert.match(h, /&lt;script&gt;/);
  await s.close(); mock.server.close();
});

test('anti-doublon : même référence => un seul e-mail', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  await s.post('/api/orders', validOrder({ ref: 'SM-261207-DUP1' }));
  const r2 = await s.post('/api/orders', validOrder({ ref: 'SM-261207-DUP1' }));
  assert.equal((await r2.json()).duplicate, true);
  assert.equal(mock.calls.length, 1);
  await s.close(); mock.server.close();
});

test('champ piège (robot) : réponse OK mais aucun e-mail', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  const r = await s.post('/api/orders', validOrder({ website: 'http://spam' }));
  assert.equal(r.status, 200); assert.equal(mock.calls.length, 0);
  await s.close(); mock.server.close();
});

test('échec du fournisseur d’e-mail : 502 (le site peut alors le dire au client)', async () => {
  const mock = await startMock(); mock.status = 403; const s = await boot({}, mock);
  const r = await s.post('/api/orders', validOrder({ ref: 'SM-261207-FAIL' }));
  assert.equal(r.status, 502); assert.equal((await r.json()).error, 'email_failed');
  await s.close(); mock.server.close();
});

test('serveur non configuré : 503 explicite, /health le signale', async () => {
  const s = await boot({ RESEND_API_KEY: '', MAIL_TO: '' });
  assert.equal((await s.post('/api/orders', validOrder())).status, 503);
  const h = await (await fetch(s.base + '/health')).json();
  assert.equal(h.ok, true); assert.equal(h.mailConfigured, false);
  await s.close();
});

test('CORS : seule l’origine du site est acceptée', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  const pre = await fetch(s.base + '/api/orders', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  const preBad = await fetch(s.base + '/api/orders', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(preBad.status, 403);
  const bad = await s.post('/api/orders', validOrder({ ref: 'SM-261207-EVIL' }), { Origin: 'https://evil.example' });
  assert.equal(bad.status, 403); assert.equal(mock.calls.length, 0);
  await s.close(); mock.server.close();
});

test('limite par IP : trop de commandes => 429', async () => {
  const mock = await startMock(); const s = await boot({ RATE_IP_ORDERS: '2' }, mock);
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await s.post('/api/orders', validOrder({ ref: `SM-261207-R00${i}` }))).status);
  assert.deepEqual(codes, [200, 200, 429, 429]);
  await s.close(); mock.server.close();
});

test('corps trop gros : 413', async () => {
  const s = await boot({});
  const r = await s.post('/api/orders', JSON.stringify({ note: 'x'.repeat(30000) }));
  assert.equal(r.status, 413);
  await s.close();
});

test('contact : e-mail avec Reply-To = client ; validation e-mail', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  const ok = await s.post('/api/contact', { name: 'Sara', email: 'sara@example.com', message: 'Bonjour, avez-vous Noir Absolu ?' });
  assert.equal(ok.status, 200);
  assert.equal(mock.calls[0].body.reply_to, 'sara@example.com');
  assert.match(mock.calls[0].body.text, /Noir Absolu/);
  assert.equal((await s.post('/api/contact', { name: 'Sara', email: 'pas-un-email', message: 'Bonjour toi' })).status, 400);
  assert.equal((await s.post('/api/contact', { name: 'Sara', email: 'sara@example.com', message: 'hi' })).status, 400);
  await s.close(); mock.server.close();
});

test('routes inconnues : 404', async () => {
  const s = await boot({});
  assert.equal((await fetch(s.base + '/api/admin/login', { method: 'POST' })).status, 404);
  assert.equal((await fetch(s.base + '/api/auth/login', { method: 'POST' })).status, 404);
  await s.close();
});

test('format utilisé par le site (text/plain, sans pré-requête CORS) accepté', async () => {
  const mock = await startMock(); const s = await boot({}, mock);
  const r = await s.post('/api/orders', validOrder({ ref: 'SM-261207-TXT1' }), { 'Content-Type': 'text/plain;charset=UTF-8' });
  assert.equal(r.status, 200); assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(mock.calls.length, 1);
  const bad = await s.post('/api/orders', validOrder(), { 'Content-Type': 'text/html' });
  assert.equal(bad.status, 415);
  await s.close(); mock.server.close();
});
