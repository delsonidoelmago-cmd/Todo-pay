'use strict';
/*
 * Plataforma de Links de Pago — version desplegable fuera de Muse.
 * Un solo servidor Node.js + Express. Base de datos JSON persistente en disco.
 * Credenciales de PayPal SOLO por variables de entorno.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- Configuracion (variables de entorno) ----------
const PORT = process.env.PORT || 3000;
const BUSINESS_NAME = process.env.BUSINESS_NAME || 'Todo pay';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || 'secreto-de-desarrollo-cambialo';
const PAYPAL_ENV = (process.env.PAYPAL_ENV || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox';
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID || '';
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET || '';
const PAYPAL_WEBHOOK_ID = process.env.PAYPAL_WEBHOOK_ID || '';
const PAYPAL_API = PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';

const CURRENCIES = ['USD', 'EUR', 'GBP', 'MXN', 'CAD', 'AUD', 'BRL', 'CHF', 'HKD', 'SGD', 'NZD', 'SEK', 'NOK', 'DKK', 'PLN'];

// ---------- Base de datos JSON persistente ----------
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const db = JSON.parse(raw);
    if (db && Array.isArray(db.links) && Array.isArray(db.transactions) && Array.isArray(db.webhookEvents)) return db;
  } catch (_) { /* archivo nuevo o corrupto: se crea limpio */ }
  return { links: [], transactions: [], webhookEvents: [], activity: [] };
}
let db = loadDb();
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function logActivity(texto) {
  db.activity.unshift({ id: crypto.randomUUID(), texto, at: new Date().toISOString() });
  db.activity = db.activity.slice(0, 200);
}

// ---------- Utilidades ----------
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtMoney(amount, currency) {
  return `${currency} ${Number(amount).toFixed(2)}`;
}
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
// La contrasena del panel se hashea al arrancar (scrypt de Node, sin dependencias nativas).
const ADMIN_SALT = crypto.createHash('sha256').update('links-pago::' + ADMIN_USER).digest('hex').slice(0, 32);
const ADMIN_PASSWORD_HASH = ADMIN_PASSWORD ? hashPassword(ADMIN_PASSWORD, ADMIN_SALT) : '';
function checkPassword(password) {
  if (!ADMIN_PASSWORD_HASH || !password) return false;
  const candidate = Buffer.from(hashPassword(password, ADMIN_SALT), 'hex');
  const stored = Buffer.from(ADMIN_PASSWORD_HASH, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}
function publicBase(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}
function linkUrl(req, token) {
  return `${publicBase(req)}/pagar/${token}`;
}

// ---------- Sesiones (cookie firmada, token aleatorio en memoria) ----------
const sessions = new Map(); // token -> { user, createdAt }
function signSession(token) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function currentSession(req) {
  const raw = parseCookies(req).sid;
  if (!raw) return null;
  const [token, sig] = raw.split('.');
  if (!token || !sig) return null;
  const expected = signSession(token);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() - s.createdAt > 1000 * 60 * 60 * 12) { sessions.delete(token); return null; }
  return s;
}
function requireAdmin(req, res, next) {
  if (currentSession(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sesion no valida. Inicia sesion en el panel.' });
  return res.redirect('/admin/login');
}

// ---------- PayPal REST (servidor) ----------
async function paypalAccessToken() {
  if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
    const e = new Error('PayPal no esta configurado: faltan PAYPAL_CLIENT_ID o PAYPAL_CLIENT_SECRET.');
    e.code = 'PAYPAL_NOT_CONFIGURED';
    throw e;
  }
  const basic = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
  let resp;
  try {
    resp = await fetch(`${PAYPAL_API}/v1/oauth2/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(15000),
    });
  } catch (_) {
    const e = new Error('No se pudo contactar a PayPal (red o tiempo de espera de 15s).');
    e.code = 'PAYPAL_UNREACHABLE';
    throw e;
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    const e = new Error(`PayPal rechazo las credenciales (HTTP ${resp.status}).`);
    e.code = 'PAYPAL_AUTH_FAILED';
    throw e;
  }
  return data.access_token;
}
async function paypalFetch(token, method, ruta, body) {
  const resp = await fetch(`${PAYPAL_API}${ruta}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, data };
}
function paypalConfigured() {
  return Boolean(PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET);
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false, limit: '64kb' }));
app.use(express.json({ limit: '256kb' }));
app.use('/public', express.static(path.join(__dirname, 'public')));

