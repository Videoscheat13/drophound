import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miner } from './miner.js';

// ROOT is unknown when bundled into the Windows app; it passes DATA_DIR and PUBLIC_DIR instead.
let ROOT = process.cwd();
try { ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))); } catch {}
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || undefined; // e.g. 127.0.0.1: only this computer can open the dashboard
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(ROOT, 'public');

// ---------- dashboard password ----------
// DASHBOARD_AUTH=proxy: a reverse proxy in front (e.g. nginx auth_request) already checks
// who may open the dashboard, so skip the built-in password. Only safe when the port is
// bound to 127.0.0.1 and every proxy route to it is protected.
const PROXY_AUTH = process.env.DASHBOARD_AUTH === 'proxy';
// DASHBOARD_AUTH=local (the Windows app): no password. The app opens the dashboard with a
// link carrying DASHBOARD_TOKEN, which becomes a cookie. Only for 127.0.0.1.
const LOCAL_TOKEN = process.env.DASHBOARD_AUTH === 'local' ? process.env.DASHBOARD_TOKEN : null;
if (process.env.DASHBOARD_AUTH === 'local' && !(LOCAL_TOKEN && LOCAL_TOKEN.length >= 24)) throw new Error('DASHBOARD_AUTH=local needs a DASHBOARD_TOKEN of 24+ characters');
fs.mkdirSync(DATA_DIR, { recursive: true });
let password = process.env.DASHBOARD_PASSWORD;
if (PROXY_AUTH || LOCAL_TOKEN) {
  console.log(LOCAL_TOKEN ? '\n  DASHBOARD_AUTH=local: the dashboard opens from the app.\n'
    : '\n  DASHBOARD_AUTH=proxy: relying on the reverse proxy for access control.\n');
} else if (!password) {
  const pwFile = path.join(DATA_DIR, 'dashboard-password.txt');
  try {
    password = fs.readFileSync(pwFile, 'utf8').trim();
  } catch {
    password = crypto.randomBytes(12).toString('base64url');
    fs.writeFileSync(pwFile, password + '\n', { mode: 0o600 });
  }
  console.log(`\n  No DASHBOARD_PASSWORD set. Generated one (saved in ${pwFile}):\n\n      ${password}\n`);
}
const pwHash = crypto.createHash('sha256').update(password || crypto.randomBytes(16)).digest();

const sameText = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const cookie = (req, name) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='))?.slice(name.length + 1) || '';

function authorized(req) {
  if (PROXY_AUTH) return true;
  if (LOCAL_TOKEN) {
    // Only requests addressed to this computer by name (stops DNS-rebinding pages), with the cookie.
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    return (host === '127.0.0.1' || host === 'localhost') && sameText(cookie(req, 'dh_local'), LOCAL_TOKEN);
  }
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString();
  const given = decoded.slice(decoded.indexOf(':') + 1);
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), pwHash);
}

// ---------- app ----------
const miner = new Miner(DATA_DIR);
miner.start();

const indexHtml = () => fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // Behind a proxy, it decides framing (e.g. CSP frame-ancestors for an admin panel).
    ...(PROXY_AUTH ? {} : { 'X-Frame-Options': 'DENY' }),
    'Referrer-Policy': 'no-referrer',
  });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {}); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  if (LOCAL_TOKEN && req.method === 'GET' && url.pathname === '/open' && sameText(url.searchParams.get('k') || '', LOCAL_TOKEN)) {
    res.writeHead(302, { 'Set-Cookie': `dh_local=${LOCAL_TOKEN}; Path=/; HttpOnly; SameSite=Strict`, Location: '/', 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="DropHound", charset="UTF-8"' });
    return res.end('Authentication required');
  }

  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, indexHtml(), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, miner.snapshot());
    if (req.method === 'GET' && url.pathname === '/api/health') { const h = miner.health(); return send(res, h.ok ? 200 : 503, h); }
    if (req.method === 'GET' && url.pathname === '/api/backups') return send(res, 200, { backups: miner.listBackups() });
    if (req.method === 'GET' && (url.pathname === '/api/backup' || url.pathname === '/api/history.csv')) {
      const file = url.searchParams.get('file');
      const csv = url.pathname.endsWith('.csv');
      const data = csv ? miner.historyCsv() : file ? miner.readBackupFile(file) : JSON.stringify(miner.backup(), null, 2);
      if (!data) return send(res, 404, { error: 'No such backup' });
      const name = csv ? `drops-history-${new Date().toLocaleDateString('sv-SE')}.csv` : file || `drops-miner-backup-${new Date().toLocaleDateString('sv-SE')}.json`;
      res.writeHead(200, {
        'Content-Type': csv ? 'text/csv; charset=utf-8' : 'application/json',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      });
      return res.end(data);
    }
    if (req.method === 'GET' && url.pathname === '/api/categories') {
      try { return send(res, 200, { categories: await miner.categories(url.searchParams.get('q')) }); }
      catch (e) { return send(res, 502, { error: e.message }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/screenshot') {
      const shot = miner.browser.screenshot;
      if (!shot) return send(res, 404, { error: 'No screenshot yet' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(shot);
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      // Requiring a JSON content type blocks cross-site form posts (CSRF).
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON required' });
      const body = await readJson(req, url.pathname === '/api/restore' ? 8 * 1024 * 1024 : 64 * 1024);
      switch (url.pathname) {
        case '/api/login': await miner.startLogin(); return send(res, 200, { ok: true });
        case '/api/logout': miner.logout(); return send(res, 200, { ok: true });
        case '/api/settings':
          try { miner.updateSettings(body); } catch (e) { return send(res, 400, { error: e.message }); }
          return send(res, 200, { ok: true });
        case '/api/refresh': miner.refreshNow(); return send(res, 200, { ok: true });
        case '/api/claim-now': return send(res, 200, miner.claimNow());
        case '/api/check-now': miner.checkNow(); return send(res, 200, { ok: true });
        case '/api/skip': return send(res, 200, { ok: miner.skipCurrentGame() });
        case '/api/pause': return send(res, 200, { ok: miner.pauseFor(body.until === 'midnight' ? 'midnight' : Number(body.minutes) || 0) });
        case '/api/watch': return send(res, 200, { ok: miner.watchChannel(body.login) });
        case '/api/restore':
          try { return send(res, 200, { ok: true, ...miner.restore(body.backup, body.parts || {}) }); } catch (e) { return send(res, 400, { error: e.message }); }
        case '/api/test-webhook':
          try { await miner.testWebhook(); } catch (e) { return send(res, 400, { error: e.message }); }
          return send(res, 200, { ok: true });
        case '/api/browser-login':
          try { await miner.setBrowserToken(body.token); } catch (e) { return send(res, 400, { error: e.message }); }
          return send(res, 200, { ok: true });
        case '/api/test-telegram':
          try { await miner.testTelegram(); } catch (e) { return send(res, 400, { error: e.message }); }
          return send(res, 200, { ok: true });
        case '/api/history-clear': return send(res, 200, { ok: true, removed: miner.clearHistory() });
        case '/api/browser-logout': await miner.browserSignOut(); return send(res, 200, { ok: true });
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => console.log(`Dashboard on http://${HOST || '0.0.0.0'}:${server.address().port}`));

/** Saves and closes the browser; the Windows app calls it on Quit. */
export async function shutdown() {
  server.close();
  try { miner.save(); } catch {}
  await miner.browser.stop();
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await shutdown();
    process.exit(0);
  });
}
export { miner, server };
