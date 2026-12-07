'use strict';
/**
 * S&M PARFUMS — petit serveur d'envoi d'e-mails (commandes + formulaire de contact).
 *
 * - Aucune dépendance : Node.js 18+ uniquement.
 * - Aucun compte client, aucune base de données : le serveur reçoit une commande,
 *   recalcule les prix lui-même (catalog.json), puis envoie un e-mail à la boutique.
 * - L'e-mail part via l'API HTTP de Resend (le SMTP est bloqué sur Render gratuit).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8'));
const PRODUCTS = new Map(CATALOG.products.map((p) => [p.id, p]));

const MAX_BODY = 20 * 1024;
const MAX_QTY = 20;
const MAX_LINES = 20;
const MIN = 60 * 1000;

/* ---------- configuration ---------- */
function loadConfig(env = process.env) {
  const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  return {
    port: Number(env.PORT) || 10000,
    origins: list(env.ALLOWED_ORIGINS || 'https://perfume23.github.io').map((o) => o.replace(/\/+$/, '')),
    resendKey: env.RESEND_API_KEY || '',
    resendUrl: env.RESEND_API_URL || 'https://api.resend.com/emails',
    mailTo: list(env.MAIL_TO),
    mailFrom: env.MAIL_FROM || 'S&M PARFUMS <onboarding@resend.dev>',
    countryCode: String(env.DEFAULT_COUNTRY_CODE || '212').replace(/\D/g, ''),
    ipOrdersPer10Min: Number(env.RATE_IP_ORDERS) || 8,
    ipContactPer10Min: Number(env.RATE_IP_CONTACT) || 5,
    ordersPerHour: Number(env.RATE_ORDERS_HOUR) || 60,
    mailsPerDay: Number(env.RATE_MAILS_DAY) || 90, // Resend gratuit : 100 e-mails / jour
    mailTimeoutMs: Number(env.MAIL_TIMEOUT_MS) || 12000,
  };
}

/* ---------- utilitaires ---------- */
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// une seule ligne, sans caractères de contrôle
const oneLine = (s, max) =>
  String(s == null ? '' : s).replace(/[\u0000-\u001F\u007F\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// plusieurs lignes autorisées
const multiLine = (s, max) =>
  String(s == null ? '' : s)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F\u2028\u2029]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);

const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');

function normPhone(raw, countryCode) {
  const s = String(raw == null ? '' : raw).trim();
  if (!/^[+0-9\s().-]{8,25}$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  let wa = digits;
  if (s.startsWith('+')) wa = digits;
  else if (digits.startsWith('00')) wa = digits.slice(2);
  else if (digits.startsWith('0')) wa = countryCode + digits.slice(1);
  else if (countryCode === '212' && digits.length === 9 && /^[5-7]/.test(digits)) wa = countryCode + digits;
  return { display: s.replace(/\s+/g, ' '), wa };
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const REF_RE = /^SM-\d{6}-[A-Z0-9]{4}$/;

function makeRef() {
  const d = new Date();
  const yy = String(d.getUTCFullYear()).slice(2), mm = String(d.getUTCMonth() + 1).padStart(2, '0'), dd = String(d.getUTCDate()).padStart(2, '0');
  const al = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = '';
  for (let i = 0; i < 4; i++) r += al[Math.floor(Math.random() * al.length)];
  return `SM-${yy}${mm}${dd}-${r}`;
}

const nowMA = () =>
  new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Casablanca', dateStyle: 'full', timeStyle: 'short' });

/* ---------- validation ---------- */
function validateOrder(body, cfg) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Requête invalide.' };
  if (body.website) return { honeypot: true }; // champ piège rempli par les robots

  const name = oneLine(body.name, 100);
  if (name.length < 2) return { error: 'Veuillez indiquer votre nom.' };

  const phone = normPhone(body.phone, cfg.countryCode);
  if (!phone) return { error: 'Numéro de téléphone invalide.' };

  const address = oneLine(body.address, 300);
  if (address.length < 6) return { error: 'Veuillez indiquer votre adresse de livraison.' };

  const note = oneLine(body.note, 300);

  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_LINES) return { error: 'Panier invalide.' };
  const lines = new Map();
  for (const it of body.items) {
    const id = Number(it && it.id), qty = Number(it && it.qty);
    if (!Number.isInteger(id) || !PRODUCTS.has(id)) return { error: 'Produit inconnu dans le panier.' };
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return { error: 'Quantité invalide.' };
    lines.set(id, Math.min(MAX_QTY, (lines.get(id) || 0) + qty));
  }
  const items = [...lines].map(([id, qty]) => {
    const p = PRODUCTS.get(id);
    return { id, name: p.name, price: p.price, qty, line: p.price * qty };
  });
  const total = items.reduce((s, i) => s + i.line, 0);

  const ref = REF_RE.test(String(body.ref || '')) ? String(body.ref) : makeRef();
  const clientTotal = Number.isFinite(Number(body.clientTotal)) ? Number(body.clientTotal) : null;

  return { order: { ref, name, phone, address, note, items, total, clientTotal } };
}