const CSS = `
  *{box-sizing:border-box} body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f6f7f9;color:#14181d}
  header{background:#0b3d91;color:#fff;padding:14px 18px} header b{font-size:18px}
  main{max-width:880px;margin:0 auto;padding:18px}
  .card{background:#fff;border:1px solid #e2e5ea;border-radius:12px;padding:18px;margin:14px 0;box-shadow:0 1px 3px rgba(0,0,0,.05)}
  label{display:block;font-size:13px;color:#444;margin:10px 0 4px}
  input,select,textarea{width:100%;padding:10px;border:1px solid #c9ced6;border-radius:8px;font-size:15px}
  button,.btn{display:inline-block;background:#0b3d91;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-size:15px;cursor:pointer;text-decoration:none}
  button.sec,.btn.sec{background:#e8ebf0;color:#14181d}
  button.danger{background:#b3261e}
  table{width:100%;border-collapse:collapse;font-size:14px} th,td{padding:8px;border-bottom:1px solid #e8ebf0;text-align:left;vertical-align:top}
  .ok{color:#137333}.bad{color:#b3261e}.muted{color:#6b7280}.big{font-size:28px;font-weight:700}
  .aviso{background:#fff7e0;border:1px solid #f2c94c;border-radius:10px;padding:14px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px}
  .stat{background:#fff;border:1px solid #e2e5ea;border-radius:12px;padding:14px}
  code{background:#eef1f5;padding:2px 6px;border-radius:6px;word-break:break-all}
  nav a{margin-right:14px;color:#fff;text-decoration:none;font-size:14px}
  img,iframe{max-width:100%}
  #paypal-button-container{min-height:52px}
  /* ===== Movil (Android, ~390px) ===== */
  @media (max-width: 560px){
    header{padding:12px 14px}
    nav{display:flex;flex-wrap:wrap;gap:6px 14px}
    nav a{margin-right:0}
    main{padding:12px}
    .card{padding:14px;margin:10px 0}
    .big{font-size:24px}
    h1{font-size:22px} h2{font-size:19px}
    table{font-size:13px} th,td{padding:6px}
    button,.btn{padding:12px 16px;font-size:16px}
    input,select,textarea{font-size:16px;padding:12px}
    .grid{grid-template-columns:1fr 1fr}
  }
  /* ===== Escritorio ===== */
  @media (min-width: 900px){
    main{padding:24px 18px}
  }
`;
function page(title, body, extraHead = '') {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style>${extraHead}</head><body>${body}</body></html>`;
}
function adminShell(title, inner) {
  return page(title, `
    <header><b>${esc(BUSINESS_NAME)} — Panel de Links de Pago</b>
      <nav style="margin-top:8px">
        <a href="/admin">Resumen</a><a href="/admin/enlaces">Enlaces</a><a href="/admin/transacciones">Transacciones</a>
        <a href="/admin/configuracion">Configuracion</a><a href="/admin/salir">Cerrar sesion</a>
      </nav></header>
    <main>${inner}</main>`);
}

// ---------- Pagina principal ----------
app.get('/', (req, res) => {
  res.send(page(BUSINESS_NAME, `
    <header><b>${esc(BUSINESS_NAME)}</b></header>
    <main><div class="card">
      <h1>Plataforma de Links de Pago</h1>
      <p>Los clientes pagan desde el enlace individual que reciben. Si tienes un enlace de pago, abrelo directamente.</p>
      <p><a class="btn" href="/admin">Entrar al panel administrativo</a></p>
    </div></main>`));
});

// ---------- Login / sesion ----------
app.get('/admin/login', (req, res) => {
  if (currentSession(req)) return res.redirect('/admin');
  const err = req.query.error ? '<p class="bad">Usuario o contrasena incorrectos.</p>' : '';
  const warn = !ADMIN_PASSWORD ? '<div class="aviso"><b>Falta configurar ADMIN_PASSWORD</b> en las variables de entorno. Sin eso nadie puede entrar al panel.</div>' : '';
  res.send(page('Iniciar sesion', `
    <header><b>${esc(BUSINESS_NAME)} — Panel administrativo</b></header>
    <main><div class="card" style="max-width:420px;margin:24px auto">
      <h2>Iniciar sesion</h2>${warn}${err}
      <form method="post" action="/admin/login">
        <label>Usuario</label><input name="user" autocomplete="username" required>
        <label>Contrasena</label><input name="password" type="password" autocomplete="current-password" required>
        <p><button type="submit">Entrar</button></p>
      </form>
    </div></main>`));
});
app.post('/admin/login', (req, res) => {
  const { user, password } = req.body || {};
  if (user === ADMIN_USER && checkPassword(password)) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { user, createdAt: Date.now() });
    const secure = req.secure || (req.headers['x-forwarded-proto'] || '').includes('https');
    res.setHeader('Set-Cookie', `sid=${token}.${signSession(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 12}${secure ? '; Secure' : ''}`);
    logActivity(`Inicio de sesion del administrador`);
    saveDb();
    return res.redirect('/admin');
  }
  return res.redirect('/admin/login?error=1');
});
app.get('/admin/salir', (req, res) => {
  const raw = parseCookies(req).sid;
  if (raw) sessions.delete(raw.split('.')[0]);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.redirect('/admin/login');
});

// ---------- Panel: resumen / estadisticas ----------
function computeStats() {
  const paid = db.transactions.filter((t) => t.status === 'COMPLETED');
  const byCurrency = {};
  paid.forEach((t) => { byCurrency[t.currency] = (byCurrency[t.currency] || 0) + Number(t.amount); });
  const now = Date.now();
  const sumSince = (ms) => paid.filter((t) => now - new Date(t.createdAt).getTime() <= ms)
    .reduce((acc, t) => (t.currency === 'USD' ? acc + Number(t.amount) : acc), 0);
  return {
    totalLinks: db.links.length,
    activeLinks: db.links.filter((l) => l.active).length,
    paidCount: paid.length,
    pendingCount: db.transactions.filter((t) => t.status === 'PENDING').length,
    refundedCount: db.transactions.filter((t) => t.status === 'REFUNDED').length,
    byCurrency,
    usdToday: sumSince(24 * 3600 * 1000),
    usdWeek: sumSince(7 * 24 * 3600 * 1000),
    usdMonth: sumSince(30 * 24 * 3600 * 1000),
  };
}
app.get('/admin', requireAdmin, (req, res) => {
  const s = computeStats();
  const currencyRows = Object.entries(s.byCurrency).map(([c, v]) => `<div class="stat"><div class="muted">Total recibido (${esc(c)})</div><div class="big">${esc(v.toFixed(2))}</div></div>`).join('') || '<div class="stat"><div class="muted">Total recibido</div><div class="big">0.00</div><div class="muted">Aun no hay pagos confirmados.</div></div>';
  const status = paypalConfigured()
    ? '<span class="ok">PayPal configurado</span> (ambiente: ' + esc(PAYPAL_ENV) + '). La conexion real se prueba en Configuracion.'
    : '<span class="bad">PayPal NO configurado</span>: faltan las credenciales en las variables de entorno. Las paginas de pago muestran el aviso de activacion pendiente.';
  res.send(adminShell('Resumen', `
    <h2>Resumen</h2>
    <div class="card"><b>Estado de PayPal:</b> ${status}</div>
    <div class="grid">
      <div class="stat"><div class="muted">Enlaces creados</div><div class="big">${s.totalLinks}</div></div>
      <div class="stat"><div class="muted">Enlaces activos</div><div class="big">${s.activeLinks}</div></div>
      <div class="stat"><div class="muted">Pagos completados</div><div class="big">${s.paidCount}</div></div>
      <div class="stat"><div class="muted">Pagos pendientes</div><div class="big">${s.pendingCount}</div></div>
      <div class="stat"><div class="muted">Reembolsos</div><div class="big">${s.refundedCount}</div></div>
      ${currencyRows}
      <div class="stat"><div class="muted">Recibido hoy (USD)</div><div class="big">${s.usdToday.toFixed(2)}</div></div>
      <div class="stat"><div class="muted">Recibido esta semana (USD)</div><div class="big">${s.usdWeek.toFixed(2)}</div></div>
      <div class="stat"><div class="muted">Recibido este mes (USD)</div><div class="big">${s.usdMonth.toFixed(2)}</div></div>
    </div>
    <div class="card"><h3>Actividad reciente</h3>
      ${db.activity.slice(0, 10).map((a) => `<div>${esc(new Date(a.at).toLocaleString('es'))} — ${esc(a.texto)}</div>`).join('') || '<p class="muted">Sin actividad registrada.</p>'}
    </div>`));
});

// ---------- Panel: enlaces ----------
app.get('/admin/enlaces', requireAdmin, (req, res) => {
  const rows = db.links.map((l) => {
    const url = linkUrl(req, l.token);
    const txCount = db.transactions.filter((t) => t.linkId === l.id && t.status === 'COMPLETED').length;
    return `<tr>
      <td><b>${esc(l.title)}</b><br><span class="muted">${esc(l.description || '')}</span><br><span class="muted">${esc(l.clientName || '')} ${esc(l.clientEmail || '')}</span></td>
      <td>${esc(fmtMoney(l.amount, l.currency))}</td>
      <td>${l.active ? '<span class="ok">Activo</span>' : '<span class="bad">Desactivado</span>'}<br><span class="muted">Pagos: ${txCount}</span></td>
      <td><code>${esc(url)}</code><br>
        <button type="button" class="sec" onclick="navigator.clipboard.writeText('${esc(url)}').then(()=>this.textContent='Copiado')">Copiar enlace</button>
        <a class="btn sec" href="${esc(url)}" target="_blank" rel="noopener">Ver pagina</a>
        <form method="post" action="/admin/enlaces/${l.id}/estado" style="display:inline">
          <button type="submit" class="${l.active ? 'danger' : ''}">${l.active ? 'Desactivar' : 'Activar'}</button>
        </form></td>
      <td class="muted">${esc(new Date(l.createdAt).toLocaleString('es'))}</td>
    </tr>`;
  }).join('');
  res.send(adminShell('Enlaces', `
    <h2>Crear enlace de pago</h2>
    <div class="card"><form method="post" action="/admin/enlaces">
      <label>Nombre del servicio o producto *</label><input name="title" required maxlength="160">
      <label>Descripcion</label><textarea name="description" rows="2" maxlength="1000"></textarea>
      <label>Cantidad a cobrar *</label><input name="amount" required inputmode="decimal" placeholder="100.00" pattern="^\\d{1,7}(\\.\\d{1,2})?$">
      <label>Moneda *</label><select name="currency">${CURRENCIES.map((c) => `<option ${c === 'USD' ? 'selected' : ''}>${c}</option>`).join('')}</select>
      <label>Nombre del cliente (opcional)</label><input name="clientName" maxlength="160">
      <label>Correo del cliente (opcional)</label><input name="clientEmail" type="email" maxlength="200">
      <p><button type="submit">Crear enlace</button></p>
    </form></div>
    <h2>Enlaces creados</h2>
    <div class="card" style="overflow-x:auto"><table>
      <tr><th>Servicio</th><th>Monto</th><th>Estado</th><th>Enlace publico</th><th>Creado</th></tr>
      ${rows || '<tr><td colspan="5" class="muted">Todavia no hay enlaces. Crea el primero arriba.</td></tr>'}
    </table></div>`));
});

function validateLinkInput(body) {
  const title = String(body.title || '').trim();
  const amount = String(body.amount || '').trim();
  const currency = String(body.currency || 'USD').trim().toUpperCase();
  if (!title) return { error: 'El nombre del servicio es obligatorio.' };
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) return { error: 'Cantidad invalida.' };
  if (!CURRENCIES.includes(currency)) return { error: 'Moneda no soportada.' };
  return {
    value: {
      title,
      description: String(body.description || '').trim().slice(0, 1000),
      amount: Number(amount).toFixed(2),
      currency,
      clientName: String(body.clientName || '').trim().slice(0, 160),
      clientEmail: String(body.clientEmail || '').trim().slice(0, 200),
    },
  };
}
function createLinkRecord(value) {
  const link = {
    id: crypto.randomUUID(),
    token: crypto.randomBytes(18).toString('base64url'),
    ...value,
    active: true,
    createdAt: new Date().toISOString(),
  };
  db.links.unshift(link);
  logActivity(`Enlace creado: ${link.title} (${fmtMoney(link.amount, link.currency)})`);
  saveDb();
  return link;
}
app.post('/admin/enlaces', requireAdmin, (req, res) => {
  const v = validateLinkInput(req.body || {});
  if (v.error) return res.status(400).send(adminShell('Error', `<div class="card"><p class="bad">${esc(v.error)}</p><p><a href="/admin/enlaces">Volver</a></p></div>`));
  createLinkRecord(v.value);
  res.redirect('/admin/enlaces');
});
app.post('/admin/enlaces/:id/estado', requireAdmin, (req, res) => {
  const link = db.links.find((l) => l.id === req.params.id);
  if (link) {
    link.active = !link.active;
    logActivity(`Enlace ${link.active ? 'activado' : 'desactivado'}: ${link.title}`);
    saveDb();
  }
  res.redirect('/admin/enlaces');
});

// ---------- API (para integraciones y pruebas; requiere sesion de admin) ----------
app.post('/api/links', requireAdmin, (req, res) => {
  const v = validateLinkInput(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const link = createLinkRecord(v.value);
  res.status(201).json({ link, url: linkUrl(req, link.token) });
});
app.get('/api/links', requireAdmin, (req, res) => {
  res.json({ links: db.links.map((l) => ({ ...l, url: linkUrl(req, l.token) })) });
});
app.get('/api/stats', requireAdmin, (req, res) => res.json(computeStats()));

// ---------- Panel: transacciones ----------
app.get('/admin/transacciones', requireAdmin, (req, res) => {
  const { status, from, to } = req.query;
  let txs = db.transactions.slice();
  if (status) txs = txs.filter((t) => t.status === status);
  if (from) txs = txs.filter((t) => new Date(t.createdAt) >= new Date(from));
  if (to) txs = txs.filter((t) => new Date(t.createdAt) <= new Date(to + 'T23:59:59'));
  const rows = txs.map((t) => {
    const link = db.links.find((l) => l.id === t.linkId);
    return `<tr>
      <td>${esc(new Date(t.createdAt).toLocaleString('es'))}</td>
      <td>${esc(link ? link.title : '(enlace borrado)')}<br><span class="muted">${esc(t.clientName || '')} ${esc(t.clientEmail || '')}</span></td>
      <td>${esc(fmtMoney(t.amount, t.currency))}</td>
      <td>${esc(t.method || 'PayPal')}</td>
      <td>${esc(t.status)}</td>
      <td><code>${esc(t.paypalOrderId || '')}</code></td>
    </tr>`;
  }).join('');
  res.send(adminShell('Transacciones', `
    <h2>Historial de transacciones</h2>
    <div class="card"><form method="get" action="/admin/transacciones">
      <label>Estado</label><select name="status">
        <option value="">Todos</option>
        ${['COMPLETED', 'PENDING', 'FAILED', 'REFUNDED'].map((s) => `<option ${status === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select>
      <label>Desde</label><input type="date" name="from" value="${esc(from || '')}">
      <label>Hasta</label><input type="date" name="to" value="${esc(to || '')}">
      <p><button type="submit">Filtrar</button></p>
    </form></div>
    <div class="card" style="overflow-x:auto"><table>
      <tr><th>Fecha</th><th>Servicio / cliente</th><th>Monto</th><th>Metodo</th><th>Estado</th><th>Orden PayPal</th></tr>
      ${rows || '<tr><td colspan="6" class="muted">No hay transacciones con esos filtros.</td></tr>'}
    </table></div>`));
});

// ---------- Panel: configuracion / prueba de conexion ----------
app.get('/admin/configuracion', requireAdmin, (req, res) => {
  const msg = req.query.msg ? `<div class="card">${esc(req.query.msg)}</div>` : '';
  res.send(adminShell('Configuracion', `
    <h2>Configuracion</h2>${msg}
    <div class="card">
      <p><b>Negocio:</b> ${esc(BUSINESS_NAME)}</p>
      <p><b>Ambiente PayPal:</b> ${esc(PAYPAL_ENV)}</p>
      <p><b>Client ID configurado:</b> ${PAYPAL_CLIENT_ID ? 'Si (guardado solo en el servidor)' : '<span class="bad">No</span>'}</p>
      <p><b>Client Secret configurado:</b> ${PAYPAL_CLIENT_SECRET ? 'Si (nunca se muestra)' : '<span class="bad">No</span>'}</p>
      <p><b>Webhook ID:</b> ${PAYPAL_WEBHOOK_ID ? 'Configurado' : 'Sin configurar (la verificacion principal se hace consultando la orden en PayPal)'}</p>
      <p class="muted">Las credenciales se cambian en las variables de entorno del hosting (Render &gt; Environment), nunca en esta pagina ni por chat.</p>
      <form method="post" action="/admin/configuracion/probar">
        <button type="submit">Probar conexion con PayPal</button>
      </form>
    </div>
    <div class="card">
      <h3>Metodos de pago (Republica Dominicana)</h3>
      <p><span class="ok">Activo:</span> PayPal Checkout. El cliente puede pagar con su cuenta PayPal o con tarjeta Visa/Mastercard <b>dentro del flujo de PayPal</b>, sin crear cuenta en esta plataforma.</p>
      <p><span class="bad">No disponible para cuentas de Republica Dominicana:</span> cobro directo con tarjeta fuera de PayPal (Advanced Card Payments), Google Pay y Apple Pay a traves de PayPal. Por eso <b>no</b> se muestran como botones en la pagina de pago.</p>
    </div>`));
});
app.post('/admin/configuracion/probar', requireAdmin, async (req, res) => {
  let msg;
  try {
    await paypalAccessToken();
    msg = `Conexion con PayPal CORRECTA en ambiente ${PAYPAL_ENV}: las credenciales del servidor fueron aceptadas por PayPal.`;
    logActivity('Prueba de conexion con PayPal: correcta');
  } catch (e) {
    msg = `La conexion con PayPal FALLO: ${e.message} Revisa PAYPAL_CLIENT_ID y PAYPAL_CLIENT_SECRET en el hosting. No se registro ningun pago.`;
    logActivity('Prueba de conexion con PayPal: fallo');
  }
  saveDb();
  res.redirect('/admin/configuracion?msg=' + encodeURIComponent(msg));
});