function validateContact(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Requête invalide.' };
  if (body.website) return { honeypot: true };
  const name = oneLine(body.name, 100);
  if (name.length < 2) return { error: 'Veuillez indiquer votre nom.' };
  const email = oneLine(body.email, 120);
  if (!EMAIL_RE.test(email)) return { error: 'Adresse e-mail invalide.' };
  const message = multiLine(body.message, 2000);
  if (message.length < 5) return { error: 'Votre message est trop court.' };
  return { contact: { name, email, message } };
}

/* ---------- contenu des e-mails ---------- */
const BO = '#2B0A14', GO = '#FFB21A';

function orderEmail(o) {
  const waLink = `https://wa.me/${o.phone.wa}`;
  const rows = o.items
    .map(
      (i) => `<tr><td style="padding:10px 8px;border-bottom:1px solid #eadfd6">${esc(i.name)}</td>
<td style="padding:10px 8px;border-bottom:1px solid #eadfd6;text-align:center">${i.qty}</td>
<td style="padding:10px 8px;border-bottom:1px solid #eadfd6;text-align:right;white-space:nowrap">${fmt(i.price)} DH</td>
<td style="padding:10px 8px;border-bottom:1px solid #eadfd6;text-align:right;white-space:nowrap"><b>${fmt(i.line)} DH</b></td></tr>`
    )
    .join('');
  const warn =
    o.clientTotal != null && o.clientTotal !== o.total
      ? `<p style="background:#fff3cd;border:1px solid #ffe08a;padding:10px 12px;border-radius:8px;margin:14px 0"><b>⚠ Écart de prix :</b> le site affichait ${fmt(o.clientTotal)} DH, le total recalculé est ${fmt(o.total)} DH. Vérifiez les tarifs avec le client.</p>`
      : '';
  const html = `<!doctype html><html lang="fr"><body style="margin:0;background:#f6efe8;font-family:Arial,Helvetica,sans-serif;color:#2B0A14">
<div style="max-width:620px;margin:0 auto;padding:18px">
<div style="background:${BO};color:${GO};padding:20px 24px;border-radius:12px 12px 0 0;font-size:20px;letter-spacing:.08em">S&amp;M PARFUMS — Nouvelle commande</div>
<div style="background:#fff;padding:22px 24px;border-radius:0 0 12px 12px">
<p style="margin:0 0 4px;font-size:13px;color:#7a5a4a">Commande n°</p>
<p style="margin:0 0 14px;font-size:24px"><b>${esc(o.ref)}</b></p>
<p style="margin:0 0 16px;font-size:13px;color:#7a5a4a">${esc(nowMA())}</p>
${warn}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px">
<tr style="background:#f6efe8;font-size:11px;letter-spacing:.08em;text-transform:uppercase"><th align="left" style="padding:8px">Parfum</th><th style="padding:8px">Qté</th><th align="right" style="padding:8px">Prix</th><th align="right" style="padding:8px">Sous-total</th></tr>
${rows}
<tr><td colspan="3" style="padding:14px 8px;text-align:right;font-size:15px">Total</td><td style="padding:14px 8px;text-align:right;font-size:18px;white-space:nowrap"><b>${fmt(o.total)} DH</b></td></tr>
</table>
<h3 style="margin:22px 0 8px;font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:#8f2a3e">Client</h3>
<p style="margin:0;line-height:1.7;font-size:15px"><b>${esc(o.name)}</b><br>Tél. : <a href="tel:+${esc(o.phone.wa)}" style="color:${BO}">${esc(o.phone.display)}</a><br>Adresse : ${esc(o.address)}${o.note ? `<br>Remarque : ${esc(o.note)}` : ''}</p>
<p style="margin:22px 0 0"><a href="${esc(waLink)}" style="display:inline-block;background:${GO};color:${BO};text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:30px;font-size:14px">Répondre au client sur WhatsApp</a></p>
<p style="margin:22px 0 0;font-size:12px;color:#7a5a4a">Le client a aussi reçu un message WhatsApp prérempli à vous envoyer. Les prix ci-dessus sont recalculés par le serveur.</p>
</div></div></body></html>`;
  const text = [
    `NOUVELLE COMMANDE ${o.ref} — ${fmt(o.total)} DH`,
    nowMA(),
    '',
    ...o.items.map((i) => `• ${i.qty} × ${i.name} (${fmt(i.price)} DH) = ${fmt(i.line)} DH`),
    `TOTAL : ${fmt(o.total)} DH`,
    o.clientTotal != null && o.clientTotal !== o.total ? `/!\\ Le site affichait ${fmt(o.clientTotal)} DH (écart de prix).` : '',
    '',
    `Client : ${o.name}`,
    `Téléphone : ${o.phone.display}`,
    `Adresse : ${o.address}`,
    o.note ? `Remarque : ${o.note}` : '',
    `WhatsApp : ${waLink}`,
  ]
    .filter((l, i, a) => l !== '' || a[i - 1] !== '')
    .join('\n');
  return { subject: oneLine(`Nouvelle commande ${o.ref} — ${fmt(o.total)} DH — ${o.name}`, 200), html, text };
}