// ---------- Pagina publica de pago ----------
app.get('/pagar/:token', (req, res) => {
  const link = db.links.find((l) => l.token === req.params.token);
  if (!link) {
    return res.status(404).send(page('Enlace no encontrado', `
      <header><b>${esc(BUSINESS_NAME)}</b></header>
      <main><div class="card"><h2>Enlace no encontrado</h2><p>Este enlace de pago no existe o ya no esta disponible.</p></div></main>`));
  }
  if (!link.active) {
    return res.send(page('Enlace desactivado', `
      <header><b>${esc(BUSINESS_NAME)}</b></header>
      <main><div class="card"><h2>Enlace desactivado</h2><p>Este enlace de pago fue desactivado por el negocio. Escribeles para recibir uno nuevo.</p></div></main>`));
  }
  let paySection;
  if (!paypalConfigured()) {
    paySection = `<div class="aviso"><b>Pago pendiente de activacion.</b><br>
      Este negocio todavia no termina de conectar su cuenta de PayPal, asi que el boton de pago aun no esta activo.
      No se te va a cobrar nada. Vuelve a intentarlo cuando el negocio te confirme que ya activo los pagos.</div>`;
  } else {
    paySection = `
      <div id="paypal-button-container"></div>
      <p id="pago-msg" class="muted"></p>
      <script src="https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(PAYPAL_CLIENT_ID)}&currency=${encodeURIComponent(link.currency)}&intent=capture"></script>
      <script>
        paypal.Buttons({
          createOrder: function () {
            return fetch('/api/paypal/orders', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: '${link.token}' })
            }).then(function (r) { return r.json(); }).then(function (d) {
              if (!d.orderId) throw new Error(d.error || 'No se pudo crear la orden');
              return d.orderId;
            });
          },
          onApprove: function (data) {
            document.getElementById('pago-msg').textContent = 'Confirmando tu pago con PayPal...';
            return fetch('/api/paypal/orders/' + data.orderID + '/capture', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: '${link.token}' })
            }).then(function (r) { return r.json(); }).then(function (d) {
              if (d.status === 'COMPLETED') {
                document.getElementById('pago-msg').innerHTML = '<b class="ok">Pago confirmado. Gracias.</b>';
                document.getElementById('paypal-button-container').style.display = 'none';
              } else {
                document.getElementById('pago-msg').innerHTML = '<b class="bad">El pago no se pudo confirmar todavia. Si PayPal te hizo el cargo, el negocio lo verificara con la referencia de tu orden.</b>';
              }
            });
          },
          onError: function () {
            document.getElementById('pago-msg').innerHTML = '<b class="bad">Hubo un problema con PayPal. No se confirmo ningun cobro; intenta de nuevo.</b>';
          }
        }).render('#paypal-button-container');
      </script>`;
  }
  res.send(page(`Pagar — ${BUSINESS_NAME}`, `
    <header><b>${esc(BUSINESS_NAME)}</b></header>
    <main><div class="card" style="max-width:520px;margin:24px auto">
      <h2>${esc(link.title)}</h2>
      ${link.description ? `<p>${esc(link.description)}</p>` : ''}
      ${link.clientName ? `<p class="muted">Cliente: ${esc(link.clientName)}</p>` : ''}
      <p class="big">${esc(fmtMoney(link.amount, link.currency))}</p>
      <p class="muted">Pago seguro procesado por PayPal. Puedes pagar con tu cuenta PayPal o con tarjeta Visa o Mastercard dentro del flujo de PayPal, como invitado, sin crear una cuenta aqui.</p>
      ${paySection}
      <p class="muted" style="margin-top:16px">Metodos no disponibles en Republica Dominicana a traves de PayPal: Google Pay, Apple Pay y cobro directo con tarjeta fuera de PayPal.</p>
    </div></main>`));
});

// ---------- PayPal: crear orden (servidor) ----------
app.post('/api/paypal/orders', async (req, res) => {
  try {
    const link = db.links.find((l) => l.token === String((req.body || {}).token || ''));
    if (!link) return res.status(404).json({ error: 'Enlace no encontrado.' });
    if (!link.active) return res.status(400).json({ error: 'Este enlace esta desactivado.' });
    const access = await paypalAccessToken();
    const { ok, status, data } = await paypalFetch(access, 'POST', '/v2/checkout/orders', {
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: link.id,
        description: link.title.slice(0, 127),
        amount: { currency_code: link.currency, value: link.amount },
      }],
    });
    if (!ok || !data.id) return res.status(502).json({ error: `PayPal no creo la orden (HTTP ${status}). No se hizo ningun cobro.` });
    const tx = {
      id: crypto.randomUUID(), linkId: link.id, paypalOrderId: data.id,
      amount: link.amount, currency: link.currency, method: 'PayPal',
      clientName: link.clientName, clientEmail: link.clientEmail,
      status: 'PENDING', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    db.transactions.unshift(tx);
    logActivity(`Orden de PayPal creada para "${link.title}" (${fmtMoney(link.amount, link.currency)})`);
    saveDb();
    res.status(201).json({ orderId: data.id });
  } catch (e) {
    res.status(e.code === 'PAYPAL_NOT_CONFIGURED' ? 503 : 502).json({ error: e.message });
  }
});