function contactEmail(c) {
  const html = `<!doctype html><html lang="fr"><body style="margin:0;background:#f6efe8;font-family:Arial,Helvetica,sans-serif;color:#2B0A14">
<div style="max-width:620px;margin:0 auto;padding:18px">
<div style="background:${BO};color:${GO};padding:20px 24px;border-radius:12px 12px 0 0;font-size:20px;letter-spacing:.08em">S&amp;M PARFUMS — Message du site</div>
<div style="background:#fff;padding:22px 24px;border-radius:0 0 12px 12px;font-size:15px;line-height:1.7">
<p style="margin:0 0 4px"><b>${esc(c.name)}</b> &lt;<a href="mailto:${esc(c.email)}" style="color:${BO}">${esc(c.email)}</a>&gt;</p>
<p style="margin:0 0 16px;font-size:13px;color:#7a5a4a">${esc(nowMA())}</p>
<div style="white-space:pre-wrap;border-left:3px solid ${GO};padding-left:14px">${esc(c.message)}</div>
<p style="margin:20px 0 0;font-size:12px;color:#7a5a4a">Répondez directement à cet e-mail : la réponse ira au client.</p>
</div></div></body></html>`;
  const text = `MESSAGE DU SITE\n${nowMA()}\n\nDe : ${c.name} <${c.email}>\n\n${c.message}\n`;
  return { subject: oneLine(`Message de ${c.name} — S&M PARFUMS`, 200), html, text };
}