// ---------- PayPal: capturar y VERIFICAR en el servidor ----------
async function verifyAndMarkPaid(tx) {
  const access = await paypalAccessToken();
  const { ok, data } = await paypalFetch(access, 'GET', `/v2/checkout/orders/${encodeURIComponent(tx.paypalOrderId)}`);
  if (!ok) return { verified: false, reason: 'No se pudo consultar la orden en PayPal.' };
  const unit = (data.purchase_units || [])[0] || {};
  const amount = unit.amount || {};
  const capture = (((unit.payments || {}).captures || [])[0]) || {};
  const matches = String(amount.value) === String(tx.amount) && amount.currency_code === tx.currency;
  if (data.status === 'COMPLETED' && capture.status === 'COMPLETED' && matches) {
    tx.status = 'COMPLETED';
    tx.captureId = capture.id || tx.captureId || '';
    tx.updatedAt = new Date().toISOString();
    return { verified: true };
  }
  if (!matches) return { verified: false, reason: 'El importe o la moneda de PayPal no coinciden con el enlace guardado.' };
  return { verified: false, reason: `La orden aun no esta completada en PayPal (estado: ${data.status || 'desconocido'}).` };
}
app.post('/api/paypal/orders/:orderId/capture', async (req, res) => {
  try {
    const tx = db.transactions.find((t) => t.paypalOrderId === req.params.orderId);
    if (!tx) return res.status(404).json({ error: 'Orden no encontrada en esta plataforma.' });
    // Idempotencia: si ya esta pagada y verificada, no se captura dos veces.
    if (tx.status === 'COMPLETED') return res.json({ status: 'COMPLETED', alreadyProcessed: true });
    const link = db.links.find((l) => l.id === tx.linkId);
    if (!link || String((req.body || {}).token || '') !== link.token) {
      return res.status(400).json({ error: 'La orden no corresponde a este enlace de pago.' });
    }
    const access = await paypalAccessToken();
    const cap = await paypalFetch(access, 'POST', `/v2/checkout/orders/${encodeURIComponent(tx.paypalOrderId)}/capture`, {});
    if (!cap.ok && cap.status !== 422) {
      tx.status = 'FAILED'; tx.updatedAt = new Date().toISOString(); saveDb();
      return res.status(502).json({ error: `PayPal no capturo la orden (HTTP ${cap.status}).`, status: 'FAILED' });
    }
    // Nunca confiar en el navegador: se vuelve a leer la orden en PayPal y se compara importe/moneda.
    const v = await verifyAndMarkPaid(tx);
    if (!v.verified) {
      tx.updatedAt = new Date().toISOString(); saveDb();
      return res.status(202).json({ status: tx.status, error: v.reason });
    }
    logActivity(`Pago CONFIRMADO y verificado en PayPal: ${fmtMoney(tx.amount, tx.currency)} (${link.title})`);
    saveDb();
    res.json({ status: 'COMPLETED' });
  } catch (e) {
    res.status(e.code === 'PAYPAL_NOT_CONFIGURED' ? 503 : 502).json({ error: e.message });
  }
});

// ---------- Webhook de PayPal ----------
app.post('/webhooks/paypal', async (req, res) => {
  const event = req.body || {};
  const eventId = String(event.id || '');
  if (eventId && db.webhookEvents.some((e) => e.eventId === eventId)) {
    return res.status(200).json({ received: true, duplicate: true }); // idempotencia
  }
  let signature = 'sin-webhook-id';
  if (PAYPAL_WEBHOOK_ID && eventId) {
    try {
      const access = await paypalAccessToken();
      const v = await paypalFetch(access, 'POST', '/v1/notifications/verify-webhook-signature', {
        transmission_id: req.headers['paypal-transmission-id'],
        transmission_time: req.headers['paypal-transmission-time'],
        cert_url: req.headers['paypal-cert-url'],
        auth_algo: req.headers['paypal-auth-algo'],
        transmission_sig: req.headers['paypal-transmission-sig'],
        webhook_id: PAYPAL_WEBHOOK_ID,
        webhook_event: event,
      });
      signature = v.ok && v.data.verification_status === 'SUCCESS' ? 'verificada' : 'no-verificada';
    } catch (_) { signature = 'no-verificada'; }
  }
  db.webhookEvents.unshift({
    id: crypto.randomUUID(), eventId, eventType: String(event.event_type || ''),
    signature, receivedAt: new Date().toISOString(), resourceId: String(((event.resource || {}).id) || ''),
  });
  // Si el evento anuncia una captura completada, se re-verifica esa orden contra PayPal antes de marcar pagado.
  try {
    if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
      const orderId = String(((event.resource || {}).supplementary_data || {}).related_ids?.order_id || '');
      const tx = db.transactions.find((t) => t.paypalOrderId === orderId);
      if (tx && tx.status !== 'COMPLETED') await verifyAndMarkPaid(tx);
    }
  } catch (_) { /* la verificacion manual desde el panel sigue disponible */ }
  logActivity(`Webhook de PayPal recibido: ${event.event_type || 'sin tipo'} (firma: ${signature})`);
  saveDb();
  res.status(200).json({ received: true });
});

app.use((req, res) => res.status(404).send(page('No encontrado', '<main><div class="card"><h2>Pagina no encontrada</h2><p><a href="/">Volver al inicio</a></p></div></main>')));

if (!ADMIN_PASSWORD) {
  console.warn('AVISO: ADMIN_PASSWORD no esta definida. El panel quedara bloqueado hasta configurarla.');
}
app.listen(PORT, () => {
  console.log(`Todo pay — Plataforma de Links de Pago escuchando en el puerto ${PORT}`);
  console.log(`Ambiente PayPal: ${PAYPAL_ENV} | Credenciales configuradas: ${paypalConfigured() ? 'si' : 'NO (modo pendiente de activacion)'}`);
});