/* ---------- serveur ---------- */
function createServer(env = process.env, log = console) {
  const cfg = loadConfig(env);
  const mailReady = Boolean(cfg.resendKey && cfg.mailTo.length);

  const ipHits = new Map(); // "type|ip" -> [timestamps]
  let orderTimes = [], mailTimes = [];
  const sentRefs = new Map(); // ref -> timestamp (anti-doublon)

  const within = (arr, ms, now) => arr.filter((t) => now - t < ms);
  function ipLimited(type, ip, max) {
    const now = Date.now(), k = type + '|' + ip;
    const arr = within(ipHits.get(k) || [], 10 * MIN, now);
    if (arr.length >= max) { ipHits.set(k, arr); return true; }
    arr.push(now); ipHits.set(k, arr);
    if (ipHits.size > 5000) for (const [key, v] of ipHits) if (!within(v, 10 * MIN, now).length) ipHits.delete(key);
    return false;
  }

  async function sendMail({ subject, html, text, replyTo, idempotencyKey }) {
    const res = await fetch(cfg.resendUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + cfg.resendKey,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({ from: cfg.mailFrom, to: cfg.mailTo, subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
      signal: AbortSignal.timeout(cfg.mailTimeoutMs),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`Resend ${res.status}: ${t.slice(0, 300)}`);
    }
  }

  function json(res, status, obj) {
    const b = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b), ...(status === 413 ? { Connection: 'close' } : {}) });
    res.end(b);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json') && !ct.includes('text/plain')) return reject({ status: 415, error: 'Format non supporté.' });
      let size = 0, tooBig = false;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (tooBig) return; // on jette la suite sans la stocker
        if (size > MAX_BODY) { tooBig = true; chunks.length = 0; reject({ status: 413, error: 'Requête trop volumineuse.' }); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return;
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); }
        catch { reject({ status: 400, error: 'JSON invalide.' }); }
      });
      req.on('error', () => reject({ status: 400, error: 'Requête interrompue.' }));
    });
  }

  async function handleOrder(body, ip) {
    const v = validateOrder(body, cfg);
    if (v.honeypot) return { status: 200, body: { ok: true, ref: 'SM-000000-0000' } };
    if (v.error) return { status: 400, body: { error: v.error } };
    const o = v.order;

    if (sentRefs.has(o.ref)) return { status: 200, body: { ok: true, ref: o.ref, total: o.total, duplicate: true } };

    const now = Date.now();
    orderTimes = within(orderTimes, 60 * MIN, now);
    mailTimes = within(mailTimes, 24 * 60 * MIN, now);
    if (ipLimited('order', ip, cfg.ipOrdersPer10Min) || orderTimes.length >= cfg.ordersPerHour || mailTimes.length >= cfg.mailsPerDay)
      return { status: 429, body: { error: 'Trop de commandes en peu de temps. Réessayez dans quelques minutes ou utilisez WhatsApp.' } };

    if (!mailReady) return { status: 503, body: { error: 'email_not_configured' } };

    try {
      await sendMail({ ...orderEmail(o), idempotencyKey: 'order-' + o.ref });
    } catch (e) {
      // dernier filet de sécurité : la commande reste lisible dans les logs Render
      log.error(`[ORDER-NOT-EMAILED] ${o.ref} total=${o.total} nom="${o.name}" tel="${o.phone.display}" adresse="${o.address}" articles=${o.items.map((i) => i.qty + 'x' + i.name).join(',')} — ${e.message}`);
      return { status: 502, body: { error: 'email_failed', ref: o.ref } };
    }
    orderTimes.push(now); mailTimes.push(now);
    sentRefs.set(o.ref, now);
    if (sentRefs.size > 2000) for (const [r, t] of sentRefs) if (now - t > 24 * 60 * MIN) sentRefs.delete(r);
    log.log(`[ORDER] ${o.ref} total=${o.total} DH — e-mail envoyé`);
    return { status: 200, body: { ok: true, ref: o.ref, total: o.total } };
  }

  async function handleContact(body, ip) {
    const v = validateContact(body);
    if (v.honeypot) return { status: 200, body: { ok: true } };
    if (v.error) return { status: 400, body: { error: v.error } };
    const now = Date.now();
    mailTimes = within(mailTimes, 24 * 60 * MIN, now);
    if (ipLimited('contact', ip, cfg.ipContactPer10Min) || mailTimes.length >= cfg.mailsPerDay)
      return { status: 429, body: { error: 'Trop de messages en peu de temps. Réessayez plus tard.' } };
    if (!mailReady) return { status: 503, body: { error: 'email_not_configured' } };
    try {
      await sendMail({ ...contactEmail(v.contact), replyTo: v.contact.email });
    } catch (e) {
      log.error(`[CONTACT-NOT-EMAILED] de="${v.contact.name}" <${v.contact.email}> — ${e.message}`);
      return { status: 502, body: { error: 'email_failed' } };
    }
    mailTimes.push(now);
    return { status: 200, body: { ok: true } };
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    const allowed = Boolean(origin && cfg.origins.includes(origin));
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    const url = (req.url || '/').split('?')[0];

    if (req.method === 'OPTIONS') {
      if (!allowed) { res.writeHead(403); return res.end(); }
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (url === '/health' || url === '/')) {
      return json(res, 200, { ok: true, service: 'sm-parfums-api', mailConfigured: mailReady });
    }
    if (req.method !== 'POST' || (url !== '/api/orders' && url !== '/api/contact')) return json(res, 404, { error: 'Introuvable.' });
    if (origin && !allowed) return json(res, 403, { error: 'origin_not_allowed' });

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
    try {
      const body = await readJson(req);
      const r = url === '/api/orders' ? await handleOrder(body, ip) : await handleContact(body, ip);
      json(res, r.status, r.body);
    } catch (e) {
      if (e && e.status) return json(res, e.status, { error: e.error });
      log.error('[ERREUR]', e && e.stack ? e.stack : e);
      json(res, 500, { error: 'Erreur interne.' });
    }
  });

  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  return { server, cfg, mailReady };
}

module.exports = { createServer, loadConfig, validateOrder, validateContact, orderEmail, normPhone };

if (require.main === module) {
  const { server, cfg, mailReady } = createServer();
  server.listen(cfg.port, '0.0.0.0', () => {
    console.log(`S&M PARFUMS API — port ${cfg.port}`);
    console.log(`Origines autorisées : ${cfg.origins.join(', ')}`);
    if (!mailReady) console.warn('⚠ RESEND_API_KEY et/ou MAIL_TO manquants : les commandes seront refusées (503) tant que ce n’est pas configuré.');
    else console.log(`E-mails de commande → ${cfg.mailTo.join(', ')} (expéditeur : ${cfg.mailFrom})`);
  });
}
